//! Saved song files ("Save song file" in the song menu).
//!
//! One plain audio file per song in the user's Music folder (`Music/Ember`),
//! named `Artist - Title.m4a` and tagged by the host (title, artist, album,
//! cover). The index (`saved-index.json`, in the app's data folder) maps the
//! Ember track id to that file, and the engine plays the file from then on,
//! with or without a connection (audio.rs `load_claimed`).
//!
//! These are the user's files, not a cache: nothing here evicts them, the
//! auto cache never counts them, and they go only when the user removes them
//! (Settings > Downloads > Saved songs). A file the user moved or deleted is
//! dropped from the list the next time it is read; one that will not open is
//! never deleted, the song just streams.

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use stream_download::http::reqwest::header::CONTENT_TYPE;
use stream_download::http::reqwest::Client;
use tauri::State;

/// The folder inside the Music folder.
pub const FOLDER_NAME: &str = "Ember";
const INDEX_FILE: &str = "saved-index.json";
const INDEX_VERSION: u32 = 1;
/// Room a save needs before it starts: a long song in full quality, with
/// some to spare.
pub const MIN_FREE_BYTES: u64 = 200 * 1024 * 1024;
/// The largest song file taken: far above any real song, a stop for a host
/// that never ends its body.
const MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// Longest file stem kept, in UTF-8 bytes (a file name may have 255; the
/// web's songFileStem cuts at the same length).
const STEM_MAX_BYTES: usize = 200;
/// How long, in all, a save waits for the host to build the file (it
/// answers 202 "building", or 503 busy, with Retry-After meanwhile).
const SAVE_WAIT_SECS: u64 = 10 * 60;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(90);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedEntry {
    pub track_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    pub file_name: String,
    /// Absolute path of the file.
    pub path: PathBuf,
    /// The folder it is in, for people (the Settings list shows it).
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub saved_at_ms: u64,
    /// The song as it was saved (the web's Track), to list and play it with
    /// no connection.
    #[serde(default)]
    pub track: serde_json::Value,
}

#[derive(Serialize, Deserialize)]
struct IndexFile {
    v: u32,
    entries: Vec<SavedEntry>,
}

pub struct SavedSongs {
    /// Music/Ember, or why there is none.
    folder: Result<PathBuf, String>,
    /// Where the index lives; None keeps it in memory only.
    index_path: Option<PathBuf>,
    entries: Mutex<Vec<SavedEntry>>,
    /// Track ids being saved right now: a second click waits for nothing.
    busy: Mutex<HashSet<String>>,
    /// One second of Retry-After (shorter in tests).
    poll_unit: Duration,
}

/// Where a saved song's file is now.
enum Located {
    /// Where it was saved.
    Here,
    /// Not there, but in Music/Ember under its name (the Music folder moved).
    Found(PathBuf),
    /// Its folder is there and the file is not: the user moved or deleted it.
    Gone,
    /// Its folder is not there (a drive not mounted, a sync not done): it
    /// may come back, so it stays saved, just not playable now.
    Away,
}

fn relock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// The file stem made safe for every desktop file system: no path
/// separators or characters Windows refuses, no control characters, no
/// leading dots, no reserved device names, at most STEM_MAX_BYTES bytes
/// (cut on a character boundary).
pub fn safe_stem(stem: &str) -> String {
    let cleaned: String = stem
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut end = collapsed.len().min(STEM_MAX_BYTES);
    while !collapsed.is_char_boundary(end) {
        end -= 1;
    }
    let cut = &collapsed[..end];
    let s = cut.trim_start_matches(|c: char| c == '.' || c.is_whitespace());
    let s = s.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    if s.is_empty() {
        return "Song".into();
    }
    let lower = s.to_ascii_lowercase();
    let reserved = matches!(lower.as_str(), "con" | "prn" | "aux" | "nul")
        || ((lower.starts_with("com") || lower.starts_with("lpt"))
            && lower.len() == 4
            && lower.as_bytes()[3].is_ascii_digit());
    if reserved {
        format!("_{s}")
    } else {
        s.to_string()
    }
}

/// The extension for what the host sent: an m4a, unless a member upload
/// kept its own format.
pub fn ext_for(content_type: Option<&str>) -> &'static str {
    let t = content_type.unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    match t.as_str() {
        "audio/mpeg" => "mp3",
        "audio/flac" => "flac",
        "audio/ogg" => "ogg",
        "audio/wav" => "wav",
        "audio/webm" => "webm",
        _ => "m4a",
    }
}

