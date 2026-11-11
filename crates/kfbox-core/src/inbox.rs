//! The Inbox: a folder of candidate songs, by default the NAS's
//! `dj/incoming-candidates`, looked through for the ones the library doesn't
//! have yet, so they can be heard, cued and added a batch at a time.
//!
//! kfbox never writes to the Inbox folder. Adding copies the file, audio,
//! tags and art untouched, to `<library folder>/<Artist>/<Artist> - <Title>.<ext>`
//! and imports the copy: the library then points at a file kfbox placed, and
//! clearing out the NAS can't leave a track missing. Undoing the import takes
//! the rows out and leaves the copies where they are.
//!
//! The NAS is a network share that comes and goes: the last listing is kept
//! in `kfbox.db`, and while the folder can't be reached it's shown as it was,
//! marked unavailable, rather than as emptied.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::cache;
use crate::import::{audio_files, fingerprint, identity, ImportReport, Problem};
use crate::safe::SafeError;
use crate::session::{CommandError, CommandResult, Session, TrackRow};

/// Where the Inbox looks unless told otherwise: djq's candidates, on the NAS's `media` share.
pub const DEFAULT_FOLDER: &str = "/Volumes/media/dj/incoming-candidates";

/// Where a song with no artist goes in the library folder.
pub const UNKNOWN_ARTIST: &str = "Unknown Artist";

/// The schema a djq release file names itself with.
const DJQ_SCHEMA: &str = "djq.release/1";

/// The Inbox's settings, kept in `settings.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InboxSettings {
    /// The folder looked through, and the folders in it. None when turned off.
    pub folder: Option<String>,
    /// Where added songs are copied, each under its artist.
    pub library: String,
}

/// What djq said of a song, from its release's `djq.release/1` file.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Djq {
    /// djq's fit, as it gave it.
    pub fit: Option<String>,
    /// djq's score.
    pub score: Option<f64>,
    /// The score's features, as `name value`, for a tooltip.
    pub features: Vec<String>,
    pub release: String,
    pub label: String,
    pub isrc: String,
}

/// A song in the Inbox, with djq's word on it when its release has one.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InboxFile {
    pub row: TrackRow,
    pub djq: Option<Djq>,
}

/// What the Inbox holds.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Inbox {
    pub folder: Option<String>,
    /// The folder could be read. When it can't, such as with the NAS not
    /// mounted, `files` is the last listing that could.
    pub available: bool,
    /// The songs the library doesn't have.
    pub files: Vec<InboxFile>,
    /// Songs there the library already has, as the same bytes or as the same
    /// artist, title and length in another file, and so not shown.
    pub held: usize,
    /// Songs there that were rejected, and so aren't shown.
    pub rejected: usize,
}

/// A song rejected from the Inbox: kept out of it from then on, at that path
/// and, by its bytes, anywhere else in the folder. The file isn't touched.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rejected {
    pub path: String,
    pub title: String,
    pub artist: String,
    /// Its size, and a hash of its two ends, as for a copy; None when it
    /// couldn't be read (the NAS away), so only its path counts.
    pub size: Option<u64>,
    pub hash: Option<String>,
    /// When, in seconds since 1970.
    pub at: u64,
}

/// `~/Music/DJ`, where the library's own files are kept unless the settings say otherwise.
fn default_library() -> String {
    dirs::audio_dir().or_else(|| dirs::home_dir().map(|h| h.join("Music"))).unwrap_or_default().join("DJ").to_string_lossy().into_owned()
}

/// Text safe as a file or folder name on any disk a library goes to: no
/// path separators or characters Windows and FAT refuse, no leading dot,
/// no trailing dot or space.
fn file_name_safe(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { '-' } else { c })
        .collect();
    cleaned.trim().trim_start_matches('.').trim_end_matches(['.', ' ']).trim().to_owned()
}

/// Where an added song goes: `<library>/<Artist>/<Artist> - <Title>.<ext>`.
fn destination(library: &Path, artist: &str, title: &str, from: &Path) -> (PathBuf, String) {
    let artist = Some(file_name_safe(artist)).filter(|a| !a.is_empty()).unwrap_or_else(|| UNKNOWN_ARTIST.to_owned());
    let stem = from.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let title = Some(file_name_safe(title)).filter(|t| !t.is_empty()).unwrap_or_else(|| file_name_safe(&stem));
    let extension = from.extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_default();
    (library.join(&artist), format!("{artist} - {title}{extension}"))
}

