//! Samsung Account login: the browser is sent to Samsung, which redirects back to a local callback
//! (port of `login.py`).
//!
//! Unlike the Python tool, connections are served concurrently with a read timeout: browsers open
//! idle "preconnect" connections, which must not block the real callback.

use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::ops::RangeInclusive;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crate::cancel::CancelToken;
use crate::message::{Error, Result};

pub const LOGIN_URL: &str = "https://account.samsung.com/mobile/account/check.do";
pub const SERVICE_ID: &str = "v285zxnl3h"; // Samsung's client for Tizen tools
pub const CALLBACK_PATH: &str = "/signin/callback";
pub const PORTS: RangeInclusive<u16> = 4794..=4813;
pub const TIMEOUT: Duration = Duration::from_secs(300);

const CONNECTION_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_TIMEOUT: Duration = Duration::from_millis(150);
const POLL: Duration = Duration::from_millis(25);
const MAX_CONNECTIONS: usize = 16;
const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub access_token: String,
    pub user_id: String,
    pub email: String,
}

/// Python's `urllib.parse.quote(text, safe="")`.
pub fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 3);
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Python's `urllib.parse.unquote(text)`: `%XX` decoded once (UTF-8, invalid bytes replaced), `+` kept.
pub fn unquote(text: &str) -> String {
    fn hex(byte: u8) -> Option<u8> {
        char::from(byte).to_digit(16).map(|d| d as u8)
    }

    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2]))
        {
            out.push(high << 4 | low);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The first non-empty value of `name` in a query, like `urllib.parse.parse_qs(query).get(name)[0]`.
fn query_value(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        if value.is_empty() || unquote(&key.replace('+', " ")) != name {
            return None;
        }
        Some(unquote(&value.replace('+', " ")))
    })
}

/// The `code` of the callback: a form field (decoded once, like Samsung's tool) or a query parameter.
pub fn extract_code(body: &str, query: &str) -> Option<String> {
    for pair in body.split('&') {
        if let Some(("code", value)) = pair.split_once('=') {
            return Some(unquote(value));
        }
    }
    query_value(query, "code")
}

/// The JSON in `code`: `access_token`, `userId` and `inputEmailID`.
pub fn parse_token(code: &str) -> Result<Token> {
    let bad = || Error::new("login.bad_answer");
    let data: serde_json::Value = serde_json::from_str(code).map_err(|_| bad())?;
    let object = data.as_object().ok_or_else(bad)?;

    let text = |key: &str, required: bool| -> Result<String> {
        match object.get(key) {
            Some(serde_json::Value::String(value)) => Ok(value.clone()),
            Some(serde_json::Value::Number(value)) => Ok(value.to_string()),
            Some(serde_json::Value::Null | serde_json::Value::Bool(false)) => Ok(String::new()),
            None if !required => Ok(String::new()),
            None => Err(bad()),
            Some(_) if !required => Ok(String::new()),
            Some(_) => Err(bad()),
        }
    };

    let token = Token {
        access_token: text("access_token", true)?,
        user_id: text("userId", true)?,
        email: text("inputEmailID", false)?,
    };

    if token.access_token.is_empty() || token.user_id.is_empty() || token.access_token == "0" || token.user_id == "0" {
        return Err(Error::new("login.no_token"));
    }

    Ok(token)
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn page(title: &str, text: &str) -> String {
    format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Jellyfin Tizen</title></head>\n\
         <body style=\"font-family: sans-serif; text-align: center; padding: 50px\"><h1>{}</h1><p>{}</p></body></html>",
        html_escape(title),
        html_escape(text)
    )
}

fn respond(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body.as_bytes()));
    let _ = stream.flush();
}

struct Request {
    method: String,
    target: String,
    body: Vec<u8>,
}

enum ReadError {
    /// The client closed or went idle without a request (a browser preconnect)
    Nothing,
    Bad,
    TooLarge,
}

fn find_head_end(data: &[u8]) -> Option<(usize, usize)> {
    if let Some(index) = data.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some((index, 4));
    }
    data.windows(2).position(|w| w == b"\n\n").map(|index| (index, 2))
}

fn read_request(stream: &mut TcpStream) -> std::result::Result<Request, ReadError> {
    let mut data = Vec::new();
    let mut buffer = [0u8; 4096];

    let (head_len, separator) = loop {
        if let Some(found) = find_head_end(&data) {
            break found;
        }
        if data.len() > MAX_HEAD {
            return Err(ReadError::TooLarge);
        }
        match stream.read(&mut buffer) {
            Ok(0) => return Err(if data.is_empty() { ReadError::Nothing } else { ReadError::Bad }),
            Ok(count) => data.extend_from_slice(&buffer[..count]),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(if data.is_empty() { ReadError::Nothing } else { ReadError::Bad }),
        }
    };

    let head = String::from_utf8_lossy(&data[..head_len]).into_owned();
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return Err(ReadError::Bad);
    };

    let mut length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().map_err(|_| ReadError::Bad)?;
        }
    }
    if length > MAX_BODY {
        return Err(ReadError::TooLarge);
    }

    let mut body = data[head_len + separator..].to_vec();
    while body.len() < length {
        match stream.read(&mut buffer) {
            Ok(0) => return Err(ReadError::Bad),
            Ok(count) => body.extend_from_slice(&buffer[..count]),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(ReadError::Bad),
        }
    }
    body.truncate(length);

    Ok(Request { method: method.to_string(), target: target.to_string(), body })
}

