//! The Inbox on a fixture library and temporary folders: what it shows, and
//! adding from it, copied or moved into a library folder. Never a real
//! library, and never `~/Music`.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use std::path::{Path, PathBuf};

use kfbox_core::inbox::{AddMode, InboxSettings};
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

fn bench(mode: AddMode) -> Bench {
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
        .set_inbox_settings(&InboxSettings {
            folder: Some(b.inbox().display().to_string()),
            library: b.library().display().to_string(),
            mode,
        })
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
fn settings_default_to_copying_into_music_dj_with_no_folder() {
    let dir = tempfile::tempdir().unwrap();
    let session = Session::open(dir.path()).unwrap();
    let settings = session.inbox_settings();
    assert_eq!(settings.folder, None);
    assert_eq!(settings.mode, AddMode::Copy);
    assert!(settings.library.ends_with("Music/DJ"), "{}", settings.library);
    assert_eq!(session.inbox().unwrap().files, []);
}

#[test]
fn the_inbox_shows_songs_the_library_lacks_from_every_folder_in_it() {
    let b = bench(AddMode::Copy);
    // A song the library has, imported from elsewhere, and a byte-for-byte copy of it in the Inbox.
    let held = put(&fixture_song("click-lame.mp3"), &b.dir.path().join("music/click-lame.mp3"));
    b.session.import_files(std::slice::from_ref(&held)).unwrap();
    put(&held, &b.inbox().join("copy of a held song.mp3"));
    // The same artist, title and length in another encoding: shown, and marked.
    let bytes = std::fs::read(fixture_song("click-plain.mp3")).unwrap();
    let at = bytes.windows(11).position(|w| w == b"Click Plain").unwrap();
    let mut retagged = bytes.clone();
    retagged[at..at + 11].copy_from_slice(b"Click Lame ");
    let likely = b.inbox().join("deeper/other encode.mp3");
    std::fs::write(&likely, retagged).unwrap();
    // New songs, one two folders down, and something that isn't audio.
    let new = put(&fixture_song("click-plain.mp3"), &b.inbox().join("click-plain.mp3"));
    let deep = b.inbox().join("deeper/still/tone.wav");
    testing::wav(&deep, 4).unwrap();
    std::fs::write(b.inbox().join("cover.jpg"), b"not audio").unwrap();

    let inbox = b.session.inbox().unwrap();
    let mut paths: Vec<PathBuf> = inbox.files.iter().map(|f| PathBuf::from(&f.row.path)).collect();
    paths.sort();
    let mut wanted = vec![new.clone(), likely.clone(), deep.clone()];
    wanted.sort();
    assert_eq!(paths, wanted);
    assert_eq!(inbox.held, 1, "the copy is hidden");
    let marked: Vec<&str> = inbox.files.iter().filter_map(|f| f.likely.as_ref().map(|_| f.row.path.as_str())).collect();
    assert_eq!(marked, [likely.to_str().unwrap()]);
    let plain = inbox.files.iter().find(|f| Path::new(&f.row.path) == new).unwrap();
    assert_eq!(plain.row.title, "Click Plain", "tags are read");
    assert!(plain.row.duration_secs > 0.0, "and the length, from the header");
    assert_eq!(plain.row.bpm, 0.0, "not analysed yet");
    assert!(plain.row.id.is_empty(), "nothing in the library");

    // Once analysed, a second look shows its BPM without decoding it again.
    b.session.analyse_inbox_file(&new).unwrap();
    let again = b.session.inbox().unwrap();
    let plain = again.files.iter().find(|f| Path::new(&f.row.path) == new).unwrap();
    assert!((plain.row.bpm - 120.0).abs() < 0.5, "{}", plain.row.bpm);
    assert!(b.session.analyse_inbox_file(&new).unwrap().cached);
}

#[test]
fn adding_copies_into_the_library_folder_by_artist_imports_the_copy_and_undo_keeps_it() {
    let b = bench(AddMode::Copy);
    let song = put(&fixture_song("click-plain.mp3"), &b.inbox().join("click-plain.mp3"));
    let tone = b.inbox().join("deeper/tone.wav");
    testing::wav(&tone, 4).unwrap();
    // A file of that name is already where the copy would go: it isn't overwritten.
    let first = b.session.analyse_inbox_file(&song).unwrap();
    assert!(!first.cached);
    let before = b.session.search("", 100).unwrap().len();

    let report = b.session.add_from_inbox(&[song.clone(), tone.clone()]).unwrap();
    assert_eq!(report.imported.len(), 2, "{report:?}");
    assert_eq!(report.problems, []);
    assert_eq!(b.session.search("", 100).unwrap().len(), before + 2);
    let history: Vec<String> = b.session.history(2).unwrap().into_iter().map(|e| e.summary).collect();
    assert_eq!(history[0], "Apply rules to 2 tracks");
    assert!(history[1].starts_with("Add 2 tracks from the Inbox, copied to "), "{}", history[1]);
    assert!(history[1].ends_with("(undoing keeps the files)"), "{}", history[1]);

    for row in &report.imported {
        let path = Path::new(&row.path);
        assert!(path.starts_with(b.library()), "{} is in the library folder", row.path);
        assert!(path.exists());
        assert!(row.hot.contains('A'), "cued: {:?}", row.hot);
    }
    let tone_row = report.imported.iter().find(|r| r.path.ends_with("tone.wav")).unwrap();
    assert_eq!(Path::new(&tone_row.path), b.library().join("Unknown Artist/tone.wav"), "no artist tag");
    // The originals stay, and now the library has their bytes they're hidden.
    assert!(song.exists() && tone.exists());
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
    assert_eq!(Path::new(&again.imported[0].path), b.library().join("Unknown Artist/tone (2).wav"));
    assert!(Path::new(&tone_row.path).exists());
}

#[test]
fn moving_takes_the_file_out_of_the_inbox() {
    let b = bench(AddMode::Move);
    let tone = b.inbox().join("tone.wav");
    testing::wav(&tone, 5).unwrap();
    let report = b.session.add_from_inbox(std::slice::from_ref(&tone)).unwrap();
    assert_eq!(report.imported.len(), 1);
    assert!(!tone.exists());
    assert!(Path::new(&report.imported[0].path).exists());
    let history = b.session.history(2).unwrap();
    assert!(history[1].summary.starts_with("Add 1 track from the Inbox, moved to "), "{}", history[1].summary);
}

#[test]
fn nothing_is_copied_while_rekordbox_is_open() {
    let b = bench(AddMode::Copy);
    let tone = b.inbox().join("tone.wav");
    testing::wav(&tone, 6).unwrap();
    b.session.set_running_check(|| true);
    let error = b.session.add_from_inbox(std::slice::from_ref(&tone)).unwrap_err();
    assert!(error.to_string().contains("rekordbox"), "{error}");
    assert!(!b.library().exists(), "nothing was copied");
}
