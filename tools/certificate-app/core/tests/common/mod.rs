//! Fakes for the tests (like test/certificate/fakes.py): Samsung's certificate service with test CAs,
//! a TV's sdbd, a browser that completes the login, and a reporter that records the progress.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use certificate_core::ca::Cas;
use certificate_core::keys::Cert;
use certificate_core::login;
use certificate_core::sdb;
use certificate_core::testing::TestCa;
use certificate_core::{Message, Reporter, Service, Stage};

pub const PASSWORD: &str = "Jellyf1n!";
pub const TOKEN: &str = r#"{"access_token": "token-123", "userId": "user-42", "inputEmailID": "user@example.com"}"#;
pub const PROFILE_XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?><profile><deviceid>TEST</deviceid></profile>"#;

pub fn temp_dir(name: &str) -> PathBuf {
    let random: u64 = rand::random();
    let dir = std::env::temp_dir().join(format!("certificate-it-{name}-{random:016x}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub fn file_names(dir: &Path) -> Vec<String> {
    if !dir.exists() {
        return Vec::new();
    }
    let mut names: Vec<String> =
        std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

pub fn snapshot(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    file_names(dir).into_iter().map(|name| (name.clone(), std::fs::read(dir.join(&name)).unwrap())).collect()
}

// ---------------------------------------------------------------- HTTP

pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

fn read_http(stream: &mut TcpStream) -> Option<HttpRequest> {
    let mut data = Vec::new();
    let mut buffer = [0u8; 8192];
    let head_end = loop {
        if let Some(index) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break index;
        }
        let count = stream.read(&mut buffer).ok()?;
        if count == 0 {
            return None;
        }
        data.extend_from_slice(&buffer[..count]);
    };
    let head = String::from_utf8_lossy(&data[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let path = first.next()?.to_string();
    let headers: BTreeMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    let length: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    let mut body = data[head_end + 4..].to_vec();
    while body.len() < length {
        let count = stream.read(&mut buffer).ok()?;
        if count == 0 {
            break;
        }
        body.extend_from_slice(&buffer[..count]);
    }
    Some(HttpRequest { method, path, headers, body })
}

fn write_http(stream: &mut TcpStream, status: u16, body: &[u8], declared_len: Option<usize>) {
    let head = format!(
        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        declared_len.unwrap_or(body.len())
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

/// A form part: (file name, content type, data); fields have no file name.
#[derive(Debug, Clone)]
pub struct Part {
    pub file_name: Option<String>,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}

pub fn parse_multipart(content_type: &str, body: &[u8]) -> BTreeMap<String, Part> {
    let boundary = content_type.split("boundary=").nth(1).expect("boundary");
    let text = String::from_utf8(body.to_vec()).unwrap();
    let mut parts = BTreeMap::new();
    for chunk in text.split(&format!("--{boundary}")) {
        if chunk.is_empty() || chunk.starts_with("--") {
            continue;
        }
        let chunk = chunk.strip_prefix("\r\n").unwrap();
        let chunk = chunk.strip_suffix("\r\n").unwrap();
        let (head, data) = chunk.split_once("\r\n\r\n").unwrap();
        let mut name = String::new();
        let mut file_name = None;
        let mut content_type = None;
        for line in head.split("\r\n") {
            if let Some(value) = line.strip_prefix("Content-Disposition: form-data; ") {
                for item in value.split("; ") {
                    let (key, value) = item.split_once('=').unwrap();
                    let value = value.trim_matches('"').to_string();
                    match key {
                        "name" => name = value,
                        "filename" => file_name = Some(value),
                        _ => {}
                    }
                }
            } else if let Some(value) = line.strip_prefix("Content-Type: ") {
                content_type = Some(value.to_string());
            }
        }
        parts.insert(name, Part { file_name, content_type, data: data.as_bytes().to_vec() });
    }
    parts
}

// ---------------------------------------------------------------- Samsung

#[derive(Debug, Clone)]
pub struct Recorded {
    pub path: String,
    pub fields: BTreeMap<String, String>,
    pub files: BTreeMap<String, Part>,
    pub user_agent: Option<String>,
}

pub struct Behaviour {
    pub status: u16,
    pub status_body: String,
    pub author_days: i64,
    pub wrong_issuer: bool,
    pub drop_last_duid: bool,
    pub profile: String,
    pub truncate: bool,
    pub empty: bool,
}

impl Default for Behaviour {
    fn default() -> Self {
        Self {
            status: 200,
            status_body: r#"{"error": {"code": "REQUEST_REFUSED", "message": "refused"}}"#.into(),
            author_days: 365,
            wrong_issuer: false,
            drop_last_duid: false,
            profile: PROFILE_XML.into(),
            truncate: false,
            empty: false,
        }
    }
}

/// Fake https://svdca.samsungqbe.com over HTTP.
pub struct FakeSamsung {
    pub author_ca: Arc<TestCa>,
    pub distributor_ca: Arc<TestCa>,
    pub requests: Arc<Mutex<Vec<Recorded>>>,
    pub behaviour: Arc<Mutex<Behaviour>>,
    pub url: String,
}

impl FakeSamsung {
    pub fn start() -> Self {
        let author_ca = Arc::new(TestCa::new("Test Samsung VD Author CA").unwrap());
        let distributor_ca = Arc::new(TestCa::new("Test VD DEVELOPER Public CA Class").unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let behaviour = Arc::new(Mutex::new(Behaviour::default()));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());

        let (a, d, r, b) = (author_ca.clone(), distributor_ca.clone(), requests.clone(), behaviour.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let (a, d, r, b) = (a.clone(), d.clone(), r.clone(), b.clone());
                std::thread::spawn(move || serve(&mut stream, &a, &d, &r, &b));
            }
        });

        Self { author_ca, distributor_ca, requests, behaviour, url }
    }

    pub fn service(&self) -> Service {
        Service {
            issuer_url: self.url.clone(),
            login_url: login::LOGIN_URL.to_string(),
            login_ports: login::PORTS,
            login_timeout: Duration::from_secs(20),
            http_timeout: Duration::from_secs(20),
            cas: Cas::from_pem(&self.author_ca.pem(), &self.distributor_ca.pem()).unwrap(),
        }
    }

    pub fn paths(&self) -> Vec<String> {
        self.requests.lock().unwrap().iter().map(|r| r.path.clone()).collect()
    }

    pub fn set(&self, change: impl FnOnce(&mut Behaviour)) {
        change(&mut self.behaviour.lock().unwrap());
    }
}

fn serve(
    stream: &mut TcpStream,
    author_ca: &TestCa,
    distributor_ca: &TestCa,
    requests: &Mutex<Vec<Recorded>>,
    behaviour: &Mutex<Behaviour>,
) {
    let Some(request) = read_http(stream) else { return };
    let parts = parse_multipart(request.headers.get("content-type").map(String::as_str).unwrap_or(""), &request.body);
    let mut fields = BTreeMap::new();
    let mut files = BTreeMap::new();
    for (name, part) in parts {
        if part.file_name.is_some() {
            files.insert(name, part);
        } else {
            fields.insert(name, String::from_utf8(part.data).unwrap());
        }
    }
    let csr = files.get("csr").map(|p| String::from_utf8(p.data.clone()).unwrap()).unwrap_or_default();
    requests.lock().unwrap().push(Recorded {
        path: request.path.clone(),
        fields,
        files,
        user_agent: request.headers.get("user-agent").cloned(),
    });

    let b = behaviour.lock().unwrap();
    if b.status != 200 {
        write_http(stream, b.status, b.status_body.as_bytes(), None);
        return;
    }
    if b.empty {
        write_http(stream, 200, b"  \n", None);
        return;
    }
    let answer = match request.path.as_str() {
        "/apis/v3/authors" => {
            if b.wrong_issuer {
                TestCa::new("Somebody else").unwrap().issue(&csr, b.author_days, None).unwrap()
            } else {
                author_ca.issue(&csr, b.author_days, None).unwrap()
            }
        }
        "/apis/v1/distributors" => b.profile.clone(),
        "/apis/v3/distributors" => {
            if b.drop_last_duid {
                let full = Cert::from_pem(&distributor_ca.issue(&csr, 365, None).unwrap()).unwrap();
                let mut duids = full.device_ids();
                duids.pop();
                distributor_ca.issue_with_duids(&csr, &duids).unwrap()
            } else {
                distributor_ca.issue(&csr, 365, None).unwrap()
            }
        }
        _ => {
            write_http(stream, 404, b"", None);
            return;
        }
    };
    let declared = b.truncate.then(|| answer.len() + 500);
    write_http(stream, 200, answer.as_bytes(), declared);
}

// ---------------------------------------------------------------- Browser and reporter

/// The status the browser got from the callback.
#[derive(Default, Clone)]
pub struct Browser {
    pub statuses: Arc<Mutex<Vec<u16>>>,
    pub logins: Arc<Mutex<u32>>,
}

/// POST `code=<quoted token>` to the callback (localhost -> 127.0.0.1), like test_cli.py's browser.
pub fn post_callback(url: &str, token: &str) -> u16 {
    let query = url.split('?').nth(1).unwrap();
    let redirect = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("redirect_uri="))
        .map(login::unquote)
        .unwrap()
        .replace("localhost", "127.0.0.1");
    http_request("POST", &redirect, Some(&format!("code={}", login::quote(token)))).0
}

/// A tiny HTTP client: (status, body).
pub fn http_request(method: &str, url: &str, form: Option<&str>) -> (u16, String) {
    let rest = url.strip_prefix("http://").unwrap();
    let (host, path) = rest.split_once('/').map(|(h, p)| (h, format!("/{p}"))).unwrap_or((rest, "/".into()));
    let mut stream = TcpStream::connect(host).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
    let body = form.unwrap_or("");
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
    if form.is_some() {
        request.push_str(&format!(
            "Content-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    request.push_str(body);
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    let status = response.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let body = response.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
    (status, body)
}

pub struct TestReporter {
    pub notes: Mutex<Vec<Message>>,
    pub stages: Mutex<Vec<Stage>>,
    pub urls: Mutex<Vec<String>>,
    pub token: Option<String>,
    pub browser: Browser,
}

impl TestReporter {
    /// Logs in with `token` when the login URL is shown; `None` never logs in.
    pub fn new(token: Option<&str>) -> Self {
        Self {
            notes: Mutex::new(Vec::new()),
            stages: Mutex::new(Vec::new()),
            urls: Mutex::new(Vec::new()),
            token: token.map(str::to_string),
            browser: Browser::default(),
        }
    }

    pub fn text(&self) -> String {
        self.notes.lock().unwrap().iter().map(|n| n.text()).collect::<Vec<_>>().join("\n")
    }

    pub fn logins(&self) -> u32 {
        *self.browser.logins.lock().unwrap()
    }

    pub fn has_note(&self, code: &str) -> bool {
        self.notes.lock().unwrap().iter().any(|n| n.code() == code)
    }
}

impl Reporter for TestReporter {
    fn note(&self, note: Message) {
        self.notes.lock().unwrap().push(note);
    }

    fn stage(&self, stage: Stage) {
        self.stages.lock().unwrap().push(stage);
    }

    fn login_url(&self, url: &str) {
        self.urls.lock().unwrap().push(url.to_string());
        let Some(token) = self.token.clone() else { return };
        let url = url.to_string();
        let browser = self.browser.clone();
        *browser.logins.lock().unwrap() += 1;
        std::thread::spawn(move || {
            let status = post_callback(&url, &token);
            browser.statuses.lock().unwrap().push(status);
        });
    }
}

// ---------------------------------------------------------------- TV

/// command, arg0, arg1, length, checksum, magic, payload
pub type Packet = (u32, u32, u32, u32, u32, u32, Vec<u8>);

/// A TV's sdbd answering `capability:` and `shell:` (adb framing, Samsung's version).
pub struct FakeSdbd {
    pub port: u16,
    pub received: Arc<Mutex<Vec<Packet>>>,
}

pub struct SdbdOptions {
    pub capability: String,
    pub outputs: BTreeMap<String, String>,
    pub auth: bool,
    pub refuse: bool,
}

impl Default for SdbdOptions {
    fn default() -> Self {
        Self {
            capability: "secure_protocol:enabled\nproduct_version:2.0\n".into(),
            outputs: [("0 getduid".to_string(), "ABCDEF123456\n".to_string())].into(),
            auth: false,
            refuse: false,
        }
    }
}

fn read_packet(stream: &mut TcpStream) -> Option<Packet> {
    let mut header = [0u8; 24];
    stream.read_exact(&mut header).ok()?;
    let f = |i: usize| u32::from_le_bytes(header[i * 4..i * 4 + 4].try_into().unwrap());
    let mut payload = vec![0u8; f(3) as usize];
    stream.read_exact(&mut payload).ok()?;
    Some((f(0), f(1), f(2), f(3), f(4), f(5), payload))
}

impl FakeSdbd {
    pub fn start(options: SdbdOptions) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let received = Arc::new(Mutex::new(Vec::new()));
        let log = received.clone();
        std::thread::spawn(move || {
            let Ok((mut conn, _)) = listener.accept() else { return };
            let read = |conn: &mut TcpStream| {
                let packet = read_packet(conn);
                if let Some(p) = &packet {
                    log.lock().unwrap().push(p.clone());
                }
                packet
            };
            if read(&mut conn).is_none() {
                return;
            }
            if options.auth {
                let _ = conn.write_all(&sdb::packet(sdb::AUTH, 1, 0, &[b'x'; 20]));
                return;
            }
            let _ = conn.write_all(&sdb::packet(sdb::CNXN, 0x0010_0000, 4096, b"device::\0"));
            let mut remote_id = 100;
            while let Some((command, arg0, ..)) = read(&mut conn).map(|p| (p.0, p.1, p.2)) {
                if command != sdb::OPEN {
                    continue;
                }
                let last = log.lock().unwrap().last().unwrap().6.clone();
                let service = String::from_utf8_lossy(&last).trim_end_matches('\0').to_string();
                remote_id += 1;
                if options.refuse {
                    let _ = conn.write_all(&sdb::packet(sdb::CLSE, 0, arg0, &[]));
                    continue;
                }
                let data: Vec<u8> = if service == "capability:" {
                    let text = options.capability.as_bytes();
                    let mut data = (text.len() as u16).to_le_bytes().to_vec();
                    data.extend_from_slice(text);
                    data
                } else if let Some(command) = service.strip_prefix("shell:") {
                    options.outputs.get(command).cloned().unwrap_or_default().into_bytes()
                } else {
                    Vec::new()
                };
                let _ = conn.write_all(&sdb::packet(sdb::OKAY, remote_id, arg0, &[]));
                if !data.is_empty() {
                    let _ = conn.write_all(&sdb::packet(sdb::WRTE, remote_id, arg0, &data));
                    read(&mut conn); // host's OKAY
                }
                let _ = conn.write_all(&sdb::packet(sdb::CLSE, remote_id, arg0, &[]));
                read(&mut conn); // host's CLSE
            }
        });
        Self { port, received }
    }
}
