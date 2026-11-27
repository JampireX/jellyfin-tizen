//! Messages for the user: a code with parameters, so that the UI can translate them, and an English
//! text (for logs, the browser page of the login and tests).

use std::fmt;

use serde::ser::{Serialize, SerializeMap, Serializer};

/// English templates; `{name}` is replaced with the parameter `name`. The UI has the same codes
/// in `src/lib/i18n.js` (a test checks that they match).
pub(crate) const ENGLISH: &[(&str, &str)] = &[
    // Errors
    ("cancelled", "Cancelled"),
    ("internal", "Internal error: {detail}"),
    ("busy", "A certificate is already being issued"),
    ("open.failed", "Can't open {target}: {detail}"),
    ("duid.invalid", "Invalid DUID: \"{value}\""),
    ("duid.too_many", "Too many DUIDs: {count} (at most {max})"),
    ("duid.not_printed", "The TV printed no DUID"),
    ("duid.none", "No TV given: add the DUID of a TV or read it from the TV by its IP"),
    ("sdb.no_host", "Enter the IP address of the TV"),
    (
        "sdb.connect",
        "Can't connect to the TV {host}:{port} ({detail}). Turn on Developer Mode and set Host PC IP to the IP of \
         this computer (Apps -> 12345), then restart the TV.",
    ),
    ("sdb.timeout", "The TV didn't answer in time"),
    ("sdb.closed", "The TV closed the connection"),
    ("sdb.closed_detail", "The TV closed the connection: {detail}"),
    ("sdb.auth", "The TV asked for adb-style key authentication, which is not supported"),
    ("sdb.handshake", "Unexpected answer from the TV to the handshake"),
    ("sdb.invalid", "Invalid data from the TV"),
    ("sdb.refused", "The TV refused the '{service}' service"),
    ("password.rules", "The password needs at least 8 characters with upper and lower case letters and a digit"),
    ("password.charset", "Use only latin letters, digits and symbols in the password, without spaces"),
    ("password.trailing_equals", "The password must not end with \"=\": older NAS updaters cut it off"),
    ("password.mismatch", "The passwords don't match"),
    ("password.empty", "Enter the password of the existing certificate"),
    (
        "name.invalid",
        "The author name needs 1 to 64 characters without control characters (64 bytes in UTF-8: at most 32 \
         Cyrillic letters)",
    ),
    ("folder.empty", "Choose the folder for the certificate files"),
    ("folder.not_dir", "{folder} is not a folder"),
    ("folder.create", "Can't create the folder {folder}: {detail}"),
    ("folder.write", "Can't write to the folder {folder}: {detail}"),
    ("file.is_dir", "{file} is a folder, not a file"),
    (
        "files.write",
        "Can't write the files in {folder}: {detail}. Nothing was changed: close the programs that use these \
         files, check the folder's permissions and try again",
    ),
    (
        "files.mixed",
        "Can't write the files in {folder}: {detail}. Some files are mixed now, fix them by hand: {failed}",
    ),
    ("keystore.wrong_password", "Wrong password for the existing keystore {file}"),
    ("keystore.empty", "The existing keystore {file} has no key or certificate"),
    ("keystore.read", "Can't read the keystore {file}: {detail}"),
    (
        "keystore.distributor_password",
        "distributor.p12 in {folder} doesn't open with this password, so the TVs in it are unknown. Use its \
         password, put the distributor.crt created with it next to it, or move it out of the folder and list all TVs",
    ),
    (
        "distributor.unreadable",
        "distributor.crt in {folder} can't be read, so the TVs in it are unknown. Move it out of the folder and \
         list all TVs",
    ),
    (
        "author.expired",
        "The author certificate expired on {date}: tick \"New author certificate\" (then reinstall the app on \
         the TVs)",
    ),
    ("ca.read", "Can't read Samsung CA certificate {file}: {detail}"),
    ("ca.modified", "Samsung CA certificate {file} is modified (fingerprint mismatch)"),
    ("crypto", "Can't create the {what}: {detail}"),
    ("issued.not_cert", "Samsung answered without a {what} certificate: {answer}"),
    ("issued.other_key", "The {what} certificate from Samsung is for another key"),
    ("issued.unexpected_ca", "The {what} certificate is issued by an unexpected CA: {issuer}"),
    ("issued.missing_duids", "The distributor certificate from Samsung lacks these TVs: {duids}"),
    ("profile.not_xml", "Samsung answered without a device profile to {path}: {detail}"),
    ("login.no_port", "No free port for the login callback ({first}-{last})"),
    ("login.no_code", "Samsung login returned no code"),
    ("login.bad_answer", "Unexpected login answer from Samsung"),
    ("login.no_token", "Samsung login returned no token"),
    ("login.timeout", "No login within {minutes} minutes"),
    ("http.forbidden", "Samsung refused the request (HTTP 403): too many requests, try again later"),
    ("http.status", "Samsung answered HTTP {status} to {path}: {detail}"),
    ("http.unauthorized", "Samsung didn't accept the login (HTTP 401: {detail}): issue again and log in"),
    ("http.unauthorized_plain", "Samsung didn't accept the login (HTTP 401): issue again and log in"),
    ("http.unreachable", "Can't reach {url}: {detail}"),
    (
        "http.tls",
        "Can't reach {url}: the TLS certificate of the connection can't be verified ({detail}). Likely an \
         antivirus or a proxy intercepts HTTPS: turn off its HTTPS scanning or use another network. Only as a last \
         resort tick \"Don't verify Samsung's TLS certificate\" (the login token is then sent without checking \
         the server)",
    ),
    ("http.timeout", "No answer from {url} within {seconds} s"),
    ("http.read", "The answer from {url} broke off: {detail}"),
    ("http.empty", "Empty answer from Samsung to {path}"),
    // Progress notes
    ("note.folder", "Folder: {folder}"),
    ("note.keep_author", "Keeping the author certificate {file} (valid until {date})"),
    (
        "note.new_author",
        "No author.p12 in {folder}: a NEW author certificate is created there. Jellyfin installed on the TVs with \
         another author certificate must then be reinstalled once (updater --reinstall on the NAS)",
    ),
    (
        "note.replace_author",
        "Replacing the author certificate {file} (the old one is kept as author.p12.old): the app on the TVs must \
         then be reinstalled once (updater --reinstall on the NAS)",
    ),
    (
        "note.tvs_unknown",
        "No distributor.crt or distributor.p12 in {folder}: the TVs of the existing certificate are unknown. Only \
         the TVs given now go into the new distributor certificate",
    ),
    (
        "note.p12_other_password",
        "distributor.p12 doesn't open with this password, the TVs are taken from distributor.crt",
    ),
    ("note.crt_unreadable", "distributor.crt can't be read, the TVs are taken from distributor.p12"),
    ("note.previous_left", "The previous {file} is left as {backup}"),
    ("note.old_duids", "TVs in the existing {source}: {duids}"),
    ("note.duids", "TVs in the distributor certificate: {duids}"),
    ("note.keys", "Creating the keys and certificate requests"),
    ("note.login", "Log in to your Samsung Account in the browser (waiting up to {minutes} min)."),
    ("note.logged_in", "Logged in as {who}"),
    ("note.request_author", "Requesting the author certificate"),
    ("note.request_distributor", "Requesting the distributor certificate"),
    ("note.checked", "Checked the certificates: issued by Samsung for these keys and TVs"),
    ("note.backup_author", "The old author.p12 is kept as author.p12.old"),
    ("note.written", "Written: {file}"),
    ("note.done", "Done: {folder}"),
];

