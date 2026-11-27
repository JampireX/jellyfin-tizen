//! A small log file in the app's log folder (`%LOCALAPPDATA%\io.github.jampirex.jellyfin-tizen-certificate\logs`).
//! Progress notes and errors only: never passwords or tokens.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const FILE: &str = "jellyfin-tizen-certificate.log";
const MAX_BYTES: u64 = 1_000_000;

static LOG: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn init(dir: &Path) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let path = dir.join(FILE);
    if std::fs::metadata(&path).map(|meta| meta.len() > MAX_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(&path, dir.join(format!("{FILE}.1")));
    }
    *LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(path);

    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        error(&format!("panic: {info}"));
        previous(info);
    }));
}

fn stamp() -> String {
    let now = SystemTime::now();
    let seconds = now.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let day = seconds % 86_400;
    format!("{} {:02}:{:02}:{:02}Z", certificate_core::keys::format_date(now), day / 3600, day % 3600 / 60, day % 60)
}

fn write(level: &str, message: &str) {
    let guard = LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(path) = guard.as_ref() else {
        return;
    };
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{} {level} {message}", stamp());
    }
}

pub fn info(message: &str) {
    write("INFO", message);
}

pub fn warn(message: &str) {
    write("WARN", message);
}

pub fn error(message: &str) {
    write("ERROR", message);
}