/// Path and query of a request target (`/path?query#fragment` or an absolute URL).
fn split_target(target: &str) -> (&str, &str) {
    let mut rest = target.split('#').next().unwrap_or_default();
    if let Some(after) = rest.strip_prefix("http://").or_else(|| rest.strip_prefix("https://")) {
        rest = after.find('/').map(|index| &after[index..]).unwrap_or("/");
    }
    rest.split_once('?').unwrap_or((rest, ""))
}

/// Serve one connection; a callback request yields the login result.
fn handle(mut stream: TcpStream) -> Option<Result<Token>> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(CONNECTION_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONNECTION_TIMEOUT));

    let request = match read_request(&mut stream) {
        Ok(request) => request,
        Err(ReadError::Nothing) => return None,
        Err(ReadError::Bad) => {
            respond(&mut stream, 400, "Bad Request", &page("Bad request", ""));
            return None;
        }
        Err(ReadError::TooLarge) => {
            respond(&mut stream, 413, "Payload Too Large", &page("Request too large", ""));
            return None;
        }
    };

    let body = match request.method.as_str() {
        "GET" => String::new(),
        "POST" => String::from_utf8_lossy(&request.body).into_owned(),
        _ => {
            respond(&mut stream, 501, "Not Implemented", &page("Unsupported method", ""));
            return None;
        }
    };

    let (path, query) = split_target(&request.target);
    if path != CALLBACK_PATH {
        respond(&mut stream, 404, "Not Found", &page("Not found", ""));
        return None;
    }

    let result = extract_code(&body, query)
        .filter(|code| !code.is_empty())
        .ok_or_else(|| Error::new("login.no_code"))
        .and_then(|code| parse_token(&code));

    match &result {
        Ok(_) => respond(
            &mut stream,
            200,
            "OK",
            &page(
                "Login successful · Вход выполнен",
                "You can close this window and return to the app. Можно закрыть это окно и вернуться в приложение.",
            ),
        ),
        Err(err) => {
            respond(&mut stream, 400, "Bad Request", &page("Login failed · Вход не выполнен", &err.to_string()))
        }
    }

    Some(result)
}

/// Listen on `addr`. On Windows with SO_EXCLUSIVEADDRUSE: there SO_REUSEADDR would let another program
/// (e.g. a second copy of this app) bind our port and take the redirect. `std::net::TcpListener::bind`
/// sets no SO_REUSEADDR on Windows; on Unix it does, which still refuses a port with a listener.
#[cfg(windows)]
fn listen(addr: SocketAddr) -> io::Result<TcpListener> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{SO_EXCLUSIVEADDRUSE, SOL_SOCKET, setsockopt};

    let socket = socket2::Socket::new(socket2::Domain::for_address(addr), socket2::Type::STREAM, None)?;
    let on: i32 = 1;
    // SAFETY: a valid socket handle and a pointer to an i32 of the given size
    let result = unsafe {
        setsockopt(socket.as_raw_socket() as usize, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (&raw const on).cast(), 4)
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    socket.bind(&addr.into())?;
    socket.listen(128)?;
    Ok(socket.into())
}

#[cfg(not(windows))]
fn listen(addr: SocketAddr) -> io::Result<TcpListener> {
    TcpListener::bind(addr)
}

/// Whether something already answers on the port (another program, or a second copy of this app).
fn port_answers(port: u16) -> bool {
    [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)]
        .into_iter()
        .any(|ip| TcpStream::connect_timeout(&SocketAddr::new(ip, port), PROBE_TIMEOUT).is_ok())
}

/// The local server that receives the login callback.
pub struct LoginServer {
    listeners: Vec<TcpListener>,
    port: u16,
}