/// A message for the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    code: &'static str,
    params: Vec<(&'static str, String)>,
}

impl Message {
    pub fn new(code: &'static str) -> Self {
        Self { code, params: Vec::new() }
    }

    pub fn with(mut self, name: &'static str, value: impl fmt::Display) -> Self {
        self.params.push((name, value.to_string()));
        self
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn params(&self) -> &[(&'static str, String)] {
        &self.params
    }

    pub fn param(&self, name: &str) -> Option<&str> {
        self.params.iter().find(|(key, _)| *key == name).map(|(_, value)| value.as_str())
    }

    /// The English text.
    pub fn text(&self) -> String {
        let Some(template) = english(self.code) else {
            let params: Vec<String> = self.params.iter().map(|(k, v)| format!("{k}={v}")).collect();
            return format!("{} {}", self.code, params.join(" ")).trim_end().to_string();
        };

        let mut out = String::with_capacity(template.len() + 32);
        let mut rest = template;
        while let Some(start) = rest.find('{') {
            out.push_str(&rest[..start]);
            let after = &rest[start + 1..];
            match after.find('}') {
                Some(end) if self.param(&after[..end]).is_some() => {
                    out.push_str(self.param(&after[..end]).unwrap_or_default());
                    rest = &after[end + 1..];
                }
                _ => {
                    out.push('{');
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        out
    }
}

pub(crate) fn english(code: &str) -> Option<&'static str> {
    ENGLISH.iter().find(|(key, _)| *key == code).map(|(_, text)| *text)
}

impl fmt::Display for Message {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.text())
    }
}

/// `{"code": "...", "params": {...}, "text": "..."}`
impl Serialize for Message {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        struct Params<'a>(&'a [(&'static str, String)]);

        impl Serialize for Params<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(Some(self.0.len()))?;
                for (key, value) in self.0 {
                    map.serialize_entry(key, value)?;
                }
                map.end()
            }
        }

        let mut map = serializer.serialize_map(Some(3))?;
        map.serialize_entry("code", self.code)?;
        map.serialize_entry("params", &Params(&self.params))?;
        map.serialize_entry("text", &self.text())?;
        map.end()
    }
}

/// An error with a message for the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(Message);

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(code: &'static str) -> Self {
        Self(Message::new(code))
    }