/// `stem.ext`, or `stem (1).ext` and on when the folder has that name.
pub fn free_name(folder: &Path, stem: &str, ext: &str) -> String {
    let first = format!("{stem}.{ext}");
    if !folder.join(&first).exists() {
        return first;
    }
    (1..1000)
        .map(|n| format!("{stem} ({n}).{ext}"))
        .find(|n| !folder.join(n).exists())
        .unwrap_or_else(|| format!("{stem} ({}).{ext}", crate::cache::now_ms()))
}

/// The host's refusal as a sentence the page maps to words (index.ts
/// saveError reads "401", "429" and "space").
fn refusal(status: u16) -> String {
    match status {
        401 | 403 => "401: sign in again to save songs".into(),
        429 => "429: too many saves".into(),
        410 => "this song is no longer available".into(),
        _ => format!("the host answered {status}"),
    }
}

/// Only web addresses are fetched.
pub(crate) fn check_url(url: &str) -> Result<(), String> {
    if url.starts_with("http://") || url.starts_with("https://") {
        Ok(())
    } else {
        Err("only http(s) song files can be saved".into())
    }
}

/// A song file that arrived whole.
pub(crate) struct Fetched {
    pub(crate) mime: Option<String>,
    pub(crate) bytes: u64,
}

/// Downloads the host's tagged file at `url` into `part`, waiting while the
/// host builds it (`poll_unit` is one second of its Retry-After). Leaves
/// nothing at `part` when it fails.
pub(crate) async fn fetch_song(client: &Client, url: &str, part: &Path, poll_unit: Duration) -> Result<Fetched, String> {
    // The host may take longer to build the file than a request waits:
    // it answers 202 (or 503 busy) with Retry-After, and this asks again.
    let mut waited = 0u64;
    let mut resp = loop {
        let resp = match tokio::time::timeout(CONNECT_TIMEOUT, client.get(url).send()).await {
            Err(_) => return Err(format!("the host sent nothing for {}s", CONNECT_TIMEOUT.as_secs())),
            Ok(Err(e)) => return Err(format!("request failed: {e}")),
            Ok(Ok(r)) => r,
        };
        let status = resp.status().as_u16();
        if status != 202 && status != 503 {
            break resp;
        }
        if waited >= SAVE_WAIT_SECS {
            return Err(if status == 202 { "the host was still building the file, try again later".into() } else { refusal(status) });
        }
        let after = resp
            .headers()
            .get(stream_download::http::reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(3)
            .clamp(1, 10);
        drop(resp);
        tokio::time::sleep(poll_unit * after as u32).await;
        waited += after;
    };
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        return Err(refusal(status));
    }
    let mime = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_owned);
    if mime.as_deref().is_some_and(|t| t.starts_with("text/") || t.starts_with("application/json")) {
        return Err("the host sent no song file".into());
    }
    if resp.content_length().is_some_and(|n| n > MAX_BYTES) {
        return Err("the song file is too large".into());
    }
    let declared = resp.content_length();

    let give_up = |message: String| {
        let _ = fs::remove_file(part);
        Err(message)
    };
    let mut file = fs::File::create(part)
        .map_err(|e| format!("could not write in {}: {e}", part.parent().unwrap_or(part).display()))?;
    let mut written: u64 = 0;
    loop {
        match tokio::time::timeout(IDLE_TIMEOUT, resp.chunk()).await {
            Err(_) => return give_up(format!("the song stopped arriving (nothing for {}s)", IDLE_TIMEOUT.as_secs())),
            Ok(Err(e)) => return give_up(format!("the download broke off: {e}")),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(bytes))) => {
                written += bytes.len() as u64;
                if written > MAX_BYTES {
                    return give_up("the song file is too large".into());
                }
                if let Err(e) = file.write_all(&bytes) {
                    let space = e.raw_os_error().is_some_and(|c| c == 28 || c == 112);
                    return give_up(if space { "not enough space on this computer".into() } else { format!("could not write the file: {e}") });
                }
            }
        }
    }
    if let Err(e) = file.flush().and_then(|_| file.sync_all()) {
        return give_up(format!("could not write the file: {e}"));
    }
    drop(file);
    if written == 0 {
        return give_up("the host sent an empty file".into());
    }
    if declared.is_some_and(|n| n != written) {
        return give_up(format!("the download ended early ({written} of {} bytes)", declared.unwrap_or(0)));
    }
    Ok(Fetched { mime, bytes: written })
}

