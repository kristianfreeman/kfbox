//! Keeping Music's DJ library up to date with the library folder
//! (`~/Music/DJ`): the songs there it lacks are added, in place, whenever
//! Music is running with the DJ library open. Music opens one library at a
//! time; nothing is done while it has another open, and Music's settings are
//! never changed.
//!
//! A song counts as in the DJ library when one of its tracks is that file, or
//! the same bytes (a copy in Music's own media folder), or the same artist,
//! title and length to two seconds. The first time, the count is shown and
//! nothing is added until a person says so; a count that's most of the folder
//! means the matching has gone wrong, and nothing is added at all. If Music
//! copies a file into its own folder rather than adding it in place, adding
//! stops until a person has turned that off in Music and resumed.
//!
//! Music itself is reached through [`MusicBridge`]; the app's drives Music by
//! `AppleScript`, and tests use a stand-in.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::cache;
use crate::import::{audio_files, fingerprint, identity};
use crate::session::Session;

/// The DJ library's bundle, as Music's `library-url` preference ends.
pub const DJ_LIBRARY: &str = "DJ Library.musiclibrary";

/// More than this share of the folder missing from a library that has tracks
/// means the matching is wrong, not that the songs are.
const SUSPECT_SHARE: f64 = 0.5;

/// A track of Music's open library.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct MusicTrack {
    /// Its file, or None when Music has lost it.
    pub location: Option<String>,
    pub artist: String,
    pub name: String,
    pub duration_secs: f64,
}

/// What kfbox asks of Music.
pub trait MusicBridge {
    /// Music is running. Asking mustn't start it.
    fn running(&self) -> bool;
    /// The open library's location, as Music's `library-url` preference says.
    fn library_url(&self) -> Option<String>;
    /// The open library's file tracks.
    fn tracks(&self) -> Result<Vec<MusicTrack>, String>;
    /// Adds a file to the open library and says where the library now keeps it:
    /// the file's own path, or a copy's when Music copies files into its folder.
    fn add(&self, path: &Path) -> Result<Option<String>, String>;
}

/// What kfbox remembers between looks, in `kfbox.db`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
struct Kept {
    /// A person said to go ahead with the first backfill.
    approved: bool,
    /// Music copied a file into its own folder: paused until resumed.
    copying: bool,
    /// The folder's songs the DJ library lacked, the last time it could be asked.
    pending: Vec<String>,
    /// Songs added so far.
    added: usize,
}

const KEPT: &str = "music";

/// Where things stand, for Settings.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MusicState {
    /// Music isn't running, or has another library open: waiting.
    Waiting,
    /// The first look's count, shown before anything is added.
    Approve,
    /// Most of the folder looks missing: the matching is wrong, so nothing is added.
    Suspect,
    /// Music copied a file into its own folder: paused.
    Copying,
    /// Adding.
    Adding,
    /// The DJ library has every song in the folder.
    Current,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MusicStatus {
    pub state: MusicState,
    /// Songs the DJ library lacks, as last worked out.
    pub pending: usize,
    /// Songs added so far.
    pub added: usize,
    /// One line for Settings.
    pub note: String,
}

/// Whether a `library-url` is the DJ library's.
#[must_use]
pub fn is_dj_library(url: &str) -> bool {
    percent_decoded(url).trim_end_matches('/').ends_with(&format!("/{DJ_LIBRARY}"))
}

