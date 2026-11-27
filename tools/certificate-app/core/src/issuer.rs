//! Requests to Samsung's certificate service: multipart/form-data, the request as a file part `csr`
//! (port of `issuer.py`).

use std::time::Duration;

use crate::cancel::{CancelToken, run_cancellable};
use crate::login::Token;
use crate::message::{Error, Result, excerpt};

pub const BASE_URL: &str = "https://svdca.samsungqbe.com";
pub const AUTHOR_PATH: &str = "/apis/v3/authors";
pub const DISTRIBUTOR_V1_PATH: &str = "/apis/v1/distributors";
pub const DISTRIBUTOR_V3_PATH: &str = "/apis/v3/distributors";
pub const TIMEOUT: Duration = Duration::from_secs(60);

/// Encode a multipart/form-data body. Returns (body, content type).
pub fn multipart(fields: &[(&str, &str)], file_field: &str, file_name: &str, content: &str) -> (Vec<u8>, String) {
    let random: [u8; 12] = rand::random();
    let hex: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    multipart_with_boundary(&format!("----jellyfin-tizen-{hex}"), fields, file_field, file_name, content)
}

fn multipart_with_boundary(
    boundary: &str,
    fields: &[(&str, &str)],
    file_field: &str,
    file_name: &str,
    content: &str,
) -> (Vec<u8>, String) {
    let mut body = String::new();
    for (name, value) in fields {
        body.push_str(&format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"));
    }
    body.push_str(&format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{file_name}\"\r\n\
         Content-Type: application/octet-stream\r\n\r\n"
    ));
    body.push_str(content);
    body.push_str("\r\n");
    body.push_str(&format!("--{boundary}--\r\n"));
    (body.into_bytes(), format!("multipart/form-data; boundary={boundary}"))
}