/// `name` in `dir`, or `name (2)`, `name (3)` and so on: never a file that's there.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let path = Path::new(name);
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let extension = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..=u32::MAX).map(|n| dir.join(format!("{stem} ({n}){extension}"))).find(|candidate| !candidate.exists()).unwrap_or(first)
}

/// Copies a file untouched, keeping its modified time: the copy then has the
/// same key in `kfbox.db`, and its analysis isn't made again. The original
/// isn't touched.
fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    let modified = std::fs::metadata(from)?.modified()?;
    std::fs::copy(from, to)?;
    std::fs::File::options().write(true).open(to)?.set_modified(modified)?;
    Ok(())
}

/// The library folder as said in the history: under the home folder as `~/…`.
fn shown_folder(folder: &Path) -> String {
    match dirs::home_dir().and_then(|home| folder.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) => format!("~/{}", rest.display()),
        None => folder.display().to_string(),
    }
}

/// A value as text: a string as it is, anything else as JSON.
fn text_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64().map_or_else(|| n.to_string(), |f| format!("{}", (f * 100.0).round() / 100.0)),
        Value::Array(items) => items.iter().map(text_of).collect::<Vec<_>>().join(", "),
        other => other.to_string(),
    }
}

/// djq's score: a number, or an object holding one as `total`, `value`,
/// `score` or `overall`, and its features.
fn score_of(value: Option<&Value>) -> (Option<f64>, Vec<String>) {
    let Some(value) = value else { return (None, Vec::new()) };
    if let Some(n) = value.as_f64() {
        return (Some(n), Vec::new());
    }
    let number = ["total", "value", "score", "overall"].iter().find_map(|k| value.get(*k).and_then(Value::as_f64));
    let features = value
        .get("features")
        .and_then(Value::as_object)
        .map(|features| features.iter().map(|(name, v)| format!("{name} {}", text_of(v))).collect())
        .unwrap_or_default();
    (number, features)
}

/// A song's entry in a djq release file, and the metadata it gives.
struct DjqTrack {
    djq: Djq,
    title: String,
    artists: String,
    length_secs: f64,
}

/// The djq release files in a folder: each song's entry, by file name.
fn djq_releases(dir: &Path) -> HashMap<String, DjqTrack> {
    let mut found = HashMap::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return found };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("json")) {
            continue;
        }
        let Some(release) = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { continue };
        if release.get("schema").and_then(Value::as_str) != Some(DJQ_SCHEMA) {
            continue;
        }
        let field = |v: &Value, name: &str| v.get(name).map(text_of).unwrap_or_default();
        for track in release.get("tracks").and_then(Value::as_array).into_iter().flatten() {
            let Some(file) = track.get("file").and_then(Value::as_str) else { continue };
            let (score, features) = score_of(track.get("score"));
            let djq = Djq {
                fit: track.get("fit").filter(|v| !v.is_null()).map(text_of),
                score,
                features,
                release: field(&release, "release"),
                label: field(&release, "label"),
                isrc: field(track, "isrc"),
            };
            #[allow(clippy::cast_precision_loss, reason = "a song's length in ms")]
            let length_secs = track.get("length_ms").and_then(Value::as_u64).map_or(0.0, |ms| ms as f64 / 1000.0);
            // The file may be named with its folder; the name alone finds it.
            let name = Path::new(file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            found.insert(name, DjqTrack { djq, title: field(track, "title"), artists: field(track, "artists"), length_secs });
        }
    }
    found
}

/// A number for the Inbox folder's songs as they are, by path, size and
/// modified time: it changes when one is added, removed or rewritten. None
/// when the folder can't be read.
#[must_use]
pub fn signature(folder: &Path) -> Option<u64> {
    if !folder.is_dir() {
        return None;
    }
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    for file in audio_files(&[folder.to_path_buf()]) {
        file.hash(&mut hash);
        if let Ok(meta) = std::fs::metadata(&file) {
            meta.len().hash(&mut hash);
            meta.modified().ok().hash(&mut hash);
        }
    }
    Some(hash.finish())
}