impl LoginServer {
    /// Listen on loopback on the first free port of the range: a port where something answers or that
    /// can't be bound (see `listen`) is skipped, so a second copy of the app uses the next one.
    pub fn bind(ports: RangeInclusive<u16>) -> Result<Self> {
        for port in ports.clone() {
            if port_answers(port) {
                continue;
            }
            // Loopback only: the redirect goes to localhost, nobody else should post a token here
            let Ok(v4) = listen(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)) else {
                continue;
            };
            let mut listeners = vec![v4];
            // `localhost` may resolve to ::1 in the browser
            match listen(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)) {
                Ok(v6) => listeners.push(v6),
                Err(err) if err.kind() == io::ErrorKind::AddrInUse => continue,
                Err(_) => {} // no IPv6
            }
            return Ok(Self { listeners, port });
        }

        Err(Error::new("login.no_port").with("first", ports.start()).with("last", ports.end()))
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn redirect_uri(&self) -> String {
        format!("http://localhost:{}{CALLBACK_PATH}", self.port)
    }

    /// The Samsung Account URL to open in the browser.
    pub fn url(&self, login_url: &str) -> String {
        format!(
            "{login_url}?serviceID={SERVICE_ID}&actionID=StartOAuth2&accessToken=Y&redirect_uri={}",
            quote(&self.redirect_uri())
        )
    }

    /// Wait for the callback, the timeout or the cancellation.
    pub fn wait(self, timeout: Duration, cancel: &CancelToken) -> Result<Token> {
        for listener in &self.listeners {
            listener.set_nonblocking(true).map_err(Error::internal)?;
        }

        let (sender, receiver) = mpsc::channel::<Result<Token>>();
        let active = Arc::new(AtomicUsize::new(0));
        let deadline = Instant::now() + timeout;

        loop {
            if let Ok(result) = receiver.try_recv() {
                return result;
            }
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("login.timeout").with("minutes", timeout.as_secs() / 60));
            }

            let mut accepted = false;
            for listener in &self.listeners {
                let Ok((stream, _)) = listener.accept() else {
                    continue;
                };
                accepted = true;
                if active.load(Ordering::SeqCst) >= MAX_CONNECTIONS {
                    continue; // dropped: too many idle connections
                }
                active.fetch_add(1, Ordering::SeqCst);
                let sender = sender.clone();
                let counter = Arc::clone(&active);
                let spawned = std::thread::Builder::new().name("login-callback".into()).spawn(move || {
                    if let Some(result) = handle(stream) {
                        let _ = sender.send(result);
                    }
                    counter.fetch_sub(1, Ordering::SeqCst);
                });
                if spawned.is_err() {
                    active.fetch_sub(1, Ordering::SeqCst);
                }
            }

            if !accepted && let Ok(result) = receiver.recv_timeout(POLL) {
                return result;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = r#"{"access_token": "token-123", "userId": "user-42", "inputEmailID": "user@example.com"}"#;

    #[test]
    fn quote_like_python() {
        assert_eq!(quote("http://localhost:4794/signin/callback"), "http%3A%2F%2Flocalhost%3A4794%2Fsignin%2Fcallback");
        assert_eq!(quote("a b+~é"), "a%20b%2B~%C3%A9");
    }

    #[test]
    fn unquote_like_python() {
        assert_eq!(unquote("a%20b+c%zz%4"), "a b+c%zz%4");
        assert_eq!(unquote("%C3%A9%"), "é%");
        assert_eq!(unquote("%7B%22a%22%3A%22b%3D%3D%22%7D"), r#"{"a":"b=="}"#);
    }

    #[test]
    fn extract_code_from_form_or_query() {
        let blob = TOKEN;
        assert_eq!(extract_code(&format!("state=x&code={}", quote(blob)), "").unwrap(), blob);
        assert_eq!(extract_code("", &format!("code={}", quote(blob))).unwrap(), blob);
        // A form value is decoded once, `=` padding inside stays intact, `+` is not a space
        assert_eq!(extract_code(&format!("code={}", quote(r#"{"a":"b=="}"#)), "").unwrap(), r#"{"a":"b=="}"#);
        assert_eq!(extract_code("code=a+b", "").unwrap(), "a+b");
        // In a query `+` is a space and blank values are skipped (parse_qs)
        assert_eq!(extract_code("", "code=&code=a+b").unwrap(), "a b");
        assert!(extract_code("other=1", "x=2").is_none());
        // An empty form value is returned as is (and then rejected as "no code")
        assert_eq!(extract_code("code=", "code=x").unwrap(), "");
    }

    #[test]
    fn parse_token_fields() {
        let token = parse_token(TOKEN).unwrap();
        assert_eq!(
            token,
            Token { access_token: "token-123".into(), user_id: "user-42".into(), email: "user@example.com".into() }
        );
        assert_eq!(parse_token(r#"{"access_token": "t", "userId": "u"}"#).unwrap().email, "");
        for bad in ["not json", "{}", "[]", r#""text""#, r#"{"access_token": "t"}"#] {
            assert_eq!(parse_token(bad).unwrap_err().code(), "login.bad_answer", "{bad}");
        }
        for empty in [r#"{"access_token": "", "userId": "u"}"#, r#"{"access_token": "t", "userId": null}"#] {
            assert_eq!(parse_token(empty).unwrap_err().code(), "login.no_token", "{empty}");
        }
    }

    #[test]
    fn split_target_parts() {
        assert_eq!(split_target("/signin/callback?code=1#x"), ("/signin/callback", "code=1"));
        assert_eq!(split_target("http://localhost:1/signin/callback?a"), ("/signin/callback", "a"));
        assert_eq!(split_target("/favicon.ico"), ("/favicon.ico", ""));
    }

    #[test]
    fn error_page_is_escaped() {
        assert!(page("<t>", "a & \"b\"").contains("&lt;t&gt;</h1><p>a &amp; &quot;b&quot;</p>"));
    }
}
