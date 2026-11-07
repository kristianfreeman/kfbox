//! Keeping Music's DJ library up to date, against a stand-in for Music. The
//! real Music app is never asked anything here, and nothing outside temporary
//! folders is read.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use kfbox_core::inbox::InboxSettings;
use kfbox_core::music::{MusicBridge, MusicState, MusicTrack};
use kfbox_core::session::Session;
use kfbox_core::testing;

const DJ_URL: &str = "file:///Users/me/Music/Apple%20Music%20-%20DJ%20Library/DJ%20Library.musiclibrary/";
const STREAMING_URL: &str = "file:///Users/me/Music/Apple%20Music%20-%20Streaming%20Library/Music%20Library.musiclibrary/";

#[derive(Default)]
struct Music {
    running: bool,
    url: RefCell<String>,
    tracks: RefCell<Vec<MusicTrack>>,
    /// Where an added file is kept: None in place, or Music's own folder.
    copies_to: Option<PathBuf>,
    added: RefCell<Vec<PathBuf>>,
    /// Switches to this library after the first add.
    switch_to: Option<String>,
}

impl MusicBridge for Music {
    fn running(&self) -> bool {
        self.running
    }

    fn library_url(&self) -> Option<String> {
        Some(self.url.borrow().clone())
    }

    fn tracks(&self) -> Result<Vec<MusicTrack>, String> {
        Ok(self.tracks.borrow().clone())
    }

    fn add(&self, path: &Path) -> Result<Option<String>, String> {
        assert!(kfbox_core::music::is_dj_library(&self.url.borrow()), "never adds to another library");
        self.added.borrow_mut().push(path.to_path_buf());
        let location = self.copies_to.as_ref().map_or_else(|| path.to_path_buf(), |dir| dir.join(path.file_name().unwrap()));
        if location != path {
            // As Music does: a copy in its own folder.
            std::fs::copy(path, &location).unwrap();
        }
        self.tracks.borrow_mut().push(MusicTrack { location: Some(location.display().to_string()), ..MusicTrack::default() });
        if let Some(next) = &self.switch_to {
            self.url.borrow_mut().clone_from(next);
        }
        Ok(Some(location.display().to_string()))
    }
}