/// When a file arrived where it is, as UTC `YYYY-MM-DDTHH:MM:SSZ`: its
/// creation time, or its modified time where the disk keeps none. Empty if
/// neither can be read.
fn arrived(path: &Path) -> String {
    let Ok(meta) = std::fs::metadata(path) else { return String::new() };
    meta.created().or_else(|_| meta.modified()).ok().map(utc).unwrap_or_default()
}

/// A time as UTC `YYYY-MM-DDTHH:MM:SSZ`.
fn utc(time: std::time::SystemTime) -> String {
    let secs = time.duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let days = i64::try_from(secs / 86_400).unwrap_or(0);
    let rest = secs % 86_400;
    // Howard Hinnant's days-to-civil, for the Gregorian calendar.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted + 2) / 5 + 1;
    let month = if shifted < 10 { shifted + 3 } else { shifted - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

fn listing_name(folder: &str) -> String {
    format!("inbox:{folder}")
}

/// Where the copies of added Inbox songs went, by the original's path.
const COPIES: &str = "inbox:copies";

/// The songs rejected from the Inbox, oldest first.
const REJECTED: &str = "inbox:rejected";

/// A file's size and the hash of its ends, as a [`Rejected`] keeps them.
fn print_of(path: &Path) -> Option<(u64, String)> {
    fingerprint(path).map(|(size, hash)| (size, crate::hex(&hash)))
}

impl Session {
    #[must_use]
    pub fn inbox_settings(&self) -> InboxSettings {
        let settings = self.settings();
        let inbox = settings.get("inbox");
        let text = |name: &str| inbox.and_then(|i| i.get(name)).and_then(Value::as_str).map(str::to_owned);
        InboxSettings {
            // Unset is the NAS's candidates; turned off is an empty string.
            folder: match inbox.and_then(|i| i.get("folder")) {
                None => Some(DEFAULT_FOLDER.to_owned()),
                Some(_) => text("folder").filter(|f| !f.is_empty()),
            },
            library: text("library").filter(|f| !f.is_empty()).unwrap_or_else(default_library),
        }
    }

    pub fn set_inbox_settings(&self, settings: &InboxSettings) -> CommandResult<InboxSettings> {
        let value = serde_json::json!({
            "folder": settings.folder.clone().unwrap_or_default(),
            "library": settings.library,
        });
        self.set_setting("inbox", value)?;
        Ok(self.inbox_settings())
    }

    /// The Inbox folder's songs, and the folders' in it, that the library
    /// doesn't have: not at that path, not the same bytes, and not the same
    /// artist, title and length in another file. Tags and keys come from
    /// `kfbox.db` where a file hasn't changed, so a second look reads almost
    /// nothing; BPM and key show for songs already analysed, and djq's
    /// release files give the title, artists, release and its fit and score.
    /// While the folder can't be read, the last listing that could, less what
    /// the library has gained since, marked unavailable.
    pub fn inbox(&self) -> CommandResult<Inbox> {
        let Some(folder) = self.inbox_settings().folder else { return Ok(Inbox::default()) };
        let rows = self.playlist_rows(None)?;
        let identities: HashMap<(String, String, i64), &TrackRow> =
            rows.iter().filter_map(|r| identity(&r.artist, &r.title, r.duration_secs).map(|id| (id, r))).collect();
        let likely = |row: &TrackRow| identity(&row.artist, &row.title, row.duration_secs).is_some_and(|id| identities.contains_key(&id));

        let rejected = self.rejected_from_inbox();
        let rejected_paths: HashSet<&str> = rejected.iter().map(|r| r.path.as_str()).collect();
        let rejected_prints: HashMap<u64, HashSet<&str>> = rejected.iter().fold(HashMap::new(), |mut sizes, r| {
            if let (Some(size), Some(hash)) = (r.size, r.hash.as_deref()) {
                sizes.entry(size).or_insert_with(HashSet::new).insert(hash);
            }
            sizes
        });

        if !Path::new(&folder).is_dir() {
            let mut inbox: Inbox = cache::kept(&self.cache, &listing_name(&folder)).unwrap_or_default();
            let before = inbox.files.len();
            inbox.files.retain(|f| !rejected_paths.contains(f.row.path.as_str()));
            inbox.rejected += before - inbox.files.len();
            let copies: HashMap<String, String> = cache::kept(&self.cache, COPIES).unwrap_or_default();
            let paths: HashSet<&str> = rows.iter().map(|r| r.path.as_str()).collect();
            // Its bytes can't be read: a song whose copy is in the library, or that's likely there, is held.
            let was_added = |row: &TrackRow| copies.get(&row.path).is_some_and(|copy| paths.contains(copy.as_str()));
            let before = inbox.files.len();
            inbox.files.retain(|f| !likely(&f.row) && !was_added(&f.row));
            inbox.held += before - inbox.files.len();
            return Ok(Inbox { folder: Some(folder), available: false, ..inbox });
        }

        let files = audio_files(&[PathBuf::from(&folder)]);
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

        let mut releases: HashMap<PathBuf, HashMap<String, DjqTrack>> = HashMap::new();
        let mut inbox = Inbox { folder: Some(folder.clone()), available: true, ..Inbox::default() };
        for file in files {
            if paths.contains(&file) {
                inbox.held += 1;
                continue;
            }
            // Rejected, here or as the same bytes under another name.
            let shown = file.to_string_lossy();
            let size = std::fs::metadata(&file).map(|m| m.len()).ok();
            let same_bytes = || {
                let candidates = size.and_then(|size| rejected_prints.get(&size))?;
                print_of(&file).map(|(_, hash)| candidates.contains(hash.as_str()))
            };
            if rejected_paths.contains(shown.as_ref()) || same_bytes() == Some(true) {
                inbox.rejected += 1;
                continue;
            }
            if let Some(same) = size.and_then(|size| sizes.get(&size)) {
                let print = fingerprint(&file);
                if print.is_some() && same.iter().any(|row| fingerprint(Path::new(&row.path)) == print) {
                    inbox.held += 1;
                    continue;
                }
            }
            let dir = file.parent().map(Path::to_path_buf).unwrap_or_default();
            let release = releases.entry(dir.clone()).or_insert_with(|| djq_releases(&dir));
            let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let said = release.get(&name);
            let (tags, secs) = cache::tags(&self.cache, &file);
            let analysed = cache::peek(&self.cache, &file);
            let pick = |own: String, theirs: Option<&String>| theirs.filter(|t| !t.is_empty()).cloned().unwrap_or(own);
            let row = TrackRow {
                id: String::new(),
                path: file.to_string_lossy().into_owned(),
                title: pick(tags.title, said.map(|s| &s.title)),
                artist: pick(tags.artist, said.map(|s| &s.artists)),
                album: pick(tags.album, said.map(|s| &s.djq.release)),
                genre: tags.genre,
                bpm: analysed.as_ref().map_or(0.0, |t| t.bpm),
                key: analysed.as_ref().and_then(|t| t.key.clone()).unwrap_or_default(),
                duration_secs: analysed
                    .as_ref()
                    .map(|t| t.duration_secs)
                    .or_else(|| said.map(|s| s.length_secs).filter(|s| *s > 0.0))
                    .unwrap_or(secs),
                added: arrived(&file),
                hot: String::new(),
                memory: 0,
                missing: false,
                rating: 0,
                my_tags: Vec::new(),
            };
            if likely(&row) {
                inbox.held += 1;
                continue;
            }
            inbox.files.push(InboxFile { row, djq: said.map(|s| s.djq.clone()) });
        }
        cache::keep(&self.cache, &listing_name(&folder), &inbox);
        Ok(inbox)
    }

    /// The songs rejected from the Inbox, oldest first.
    #[must_use]
    pub fn rejected_from_inbox(&self) -> Vec<Rejected> {
        cache::kept(&self.cache, REJECTED).unwrap_or_default()
    }

    /// Rejects Inbox songs: they leave the Inbox and stay out of it, under
    /// that name or another. The files are never touched. Returns the ones
    /// newly rejected.
    pub fn reject_from_inbox(&self, paths: &[PathBuf]) -> Vec<Rejected> {
        let mut rejected = self.rejected_from_inbox();
        // The names from the last look, which works with the NAS away too.
        let folder = self.inbox_settings().folder.unwrap_or_default();
        let listing: Inbox = cache::kept(&self.cache, &listing_name(&folder)).unwrap_or_default();
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let mut new = Vec::new();
        for path in paths {
            let shown = path.to_string_lossy().into_owned();
            if rejected.iter().any(|r| r.path == shown) {
                continue;
            }
            let row = listing.files.iter().find(|f| f.row.path == shown).map(|f| &f.row);
            let (title, artist) = row.map_or_else(
                || {
                    let (tags, _) = cache::tags(&self.cache, path);
                    (tags.title, tags.artist)
                },
                |row| (row.title.clone(), row.artist.clone()),
            );
            let print = print_of(path);
            new.push(Rejected { path: shown, title, artist, size: print.as_ref().map(|p| p.0), hash: print.map(|p| p.1), at });
        }
        rejected.extend(new.iter().cloned());
        cache::keep(&self.cache, REJECTED, &rejected);
        new
    }

    /// Takes songs off the rejected list, by the path they were rejected at:
    /// they're in the Inbox again. Returns how many were.
    pub fn restore_to_inbox(&self, paths: &[String]) -> usize {
        let mut rejected = self.rejected_from_inbox();
        let before = rejected.len();
        rejected.retain(|r| !paths.contains(&r.path));
        cache::keep(&self.cache, REJECTED, &rejected);
        before - rejected.len()
    }

    /// Analyses an Inbox song for the deck, keeping what rekordbox will want
    /// in `kfbox.db` too, so adding it doesn't decode it again.
    pub fn analyse_inbox_file(&self, path: &Path) -> CommandResult<crate::session::Analysis> {
        let (track, _, cached) = cache::analyse_for_library(&self.cache, path)?;
        self.keep(&track);
        Ok(crate::session::Analysis::of(&track, cached))
    }

    /// Adds Inbox songs to the library: each file is copied, untouched, to
    /// `<library folder>/<Artist>/<Artist> - <Title>.<ext>` by its tags, never
    /// over a file that's there, and the copies are imported, analysed and
    /// cued, as two changes in the history. The originals are left alone.
    /// Refused while rekordbox is open, before anything is copied.
    pub fn add_from_inbox(&self, paths: &[PathBuf]) -> CommandResult<ImportReport> {
        if self.rekordbox_running() {
            return Err(CommandError::Safe(SafeError::RekordboxRunning));
        }
        if paths.is_empty() {
            return Err(CommandError::Refused("there are no songs to add".to_owned()));
        }
        let library = PathBuf::from(self.inbox_settings().library);
        let mut placed = Vec::new();
        let mut problems = Vec::new();
        let mut copies: HashMap<String, String> = cache::kept(&self.cache, COPIES).unwrap_or_default();
        for path in paths {
            let (tags, _) = cache::tags(&self.cache, path);
            let (dir, name) = destination(&library, &tags.artist, &tags.title, path);
            let to = std::fs::create_dir_all(&dir).map(|()| free_path(&dir, &name));
            match to.and_then(|to| copy(path, &to).map(|()| to)) {
                Ok(to) => {
                    copies.insert(path.to_string_lossy().into_owned(), to.to_string_lossy().into_owned());
                    placed.push(to);
                }
                Err(e) => problems.push(Problem { path: path.display().to_string(), why: format!("not added: {e}") }),
            }
        }
        cache::keep(&self.cache, COPIES, &copies);
        if placed.is_empty() {
            return Ok(ImportReport { problems, ..ImportReport::default() });
        }
        let folder = shown_folder(&library);
        let mut report = self.import_titled(&placed, |count| {
            let tracks = if count == 1 { "1 track".to_owned() } else { format!("{count} tracks") };
            format!("Add {tracks} from the Inbox, copied to {folder} (undoing keeps the files)")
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
    fn names_are_artist_dash_title_in_the_artist_s_folder() {
        let lib = Path::new("/lib");
        let from = Path::new("/nas/Kameliia/Release/01 Kameliia - Bird in a Cage.MP3");
        assert_eq!(
            destination(lib, "Kameliia", "Bird in a Cage", from),
            (lib.join("Kameliia"), "Kameliia - Bird in a Cage.mp3".to_owned())
        );
        // Several artists stay as written, and the title keeps its mix.
        assert_eq!(
            destination(lib, "Ben Klock & Fadi Mohem", "Ultimately (Original Mix)", from).1,
            "Ben Klock & Fadi Mohem - Ultimately (Original Mix).mp3"
        );
        // Characters no disk takes become dashes; nothing tagged falls back.
        assert_eq!(destination(lib, "AC/DC", "What? Now: \"Yes\"", from).1, "AC-DC - What- Now- -Yes-.mp3");
        assert_eq!(
            destination(lib, " ", "", from),
            (lib.join(UNKNOWN_ARTIST), "Unknown Artist - 01 Kameliia - Bird in a Cage.mp3".to_owned())
        );
        assert_eq!(file_name_safe("..hidden. "), "hidden");
    }

    #[test]
    fn times_are_utc_dates() {
        let at = |secs: u64| utc(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs));
        assert_eq!(at(0), "1970-01-01T00:00:00Z");
        assert_eq!(at(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(at(1_794_404_096), "2026-11-11T13:34:56Z");
    }

    #[test]
    fn a_name_that_is_taken_gets_a_number() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(free_path(dir.path(), "A - T.mp3"), dir.path().join("A - T.mp3"));
        std::fs::write(dir.path().join("A - T.mp3"), b"a").unwrap();
        assert_eq!(free_path(dir.path(), "A - T.mp3"), dir.path().join("A - T (2).mp3"));
        std::fs::write(dir.path().join("A - T (2).mp3"), b"b").unwrap();
        assert_eq!(free_path(dir.path(), "A - T.mp3"), dir.path().join("A - T (3).mp3"));
    }

    #[test]
    fn a_copy_keeps_its_modified_time_and_leaves_the_original() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("a.wav");
        crate::testing::wav(&from, 1).unwrap();
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        std::fs::File::options().write(true).open(&from).unwrap().set_modified(old).unwrap();
        let to = dir.path().join("b.wav");
        copy(&from, &to).unwrap();
        assert!(from.exists());
        assert_eq!(std::fs::read(&from).unwrap(), std::fs::read(&to).unwrap());
        assert_eq!(std::fs::metadata(&to).unwrap().modified().unwrap(), old);
    }

    #[test]
    fn a_djq_release_file_gives_each_song_its_fit_score_and_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let release = serde_json::json!({
            "schema": "djq.release/1",
            "release": "Layer One Remixes",
            "label": "Figure",
            "upc": "123",
            "publish_date": "2026-10-01",
            "tracks": [
                { "file": "02 Ben Klock & Fadi Mohem - Ultimately.mp3", "title": "Ultimately (Amotik Remix)",
                  "artists": ["Ben Klock", "Fadi Mohem"], "remixers": ["Amotik"], "isrc": "DE1", "length_ms": 401_000,
                  "fit": "peak", "score": { "total": 0.8234, "features": { "energy": 0.9, "groove": "high" } } },
                { "file": "03 Other.mp3", "title": "Other", "artists": "Someone", "score": 0.5, "fit": 0.61 }
            ]
        });
        std::fs::write(dir.path().join("release.json"), release.to_string()).unwrap();
        std::fs::write(dir.path().join("other.json"), r#"{"schema": "something else", "tracks": [{"file": "x.mp3"}]}"#).unwrap();
        let found = djq_releases(dir.path());
        assert_eq!(found.len(), 2);
        let first = &found["02 Ben Klock & Fadi Mohem - Ultimately.mp3"];
        assert_eq!((first.title.as_str(), first.artists.as_str()), ("Ultimately (Amotik Remix)", "Ben Klock, Fadi Mohem"));
        assert_eq!(first.djq.fit.as_deref(), Some("peak"));
        assert_eq!(first.djq.score, Some(0.8234));
        assert_eq!(first.djq.features, ["energy 0.9", "groove high"]);
        assert_eq!((first.djq.release.as_str(), first.djq.label.as_str(), first.djq.isrc.as_str()), ("Layer One Remixes", "Figure", "DE1"));
        assert!((first.length_secs - 401.0).abs() < 1e-9);
        let second = &found["03 Other.mp3"];
        assert_eq!((second.djq.score, second.djq.fit.as_deref()), (Some(0.5), Some("0.61")));
    }
}
