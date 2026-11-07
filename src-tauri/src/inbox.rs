//! The Inbox's commands, and its watcher: a look at the folder every few
//! seconds that tells the page when songs came, went or changed there.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kfbox_core::import::ImportReport;
use kfbox_core::inbox::{signature, Inbox, InboxSettings};
use kfbox_core::session::{Analysis, Session};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::blocking;

/// How often the Inbox folder is looked at. Each look lists it and reads
/// each song's size and modified time; nothing is opened.
const EVERY: Duration = Duration::from_secs(4);

#[tauri::command]
pub fn inbox_settings(session: State<'_, Session>) -> InboxSettings {
    session.inbox_settings()
}

#[tauri::command]
pub fn set_inbox_settings(settings: InboxSettings, session: State<'_, Session>) -> Result<InboxSettings, String> {
    session.set_inbox_settings(&settings).map_err(|e| e.to_string())
}

/// The Inbox's songs the library doesn't have.
#[tauri::command]
pub async fn inbox<R: Runtime>(app: AppHandle<R>) -> Result<Inbox, String> {
    blocking(app, Session::inbox).await
}

/// One Inbox song analysed for the deck, and kept for when it's added.
#[tauri::command]
pub async fn analyse_inbox<R: Runtime>(path: String, app: AppHandle<R>) -> Result<Analysis, String> {
    blocking(app, move |s| s.analyse_inbox_file(Path::new(&path))).await
}

/// Copies (or moves) Inbox songs into the library folder and imports them.
#[tauri::command]
pub async fn add_from_inbox<R: Runtime>(paths: Vec<String>, app: AppHandle<R>) -> Result<ImportReport, String> {
    let report = blocking(app.clone(), move |s| s.add_from_inbox(&paths.iter().map(PathBuf::from).collect::<Vec<_>>())).await?;
    crate::autocue::kick(&app);
    Ok(report)
}

/// Emits `inbox-changed` whenever the Inbox folder's songs change, for as long as the app runs.
pub fn watch<R: Runtime>(app: AppHandle<R>) {
    let _ = std::thread::Builder::new().name("kfbox-inbox".into()).spawn(move || {
        let mut last: Option<(String, u64)> = None;
        loop {
            std::thread::sleep(EVERY);
            let Some(folder) = app.state::<Session>().inbox_settings().folder else {
                last = None;
                continue;
            };
            let now = (folder.clone(), signature(Path::new(&folder)));
            // A newly chosen folder is read by the page itself.
            if last.as_ref().is_some_and(|(was, sig)| *was == now.0 && *sig != now.1) {
                let _ = app.emit("inbox-changed", ());
            }
            last = Some(now);
        }
    });
}
