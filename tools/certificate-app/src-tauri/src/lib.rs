//! Jellyfin Tizen Certificate: a window around `certificate-core`. Commands answer the UI, the progress of
//! `issue` comes as events (`issue:stage`, `issue:note`, `issue:login-url`).

mod logging;
mod settings;

use std::ffi::OsString;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use certificate_core::{
    CancelToken, FolderInfo, IssueRequest, Message, Reporter, Service, Stage, Summary, duid, files, keys, login,
    password, sdb,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const SELF_TEST_ARG: &str = "--self-test";
/// Shown even if the UI never reports ready
const SHOW_FALLBACK: Duration = Duration::from_secs(3);
const LOGIN_URL_PREFIX: &str = "https://account.samsung.com/";

/// Handles the command line before the window starts: `--self-test <file>` checks the CAs, keys,
/// requests and keystores, writes `ok` (or the error) to the file and exits.
pub fn command_line(args: Vec<OsString>) -> Option<i32> {
    if args.first().map(|arg| arg == SELF_TEST_ARG) != Some(true) {
        return None;
    }
    let Some(out) = args.get(1) else {
        return Some(2);
    };
    let (text, code) = match certificate_core::selftest::run() {
        Ok(()) => ("ok\n".to_string(), 0),
        Err(err) => (format!("error: {err}\n"), 1),
    };
    if std::fs::write(Path::new(out), text).is_err() {
        return Some(3);
    }
    Some(code)
}

fn internal(err: impl std::fmt::Display) -> Message {
    Message::new("internal").with("detail", err)
}

fn show(window: &WebviewWindow) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// The running `issue`, to cancel it.
#[derive(Default)]
struct Job(Mutex<Option<CancelToken>>);

impl Job {
    fn slot(&self) -> std::sync::MutexGuard<'_, Option<CancelToken>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

struct EventReporter {
    app: AppHandle,
}

impl Reporter for EventReporter {
    fn note(&self, note: Message) {
        logging::info(&note.text());
        let _ = self.app.emit("issue:note", note);
    }

    fn stage(&self, stage: Stage) {
        let _ = self.app.emit("issue:stage", stage);
    }

    fn login_url(&self, url: &str) {
        let _ = self.app.emit("issue:login-url", url.to_string());
        if let Err(err) = self.app.opener().open_url(url, None::<&str>) {
            logging::warn(&format!("can't open the browser: {err}"));
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: &'static str,
    default_author_name: &'static str,
    max_author_name_bytes: usize,
    max_duids: usize,
    login_minutes: u64,
    nas_files: Vec<&'static str>,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        default_author_name: keys::DEFAULT_AUTHOR_NAME,
        max_author_name_bytes: keys::MAX_NAME_BYTES,
        max_duids: duid::MAX_DUIDS,
        login_minutes: login::TIMEOUT.as_secs() / 60,
        nas_files: files::NAS_FILES.to_vec(),
    }
}

/// The UI has rendered: show the window (it starts hidden to avoid a white flash).
#[tauri::command]
fn app_ready(window: WebviewWindow) {
    show(&window);
}

#[tauri::command]
async fn inspect_folder(path: String) -> Result<FolderInfo, Message> {
    tauri::async_runtime::spawn_blocking(move || certificate_core::inspect(Path::new(path.trim())))
        .await
        .map_err(internal)
}

#[tauri::command]
async fn read_duid(ip: String) -> Result<String, Message> {
    let result = tauri::async_runtime::spawn_blocking(move || sdb::read_duid(&ip, sdb::PORT, sdb::TIMEOUT))
        .await
        .map_err(internal)?;
    result.map_err(|err| err.message().clone())
}

#[tauri::command]
async fn pick_folder(app: AppHandle, title: String, current: Option<String>) -> Result<Option<String>, Message> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file().set_title(title);
        if let Some(dir) = current.map(|dir| dir.trim().to_string()).filter(|dir| Path::new(dir).is_dir()) {
            dialog = dialog.set_directory(dir);
        }
        if let Some(window) = app.get_webview_window("main") {
            dialog = dialog.set_parent(&window);
        }
        dialog.blocking_pick_folder().and_then(|path| path.into_path().ok()).map(|path| path.display().to_string())
    })
    .await
    .map_err(internal)
}

#[tauri::command]
fn open_folder(app: AppHandle, path: String) -> Result<(), Message> {
    let path = path.trim().to_string();
    if !Path::new(&path).is_dir() {
        return Err(Message::new("folder.not_dir").with("folder", &path));
    }
    app.opener()
        .open_path(path.clone(), None::<&str>)
        .map_err(|err| Message::new("open.failed").with("target", path).with("detail", err))
}

#[tauri::command]
fn open_login_url(app: AppHandle, url: String) -> Result<(), Message> {
    if !url.starts_with(LOGIN_URL_PREFIX) {
        return Err(internal("not a Samsung Account URL"));
    }
    app.opener()
        .open_url(url.clone(), None::<&str>)
        .map_err(|err| Message::new("open.failed").with("target", url).with("detail", err))
}

#[tauri::command]
fn password_rules(password: String) -> password::Rules {
    password::rules(&password)
}

#[tauri::command]
fn settings_get(app: AppHandle) -> settings::Settings {
    settings::load(&app)
}

#[tauri::command]
fn settings_set(app: AppHandle, settings: settings::Settings) -> Result<(), Message> {
    settings::save(&app, &settings).map_err(internal)
}

#[tauri::command]
async fn issue(app: AppHandle, job: State<'_, Job>, request: IssueRequest) -> Result<Summary, Message> {
    let cancel = CancelToken::new();
    {
        let mut slot = job.slot();
        if slot.is_some() {
            return Err(Message::new("busy"));
        }
        *slot = Some(cancel.clone());
    }

    logging::info("issue: started");
    let reporter = EventReporter { app: app.clone() };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let service = Service::samsung()?;
        certificate_core::issue(&request, &service, &reporter, &cancel)
    })
    .await;
    *job.slot() = None;

    match result {
        Ok(Ok(summary)) => {
            logging::info("issue: done");
            Ok(summary)
        }
        Ok(Err(err)) => {
            logging::warn(&format!("issue: {err}"));
            Err(err.message().clone())
        }
        Err(err) => {
            logging::error(&format!("issue: {err}"));
            Err(internal(err))
        }
    }
}

#[tauri::command]
fn cancel_issue(job: State<'_, Job>) {
    if let Some(cancel) = job.slot().as_ref() {
        cancel.cancel();
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .manage(Job::default())
        .setup(|app| {
            if let Ok(dir) = app.path().app_log_dir() {
                logging::init(&dir);
            }
            logging::info(&format!("started, version {}", env!("CARGO_PKG_VERSION")));
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(SHOW_FALLBACK);
                if let Some(window) = handle.get_webview_window("main")
                    && !window.is_visible().unwrap_or(true)
                {
                    show(&window);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            app_ready,
            inspect_folder,
            read_duid,
            pick_folder,
            open_folder,
            open_login_url,
            password_rules,
            settings_get,
            settings_set,
            issue,
            cancel_issue,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Jellyfin Tizen Certificate");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_test_writes_ok() {
        let out = std::env::temp_dir().join(format!("self-test-{}.txt", std::process::id()));
        let code = command_line(vec![SELF_TEST_ARG.into(), out.clone().into_os_string()]);
        assert_eq!(code, Some(0));
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "ok\n");
        let _ = std::fs::remove_file(out);
        assert_eq!(command_line(vec![]), None);
        assert_eq!(command_line(vec![SELF_TEST_ARG.into()]), Some(2));
    }
}