struct Bench {
    dir: tempfile::TempDir,
    session: Session,
    /// The library folder's songs the DJ library lacks.
    missing: Vec<PathBuf>,
    /// What the DJ library holds of the rest.
    tracks: Vec<MusicTrack>,
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

/// A library folder of five songs: one the DJ library has at that path, one
/// as a copy in its media folder, one by artist, title and length, and two
/// it lacks.
fn bench() -> Bench {
    let dir = tempfile::tempdir().unwrap();
    let session = Session::open(&dir.path().join("app")).unwrap();
    let dj = dir.path().join("DJ");
    session.set_inbox_settings(&InboxSettings { folder: None, library: dj.display().to_string() }).unwrap();
    let put = |name: &str, to: &str| {
        let to = dj.join(to);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::copy(fixture(name), &to).unwrap();
        to
    };
    let in_place = put("click-lame.mp3", "kfbox/kfbox - Click Lame.mp3");
    let by_tags = put("click-plain.mp3", "kfbox/kfbox - Click Plain.mp3");
    let wav = |name: &str, seed: u8| {
        let to = dj.join(name);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        testing::wav(&to, seed).unwrap();
        to
    };
    let copied = wav("Unknown Artist/Unknown Artist - one.wav", 1);
    let missing = vec![wav("Unknown Artist/Unknown Artist - two.wav", 2), wav("Unknown Artist/Unknown Artist - three.wav", 3)];
    let media = dir.path().join("Media/one.wav");
    std::fs::create_dir_all(media.parent().unwrap()).unwrap();
    std::fs::copy(&copied, &media).unwrap();
    let (tags, secs) = kfbox_core::track::read_file_tags(&by_tags);
    let tracks = vec![
        MusicTrack { location: Some(format!("file://{}", in_place.display().to_string().replace(' ', "%20"))), ..MusicTrack::default() },
        MusicTrack { location: Some(media.display().to_string()), ..MusicTrack::default() },
        MusicTrack { location: None, artist: tags.artist, name: tags.title, duration_secs: secs + 0.4 },
    ];
    Bench { dir, session, missing, tracks }
}

fn music(b: &Bench) -> Music {
    Music { running: true, url: RefCell::new(DJ_URL.to_owned()), tracks: RefCell::new(b.tracks.clone()), ..Music::default() }
}

#[test]
fn nothing_happens_while_music_is_closed_or_has_another_library_open() {
    let b = bench();
    let closed = Music { running: false, ..music(&b) };
    assert_eq!(b.session.music_sync(&closed, 10).state, MusicState::Waiting);
    let streaming = Music { url: RefCell::new(STREAMING_URL.to_owned()), ..music(&b) };
    b.session.music_approve();
    assert_eq!(b.session.music_sync(&streaming, 10).state, MusicState::Waiting);
    assert_eq!(*streaming.added.borrow(), [] as [PathBuf; 0]);
}

#[test]
fn the_first_look_counts_what_s_missing_and_adds_only_once_approved() {
    let b = bench();
    let music = music(&b);
    let first = b.session.music_sync(&music, 10);
    assert_eq!((first.state, first.pending), (MusicState::Approve, 2), "{}", first.note);
    assert!(first.note.contains("missing 2 songs"), "{}", first.note);
    assert_eq!(*music.added.borrow(), [] as [PathBuf; 0]);
    // Remembered while Music is closed.
    assert_eq!(b.session.music_status().pending, 2);

    b.session.music_approve();
    let one = b.session.music_sync(&music, 1);
    assert_eq!((one.state, one.pending, one.added), (MusicState::Adding, 1, 1));
    let done = b.session.music_sync(&music, 10);
    assert_eq!((done.state, done.pending, done.added), (MusicState::Current, 0, 2));
    let mut added = music.added.borrow().clone();
    added.sort();
    let mut wanted = b.missing.clone();
    wanted.sort();
    assert_eq!(added, wanted, "only the two it lacked, in place");
}

#[test]
fn most_of_the_folder_missing_is_a_matching_problem_and_nothing_is_added() {
    let b = bench();
    b.session.music_approve();
    let music = Music {
        tracks: RefCell::new(vec![MusicTrack { location: Some("/elsewhere/x.mp3".into()), ..MusicTrack::default() }]),
        ..music(&b)
    };
    let status = b.session.music_sync(&music, 10);
    assert_eq!((status.state, status.pending), (MusicState::Suspect, 5));
    assert_eq!(*music.added.borrow(), [] as [PathBuf; 0]);
}

#[test]
fn music_copying_a_file_into_its_folder_pauses_until_resumed() {
    let b = bench();
    b.session.music_approve();
    let copying = Music { copies_to: Some(b.dir.path().join("Media")), ..music(&b) };
    let status = b.session.music_sync(&copying, 10);
    assert_eq!(status.state, MusicState::Copying);
    assert!(status.note.contains("Copy files to Music Media folder"), "{}", status.note);
    assert_eq!(copying.added.borrow().len(), 1, "it stops after the first");
    assert_eq!(b.session.music_sync(&copying, 10).state, MusicState::Copying, "and stays stopped");
    assert_eq!(copying.added.borrow().len(), 1);
    assert_eq!(b.session.music_status().state, MusicState::Copying);

    // Turned off in Music, and resumed: the rest go in place.
    b.session.music_resume();
    let in_place = Music { tracks: RefCell::new(copying.tracks.borrow().clone()), ..music(&b) };
    let status = b.session.music_sync(&in_place, 10);
    assert_eq!((status.state, status.pending), (MusicState::Current, 0));
    assert_eq!(in_place.added.borrow().len(), 1);
}

#[test]
fn a_library_switched_mid_way_stops_the_adding() {
    let b = bench();
    b.session.music_approve();
    let switching = Music { switch_to: Some(STREAMING_URL.to_owned()), ..music(&b) };
    let status = b.session.music_sync(&switching, 10);
    assert_eq!(switching.added.borrow().len(), 1);
    assert_eq!(status.pending, 1);
}
