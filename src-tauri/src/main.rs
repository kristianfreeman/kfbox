// No console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The app runs itself as a helper for work it keeps in the background.
    if let Some(code) = kfbox_lib::helper(std::env::args().skip(1).collect()) {
        std::process::exit(code);
    }
    kfbox_lib::run();
}
