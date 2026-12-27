//! Saved song files: names, the index, the download into Music/Ember
//! against a local fake host, and the wiring the page relies on.

use super::*;
use crate::cache::tests::{host, Reply, TempDir};
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::sync::atomic::Ordering;

/// A fake host that answers each request with the next of `replies`
/// (status line, headers, body), then 500s.
fn host_seq(replies: Vec<(&'static str, Vec<(&'static str, &'static str)>, Vec<u8>)>) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = std::sync::Arc::clone(&count);
    std::thread::spawn(move || {
        let mut replies = replies.into_iter();
        for conn in listener.incoming() {
            let Ok(mut stream) = conn else { continue };
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                    break;
                }
            }
            seen.fetch_add(1, Ordering::SeqCst);
            let (status, headers, body) = replies.next().unwrap_or(("500 Internal Server Error", vec![], b"no".to_vec()));
            let mut head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
            for (k, v) in headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body);
        }
    });
    (base, count)
}

fn building() -> (&'static str, Vec<(&'static str, &'static str)>, Vec<u8>) {
    ("202 Accepted", vec![("Content-Type", "application/json"), ("Retry-After", "2")], br#"{"status":"building"}"#.to_vec())
}

fn songs(dir: &TempDir) -> (SavedSongs, PathBuf, PathBuf) {
    let folder = dir.0.join("Music").join(FOLDER_NAME);
    let index = dir.0.join("data").join(INDEX_FILE);
    (SavedSongs::open(Ok(folder.clone()), Some(index.clone())), folder, index)
}

fn track(id: &str) -> serde_json::Value {
    serde_json::json!({ "id": id, "title": "One More Time", "artist": "Daft Punk", "album": "Discovery" })
}

const ROOMY: fn(&Path) -> Option<u64> = |_| Some(10 * MIN_FREE_BYTES);

#[test]
fn stems_are_safe_on_every_desktop() {
    assert_eq!(safe_stem("AC/DC - Back in Black"), "AC DC - Back in Black");
    assert_eq!(safe_stem("a:b*c?\"d<e>f|g\\h"), "a b c d e f g h");
    assert_eq!(safe_stem(" ..hidden. "), "hidden");
    assert_eq!(safe_stem("../.."), "Song");
    assert_eq!(safe_stem("CON"), "_CON");
    assert_eq!(safe_stem("com1"), "_com1");
    assert_eq!(safe_stem("Common"), "Common");
    // File systems count bytes (255 a name): cut to STEM_MAX_BYTES, never
    // splitting a character.
    assert_eq!(safe_stem(&"é".repeat(300)).len(), STEM_MAX_BYTES);
    let cjk = safe_stem(&"漢".repeat(120));
    assert!((STEM_MAX_BYTES - 2..=STEM_MAX_BYTES).contains(&cjk.len()), "{}", cjk.len());
    assert_eq!(safe_stem(&"🎵".repeat(140)).len(), STEM_MAX_BYTES);
    assert_eq!(safe_stem("tab\there\nnew"), "tab here new");
}

#[test]
fn extensions_follow_the_host() {
    assert_eq!(ext_for(Some("audio/mp4")), "m4a");
    assert_eq!(ext_for(Some("audio/mpeg; charset=binary")), "mp3");
    assert_eq!(ext_for(Some("audio/flac")), "flac");
    assert_eq!(ext_for(None), "m4a");
}

#[test]
fn a_taken_name_gets_a_number() {
    let dir = TempDir::new("saved-names");
    assert_eq!(free_name(&dir.0, "A - B", "m4a"), "A - B.m4a");
    fs::write(dir.0.join("A - B.m4a"), b"x").unwrap();
    assert_eq!(free_name(&dir.0, "A - B", "m4a"), "A - B (1).m4a");
    fs::write(dir.0.join("A - B (1).m4a"), b"x").unwrap();
    assert_eq!(free_name(&dir.0, "A - B", "m4a"), "A - B (2).m4a");
}

#[tokio::test]
async fn a_song_is_saved_into_music_ember_and_listed_after_a_restart() {
    let dir = TempDir::new("saved-save");
    let (saved, folder, index) = songs(&dir);
    let h = host(Reply::ok(b"TAGGEDM4A".to_vec()));
    let url = format!("{}/api/tracks/youtube%3Aabc/file?title=x", h.base);
    let e = saved
        .save(Client::new(), &url, "youtube:abc", "Daft Punk - One More Time", track("youtube:abc"), ROOMY)
        .await
        .expect("saved");
    assert_eq!(e.file_name, "Daft Punk - One More Time.m4a");
    assert_eq!(e.path, folder.join("Daft Punk - One More Time.m4a"));
    assert_eq!(fs::read(&e.path).unwrap(), b"TAGGEDM4A");
    assert_eq!((e.title.as_str(), e.artist.as_str(), e.bytes), ("One More Time", "Daft Punk", 9));
    assert_eq!(e.folder, folder.display().to_string());
    // No .part left behind, nothing else in the folder.
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
    assert_eq!(h.paths.lock().unwrap().as_slice(), ["/api/tracks/youtube%3Aabc/file?title=x"]);

    let again = SavedSongs::open(Ok(folder.clone()), Some(index));
    assert_eq!(again.list(), vec![e.clone()]);
    assert_eq!(again.path_for("youtube:abc"), Some(e.path.clone()));

    // Saving it again fetches nothing.
    let same = again.save(Client::new(), &url, "youtube:abc", "x", track("youtube:abc"), ROOMY).await.unwrap();
    assert_eq!(same, e);
    assert_eq!(h.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn the_serialized_entry_is_what_the_page_reads() {
    let dir = TempDir::new("saved-shape");
    let (saved, _, _) = songs(&dir);
    let h = host(Reply::ok(b"M4A".to_vec()));
    let e = saved.save(Client::new(), &h.base, "youtube:a", "A - T", track("youtube:a"), ROOMY).await.unwrap();
    let v = serde_json::to_value(&e).unwrap();
    // apps/web/lib/saveFile/tauri.ts toSavedSong.
    for key in ["trackId", "title", "artist", "fileName", "path", "folder", "bytes", "savedAtMs", "track"] {
        assert!(v.get(key).is_some(), "missing {key} in {v}");
    }
    assert_eq!(v["track"]["album"], "Discovery");
}

#[tokio::test]
async fn an_upload_keeps_its_own_format() {
    let dir = TempDir::new("saved-mp3");
    let (saved, _, _) = songs(&dir);
    let h = host(Reply { headers: vec![("Content-Type", "audio/mpeg".into())], ..Reply::ok(b"ID3".to_vec()) });
    let e = saved.save(Client::new(), &h.base, "upload:u1", "Me - Demo", track("upload:u1"), ROOMY).await.unwrap();
    assert_eq!(e.file_name, "Me - Demo.mp3");
}

#[tokio::test]
async fn refusals_are_said_and_leave_nothing_behind() {
    let dir = TempDir::new("saved-refused");
    let (saved, folder, _) = songs(&dir);
    for (status, want) in [("401 Unauthorized", "401"), ("429 Too Many Requests", "429"), ("502 Bad Gateway", "502")] {
        let h = host(Reply { status, ..Reply::ok(br#"{"error":"x"}"#.to_vec()) });
        let err = saved.save(Client::new(), &h.base, "youtube:a", "s", track("youtube:a"), ROOMY).await.unwrap_err();
        assert!(err.contains(want), "{status}: {err}");
    }
    let h = host(Reply { headers: vec![("Content-Type", "text/html".into())], ..Reply::ok(b"<html>".to_vec()) });
    assert!(saved.save(Client::new(), &h.base, "youtube:a", "s", track("youtube:a"), ROOMY).await.is_err());
    let h = host(Reply { declared_len: Some(100), ..Reply::ok(b"short".to_vec()) });
    assert!(saved.save(Client::new(), &h.base, "youtube:a", "s", track("youtube:a"), ROOMY).await.is_err());
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 0, "no file and no .part");
    assert!(saved.list().is_empty());
}

#[tokio::test]
async fn a_full_disk_is_refused_before_any_download() {
    let dir = TempDir::new("saved-full");
    let (saved, _, _) = songs(&dir);
    let h = host(Reply::ok(b"M4A".to_vec()));
    let err = saved.save(Client::new(), &h.base, "youtube:a", "s", track("youtube:a"), |_| Some(1024)).await.unwrap_err();
    assert!(err.contains("space"), "{err}");
    assert_eq!(h.requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn only_web_urls_are_fetched() {
    let dir = TempDir::new("saved-url");
    let (saved, _, _) = songs(&dir);
    assert!(saved.save(Client::new(), "file:///etc/passwd", "youtube:a", "s", track("youtube:a"), ROOMY).await.is_err());
}

#[tokio::test]
async fn a_slow_build_is_waited_for_and_202_is_never_kept() {
    let dir = TempDir::new("saved-202");
    let (saved, _, _) = songs(&dir);
    let saved = saved.with_poll_unit(Duration::from_millis(1));
    let (base, count) = host_seq(vec![
        building(),
        ("503 Service Unavailable", vec![("Content-Type", "application/json"), ("Retry-After", "1")], b"{}".to_vec()),
        ("200 OK", vec![("Content-Type", "audio/mp4")], b"TAGGED".to_vec()),
    ]);
    let e = saved.save(Client::new(), &base, "youtube:a", "A - T", track("youtube:a"), ROOMY).await.expect("saved");
    assert_eq!(fs::read(&e.path).unwrap(), b"TAGGED");
    assert_eq!(count.load(Ordering::SeqCst), 3);

    // A host that never finishes in time: an error, not a JSON "song".
    let (base, _) = host_seq((0..400).map(|_| building()).collect());
    let err = saved.save(Client::new(), &base, "youtube:b", "B", track("youtube:b"), ROOMY).await.unwrap_err();
    assert!(err.contains("still building"), "{err}");
    assert_eq!(saved.list().len(), 1);
}

#[tokio::test]
async fn a_file_whose_folder_is_away_is_kept() {
    let dir = TempDir::new("saved-away");
    let (saved, _, index) = songs(&dir);
    let h = host(Reply::ok(b"M4A".to_vec()));
    let e = saved.save(Client::new(), &h.base, "youtube:a", "A - T", track("youtube:a"), ROOMY).await.unwrap();
    // The record points at a drive that is not mounted right now.
    let away = SavedEntry { path: dir.0.join("Unmounted").join("Ember").join("A - T.m4a"), ..e.clone() };
    write_index(&index, &[away.clone()]).unwrap();
    fs::remove_file(&e.path).unwrap();
    let saved = SavedSongs::open(Ok(dir.0.join("Music").join(FOLDER_NAME)), Some(index.clone()));
    assert_eq!(saved.path_for("youtube:a"), None, "not playable now");
    assert_eq!(saved.list(), vec![away], "but still saved");
    assert_eq!(SavedSongs::open(Ok(dir.0.clone()), Some(index)).list().len(), 1);
}

#[tokio::test]
async fn a_known_file_found_in_music_ember_again_is_picked_up() {
    let dir = TempDir::new("saved-rescan");
    let (saved, folder, index) = songs(&dir);
    let h = host(Reply::ok(b"M4A".to_vec()));
    let e = saved.save(Client::new(), &h.base, "youtube:a", "A - T", track("youtube:a"), ROOMY).await.unwrap();
    // The Music folder moved (another account, a new disk): the old path is
    // gone, the file is in today's Music/Ember under its name.
    let old = SavedEntry { path: dir.0.join("OldHome").join("Music").join("Ember").join("A - T.m4a"), ..e.clone() };
    fs::create_dir_all(old.path.parent().unwrap()).unwrap();
    write_index(&index, &[old]).unwrap();
    let saved = SavedSongs::open(Ok(folder.clone()), Some(index));
    assert_eq!(saved.path_for("youtube:a"), Some(folder.join("A - T.m4a")));
    assert_eq!(saved.list()[0].path, folder.join("A - T.m4a"));
}

#[tokio::test]
async fn a_moved_file_is_forgotten_and_never_recreated() {
    let dir = TempDir::new("saved-moved");
    let (saved, _, index) = songs(&dir);
    let h = host(Reply::ok(b"M4A".to_vec()));
    let e = saved.save(Client::new(), &h.base, "youtube:a", "A - T", track("youtube:a"), ROOMY).await.unwrap();
    fs::rename(&e.path, dir.0.join("elsewhere.m4a")).unwrap();
    assert_eq!(saved.path_for("youtube:a"), None);
    assert!(saved.list().is_empty());
    assert!(SavedSongs::open(Ok(dir.0.clone()), Some(index)).list().is_empty());
    assert!(dir.0.join("elsewhere.m4a").is_file(), "the user's file is left alone");
}

#[tokio::test]
async fn remove_keeps_the_file_unless_asked() {
    let dir = TempDir::new("saved-remove");
    let (saved, _, _) = songs(&dir);
    let h = host(Reply::ok(b"M4A".to_vec()));
    let a = saved.save(Client::new(), &h.base, "youtube:a", "A", track("youtube:a"), ROOMY).await.unwrap();
    let b = saved.save(Client::new(), &h.base, "youtube:b", "B", track("youtube:b"), ROOMY).await.unwrap();
    saved.remove("youtube:a", false).unwrap();
    assert!(a.path.is_file());
    saved.remove("youtube:b", true).unwrap();
    assert!(!b.path.is_file());
    assert!(saved.list().is_empty());
    // Gone already: nothing to do, no error.
    saved.remove("youtube:b", true).unwrap();
}

#[test]
fn remove_never_deletes_outside_the_folder() {
    let dir = TempDir::new("saved-outside");
    let (_, folder, index) = songs(&dir);
    fs::create_dir_all(&folder).unwrap();
    let outside = dir.0.join("precious.m4a");
    fs::write(&outside, b"mine").unwrap();
    let entry = SavedEntry {
        track_id: "youtube:x".into(),
        title: String::new(),
        artist: String::new(),
        file_name: "precious.m4a".into(),
        path: outside.clone(),
        folder: String::new(),
        bytes: 4,
        saved_at_ms: 0,
        track: serde_json::Value::Null,
    };
    write_index(&index, &[entry]).unwrap();
    let saved = SavedSongs::open(Ok(folder), Some(index));
    saved.remove("youtube:x", true).unwrap();
    assert!(outside.is_file());
}

#[test]
fn no_music_folder_says_why() {
    let saved = SavedSongs::open(Err("no Music folder: test".into()), None);
    assert!(saved.folder().unwrap_err().contains("Music"));
    assert!(saved.list().is_empty());
}

#[test]
fn the_engine_decodes_a_tagged_m4a_with_a_cover() {
    // What the host's ffmpeg writes (apps/web/lib/saveFile/build.ts): AAC
    // with title/artist/album and the cover as an attached picture. The
    // picture must not stop the engine from playing the audio.
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("test-fixtures/tone-tagged-cover.m4a");
    let (decoder, total, _) = crate::audio::open_cached(&fixture).expect("decodes");
    let secs = total.expect("a length").as_secs_f64();
    assert!((1.5..2.5).contains(&secs), "{secs}");
    use rodio::Source;
    assert!(decoder.sample_rate() > 0);
}

#[test]
fn the_commands_are_registered_and_allowed() {
    let lib = include_str!("../lib.rs");
    let acl = include_str!("../../permissions/app-commands.toml");
    for cmd in ["saved_save", "saved_list", "saved_remove", "saved_show_folder"] {
        assert!(lib.contains(&format!("saved::{cmd}")), "{cmd} not in generate_handler");
        assert!(acl.contains(&format!("\"{cmd}\"")), "{cmd} not allowed for the remote page");
    }
    assert!(lib.contains("saved::SavedSongs::open"), "the state is managed");
}

#[test]
fn the_engine_plays_the_saved_file_first() {
    let audio = include_str!("../audio.rs");
    let saved_at = audio.find("saved_path_for(app, cache_key").expect("saved lookup in load_claimed");
    let cache_at = audio.find("cached_path_for(app, cache_key.as_deref())").expect("cache lookup");
    assert!(saved_at < cache_at, "the saved file is tried before the auto cache");
}

#[test]
fn the_offline_page_lists_and_plays_saved_songs() {
    let page = include_str!("../../offline/index.html");
    assert!(page.contains("Saved songs"));
    assert!(page.contains("invoke('saved_list')"));
    assert!(page.contains("cacheKey: song.trackId"));
    assert!(!page.contains('\u{2014}'), "no em dashes");
}
