//! The Inbox: a folder of new songs, such as downloads, looked through for
//! the ones the library doesn't have yet, so they can be heard, cued and
//! added a batch at a time.
//!
//! Nothing here writes to rekordbox's library until a track is added. Adding
//! copies the file (or moves it) into the library folder, under its artist,
//! and imports the copy: the library then points at a file kfbox placed, and
//! clearing out the Inbox can't leave a track missing. Undoing the import
//! takes the rows out and leaves the copies where they are.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::cache;
use crate::import::{audio_files, fingerprint, identity, ImportReport, Problem};
use crate::safe::SafeError;
use crate::session::{CommandError, CommandResult, Session, TrackRow};

/// Where a song with no artist tag goes in the library folder.
pub const UNKNOWN_ARTIST: &str = "Unknown Artist";

/// Whether adding a track copies its file into the library folder or moves it.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AddMode {
    #[default]
    Copy,
    Move,
}

/// The Inbox's settings, kept in `settings.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InboxSettings {
    /// The folder looked through, and the folders in it. None until one is chosen.
    pub folder: Option<String>,
    /// Where added tracks' files go, each under its artist.
    pub library: String,
    pub mode: AddMode,
}

/// A song in the Inbox, and the library's track it's likely the same as:
/// same artist, title and length, in a different file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InboxFile {
    pub row: TrackRow,
    pub likely: Option<TrackRow>,
}

/// What the Inbox holds.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Inbox {
    pub folder: Option<String>,
    /// The songs the library doesn't have.
    pub files: Vec<InboxFile>,
    /// How many songs there the library already has, at that path or as a copy, and so aren't shown.
    pub held: usize,
}

/// `~/Music/DJ`, where the library's own files are kept unless the settings say otherwise.
fn default_library() -> String {
    dirs::audio_dir().or_else(|| dirs::home_dir().map(|h| h.join("Music"))).unwrap_or_default().join("DJ").to_string_lossy().into_owned()
}

/// An artist as a folder name: no slashes or colons, no leading dot, and
/// [`UNKNOWN_ARTIST`] when there's nothing left.
fn folder_name(artist: &str) -> String {
    let cleaned: String = artist.chars().map(|c| if matches!(c, '/' | ':' | '\\') || c.is_control() { '-' } else { c }).collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim();
    if cleaned.is_empty() {
        UNKNOWN_ARTIST.to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// `name` in `dir`, or `name (2)`, `name (3)` and so on: never a file that's there.
fn free_path(dir: &Path, name: &std::ffi::OsStr) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let path = Path::new(name);
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let extension = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..=u32::MAX).map(|n| dir.join(format!("{stem} ({n}){extension}"))).find(|candidate| !candidate.exists()).unwrap_or(first)
}

/// Copies or moves a file, keeping its modified time: a copy then has the
/// same key in `kfbox.db`, and its analysis isn't made again.
fn place(from: &Path, to: &Path, mode: AddMode) -> std::io::Result<()> {
    if mode == AddMode::Move && std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    let modified = std::fs::metadata(from)?.modified()?;
    std::fs::copy(from, to)?;
    std::fs::File::options().write(true).open(to)?.set_modified(modified)?;
    if mode == AddMode::Move {
        // Another volume: copied, so the original goes.
        std::fs::remove_file(from)?;
    }
    Ok(())
}

/// The library folder as said in the history: under the home folder as `~/…`.
fn shown_folder(folder: &Path) -> String {
    match dirs::home_dir().and_then(|home| folder.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) => format!("~/{}", rest.display()),
        None => folder.display().to_string(),
    }
}

/// A number for the Inbox folder's songs as they are, by path, size and
/// modified time: it changes when one is added, removed or rewritten.
#[must_use]
pub fn signature(folder: &Path) -> u64 {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    for file in audio_files(&[folder.to_path_buf()]) {
        file.hash(&mut hash);
        if let Ok(meta) = std::fs::metadata(&file) {
            meta.len().hash(&mut hash);
            meta.modified().ok().hash(&mut hash);
        }
    }
    hash.finish()
}

