//! Music's DJ library, kept up to date from the library folder: Music is
//! looked at every half minute, and while it's running with the DJ library
//! open, the songs that library lacks are added, in place, by `AppleScript`
//! (JavaScript for Automation, through `osascript`). Asking never starts
//! Music: whether it's running comes from `pgrep`, and which library it has
//! open from its `library-url` preference.

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use kfbox_core::music::{MusicBridge, MusicStatus, MusicTrack};
use kfbox_core::session::Session;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// How often Music is looked at.
const EVERY: Duration = Duration::from_secs(30);
/// The most songs added in one look, so a backfill goes a few at a time.
const MOST: usize = 25;
/// The longest any one question to Music may take.
const LIMIT: Duration = Duration::from_secs(60);

/// The open library's file tracks, as JSON.
const TRACKS: &str = r#"function run() {
  const tracks = Application("Music").libraryPlaylists[0].fileTracks;
  if (tracks.length === 0) return "[]";
  const locations = tracks.location();
  const artists = tracks.artist();
  const names = tracks.name();
  const durations = tracks.duration();
  return JSON.stringify(names.map((name, i) => ({
    location: locations[i] ? locations[i].toString() : null,
    artist: artists[i] || "",
    name: name || "",
    duration_secs: durations[i] || 0,
  })));
}"#;

/// Adds the file named, and says where the library keeps it.
const ADD: &str = r#"function run(argv) {
  const track = Application("Music").add(Path(argv[0]));
  if (!track) return "";
  const location = track.location();
  return location ? location.toString() : "";
}"#;

/// A command's output, if it finished well within [`LIMIT`].
fn output(command: &mut Command) -> Option<String> {
    let mut child = command.stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                let mut text = String::new();
                std::io::Read::read_to_string(&mut child.stdout.take()?, &mut text).ok()?;
                return Some(text.trim().to_owned());
            }
            Ok(None) if started.elapsed() < LIMIT => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            _ => return None,
        }
    }
}

/// Music itself.
struct AppleMusic;

impl MusicBridge for AppleMusic {
    fn running(&self) -> bool {
        Command::new("/usr/bin/pgrep").args(["-xq", "Music"]).status().is_ok_and(|s| s.success())
    }

    fn library_url(&self) -> Option<String> {
        output(Command::new("/usr/bin/defaults").args(["read", "com.apple.Music", "library-url"]))
    }

    fn tracks(&self) -> Result<Vec<MusicTrack>, String> {
        let text = output(Command::new("/usr/bin/osascript").args(["-l", "JavaScript", "-e", TRACKS])).ok_or("Music didn't answer")?;
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }

    fn add(&self, path: &Path) -> Result<Option<String>, String> {
        let text =
            output(Command::new("/usr/bin/osascript").args(["-l", "JavaScript", "-e", ADD]).arg(path)).ok_or("Music didn't add it")?;
        Ok(Some(text).filter(|t| !t.is_empty()))
    }
}

/// Looks at Music once and tells the page how things stand.
fn sync<R: Runtime>(app: &AppHandle<R>) -> MusicStatus {
    let status = app.state::<Session>().music_sync(&AppleMusic, MOST);
    let _ = app.emit("music-status", status.clone());
    status
}

/// Where things stand, without asking Music.
#[tauri::command]
pub fn music_status(session: State<'_, Session>) -> MusicStatus {
    session.music_status()
}

/// Goes ahead with the first backfill, and starts it.
#[tauri::command]
pub async fn music_approve<R: Runtime>(app: AppHandle<R>) -> Result<MusicStatus, String> {
    app.state::<Session>().music_approve();
    tauri::async_runtime::spawn_blocking(move || sync(&app)).await.map_err(|e| e.to_string())
}

/// Goes on adding once copying is turned off in Music.
#[tauri::command]
pub async fn music_resume<R: Runtime>(app: AppHandle<R>) -> Result<MusicStatus, String> {
    app.state::<Session>().music_resume();
    tauri::async_runtime::spawn_blocking(move || sync(&app)).await.map_err(|e| e.to_string())
}

/// Looks at Music every [`EVERY`] for as long as the app runs.
pub fn start<R: Runtime>(app: AppHandle<R>) {
    let _ = std::thread::Builder::new().name("kfbox-music".into()).spawn(move || loop {
        std::thread::sleep(EVERY);
        sync(&app);
    });
}