impl SavedSongs {
    pub fn open(folder: Result<PathBuf, String>, index_path: Option<PathBuf>) -> Self {
        let entries = index_path.as_deref().map(read_index).unwrap_or_default();
        Self { folder, index_path, entries: Mutex::new(entries), busy: Mutex::new(HashSet::new()), poll_unit: Duration::from_secs(1) }
    }

    #[cfg(test)]
    pub(crate) fn with_poll_unit(mut self, unit: Duration) -> Self {
        self.poll_unit = unit;
        self
    }

    fn locate(&self, e: &SavedEntry) -> Located {
        if e.path.is_file() {
            return Located::Here;
        }
        if let Ok(folder) = self.folder() {
            let here = folder.join(&e.file_name);
            if here != e.path && here.is_file() {
                return Located::Found(here);
            }
        }
        match e.path.parent() {
            Some(dir) if dir.is_dir() => Located::Gone,
            _ => Located::Away,
        }
    }

    /// Brings the index up to date with the disk: found files get their new
    /// path, gone ones go. True when anything changed.
    fn refresh(&self, entries: &mut Vec<SavedEntry>) -> bool {
        let mut changed = false;
        entries.retain_mut(|e| match self.locate(e) {
            Located::Here | Located::Away => true,
            Located::Found(path) => {
                e.path = path;
                changed = true;
                true
            }
            Located::Gone => {
                changed = true;
                false
            }
        });
        changed
    }

    pub fn folder(&self) -> Result<&Path, String> {
        self.folder.as_deref().map_err(Clone::clone)
    }

    /// Every saved song. A file the user moved out or deleted is forgotten
    /// (its folder is there, it is not); one whose folder is away for now
    /// stays; one found in Music/Ember under its name gets its new path.
    pub fn list(&self) -> Vec<SavedEntry> {
        let mut entries = relock(&self.entries);
        if self.refresh(&mut entries) {
            self.write(&entries);
        }
        entries.clone()
    }

    /// The file to play for `track_id`, when it is saved and there now.
    pub fn path_for(&self, track_id: &str) -> Option<PathBuf> {
        let mut entries = relock(&self.entries);
        let i = entries.iter().position(|e| e.track_id == track_id)?;
        match self.locate(&entries[i]) {
            Located::Here => Some(entries[i].path.clone()),
            Located::Found(path) => {
                entries[i].path = path.clone();
                self.write(&entries);
                Some(path)
            }
            Located::Gone => {
                entries.remove(i);
                self.write(&entries);
                None
            }
            Located::Away => None,
        }
    }

    /// Stops keeping a song; `delete_file` also deletes its file, only when
    /// it is still in the folder Ember saved it to.
    pub fn remove(&self, track_id: &str, delete_file: bool) -> Result<(), String> {
        let mut entries = relock(&self.entries);
        let Some(i) = entries.iter().position(|e| e.track_id == track_id) else { return Ok(()) };
        let entry = entries.remove(i);
        self.write(&entries);
        drop(entries);
        if delete_file && self.owns(&entry.path) {
            match fs::remove_file(&entry.path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("could not delete the file: {e}")),
            }
        }
        Ok(())
    }

    /// Whether `path` is a file directly inside Music/Ember.
    fn owns(&self, path: &Path) -> bool {
        let Ok(folder) = self.folder() else { return false };
        let (Ok(folder), Some(parent)) = (folder.canonicalize(), path.parent()) else { return false };
        parent.canonicalize().is_ok_and(|p| p == folder)
    }

    /// Downloads `url` (the host's tagged file) into Music/Ember as
    /// `stem.<ext>`. A song saved already answers its entry and fetches
    /// nothing. `free` is the free space of the folder's disk, when known.
    pub async fn save(
        &self,
        client: Client,
        url: &str,
        track_id: &str,
        stem: &str,
        track: serde_json::Value,
        free: impl FnOnce(&Path) -> Option<u64>,
    ) -> Result<SavedEntry, String> {
        if track_id.is_empty() || track_id.len() > 512 {
            return Err("invalid track id".into());
        }
        check_url(url)?;
        if let Some(e) = relock(&self.entries).iter().find(|e| e.track_id == track_id && e.path.is_file()) {
            return Ok(e.clone());
        }
        if !relock(&self.busy).insert(track_id.to_string()) {
            return Err("this song is being saved already".into());
        }
        let result = self.download(client, url, track_id, stem, track, free).await;
        relock(&self.busy).remove(track_id);
        result
    }

    async fn download(
        &self,
        client: Client,
        url: &str,
        track_id: &str,
        stem: &str,
        track: serde_json::Value,
        free: impl FnOnce(&Path) -> Option<u64>,
    ) -> Result<SavedEntry, String> {
        let folder = self.folder()?.to_path_buf();
        fs::create_dir_all(&folder).map_err(|e| format!("could not make the folder {}: {e}", folder.display()))?;
        if free(&folder).is_some_and(|f| f < MIN_FREE_BYTES) {
            return Err("not enough space on this computer".into());
        }

        let part = folder.join(format!(".{}.part", crate::cache::file_stem_for(track_id)));
        let fetched = fetch_song(&client, url, &part, self.poll_unit).await?;

        let mut entries = relock(&self.entries);
        let name = free_name(&folder, &safe_stem(stem), ext_for(fetched.mime.as_deref()));
        let dest = folder.join(&name);
        if let Err(e) = fs::rename(&part, &dest) {
            let _ = fs::remove_file(&part);
            return Err(format!("could not move the file into place: {e}"));
        }
        let text = |k: &str| track.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let entry = SavedEntry {
            track_id: track_id.to_string(),
            title: text("title"),
            artist: text("artist"),
            file_name: name,
            path: dest,
            folder: folder.display().to_string(),
            bytes: fetched.bytes,
            saved_at_ms: crate::cache::now_ms(),
            track,
        };
        entries.retain(|e| e.track_id != track_id);
        entries.push(entry.clone());
        self.write(&entries);
        Ok(entry)
    }

    fn write(&self, entries: &[SavedEntry]) {
        if let Some(path) = &self.index_path {
            let _ = write_index(path, entries);
        }
    }
}

