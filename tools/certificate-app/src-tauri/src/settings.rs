//! Settings in `%APPDATA%\io.github.jampirex.jellyfin-tizen-certificate\settings.json`: the last folder,
//! the author name and the TLS option. Never the password (unknown fields are dropped).

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const FILE: &str = "settings.json";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub last_folder: String,
    pub author_name: String,
    pub insecure: bool,
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(FILE))
}

pub fn load(app: &AppHandle) -> Settings {
    path(app)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

pub fn save(app: &AppHandle, settings: &Settings) -> std::io::Result<()> {
    let path = path(app).ok_or_else(|| std::io::Error::other("no settings folder"))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let data = serde_json::to_vec_pretty(settings).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, &path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_is_never_kept() {
        let settings: Settings =
            serde_json::from_str(r#"{"lastFolder": "C:\\certs", "password": "Secret1!", "insecure": true}"#).unwrap();
        assert_eq!(settings, Settings { last_folder: "C:\\certs".into(), author_name: String::new(), insecure: true });
        assert!(!serde_json::to_string(&settings).unwrap().contains("Secret1!"));
    }
}
