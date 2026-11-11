//! The Inbox on a fixture library and temporary folders: what it shows, and
//! adding from it, copied into a library folder. Never a real library, the
//! NAS or `~/Music`.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use std::path::{Path, PathBuf};

use kfbox_core::inbox::{InboxSettings, DEFAULT_FOLDER};
use kfbox_core::session::Session;
use kfbox_core::testing;
use rbl_db::fixture::{self, Shape};

struct Bench {
    dir: tempfile::TempDir,
    session: Session,
}

impl Bench {
    fn inbox(&self) -> PathBuf {
        self.dir.path().join("inbox")
    }

    fn library(&self) -> PathBuf {
        self.dir.path().join("DJ")
    }
}

fn bench() -> Bench {
    let dir = tempfile::tempdir().unwrap();
    let lib = dir.path().join("lib");
    std::fs::create_dir_all(&lib).unwrap();
    let mut location = fixture::build(&lib, Shape { tracks: 6, ..Shape::default() }).unwrap();
    location.share_root = lib.join("share");
    let session = Session::open(&dir.path().join("app")).unwrap();
    session.open_db(location).unwrap();
    let b = Bench { dir, session };
    std::fs::create_dir_all(b.inbox().join("deeper/still")).unwrap();
    b.session
        .set_inbox_settings(&InboxSettings { folder: Some(b.inbox().display().to_string()), library: b.library().display().to_string() })
        .unwrap();
    b
}