impl Session {
    #[must_use]
    pub fn inbox_settings(&self) -> InboxSettings {
        let settings = self.settings();
        let inbox = settings.get("inbox");
        let text = |name: &str| inbox.and_then(|i| i.get(name)).and_then(serde_json::Value::as_str).map(str::to_owned);
        InboxSettings {
            folder: text("folder").filter(|f| !f.is_empty()),
            library: text("library").filter(|f| !f.is_empty()).unwrap_or_else(default_library),
            mode: if text("mode").as_deref() == Some("move") { AddMode::Move } else { AddMode::Copy },
        }
    }

    pub fn set_inbox_settings(&self, settings: &InboxSettings) -> CommandResult<InboxSettings> {
        let value = serde_json::to_value(settings).map_err(|e| CommandError::Refused(e.to_string()))?;
        self.set_setting("inbox", value)?;
        Ok(self.inbox_settings())
    }

    /// The Inbox folder's songs, and the folders' in it, that the library
    /// doesn't have: not at that path, and not as a byte-for-byte copy. A
    /// likely duplicate, by artist, title and length, is kept and marked.
    /// Tags and keys come from `kfbox.db` where a file hasn't changed, so a
    /// second look reads almost nothing; BPM and key show for songs already
    /// analysed.
    pub fn inbox(&self) -> CommandResult<Inbox> {
        let Some(folder) = self.inbox_settings().folder else { return Ok(Inbox::default()) };
        let files = audio_files(&[PathBuf::from(&folder)]);
        let rows = self.playlist_rows(None)?;
        let paths: HashSet<PathBuf> = rows.iter().filter(|r| !r.path.is_empty()).map(|r| PathBuf::from(&r.path)).collect();
        // A copy has the same size, so only same-sized tracks are compared.
        let sizes: HashMap<u64, Vec<&TrackRow>> = {
            let wanted: HashSet<u64> = files.iter().filter_map(|f| std::fs::metadata(f).ok()).map(|m| m.len()).collect();
            let mut sizes: HashMap<u64, Vec<&TrackRow>> = HashMap::new();
            for row in rows.iter().filter(|r| !r.path.is_empty() && !r.missing) {
                if let Ok(meta) = std::fs::metadata(&row.path) {
                    if wanted.contains(&meta.len()) {
                        sizes.entry(meta.len()).or_default().push(row);
                    }
                }
            }
            sizes
        };
        let identities: HashMap<(String, String, i64), &TrackRow> =
            rows.iter().filter_map(|r| identity(&r.artist, &r.title, r.duration_secs).map(|id| (id, r))).collect();

        let mut inbox = Inbox { folder: Some(folder), ..Inbox::default() };
        for file in files {
            if paths.contains(&file) {
                inbox.held += 1;
                continue;
            }
            let size = std::fs::metadata(&file).map(|m| m.len()).ok();
            if let Some(same) = size.and_then(|size| sizes.get(&size)) {
                let print = fingerprint(&file);
                if print.is_some() && same.iter().any(|row| fingerprint(Path::new(&row.path)) == print) {
                    inbox.held += 1;
                    continue;
                }
            }
            let (tags, secs) = cache::tags(&self.cache, &file);
            let analysed = cache::peek(&self.cache, &file);
            let duration_secs = analysed.as_ref().map_or(secs, |t| t.duration_secs);
            let likely = identity(&tags.artist, &tags.title, duration_secs).and_then(|id| identities.get(&id)).map(|r| (*r).clone());
            let row = TrackRow {
                id: String::new(),
                path: file.to_string_lossy().into_owned(),
                title: tags.title,
                artist: tags.artist,
                album: tags.album,
                genre: tags.genre,
                bpm: analysed.as_ref().map_or(0.0, |t| t.bpm),
                key: analysed.as_ref().and_then(|t| t.key.clone()).unwrap_or_default(),
                duration_secs,
                added: String::new(),
                hot: String::new(),
                memory: 0,
                missing: false,
                rating: 0,
                my_tags: Vec::new(),
            };
            inbox.files.push(InboxFile { row, likely });
        }
        Ok(inbox)
    }

