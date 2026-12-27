//! "Download file" in the song menu: the song as a file wherever the user
//! says, like a download in a browser. The system "Save as" window picks the
//! place and the shell writes the file there; it is the user's from then on,
//! so nothing is recorded (that is "Save song file", saved.rs).
//!
//! The page never names a path: it comes from the window alone. The dialog
//! plugin is for Rust only, see `RustOnly`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Serialize;
use stream_download::http::reqwest::Client;
use tauri::plugin::{Plugin, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

use crate::saved::{check_url, ext_for, fetch_song, safe_stem, MIN_FREE_BYTES};

/// What the page needs to know: the file's name, or that the user closed the
/// window without choosing a place.
#[derive(Debug, PartialEq, Serialize)]
pub struct SaveAsReply {
    cancelled: bool,
    name: Option<String>,
}

/// The dialog plugin without its page side. Its script replaces the page's
/// `alert` and `confirm` with ones that ask the plugin, which the page may
/// not do, and that answer a promise: `if (!confirm(...))` would then always
/// go on. Its commands are not passed on either.
pub struct RustOnly<R: Runtime>(TauriPlugin<R>);

pub fn dialog_plugin<R: Runtime>() -> RustOnly<R> {
    RustOnly(tauri_plugin_dialog::init())
}

impl<R: Runtime> Plugin<R> for RustOnly<R> {
    fn name(&self) -> &'static str {
        self.0.name()
    }

    fn initialize(&mut self, app: &AppHandle<R>, config: serde_json::Value) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }
}

/// Downloads `url` to `dest`, replacing a file there (the window asked
/// about that already). It arrives in the temp folder first, so a download
/// that fails leaves the old file as it was and nothing new. Not beside
/// `dest`: macOS lets the app write only the file picked in the window, and
/// asks for access to the whole folder (Downloads, Desktop) for any other.
/// Answers the file's name.
async fn save_to(
    client: &Client,
    url: &str,
    dest: &Path,
    poll_unit: Duration,
    free: impl FnOnce(&Path) -> Option<u64>,
) -> Result<String, String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    check_url(url)?;
    let (Some(folder), Some(name)) = (dest.parent(), dest.file_name()) else {
        return Err("that is not a place for a file".into());
    };
    if free(folder).is_some_and(|f| f < MIN_FREE_BYTES) {
        return Err("not enough space on this computer".into());
    }
    let part = std::env::temp_dir().join(format!("ember-{}-{}.part", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    fetch_song(client, url, &part, poll_unit).await?;
    let new = !dest.exists();
    let copied = fs::copy(&part, dest);
    let _ = fs::remove_file(&part);
    if let Err(e) = copied {
        // Half a new file is no song; one that was there is never deleted.
        if new {
            let _ = fs::remove_file(dest);
        }
        return Err(format!("could not write the file: {e}"));
    }
    Ok(name.to_string_lossy().into_owned())
}

/// Asks where to save. None when the user cancelled. The window runs on the
/// main thread by itself; this only waits for its answer.
async fn pick_place(app: &AppHandle, window: &WebviewWindow, file_name: String, ext: &str) -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file().set_parent(window).set_file_name(file_name).add_filter("Music", &[ext]);
    if let Some(dir) = app.path().download_dir().ok().filter(|d| d.is_dir()) {
        dialog = dialog.set_directory(dir);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    match rx.await {
        Ok(Some(picked)) => picked.into_path().map(Some).map_err(|e| e.to_string()),
        Ok(None) => Ok(None),
        Err(_) => Err("the Save window did not open".into()),
    }
}

// --- Commands -----------------------------------------------------------------

/// Whether this build has `save_as`: the page asks once at start, and an
/// older build refuses the question ("not allowed by ACL"), which is what
/// hides the menu item there.
#[tauri::command]
pub fn can_save_as() -> bool {
    true
}

/// `mime` is the type the host said the file has: only its extension is used
/// (`ext_for`), for the suggested name.
#[tauri::command]
pub async fn save_as(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
    stem: String,
    mime: Option<String>,
    cookie: Option<String>,
) -> Result<SaveAsReply, String> {
    check_url(&url)?;
    // Only for the Ember server, as everywhere (audio.rs session_cookie_for).
    let cookie = crate::audio::session_cookie_for_app(&app, &url, cookie);
    let client = crate::audio::http_client(cookie.as_deref())?;
    let ext = ext_for(mime.as_deref());
    let Some(dest) = pick_place(&app, &window, format!("{}.{ext}", safe_stem(&stem)), ext).await? else {
        return Ok(SaveAsReply { cancelled: true, name: None });
    };
    let free = |p: &Path| crate::cache::disk_space(p).map(|(_, free)| free);
    let name = save_to(&client, &url, &dest, Duration::from_secs(1), free).await?;
    Ok(SaveAsReply { cancelled: false, name: Some(name) })
}

#[cfg(test)]
mod tests;