    pub fn with(self, name: &'static str, value: impl fmt::Display) -> Self {
        Self(self.0.with(name, value))
    }

    pub fn cancelled() -> Self {
        Self::new("cancelled")
    }

    pub fn internal(detail: impl fmt::Display) -> Self {
        Self::new("internal").with("detail", detail)
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.code() == "cancelled"
    }

    pub fn code(&self) -> &'static str {
        self.0.code()
    }

    pub fn message(&self) -> &Message {
        &self.0
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for Error {}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

/// The first `limit` characters of a text, trimmed (like Python's `text.strip()[:limit]`).
pub(crate) fn excerpt(text: &str, limit: usize) -> String {
    text.trim().chars().take(limit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_fills_parameters() {
        let message = Message::new("http.status").with("status", 500).with("path", "/x").with("detail", "no");
        assert_eq!(message.text(), "Samsung answered HTTP 500 to /x: no");
    }

    #[test]
    fn missing_parameters_stay_visible() {
        assert_eq!(Message::new("http.status").text(), "Samsung answered HTTP {status} to {path}: {detail}");
    }

    #[test]
    fn unknown_code_shows_code_and_params() {
        assert_eq!(Message::new("x.y").with("a", 1).text(), "x.y a=1");
    }

    #[test]
    fn serializes_code_params_and_text() {
        let json = serde_json::to_value(Message::new("note.logged_in").with("who", "me")).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"code": "note.logged_in", "params": {"who": "me"}, "text": "Logged in as me"})
        );
    }

    #[test]
    fn codes_are_unique() {
        for (index, (code, _)) in ENGLISH.iter().enumerate() {
            assert!(!ENGLISH[index + 1..].iter().any(|(other, _)| other == code), "{code}");
        }
    }

    #[test]
    fn every_code_is_translated_in_the_ui() {
        let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../src/lib/i18n.js")).unwrap();
        let (ru, en) = text.split_once("\n  en: {").expect("ru and en sections");
        for (code, _) in ENGLISH {
            let key = format!("'msg.{code}':");
            assert!(ru.contains(&key), "{code} is missing in the Russian UI strings");
            assert!(en.contains(&key), "{code} is missing in the English UI strings");
        }
    }

    #[test]
    fn excerpt_limits_characters() {
        assert_eq!(excerpt("  абв  ", 2), "аб");
    }
}