/// A `file://` URL's path, `%20` and the like decoded.
fn percent_decoded(url: &str) -> String {
    let bytes = url.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(byte) = u8::from_str_radix(&url[i + 1..i + 3], 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A track's location as a path: Music gives a POSIX path, or a `file://` URL.
fn location_path(location: &str) -> PathBuf {
    PathBuf::from(location.strip_prefix("file://").map_or_else(|| location.to_owned(), percent_decoded))
}

fn plural(n: usize) -> String {
    if n == 1 {
        "1 song".to_owned()
    } else {
        format!("{n} songs")
    }
}

impl Session {
    /// The folder's songs the open library lacks: not the same file, not the
    /// same bytes, not the same artist, title and length.
    fn missing_from(&self, folder: &Path, tracks: &[MusicTrack]) -> (Vec<PathBuf>, usize) {
        let files = audio_files(&[folder.to_path_buf()]);
        let locations: HashSet<PathBuf> = tracks.iter().filter_map(|t| t.location.as_deref()).map(location_path).collect();
        let identities: HashSet<(String, String, i64)> =
            tracks.iter().filter_map(|t| identity(&t.artist, &t.name, t.duration_secs)).collect();
        let wanted: HashSet<u64> = files.iter().filter_map(|f| std::fs::metadata(f).ok()).map(|m| m.len()).collect();
        let mut sizes: HashMap<u64, Vec<&Path>> = HashMap::new();
        for location in &locations {
            if let Ok(meta) = std::fs::metadata(location) {
                if wanted.contains(&meta.len()) {
                    sizes.entry(meta.len()).or_default().push(location);
                }
            }
        }
        let count = files.len();
        let missing = files
            .into_iter()
            .filter(|file| {
                if locations.contains(file) {
                    return false;
                }
                let size = std::fs::metadata(file).map(|m| m.len()).ok();
                if let Some(same) = size.and_then(|s| sizes.get(&s)) {
                    let print = fingerprint(file);
                    if print.is_some() && same.iter().any(|other| fingerprint(other) == print) {
                        return false;
                    }
                }
                let (tags, secs) = cache::tags(&self.cache, file);
                let secs = cache::peek(&self.cache, file).map_or(secs, |t| t.duration_secs);
                !identity(&tags.artist, &tags.title, secs).is_some_and(|id| identities.contains(&id))
            })
            .collect();
        (missing, count)
    }

    fn status(kept: &Kept, state: MusicState) -> MusicStatus {
        let pending = kept.pending.len();
        let note = match state {
            MusicState::Waiting if pending == 0 => "Open Music with the DJ Library to check it".to_owned(),
            MusicState::Waiting => format!("{} to add when Music has the DJ Library open", plural(pending)),
            MusicState::Approve => format!("Music's DJ Library is missing {} from your library folder", plural(pending)),
            MusicState::Suspect => format!(
                "{} look missing from Music's DJ Library, most of the folder: that's more likely a matching problem, so nothing was added",
                plural(pending)
            ),
            MusicState::Copying => "Music is copying files into its own folder: turn off Music › Settings › Files › Copy files to Music Media folder when adding to library, then resume".to_owned(),
            MusicState::Adding => format!("Adding {} to Music's DJ Library", plural(pending)),
            MusicState::Current => "Music's DJ Library has every song in your library folder".to_owned(),
        };
        MusicStatus { state, pending, added: kept.added, note }
    }

    /// Where things stand, without asking Music.
    #[must_use]
    pub fn music_status(&self) -> MusicStatus {
        let kept: Kept = cache::kept(&self.cache, KEPT).unwrap_or_default();
        let state = if kept.copying { MusicState::Copying } else { MusicState::Waiting };
        Self::status(&kept, state)
    }

    /// Says to go ahead with the first backfill.
    pub fn music_approve(&self) {
        let mut kept: Kept = cache::kept(&self.cache, KEPT).unwrap_or_default();
        kept.approved = true;
        cache::keep(&self.cache, KEPT, &kept);
    }

    /// Goes on adding after Music copied a file, once that's been turned off in Music.
    pub fn music_resume(&self) {
        let mut kept: Kept = cache::kept(&self.cache, KEPT).unwrap_or_default();
        kept.copying = false;
        cache::keep(&self.cache, KEPT, &kept);
    }

    /// One look at Music: when it's running with the DJ library open, works
    /// out what that library lacks from the library folder and adds up to
    /// `most` of them, if it may. Each add is checked: still the DJ library,
    /// and the track kept where the file is.
    pub fn music_sync(&self, music: &dyn MusicBridge, most: usize) -> MusicStatus {
        let mut kept: Kept = cache::kept(&self.cache, KEPT).unwrap_or_default();
        let dj_open = || music.running() && music.library_url().is_some_and(|url| is_dj_library(&url));
        if !dj_open() {
            return Self::status(&kept, if kept.copying { MusicState::Copying } else { MusicState::Waiting });
        }
        let Ok(tracks) = music.tracks() else {
            return Self::status(&kept, MusicState::Waiting);
        };
        let folder = PathBuf::from(self.inbox_settings().library);
        let (missing, count) = self.missing_from(&folder, &tracks);
        kept.pending = missing.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        let save = |kept: &Kept| cache::keep(&self.cache, KEPT, kept);
        #[allow(clippy::cast_precision_loss, reason = "song counts")]
        let suspect = !tracks.is_empty() && missing.len() as f64 > count as f64 * SUSPECT_SHARE;
        let state = if missing.is_empty() {
            MusicState::Current
        } else if kept.copying {
            MusicState::Copying
        } else if suspect {
            MusicState::Suspect
        } else if !kept.approved {
            MusicState::Approve
        } else {
            MusicState::Adding
        };
        if state != MusicState::Adding {
            save(&kept);
            return Self::status(&kept, state);
        }
        for file in missing.iter().take(most) {
            // Music may have switched library, or quit, since the last add.
            if !dj_open() {
                break;
            }
            match music.add(file) {
                Ok(Some(location)) if location_path(&location) == *file => {
                    kept.added += 1;
                    let shown = file.to_string_lossy();
                    kept.pending.retain(|p| *p != shown);
                }
                Ok(Some(_)) => {
                    // Added, but as a copy in Music's folder: stop until that's turned off.
                    kept.copying = true;
                    let shown = file.to_string_lossy();
                    kept.pending.retain(|p| *p != shown);
                    break;
                }
                // Music didn't say where it put it, or refused: try again next time.
                Ok(None) | Err(_) => break,
            }
        }
        save(&kept);
        let state = if kept.copying {
            MusicState::Copying
        } else if kept.pending.is_empty() {
            MusicState::Current
        } else {
            MusicState::Adding
        };
        Self::status(&kept, state)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn only_the_dj_library_counts() {
        assert!(is_dj_library("file:///Users/k/Music/Apple%20Music%20-%20DJ%20Library/DJ%20Library.musiclibrary/"));
        assert!(!is_dj_library("file:///Users/k/Music/Apple%20Music%20-%20Streaming%20Library/Music%20Library.musiclibrary/"));
        assert!(!is_dj_library("file:///Users/k/Music/Not%20DJ%20Library.musiclibrary/"));
    }

    #[test]
    fn locations_come_as_paths_or_urls() {
        assert_eq!(location_path("/Users/k/Music/DJ/A/A - B.mp3"), PathBuf::from("/Users/k/Music/DJ/A/A - B.mp3"));
        assert_eq!(location_path("file:///Users/k/Music/DJ/A/A%20-%20B.mp3"), PathBuf::from("/Users/k/Music/DJ/A/A - B.mp3"));
    }
}
