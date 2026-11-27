// No console window in release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `--self-test <file>` runs before the window (CI has no display)
    if let Some(code) = certificate_app::command_line(std::env::args_os().skip(1).collect()) {
        std::process::exit(code);
    }
    certificate_app::run();
}