fn read_index(path: &Path) -> Vec<SavedEntry> {
    fs::read(path)
        .ok()
        .and_then(|raw| serde_json::from_slice::<IndexFile>(&raw).ok())
        .filter(|f| f.v == INDEX_VERSION)
        .map(|f| f.entries)
        .unwrap_or_default()
}

/// Temp file then rename, so a crash mid-write leaves the old index whole.
fn write_index(path: &Path, entries: &[SavedEntry]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_vec_pretty(&IndexFile { v: INDEX_VERSION, entries: entries.to_vec() })
        .map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Music/Ember: the OS Music folder (macOS ~/Music, Windows' Music library
/// folder, Linux XDG_MUSIC_DIR), else ~/Music.
pub fn music_folder<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    use tauri::Manager;
    let paths = app.path();
    paths
        .audio_dir()
        .or_else(|_| paths.home_dir().map(|h| h.join("Music")))
        .map(|d| d.join(FOLDER_NAME))
        .map_err(|e| format!("no Music folder: {e}"))
}

/// The index file, in the app's data folder.
pub fn index_path<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_local_data_dir().ok().map(|d| d.join(INDEX_FILE))
}

// --- Commands -----------------------------------------------------------------
//
// Async so the file work runs off the main thread. Every one is listed in
// permissions/app-commands.toml: the remote page is denied otherwise, and an
// older build without them is what makes the song menu hide the item.

#[tauri::command]
pub async fn saved_save(
    app: tauri::AppHandle,
    saved: State<'_, SavedSongs>,
    track_id: String,
    url: String,
    stem: String,
    track: serde_json::Value,
    cookie: Option<String>,
) -> Result<SavedEntry, String> {
    // Only for the Ember server, as everywhere (audio.rs session_cookie_for).
    let cookie = crate::audio::session_cookie_for_app(&app, &url, cookie);
    let client = crate::audio::http_client(cookie.as_deref())?;
    saved
        .save(client, &url, &track_id, &stem, track, |p| crate::cache::disk_space(p).map(|(_, free)| free))
        .await
}

#[tauri::command]
pub async fn saved_list(saved: State<'_, SavedSongs>) -> Result<Vec<SavedEntry>, String> {
    Ok(saved.list())
}

#[tauri::command]
pub async fn saved_remove(saved: State<'_, SavedSongs>, track_id: String, delete_file: bool) -> Result<(), String> {
    saved.remove(&track_id, delete_file)
}

/// Opens Music/Ember in Finder, Explorer or the file manager.
#[tauri::command]
pub async fn saved_show_folder(saved: State<'_, SavedSongs>) -> Result<(), String> {
    let folder = saved.folder()?.to_path_buf();
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(windows)]
    let program = "explorer";
    #[cfg(not(any(target_os = "macos", windows)))]
    let program = "xdg-open";
    std::process::Command::new(program).arg(&folder).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests;