    /// Analyses an Inbox song for the deck, keeping what rekordbox will want
    /// in `kfbox.db` too, so adding it doesn't decode it again.
    pub fn analyse_inbox_file(&self, path: &Path) -> CommandResult<crate::session::Analysis> {
        let (track, _, cached) = cache::analyse_for_library(&self.cache, path)?;
        self.keep(&track);
        Ok(crate::session::Analysis::of(&track, cached))
    }

    /// Adds Inbox songs to the library: each file is copied (or moved) to
    /// `<library folder>/<artist>/<its name>`, never over a file that's there,
    /// and the copies are imported, analysed and cued, as two changes in the
    /// history. Refused while rekordbox is open, before anything is copied.
    pub fn add_from_inbox(&self, paths: &[PathBuf]) -> CommandResult<ImportReport> {
        if self.rekordbox_running() {
            return Err(CommandError::Safe(SafeError::RekordboxRunning));
        }
        if paths.is_empty() {
            return Err(CommandError::Refused("there are no songs to add".to_owned()));
        }
        let settings = self.inbox_settings();
        let library = PathBuf::from(&settings.library);
        let mut placed = Vec::new();
        let mut problems = Vec::new();
        for path in paths {
            let Some(name) = path.file_name() else { continue };
            let (tags, _) = cache::tags(&self.cache, path);
            let dir = library.join(folder_name(&tags.artist));
            let to = std::fs::create_dir_all(&dir).map(|()| free_path(&dir, name));
            match to.and_then(|to| place(path, &to, settings.mode).map(|()| to)) {
                Ok(to) => placed.push(to),
                Err(e) => problems.push(Problem { path: path.display().to_string(), why: format!("not added: {e}") }),
            }
        }
        if placed.is_empty() {
            return Ok(ImportReport { problems, ..ImportReport::default() });
        }
        let verb = if settings.mode == AddMode::Move { "moved" } else { "copied" };
        let folder = shown_folder(&library);
        let mut report = self.import_titled(&placed, |count| {
            let tracks = if count == 1 { "1 track".to_owned() } else { format!("{count} tracks") };
            format!("Add {tracks} from the Inbox, {verb} to {folder} (undoing keeps the files)")
        })?;
        report.problems.extend(problems);
        Ok(report)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn an_artist_becomes_a_safe_folder_name() {
        assert_eq!(folder_name("Bicep"), "Bicep");
        assert_eq!(folder_name("AC/DC"), "AC-DC");
        assert_eq!(folder_name("  "), UNKNOWN_ARTIST);
        assert_eq!(folder_name("..hidden"), "hidden");
    }

    #[test]
    fn a_name_that_is_taken_gets_a_number() {
        let dir = tempfile::tempdir().unwrap();
        let name = std::ffi::OsStr::new("Track.mp3");
        assert_eq!(free_path(dir.path(), name), dir.path().join("Track.mp3"));
        std::fs::write(dir.path().join("Track.mp3"), b"a").unwrap();
        assert_eq!(free_path(dir.path(), name), dir.path().join("Track (2).mp3"));
        std::fs::write(dir.path().join("Track (2).mp3"), b"b").unwrap();
        assert_eq!(free_path(dir.path(), name), dir.path().join("Track (3).mp3"));
    }

    #[test]
    fn a_copy_keeps_its_modified_time_and_a_move_takes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("a.wav");
        crate::testing::wav(&from, 1).unwrap();
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        std::fs::File::options().write(true).open(&from).unwrap().set_modified(old).unwrap();
        let copy = dir.path().join("b.wav");
        place(&from, &copy, AddMode::Copy).unwrap();
        assert!(from.exists());
        assert_eq!(std::fs::metadata(&copy).unwrap().modified().unwrap(), old);
        let moved = dir.path().join("c.wav");
        place(&from, &moved, AddMode::Move).unwrap();
        assert!(!from.exists());
        assert!(moved.exists());
    }
}
