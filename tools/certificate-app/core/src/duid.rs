//! DUIDs: the device ids a distributor certificate is bound to (port of `duid.py`).

use std::collections::BTreeMap;

use crate::message::{Error, Result};

pub const MAX_DUIDS: usize = 50;

fn allowed(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '#' | '.' | '-' | ':' | '=')
}

/// Normalize a DUID like Samsung's Certificate Manager (trimmed, upper case) or fail.
pub fn normalize(duid: &str) -> Result<String> {
    let value = duid.trim().trim_matches(|c| c == '"' || c == '\'').to_uppercase();

    if value.is_empty() || !value.chars().all(allowed) {
        return Err(Error::new("duid.invalid").with("value", duid));
    }

    Ok(value)
}

/// Merge DUID lists, keeping the order and dropping duplicates.
pub fn merge<'a, I, L>(lists: L) -> Result<Vec<String>>
where
    L: IntoIterator<Item = I>,
    I: IntoIterator<Item = &'a String>,
{
    let mut result: Vec<String> = Vec::new();

    for list in lists {
        for duid in list {
            let value = normalize(duid)?;
            if !result.contains(&value) {
                result.push(value);
            }
        }
    }

    if result.len() > MAX_DUIDS {
        return Err(Error::new("duid.too_many").with("count", result.len()).with("max", MAX_DUIDS));
    }

    Ok(result)
}

/// Python's `str.splitlines()`.
pub(crate) fn split_lines(text: &str) -> Vec<&str> {
    let mut lines = Vec::new();
    let mut start = 0;
    let mut chars = text.char_indices().peekable();

    while let Some((index, c)) = chars.next() {
        let breaks =
            matches!(c, '\n' | '\r' | '\x0b' | '\x0c' | '\x1c' | '\x1d' | '\x1e' | '\u{85}' | '\u{2028}' | '\u{2029}');
        if !breaks {
            continue;
        }
        lines.push(&text[start..index]);
        let mut end = index + c.len_utf8();
        if c == '\r'
            && let Some(&(next, '\n')) = chars.peek()
        {
            chars.next();
            end = next + 1;
        }
        start = end;
    }

    if start < text.len() {
        lines.push(&text[start..]);
    }

    lines
}

/// `duid: X` / `DUID = X` (the regex `^\s*duid\s*[:=]\s*(.+?)\s*$`, case-insensitive).
fn key_value(line: &str) -> Option<&str> {
    let line = line.trim_start();
    let head = line.get(..4)?;
    if !head.eq_ignore_ascii_case("duid") {
        return None;
    }
    let rest = line[4..].trim_start();
    let rest = rest.strip_prefix(':').or_else(|| rest.strip_prefix('='))?;
    let value = rest.trim();
    (!value.is_empty()).then_some(value)
}

/// Extract a DUID from the output of the TV's DUID command (as Samsung's tool does).
pub fn from_output(output: &str) -> Result<String> {
    let lines: Vec<&str> = split_lines(output).into_iter().map(str::trim).filter(|l| !l.is_empty()).collect();

    for line in &lines {
        if let Some(value) = key_value(line) {
            return normalize(value);
        }
    }

    match lines.first() {
        Some(line) => normalize(line),
        None => Err(Error::new("duid.not_printed")),
    }
}

/// Parse `key:value` lines of the sdb `capability` service (`^\s*([A-Za-z_]+)\s*[:=]\s*(.*?)\s*$`).
pub fn parse_capability(text: &str) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();

    for line in split_lines(text) {
        let line = line.trim_start();
        let key_len = line.find(|c: char| !(c.is_ascii_alphabetic() || c == '_')).unwrap_or(line.len());
        if key_len == 0 {
            continue;
        }
        let (key, rest) = line.split_at(key_len);
        let rest = rest.trim_start();
        let Some(value) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('=')) else {
            continue;
        };
        result.insert(key.to_lowercase(), value.trim().to_string());
    }

    result
}

