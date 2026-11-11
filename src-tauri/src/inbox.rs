//! The Inbox's commands, its analysis at background priority, and its
//! watcher. The Inbox folder is usually on the NAS, an SMB share: file
//! events don't come from changes made on the NAS itself, so it's looked at
//! every minute, and as soon as it's mounted or unmounted. The page looks
//! again too when the window comes forward.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use kfbox_core::cache::{self, Cache};
use kfbox_core::import::ImportReport;
use kfbox_core::inbox::{signature, Inbox, InboxSettings, Rejected};
use kfbox_core::session::{Analysis, Session};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::blocking;

/// How often whether the folder is there at all is looked at: a `stat`.
const MOUNT_EVERY: Duration = Duration::from_secs(5);
/// How often its songs are listed again, by size and modified time.
const LIST_EVERY: Duration = Duration::from_secs(60);
/// The longest a song's analysis may take in the helper before it's done here instead.
const HELPER_LIMIT: Duration = Duration::from_secs(300);
/// macOS's tool for running a process at a lower priority: `-b` is the
/// background band, on the efficiency cores with throttled disk and network.
const TASKPOLICY: &str = "/usr/sbin/taskpolicy";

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

/// The helper's side: analyses a song into the cache. 0 when it's there.
#[must_use]
pub fn analyse_helper(db: &Path, song: &Path) -> i32 {
    let Ok(cache) = Cache::open_shared(db) else { return 2 };
    i32::from(cache::analyse_for_library(&std::sync::Mutex::new(cache), song).is_err())
}

/// Runs the helper on a song at background priority and waits for it, for
/// at most [`HELPER_LIMIT`]. Whether it finished well.
fn analyse_in_background(db: &Path, song: &Path) -> bool {
    let Ok(me) = std::env::current_exe() else { return false };
    let Ok(mut child) = Command::new(TASKPOLICY).arg("-b").arg(me).arg("--analyse-for-library").arg(db).arg(song).spawn() else {
        return false;
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if started.elapsed() < HELPER_LIMIT => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// One Inbox song analysed for the deck, and kept for when it's added. The
/// decoding and analysis run in a helper process at background priority, so
/// a folder of new songs never takes the cores playback and the page need;
/// this then reads the result from the cache. If the helper can't run, it's
/// done here.
#[tauri::command]
pub async fn analyse_inbox<R: Runtime>(path: String, app: AppHandle<R>) -> Result<Analysis, String> {
    let db = app.path().app_data_dir().map_err(|e| e.to_string())?.join("kfbox.db");
    blocking(app, move |s| {
        let song = PathBuf::from(&path);
        let _ = analyse_in_background(&db, &song);
        s.analyse_inbox_file(&song)
    })
    .await
}

/// Rejects Inbox songs: out of the Inbox for good, files untouched.
#[tauri::command]
pub async fn reject_from_inbox<R: Runtime>(paths: Vec<String>, app: AppHandle<R>) -> Result<Vec<Rejected>, String> {
    blocking(app, move |s| Ok(s.reject_from_inbox(&paths.iter().map(PathBuf::from).collect::<Vec<_>>()))).await
}

/// Puts rejected songs back in the Inbox, by the path they were rejected at.
#[tauri::command]
pub fn restore_to_inbox(paths: Vec<String>, session: State<'_, Session>) -> usize {
    session.restore_to_inbox(&paths)
}

/// The songs rejected from the Inbox.
#[tauri::command]
pub fn rejected_from_inbox(session: State<'_, Session>) -> Vec<Rejected> {
    session.rejected_from_inbox()
}

/// Copies Inbox songs into the library folder and imports them.
#[tauri::command]
pub async fn add_from_inbox<R: Runtime>(paths: Vec<String>, app: AppHandle<R>) -> Result<ImportReport, String> {
    let report = blocking(app.clone(), move |s| s.add_from_inbox(&paths.iter().map(PathBuf::from).collect::<Vec<_>>())).await?;
    crate::autocue::kick(&app);
    Ok(report)
}

/// Emits `inbox-changed` when the Inbox folder is mounted or unmounted, and
/// when its songs change, for as long as the app runs.
pub fn watch<R: Runtime>(app: AppHandle<R>) {
    let _ = std::thread::Builder::new().name("kfbox-inbox".into()).spawn(move || {
        // The folder, whether it was there, and its songs' signature when last listed.
        let mut last: Option<(String, bool, Option<u64>)> = None;
        let mut listed = Instant::now();
        loop {
            std::thread::sleep(MOUNT_EVERY);
            let Some(folder) = app.state::<Session>().inbox_settings().folder else {
                last = None;
                continue;
            };
            let there = Path::new(&folder).is_dir();
            let mounting = last.as_ref().is_some_and(|(was, before, _)| *was == folder && *before != there);
            let new_folder = last.as_ref().is_none_or(|(was, _, _)| *was != folder);
            if !(mounting || new_folder || listed.elapsed() >= LIST_EVERY) {
                continue;
            }
            listed = Instant::now();
            let sig = signature(Path::new(&folder));
            let changed = last.as_ref().is_some_and(|(was, _, before)| *was == folder && *before != sig);
            // A newly chosen folder is read by the page itself.
            if mounting || changed {
                let _ = app.emit("inbox-changed", ());
            }
            last = Some((folder, there, sig));
        }
    });
}