fn sources(err: &(dyn std::error::Error + 'static)) -> Vec<String> {
    let mut texts = vec![err.to_string()];
    let mut current = err.source();
    while let Some(source) = current {
        texts.push(source.to_string());
        current = source.source();
    }
    texts
}

fn looks_like_tls(texts: &[String]) -> bool {
    texts.iter().any(|text| {
        let text = text.to_lowercase();
        ["certificate", "tls", "handshake", "alert", "unknownissuer", "unknown issuer", "unknownca"]
            .iter()
            .any(|word| text.contains(word))
    })
}

/// The message of an error answer: JSON like `{"error": {"code": ..., "message": ...}}`, or the text
/// (like `issuer.error_detail`).
pub fn error_detail(text: &str) -> String {
    let text = text.trim();
    let Ok(data) = serde_json::from_str::<serde_json::Value>(text) else {
        return excerpt(text, 300);
    };
    let error = match &data {
        serde_json::Value::Object(map) => map.get("error").unwrap_or(&data),
        _ => &data,
    };
    let shown = |value: &serde_json::Value| match value {
        serde_json::Value::Null | serde_json::Value::Bool(false) => None,
        serde_json::Value::String(text) if text.is_empty() => None,
        serde_json::Value::String(text) => Some(text.clone()),
        other => Some(other.to_string()),
    };
    match error {
        serde_json::Value::Object(map) => {
            let parts: Vec<String> = ["code", "message", "description", "detail"]
                .iter()
                .filter_map(|key| map.get(*key).and_then(shown))
                .collect();
            if !parts.is_empty() {
                return excerpt(&parts.join(": "), 300);
            }
        }
        serde_json::Value::String(message) if !message.is_empty() => return excerpt(message, 300),
        _ => {}
    }
    excerpt(text, 300)
}

/// A device profile is XML, not an error page: like `issuer.looks_like_xml`, which starts with `<` and
/// doesn't match `<(!doctype\s+html|html)\b` (case-insensitive).
pub fn looks_like_xml(text: &str) -> bool {
    let start = text.trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n']);
    if !start.starts_with('<') {
        return false;
    }
    let head = start.chars().take(64).collect::<String>().to_lowercase();
    let word_ends = |rest: &str| rest.chars().next().is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
    let html = head.strip_prefix("<html").is_some_and(word_ends)
        || head.strip_prefix("<!doctype").is_some_and(|rest| {
            let name = rest.trim_start();
            name.len() < rest.len() && name.strip_prefix("html").is_some_and(word_ends)
        });
    !html
}

/// The innermost error text (the useful one: "Connection refused", "invalid peer certificate: ...").
fn detail(texts: &[String]) -> String {
    texts.last().cloned().unwrap_or_default()
}

#[derive(Clone)]
pub struct Issuer {
    client: reqwest::blocking::Client,
    base_url: String,
    timeout: Duration,
}

impl Issuer {
    /// `insecure` skips the TLS verification (opt-in, like Samsung's tool).
    pub fn new(base_url: &str, insecure: bool, timeout: Duration) -> Result<Self> {
        let client = reqwest::blocking::Client::builder()
            .timeout(timeout)
            .connect_timeout(timeout.min(Duration::from_secs(30)))
            .user_agent(concat!("jellyfin-tizen-certificate/", env!("CARGO_PKG_VERSION")))
            .tls_danger_accept_invalid_certs(insecure)
            .build()
            .map_err(|err| Error::internal(format!("HTTP client: {}", detail(&sources(&err)))))?;
        Ok(Self { client, base_url: base_url.trim_end_matches('/').to_string(), timeout })
    }

    fn post_blocking(&self, path: &str, fields: &[(&str, &str)], csr: &str, csr_name: &str) -> Result<String> {
        let (body, content_type) = multipart(fields, "csr", csr_name, csr);
        let url = format!("{}{path}", self.base_url);
        let seconds = self.timeout.as_secs();

        let response =
            self.client.post(&url).header(reqwest::header::CONTENT_TYPE, content_type).body(body).send().map_err(
                |err| {
                    let texts = sources(&err);
                    if err.is_timeout() {
                        Error::new("http.timeout").with("url", &url).with("seconds", seconds)
                    } else if looks_like_tls(&texts) {
                        Error::new("http.tls").with("url", &url).with("detail", detail(&texts))
                    } else {
                        Error::new("http.unreachable").with("url", &url).with("detail", detail(&texts))
                    }
                },
            )?;

        let status = response.status();
        if status.as_u16() == 403 {
            return Err(Error::new("http.forbidden"));
        }
        let bytes = response.bytes().map_err(|err| {
            if err.is_timeout() {
                Error::new("http.timeout").with("url", &url).with("seconds", seconds)
            } else {
                Error::new("http.read").with("url", &url).with("detail", detail(&sources(&err)))
            }
        })?;
        let data = String::from_utf8_lossy(&bytes).into_owned();

        if status.as_u16() == 401 {
            let detail = error_detail(&data);
            return Err(if detail.is_empty() {
                Error::new("http.unauthorized_plain")
            } else {
                Error::new("http.unauthorized").with("detail", detail)
            });
        }
        if status.as_u16() >= 400 {
            return Err(Error::new("http.status")
                .with("status", status.as_u16())
                .with("path", path)
                .with("detail", error_detail(&data)));
        }
        if data.trim().is_empty() {
            return Err(Error::new("http.empty").with("path", path));
        }

        Ok(data)
    }

    fn post(
        &self,
        path: &'static str,
        fields: Vec<(&'static str, String)>,
        csr: &str,
        csr_name: &'static str,
        cancel: &CancelToken,
    ) -> Result<String> {
        let issuer = self.clone();
        let csr = csr.to_string();
        run_cancellable(cancel, move || {
            let fields: Vec<(&str, &str)> = fields.iter().map(|(k, v)| (*k, v.as_str())).collect();
            issuer.post_blocking(path, &fields, &csr, csr_name)
        })
    }

    /// Returns the author certificate (PEM).
    pub fn request_author(&self, token: &Token, csr: &str, cancel: &CancelToken) -> Result<String> {
        let fields = vec![
            ("access_token", token.access_token.clone()),
            ("user_id", token.user_id.clone()),
            ("platform", "VD".to_string()),
        ];
        self.post(AUTHOR_PATH, fields, csr, "author.csr", cancel)
    }

    /// Registers the TVs and returns (device profile XML, distributor certificate PEM).
    pub fn request_distributor(&self, token: &Token, csr: &str, cancel: &CancelToken) -> Result<(String, String)> {
        let fields = vec![
            ("access_token", token.access_token.clone()),
            ("user_id", token.user_id.clone()),
            ("privilege_level", "Public".to_string()),
            ("developer_type", "Individual".to_string()),
        ];
        let mut v1 = fields.clone();
        v1.push(("platform", "VD".to_string()));
        let profile = self.post(DISTRIBUTOR_V1_PATH, v1, csr, "distributor.csr", cancel)?;
        // No distributor certificate after a bad profile
        if !looks_like_xml(&profile) {
            return Err(Error::new("profile.not_xml")
                .with("path", DISTRIBUTOR_V1_PATH)
                .with("detail", error_detail(&profile)));
        }
        let cert = self.post(DISTRIBUTOR_V3_PATH, fields, csr, "distributor.csr", cancel)?;
        Ok((profile, cert))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multipart_format() {
        let (body, content_type) = multipart(&[("a", "1")], "csr", "x.csr", "DATA");
        let boundary = content_type.split("boundary=").nth(1).unwrap().to_string();
        assert!(content_type.starts_with("multipart/form-data; boundary=----jellyfin-tizen-"));
        assert_eq!(boundary.len(), "----jellyfin-tizen-".len() + 24);
        let expected = format!(
            "--{b}\r\nContent-Disposition: form-data; name=\"a\"\r\n\r\n1\r\n\
             --{b}\r\nContent-Disposition: form-data; name=\"csr\"; filename=\"x.csr\"\r\n\
             Content-Type: application/octet-stream\r\n\r\nDATA\r\n--{b}--\r\n",
            b = boundary
        );
        assert_eq!(String::from_utf8(body).unwrap(), expected);
    }

    #[test]
    fn error_detail_like_python() {
        assert_eq!(error_detail(r#"{"error": {"code": "E1", "message": "Bad CSR"}}"#), "E1: Bad CSR");
        assert_eq!(error_detail(r#"{"error": "denied"}"#), "denied");
        assert_eq!(error_detail(r#"{"other": 1}"#), r#"{"other": 1}"#);
        assert_eq!(error_detail(r#"{"code": 7, "message": "x"}"#), "7: x");
        assert_eq!(error_detail("  plain text \n"), "plain text");
        assert_eq!(error_detail(&"x".repeat(1000)).len(), 300);
        assert_eq!(error_detail(""), "");
    }

    #[test]
    fn looks_like_xml_like_python() {
        assert!(looks_like_xml(
            r#"<?xml version="1.0" encoding="UTF-8"?><profile><deviceid>TEST</deviceid></profile>"#
        ));
        assert!(looks_like_xml("\u{feff}\r\n <profile/>"));
        assert!(looks_like_xml("<htmlish/>"));
        for bad in ["", "OK", r#"{"a": 1}"#, "<!DOCTYPE html><html></html>", "<HTML><body>Error</body>", "<html>"] {
            assert!(!looks_like_xml(bad), "{bad}");
        }
    }

    #[test]
    fn tls_errors_are_recognized() {
        assert!(looks_like_tls(&["error sending request".into(), "invalid peer certificate: UnknownIssuer".into()]));
        assert!(looks_like_tls(&["error sending request".into(), "received fatal alert: UnknownCA".into()]));
        assert!(!looks_like_tls(&["error sending request".into(), "Connection refused (os error 111)".into()]));
        assert!(!looks_like_tls(&["dns error".into(), "failed to lookup address information".into()]));
    }
}