/// The shell command that prints the DUID, chosen like Samsung's tool does.
pub fn command_for(capability: &BTreeMap<String, String>) -> &'static str {
    let secure = capability.get("secure_protocol").map(|v| v.to_ascii_lowercase());
    let secure = matches!(secure.as_deref(), Some("true" | "yes" | "1" | "enabled"));

    if !secure {
        return "/opt/etc/duid-gadget 2.0 2> /dev/null";
    }

    if capability.get("product_version").map(String::as_str) == Some("1.0") {
        return "0 getduidgadget";
    }

    "0 getduid"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn normalize_trims_unquotes_and_upper_cases() {
        assert_eq!(normalize("  abc-12#x.y:z= ").unwrap(), "ABC-12#X.Y:Z=");
        assert_eq!(normalize("\"ABC\"").unwrap(), "ABC");
        assert_eq!(normalize("'abc'").unwrap(), "ABC");
        for bad in ["", "   ", "AB CD", "AB/CD", "AB;rm", "\"\"", "АБВ"] {
            assert_eq!(normalize(bad).unwrap_err().code(), "duid.invalid", "{bad}");
        }
        assert_eq!(normalize("bad duid").unwrap_err().to_string(), "Invalid DUID: \"bad duid\"");
    }

    #[test]
    fn merge_keeps_order_and_drops_duplicates() {
        let merged = merge([strings(&["b", "A"]).iter(), strings(&["a", "C"]).iter(), [].iter()]).unwrap();
        assert_eq!(merged, ["B", "A", "C"]);
    }

    #[test]
    fn merge_limit() {
        let fifty: Vec<String> = (0..50).map(|i| format!("D{i}")).collect();
        assert_eq!(merge([fifty.iter()]).unwrap().len(), 50);
        let many: Vec<String> = (0..51).map(|i| format!("D{i}")).collect();
        let err = merge([many.iter()]).unwrap_err();
        assert_eq!(err.to_string(), "Too many DUIDs: 51 (at most 50)");
    }

    #[test]
    fn from_output_like_samsung() {
        assert_eq!(from_output("ABC123\n").unwrap(), "ABC123");
        assert_eq!(from_output("\r\n  abc123  \r\n").unwrap(), "ABC123");
        assert_eq!(from_output("model: X\nDUID: xyz789\n").unwrap(), "XYZ789");
        assert_eq!(from_output("model: X\r duid = q1\r").unwrap(), "Q1");
        assert_eq!(from_output("\n \n").unwrap_err().code(), "duid.not_printed");
        // "DUID:" without a value is not a key-value line: the first line is used, as in Python
        assert_eq!(from_output("DUID:\nX").unwrap(), "DUID:");
        assert_eq!(from_output("no duid here").unwrap_err().code(), "duid.invalid");
    }

    #[test]
    fn command_for_like_samsung() {
        let cap = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
        };
        assert_eq!(command_for(&cap(&[("secure_protocol", "enabled"), ("product_version", "2.0")])), "0 getduid");
        assert_eq!(command_for(&cap(&[("secure_protocol", "YES"), ("product_version", "1.0")])), "0 getduidgadget");
        assert_eq!(command_for(&cap(&[("secure_protocol", "disabled")])), "/opt/etc/duid-gadget 2.0 2> /dev/null");
        assert_eq!(command_for(&cap(&[])), "/opt/etc/duid-gadget 2.0 2> /dev/null");
    }

    #[test]
    fn parse_capability_lines() {
        let parsed = parse_capability("secure_protocol:enabled\nProduct_Version = 2.0\nbad line\n");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed["secure_protocol"], "enabled");
        assert_eq!(parsed["product_version"], "2.0");
    }

    #[test]
    fn split_lines_like_python() {
        assert_eq!(split_lines("a\r\nb\rc\nd"), ["a", "b", "c", "d"]);
        assert_eq!(split_lines("a\n\nb\n"), ["a", "", "b"]);
        assert!(split_lines("").is_empty());
    }
}