fn fixture_song(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

fn put(from: &Path, to: &Path) -> PathBuf {
    std::fs::create_dir_all(to.parent().unwrap()).unwrap();
    std::fs::copy(from, to).unwrap();
    to.to_path_buf()
}

fn shown(b: &Bench) -> Vec<PathBuf> {
    b.session.inbox().unwrap().files.into_iter().map(|f| PathBuf::from(f.row.path)).collect()
}

#[test]
fn settings_default_to_the_nas_candidates_and_copying_into_music_dj() {
    let dir = tempfile::tempdir().unwrap();
    let session = Session::open(dir.path()).unwrap();
    let settings = session.inbox_settings();
    assert_eq!(settings.folder.as_deref(), Some(DEFAULT_FOLDER));
    assert!(settings.library.ends_with("Music/DJ"), "{}", settings.library);
    // Turned off, it stays off.
    let off = session.set_inbox_settings(&InboxSettings { folder: None, ..settings }).unwrap();
    assert_eq!(off.folder, None);
}

#[test]
fn the_inbox_shows_songs_the_library_lacks_from_every_folder_in_it() {
    let b = bench();
    // A song the library has, imported from elsewhere, and a byte-for-byte copy of it in the Inbox.
    let held = put(&fixture_song("click-lame.mp3"), &b.dir.path().join("music/click-lame.mp3"));
    b.session.import_files(std::slice::from_ref(&held)).unwrap();
    put(&held, &b.inbox().join("copy of a held song.mp3"));
    // The same artist, title and length in another encoding: hidden too.
    let bytes = std::fs::read(fixture_song("click-plain.mp3")).unwrap();
    let at = bytes.windows(11).position(|w| w == b"Click Plain").unwrap();
    let mut retagged = bytes.clone();
    retagged[at..at + 11].copy_from_slice(b"Click Lame ");
    std::fs::write(b.inbox().join("deeper/other encode.mp3"), retagged).unwrap();
    // New songs, one two folders down, and something that isn't audio.
    let new = put(&fixture_song("click-plain.mp3"), &b.inbox().join("click-plain.mp3"));
    let deep = b.inbox().join("deeper/still/tone.wav");
    testing::wav(&deep, 4).unwrap();
    std::fs::write(b.inbox().join("cover.jpg"), b"not audio").unwrap();

    let inbox = b.session.inbox().unwrap();
    assert!(inbox.available);
    let mut paths: Vec<PathBuf> = inbox.files.iter().map(|f| PathBuf::from(&f.row.path)).collect();
    paths.sort();
    let mut wanted = vec![new.clone(), deep.clone()];
    wanted.sort();
    assert_eq!(paths, wanted);
    assert_eq!(inbox.held, 2, "the copy and the likely duplicate are hidden");
    let plain = inbox.files.iter().find(|f| Path::new(&f.row.path) == new).unwrap();
    assert_eq!(plain.row.title, "Click Plain", "tags are read");
    assert!(plain.row.duration_secs > 0.0, "and the length, from the header");
    assert_eq!(plain.row.bpm, 0.0, "not analysed yet");
    assert!(plain.row.id.is_empty(), "nothing in the library");
    assert_eq!(plain.djq, None, "no release file");

    // Once analysed, a second look shows its BPM without decoding it again.
    b.session.analyse_inbox_file(&new).unwrap();
    let again = b.session.inbox().unwrap();
    let plain = again.files.iter().find(|f| Path::new(&f.row.path) == new).unwrap();
    assert!((plain.row.bpm - 120.0).abs() < 0.5, "{}", plain.row.bpm);
    assert!(b.session.analyse_inbox_file(&new).unwrap().cached);
}

#[test]
fn a_djq_release_file_names_its_songs_and_scores_them() {
    let b = bench();
    let song = put(&fixture_song("click-plain.mp3"), &b.inbox().join("Someone/Release/01 Someone - Click.mp3"));
    let release = serde_json::json!({
        "schema": "djq.release/1", "release": "Release", "label": "Label",
        "tracks": [{ "file": "01 Someone - Click.mp3", "title": "Click (Original Mix)", "artists": ["Someone"],
                     "length_ms": 30_000, "fit": "warmup", "score": { "total": 0.72, "features": { "energy": 0.4 } } }]
    });
    std::fs::write(b.inbox().join("Someone/Release/release.json"), release.to_string()).unwrap();
    let inbox = b.session.inbox().unwrap();
    let file = inbox.files.iter().find(|f| Path::new(&f.row.path) == song).unwrap();
    assert_eq!(
        (file.row.title.as_str(), file.row.artist.as_str(), file.row.album.as_str()),
        ("Click (Original Mix)", "Someone", "Release")
    );
    let djq = file.djq.as_ref().unwrap();
    assert_eq!((djq.fit.as_deref(), djq.score), (Some("warmup"), Some(0.72)));
}

#[test]
fn while_the_folder_is_away_the_last_listing_shows_marked_unavailable() {
    let b = bench();
    let tone = b.inbox().join("tone.wav");
    testing::wav(&tone, 4).unwrap();
    let other = b.inbox().join("other.wav");
    testing::wav(&other, 5).unwrap();
    assert_eq!(shown(&b).len(), 2);
    // Added while it's there, then the share goes away.
    b.session.add_from_inbox(std::slice::from_ref(&other)).unwrap();
    std::fs::rename(b.inbox(), b.dir.path().join("unmounted")).unwrap();
    let away = b.session.inbox().unwrap();
    assert!(!away.available);
    // The last listing, less the song the library now has by artist, title and length.
    assert_eq!(away.files.iter().map(|f| PathBuf::from(&f.row.path)).collect::<Vec<_>>(), [tone]);
}

#[test]
fn adding_copies_to_artist_dash_title_imports_the_copy_and_undo_keeps_it() {
    let b = bench();
    let song = put(&fixture_song("click-plain.mp3"), &b.inbox().join("Some Artist/Release/01 click-plain.mp3"));
    let tone = b.inbox().join("deeper/tone.wav");
    testing::wav(&tone, 4).unwrap();
    let first = b.session.analyse_inbox_file(&song).unwrap();
    assert!(!first.cached);
    let before = b.session.search("", 100).unwrap().len();
    let nas_before = (std::fs::read(&song).unwrap(), std::fs::metadata(&song).unwrap().modified().unwrap());

    let report = b.session.add_from_inbox(&[song.clone(), tone.clone()]).unwrap();
    assert_eq!(report.imported.len(), 2, "{report:?}");
    assert_eq!(report.problems, []);
    assert_eq!(b.session.search("", 100).unwrap().len(), before + 2);
    let history: Vec<String> = b.session.history(2).unwrap().into_iter().map(|e| e.summary).collect();
    assert_eq!(history[0], "Apply rules to 2 tracks");
    assert!(history[1].starts_with("Add 2 tracks from the Inbox, copied to "), "{}", history[1]);
    assert!(history[1].ends_with("(undoing keeps the files)"), "{}", history[1]);

    for row in &report.imported {
        assert!(Path::new(&row.path).exists());
        assert!(row.hot.contains('A'), "cued: {:?}", row.hot);
    }
    let click = report.imported.iter().find(|r| r.title == "Click Plain").unwrap();
    let artist = if click.artist.is_empty() { "Unknown Artist" } else { click.artist.as_str() };
    assert_eq!(Path::new(&click.path), b.library().join(artist).join(format!("{artist} - Click Plain.mp3")));
    assert_eq!(std::fs::read(&click.path).unwrap(), nas_before.0, "the audio and tags are copied untouched");
    let tone_row = report.imported.iter().find(|r| r.title.ends_with("tone")).unwrap();
    assert_eq!(Path::new(&tone_row.path), b.library().join("Unknown Artist/Unknown Artist - tone.wav"), "no tags");
    // The originals are left exactly as they were, and now hidden.
    assert_eq!((std::fs::read(&song).unwrap(), std::fs::metadata(&song).unwrap().modified().unwrap()), nas_before);
    assert!(tone.exists());
    assert_eq!(shown(&b), [] as [PathBuf; 0]);
    assert_eq!(b.session.inbox().unwrap().held, 2);

    // Going back to before the import takes the rows out and leaves the copies.
    let start = b.session.history(3).unwrap()[2].commit.clone();
    b.session.restore(&start).unwrap();
    assert_eq!(b.session.search("", 100).unwrap().len(), before);
    assert!(Path::new(&tone_row.path).exists());
    assert_eq!(shown(&b).len(), 2, "back in the Inbox");

    // Added again, the copy already in the library folder is left alone and a second one made.
    let again = b.session.add_from_inbox(std::slice::from_ref(&tone)).unwrap();
    assert_eq!(Path::new(&again.imported[0].path), b.library().join("Unknown Artist/Unknown Artist - tone (2).wav"));
    assert!(Path::new(&tone_row.path).exists());
}

#[test]
fn a_rejected_song_leaves_the_inbox_and_stays_out_under_any_name_until_restored() {
    let b = bench();
    let song = put(&fixture_song("click-plain.mp3"), &b.inbox().join("Someone/Release/01 click.mp3"));
    let tone = b.inbox().join("tone.wav");
    testing::wav(&tone, 4).unwrap();
    assert_eq!(shown(&b).len(), 2);
    let bytes = std::fs::read(&song).unwrap();
    let modified = std::fs::metadata(&song).unwrap().modified().unwrap();

    let rejected = b.session.reject_from_inbox(std::slice::from_ref(&song));
    assert_eq!(rejected.len(), 1);
    assert_eq!(rejected[0].title, "Click Plain", "named as the Inbox showed it");
    assert_eq!(shown(&b), std::slice::from_ref(&tone));
    assert_eq!(b.session.inbox().unwrap().rejected, 1);
    // The file is left exactly as it was.
    assert_eq!((std::fs::read(&song).unwrap(), std::fs::metadata(&song).unwrap().modified().unwrap()), (bytes, modified));
    // Rejecting it again changes nothing.
    assert_eq!(b.session.reject_from_inbox(std::slice::from_ref(&song)), []);

    // Moved or renamed on the NAS, it's still rejected by its bytes.
    let renamed = b.inbox().join("Someone/Other/02 renamed.mp3");
    std::fs::create_dir_all(renamed.parent().unwrap()).unwrap();
    std::fs::rename(&song, &renamed).unwrap();
    assert_eq!(shown(&b), std::slice::from_ref(&tone));

    // While the NAS is away, the last listing leaves it out too.
    b.session.reject_from_inbox(std::slice::from_ref(&tone));
    std::fs::rename(b.inbox(), b.dir.path().join("unmounted")).unwrap();
    let away = b.session.inbox().unwrap();
    assert!(!away.available);
    assert_eq!(away.files, []);
    std::fs::rename(b.dir.path().join("unmounted"), b.inbox()).unwrap();

    // Restored, by the path it was rejected at, it's back.
    let listed: Vec<String> = b.session.rejected_from_inbox().into_iter().map(|r| r.path).collect();
    assert_eq!(listed, [song.display().to_string(), tone.display().to_string()]);
    assert_eq!(b.session.restore_to_inbox(&listed), 2);
    let mut back = shown(&b);
    back.sort();
    let mut wanted = vec![renamed, tone];
    wanted.sort();
    assert_eq!(back, wanted);
    assert_eq!(b.session.rejected_from_inbox(), []);
}

#[test]
fn nothing_is_copied_while_rekordbox_is_open() {
    let b = bench();
    let tone = b.inbox().join("tone.wav");
    testing::wav(&tone, 6).unwrap();
    b.session.set_running_check(|| true);
    let error = b.session.add_from_inbox(std::slice::from_ref(&tone)).unwrap_err();
    assert!(error.to_string().contains("rekordbox"), "{error}");
    assert!(!b.library().exists(), "nothing was copied");
}
