//! "Download file": the download to the place the user picked, against a
//! local fake host, and the wiring the page relies on.

use super::*;
use crate::cache::tests::{host, Reply, TempDir};
use std::sync::atomic::Ordering;

const ROOMY: fn(&Path) -> Option<u64> = |_| Some(10 * MIN_FREE_BYTES);
const TICK: Duration = Duration::from_millis(1);

fn files(dir: &TempDir) -> Vec<String> {
    fs::read_dir(&dir.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()
}

#[tokio::test]
async fn the_song_lands_where_the_user_said() {
    let dir = TempDir::new("save-as");
    let h = host(Reply::ok(b"TAGGEDM4A".to_vec()));
    let dest = dir.0.join("My name for it.m4a");
    let name = save_to(&Client::new(), &h.base, &dest, TICK, ROOMY).await.expect("saved");
    assert_eq!(name, "My name for it.m4a");
    assert_eq!(fs::read(&dest).unwrap(), b"TAGGEDM4A");
    assert_eq!(files(&dir), ["My name for it.m4a"], "no .part left");
}

#[tokio::test]
async fn a_file_already_there_is_replaced() {
    let dir = TempDir::new("save-as-replace");
    let dest = dir.0.join("A - T.m4a");
    fs::write(&dest, b"an older and longer file").unwrap();
    let h = host(Reply::ok(b"NEW".to_vec()));
    save_to(&Client::new(), &h.base, &dest, TICK, ROOMY).await.expect("saved");
    assert_eq!(fs::read(&dest).unwrap(), b"NEW");
    assert_eq!(files(&dir).len(), 1);
}

#[tokio::test]
async fn a_failed_download_leaves_nothing_and_keeps_the_old_file() {
    let dir = TempDir::new("save-as-refused");
    let dest = dir.0.join("A - T.m4a");
    for (reply, want) in [
        (Reply { status: "401 Unauthorized", ..Reply::ok(b"{}".to_vec()) }, "401"),
        (Reply { status: "429 Too Many Requests", ..Reply::ok(b"{}".to_vec()) }, "429"),
        (Reply { headers: vec![("Content-Type", "text/html".into())], ..Reply::ok(b"<html>".to_vec()) }, "no song file"),
        (Reply { declared_len: Some(100), ..Reply::ok(b"short".to_vec()) }, ""),
    ] {
        let h = host(reply);
        let err = save_to(&Client::new(), &h.base, &dest, TICK, ROOMY).await.unwrap_err();
        assert!(err.contains(want), "{want}: {err}");
        assert!(files(&dir).is_empty(), "{want}: {:?}", files(&dir));
    }
    fs::write(&dest, b"OLD").unwrap();
    let h = host(Reply { declared_len: Some(100), ..Reply::ok(b"short".to_vec()) });
    assert!(save_to(&Client::new(), &h.base, &dest, TICK, ROOMY).await.is_err());
    assert_eq!(fs::read(&dest).unwrap(), b"OLD");
    assert_eq!(files(&dir).len(), 1);
}

#[tokio::test]
async fn only_web_urls_are_fetched_and_a_full_disk_is_refused_first() {
    let dir = TempDir::new("save-as-url");
    let dest = dir.0.join("x.m4a");
    for url in ["file:///etc/passwd", "ftp://host/x", "/api/tracks/x/file"] {
        assert!(save_to(&Client::new(), url, &dest, TICK, ROOMY).await.unwrap_err().contains("http(s)"));
    }
    let h = host(Reply::ok(b"M4A".to_vec()));
    let err = save_to(&Client::new(), &h.base, &dest, TICK, |_| Some(1024)).await.unwrap_err();
    assert!(err.contains("space"), "{err}");
    assert_eq!(h.requests.load(Ordering::SeqCst), 0);
    assert!(files(&dir).is_empty());
}

#[test]
fn the_reply_is_what_the_page_reads() {
    // apps/web/lib/saveFile/tauri.ts saveAs.
    let v = serde_json::to_value(SaveAsReply { cancelled: true, name: None }).unwrap();
    assert_eq!(v, serde_json::json!({ "cancelled": true, "name": null }));
}

#[test]
fn the_commands_are_registered_and_allowed_and_the_dialog_is_not() {
    let lib = include_str!("../lib.rs");
    let acl = include_str!("../../permissions/app-commands.toml");
    for cmd in ["save_as", "can_save_as"] {
        assert!(lib.contains(&format!("save_as::{cmd},")), "{cmd} not in generate_handler");
        assert!(acl.contains(&format!("\"{cmd}\"")), "{cmd} not allowed for the remote page");
    }
    assert!(lib.contains(".plugin(save_as::dialog_plugin())"));
    let capability = include_str!("../../capabilities/default.json");
    assert!(!capability.contains("dialog:") && !capability.contains("fs:"), "only Rust uses the dialog");
}

// Not on Windows: linking the dialog plugin into a test binary there needs
// the common-controls manifest it lacks (see Cargo.toml, tauri `test`).
#[cfg(not(windows))]
#[test]
fn the_dialog_plugin_leaves_the_pages_confirm_alone() {
    let plain: TauriPlugin<tauri::Wry> = tauri_plugin_dialog::init();
    assert!(plain.initialization_script_2().is_some(), "gone upstream: RustOnly can go too");
    let ours = dialog_plugin::<tauri::Wry>();
    assert!(ours.initialization_script_2().is_none());
    assert_eq!(ours.name(), "dialog");
    // And Rust still finds the dialog (`app.dialog()` panics without it).
    let app = tauri::test::mock_builder().plugin(dialog_plugin()).build(tauri::test::mock_context(tauri::test::noop_assets())).expect("app");
    let _ = tauri_plugin_dialog::DialogExt::dialog(app.handle());
}
