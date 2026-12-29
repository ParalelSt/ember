'use client';

import type { Playlist, Track } from '@/types/track';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { dataSaverActive, withDataSaver } from '@/lib/dataSaver';
import {
  atomicWriteJson,
  deleteEntry,
  ensureDir,
  getDirIfExists,
  getOpfsRoot,
  listEntries,
  readBlob,
  readJson,
  requestPersistence,
  writeStreamToOpfs,
} from '@/lib/opfs';
import { apiUrl } from '@/lib/api';
import {
  nativeCancel,
  nativeClearAll,
  nativeOfflinePresent,
  nativePin,
  nativeStatus,
  nativeUnpin,
  subscribeNative,
  type NativeStatus,
} from '@/lib/offlineNative';

import { isUnavailable } from '@/lib/playback/queueNav';
import { noteDownloadEnd } from '@/lib/logger/crumbs';

/** Pin id for the Liked songs pseudo-playlist. A playlist's own pin id is
 *  its PocketBase id as-is. */
export const LIKED_PIN = 'liked';

/** Pin id for the Recently played pseudo-playlist. Matches
 *  `pinIdFor({ kind: 'recent' })` in lib/collections.ts. */
export const RECENT_PIN = 'recent';

/** The tracks worth pinning: never pin one we already know the server
 *  can't stream, since that only burns a failed fetch and leaves a hole in
 *  the offline copy. */
export function playableFor(tracks: Track[]): Track[] {
  return tracks.filter((t) => !isUnavailable(t));
}

/** Pins any system list (Liked, Recently played, Uploads) under a fixed id.
 *  Native only: the browser-storage path only knows playlists, and every
 *  button that calls this is gated on the plugin's presence. */
export async function pinList(id: string, name: string, tracks: Track[]): Promise<void> {
  if (!nativeOfflinePresent()) throw new Error('Offline downloads need the Android app');
  useOfflineStore.getState().setNativeStatus(await nativePin(id, name, playableFor(tracks)));
}

export interface OfflineTrackEntry {
  id: string;
  sourceId: string;
  title: string;
  artist: string;
  artistId: string | null;
  album: string | null;
  durationSec: number;
  /** Where the audio is. Relative to the playlist's folder
   *  (`audio/<id>.m4a`, downloads before shared audio), or, with a leading
   *  slash, to the storage root (`/tracks/<name>`): one file per song, shared
   *  by every playlist that lists it. */
  audioFile: string;
  artFile: string | null;
  bytesAudio: number;
  bytesArt: number;
}

export interface OfflineManifest {
  schemaVersion: 1;
  playlistId: string;
  name: string;
  artworkFile: string | null;
  downloadedAt: string;
  tracks: OfflineTrackEntry[];
}

export interface OfflineMeta {
  schemaVersion: 1;
  downloadedPlaylistIds: string[];
  totalBytes: number;
}

const META_FILE = 'meta.json';
const PLAYLISTS_DIR = 'playlists';
/** Downloaded audio, one file per song whatever the number of playlists
 *  listing it. A file here is deleted once no manifest names it. */
const SHARED_DIR = 'tracks';

export function sharedAudioName(trackId: string): string {
  return `${encodeURIComponent(trackId)}.m4a`;
}

/** The folder and file name an entry's audio lives at, or null. */
async function audioLocation(
  root: FileSystemDirectoryHandle,
  playlistId: string,
  audioFile: string,
): Promise<{ dir: FileSystemDirectoryHandle; name: string } | null> {
  const shared = audioFile.startsWith('/');
  const parts = (shared ? audioFile.slice(1) : audioFile).split('/');
  const name = parts.pop()!;
  const dir = await getDirIfExists(root, shared ? parts : [PLAYLISTS_DIR, playlistId, ...parts]);
  return dir ? { dir, name } : null;
}

/** The audio's path from the storage root, for the (dormant) worker index. */
function audioPath(playlistId: string, audioFile: string): string {
  return audioFile.startsWith('/') ? audioFile.slice(1) : `${PLAYLISTS_DIR}/${playlistId}/${audioFile}`;
}

/** Shared files a running download has written and not yet listed in its
 *  manifest: never collected. name -> number of downloads holding it. */
const claimedShared = new Map<string, number>();

/** Deletes the shared audio no manifest names any more. */
async function collectSharedAudio(root: FileSystemDirectoryHandle): Promise<void> {
  const shared = await getDirIfExists(root, [SHARED_DIR]);
  if (!shared) return;
  const named = new Set<string>();
  for (const m of await readOfflineManifests()) {
    for (const t of m.tracks) if (t.audioFile.startsWith(`/${SHARED_DIR}/`)) named.add(t.audioFile.slice(SHARED_DIR.length + 2));
  }
  for (const { name, kind } of await listEntries(shared)) {
    if (kind === 'file' && !named.has(name) && !claimedShared.has(name)) await deleteEntry(shared, name).catch(() => {});
  }
}

/** Bytes the downloaded playlists take on disk, each shared song once. */
async function countBytes(downloaded: readonly string[]): Promise<number> {
  const files = new Map<string, number>();
  for (const m of await readOfflineManifests()) {
    if (!downloaded.includes(m.playlistId)) continue;
    for (const t of m.tracks) {
      files.set(audioPath(m.playlistId, t.audioFile), t.bytesAudio);
      if (t.artFile) files.set(`${m.playlistId}/${t.artFile}`, t.bytesArt);
    }
  }
  let total = 0;
  for (const b of files.values()) total += b;
  return total;
}

const aborters = new Map<string, AbortController>();

/** hydrateOfflineStore runs once per boot in theory, twice under React
 *  StrictMode in practice, and the native `offline` subscription has no
 *  unsubscribe on this path: without this flag every plugin event would be
 *  applied once per registration. */
let nativeSubscribed = false;

function extFromContentType(ct: string | null, fallback: string): string {
  if (!ct) return fallback;
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('png')) return '.png';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  return fallback;
}

async function readMeta(): Promise<OfflineMeta> {
  const root = await getOpfsRoot();
  const existing = await readJson<OfflineMeta>(root, META_FILE);
  return existing ?? { schemaVersion: 1, downloadedPlaylistIds: [], totalBytes: 0 };
}

async function writeMeta(meta: OfflineMeta): Promise<void> {
  const root = await getOpfsRoot();
  await atomicWriteJson(root, META_FILE, meta);
}

/** meta.json changes run one at a time: two downloads finishing together
 *  each read the list before the other wrote it, and the first one's
 *  playlist dropped off the downloaded list. */
let metaQueue: Promise<unknown> = Promise.resolve();
function updateMeta(change: (meta: OfflineMeta) => void | Promise<void>): Promise<void> {
  const run = metaQueue.then(async () => {
    const meta = await readMeta();
    await change(meta);
    await writeMeta(meta);
  });
  metaQueue = run.catch(() => {});
  return run;
}

/** Gives every audio file a browser-storage download holds a blob: URL the
 *  player can load (PlayerProvider reads `webFiles`). The File behind it is a
 *  handle on disk, not the bytes in memory. `fresh` names tracks just written
 *  again, whose old URL points at the replaced file; any other track keeps
 *  its URL, since revoking one can cut off the song that is playing. */
async function indexWebFiles(fresh: Set<string> = new Set()): Promise<void> {
  const old = useOfflineStore.getState().webFiles;
  const next: Record<string, string> = {};
  const root = await getOpfsRoot();
  const playlistsDir = await getDirIfExists(root, [PLAYLISTS_DIR]);
  for (const { name, kind } of playlistsDir ? await listEntries(playlistsDir) : []) {
    if (kind !== 'directory') continue;
    const dir = await getDirIfExists(root, [PLAYLISTS_DIR, name]);
    if (!dir) continue;
    const manifest = await readJson<OfflineManifest>(dir, 'manifest.json');
    for (const t of manifest?.tracks ?? []) {
      if (next[t.id]) continue;
      if (old[t.id] && !fresh.has(t.id)) { next[t.id] = old[t.id]; continue; }
      const at = await audioLocation(root, name, t.audioFile);
      const file = at && await readBlob(at.dir, at.name);
      if (file) next[t.id] = URL.createObjectURL(file);
    }
  }
  for (const [id, url] of Object.entries(old)) if (!next[id]) URL.revokeObjectURL(url);
  useOfflineStore.getState().setWebFiles(next);
}

interface SwIndexAdd {
  type: 'index-add';
  entries: Array<{ videoId: string; playlistId: string; audioFilePath: string }>;
}

interface SwIndexRemove {
  type: 'index-remove';
  videoIds: string[] | '*';
}

async function notifySwIndex(message: SwIndexAdd | SwIndexRemove): Promise<void> {
  if (typeof navigator === 'undefined') return;
  // Ember no longer runs a service worker (see RegisterSW / public/sw.js). With
  // no SW controlling the page, `serviceWorker.ready` never resolves, bail out
  // instead of awaiting a promise that hangs forever. (Offline SW messaging is
  // dormant and moving to the native app.)
  if (!navigator.serviceWorker?.controller) return;
  const reg = await navigator.serviceWorker.ready;
  reg?.active?.postMessage(message);
}

/** Every browser-storage download's manifest (the playlists saved to OPFS),
 *  for the offline data layer (lib/offline/source). Empty where there is no
 *  OPFS or nothing saved. */
export async function readOfflineManifests(): Promise<OfflineManifest[]> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return [];
  const root = await getOpfsRoot();
  const playlistsDir = await getDirIfExists(root, [PLAYLISTS_DIR]);
  if (!playlistsDir) return [];
  const out: OfflineManifest[] = [];
  for (const { name, kind } of await listEntries(playlistsDir)) {
    if (kind !== 'directory') continue;
    const dir = await getDirIfExists(root, [PLAYLISTS_DIR, name]);
    const manifest = dir && await readJson<OfflineManifest>(dir, 'manifest.json');
    if (manifest) out.push(manifest);
  }
  return out;
}

/** Hydrates the offline store at app boot. On Android this subscribes to the
 *  native plugin's `offline` events and pulls its current status; everywhere
 *  else it reads OPFS. Idempotent. */
export async function hydrateOfflineStore(): Promise<void> {
  if (nativeOfflinePresent()) {
    const apply = (s: NativeStatus) => useOfflineStore.getState().setNativeStatus(s);
    if (!nativeSubscribed) {
      nativeSubscribed = true;
      subscribeNative(apply);
    }
    apply(await nativeStatus());
    return;
  }
  if (typeof navigator === 'undefined') return;
  if (!('storage' in navigator) || !navigator.storage.getDirectory) return;

  const meta = await readMeta();
  useOfflineStore.getState().setHydration({
    downloaded: meta.downloadedPlaylistIds,
    totalBytes: meta.totalBytes,
  });
  await indexWebFiles();

  const root = await getOpfsRoot();
  const playlistsDir = await getDirIfExists(root, [PLAYLISTS_DIR]);
  if (!playlistsDir) return;

  const entries: SwIndexAdd['entries'] = [];
  for (const { name, kind } of await listEntries(playlistsDir)) {
    if (kind !== 'directory') continue;
    const dir = await getDirIfExists(root, [PLAYLISTS_DIR, name]);
    if (!dir) continue;
    const manifest = await readJson<OfflineManifest>(dir, 'manifest.json');
    if (!manifest) continue;
    for (const t of manifest.tracks) {
      entries.push({
        videoId: t.sourceId,
        playlistId: manifest.playlistId,
        audioFilePath: audioPath(manifest.playlistId, t.audioFile),
      });
    }
  }
  if (entries.length > 0) {
    await notifySwIndex({ type: 'index-add', entries });
  }
}

/** How a browser-storage download went: tracks saved, and tracks skipped
 *  because they could not be fetched or stored. */
export interface DownloadResult {
  saved: number;
  failed: number;
}

/** Saves a playlist for offline playback. Resolves with the counts on the
 *  browser-storage path, or null on Android, where the native plugin only
 *  records the pin and downloads (and counts) in the background. A track
 *  that fails is skipped; only a download that saved nothing rejects, and
 *  a cancelled one rejects with an AbortError. */
export async function downloadPlaylist(playlist: Playlist, tracks: Track[]): Promise<DownloadResult | null> {
  const playable = playableFor(tracks);
  if (playable.length === 0) throw new Error('Playlist is empty');

  if (nativeOfflinePresent()) {
    useOfflineStore.getState().setNativeStatus(await nativePin(playlist.id, playlist.name, playable));
    return null;
  }

  await requestPersistence();

  // Opened before the download is marked as running: storage that refuses
  // (a private window) threw here, past the catch below, and left the
  // playlist "downloading" until a reload, with Cancel doing nothing.
  const root = await getOpfsRoot();
  const playlistDir = await ensureDir(root, [PLAYLISTS_DIR, playlist.id]);
  const sharedDir = await ensureDir(root, [SHARED_DIR]);
  const artDir = await ensureDir(playlistDir, ['art']);

  // An update of a playlist already saved here: its copies stay until a new
  // one replaces them. A song that fails this time keeps the copy it had,
  // and the playlist's size is counted once, not once per update.
  const previous = await readJson<OfflineManifest>(playlistDir, 'manifest.json');

  const store = useOfflineStore.getState();
  store.beginDownload(playlist.id, playable.length);
  // Data saver: the small copy, from the auto cache only when it holds that one.
  const low = dataSaverActive(useSettingsStore.getState().dataSaver);
  const cache = useAutoCacheStore.getState().adapter;

  const ac = new AbortController();
  aborters.set(playlist.id, ac);
  const releaseClaims = () => {
    for (const name of claimed) {
      const n = (claimedShared.get(name) ?? 1) - 1;
      if (n > 0) claimedShared.set(name, n);
      else claimedShared.delete(name);
    }
    claimed.clear();
  };
  const had = new Map((previous?.tracks ?? []).map((t) => [t.id, t]));
  /** The earlier copies of the songs still to come, for a manifest written
   *  part way (a cancel must not cost the songs not reached yet). */
  const stillToCome = (from: number) =>
    playable.slice(from).flatMap((t) => (had.has(t.id) ? [had.get(t.id)!] : []));

  const fresh = new Set<string>();
  /** Shared files this download holds against collection until it ends. */
  const claimed = new Set<string>();
  const claim = (name: string) => {
    if (claimed.has(name)) return;
    claimed.add(name);
    claimedShared.set(name, (claimedShared.get(name) ?? 0) + 1);
  };
  const completed: OfflineTrackEntry[] = [];
  let failed = 0;
  /** Earlier copies kept for songs that failed this time: in the manifest,
   *  but not songs saved now (each is already counted in `failed`). */
  let keptCopies = 0;

  try {
    for (let i = 0; i < playable.length; i++) {
      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const t = playable[i];
      store.updateProgress(playlist.id, i, t.title);

      const cached = had.get(t.id);
      if (cached && store.webFiles[t.id]) {
        completed.push(cached);
        continue;
      }

      // One file per song, shared by every playlist listing it: a song
      // another playlist already saved costs no request and no space. An
      // older download (its own copy in its own folder) or the auto cache
      // is copied from the device; else the track's own stream URL, the one
      // the player uses (an upload lives at /api/uploads/<id>/stream, not on
      // the YouTube route). The auto cache drops its copy once this is saved
      // (useAutoCache), so the song is stored once.
      const local = store.webFiles[t.id];
      const audioName = sharedAudioName(t.id);
      claim(audioName);
      let bytesAudio: number;
      try {
        const existing = local ? await readBlob(sharedDir, audioName) : null;
        if (existing && existing.size > 0) {
          bytesAudio = existing.size;
        } else {
          const sameCopy = (cache.entries().get(t.id)?.low ?? false) === low;
          const cachedCopy = local || !sameCopy ? null : cache.localSrcFor(t.id);
          const audioRes = await fetch(local || cachedCopy || apiUrl(withDataSaver(t.streamUrl, low)), { signal: ac.signal, credentials: 'include' });
          // A signed-out session is answered with the sign-in page: saving that
          // as audio would look like success and only fail at play time.
          if (!audioRes.ok || !audioRes.body || audioRes.headers.get('content-type')?.startsWith('text/html')) {
            throw new Error(`Audio fetch ${audioRes.status} for ${t.title}`);
          }
          bytesAudio = await writeStreamToOpfs(sharedDir, audioName, audioRes.body, ac.signal);
        }
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') throw e;
        // One bad track costs that track, not the tracks already saved.
        failed++;
        const kept = had.get(t.id);
        if (kept) {
          completed.push(kept);
          keptCopies++;
        }
        // A full disk turns every song after this one away too: stop
        // fetching them from the server. Songs not reached keep the copies
        // they had and count as not saved this time.
        if ((e as Error)?.name === 'QuotaExceededError') {
          for (const rest of stillToCome(i + 1)) {
            completed.push(rest);
            keptCopies++;
          }
          failed += playable.length - i - 1;
          break;
        }
        continue;
      }

      let artFile: string | null = null;
      let bytesArt = 0;
      if (!local && t.artworkUrl) {
        try {
          const artRes = await fetch(t.artworkUrl, { signal: ac.signal });
          if (artRes.ok && artRes.body) {
            const ext = extFromContentType(artRes.headers.get('content-type'), '.jpg');
            artFile = `${t.id}${ext}`;
            bytesArt = await writeStreamToOpfs(artDir, artFile, artRes.body, ac.signal);
          }
        } catch {
          // Artwork is decorative, skip on failure, keep the track.
        }
      }

      const entry: OfflineTrackEntry = {
        id: t.id,
        sourceId: t.sourceId,
        title: t.title,
        artist: t.artist,
        artistId: t.artistId ?? null,
        album: t.album ?? null,
        durationSec: t.durationSec,
        audioFile: `/${SHARED_DIR}/${audioName}`,
        artFile: artFile ? `art/${artFile}` : null,
        bytesAudio,
        bytesArt,
      };
      fresh.add(t.id);
      completed.push(entry);

      // Crash-recovery: rewrite the manifest after every track so an
      // interrupted download leaves a coherent partial state on disk.
      const partialManifest: OfflineManifest = {
        schemaVersion: 1,
        playlistId: playlist.id,
        name: playlist.name,
        artworkFile: null,
        downloadedAt: new Date(0).toISOString(),
        tracks: [...completed, ...stillToCome(i + 1)],
      };
      await atomicWriteJson(playlistDir, 'manifest.json', partialManifest);
    }

    if (completed.length === 0) throw new Error('All tracks failed');

    const finalManifest: OfflineManifest = {
      schemaVersion: 1,
      playlistId: playlist.id,
      name: playlist.name,
      artworkFile: null,
      downloadedAt: new Date().toISOString(),
      tracks: completed,
    };
    await atomicWriteJson(playlistDir, 'manifest.json', finalManifest);

    // Only finished downloads are counted (the copies a cancelled one left
    // behind, its partial manifest, are not in the total yet), and a song
    // two playlists share counts once.
    let added = 0;
    await updateMeta(async (meta) => {
      if (!meta.downloadedPlaylistIds.includes(playlist.id)) {
        meta.downloadedPlaylistIds.push(playlist.id);
      }
      const before = meta.totalBytes;
      meta.totalBytes = await countBytes(meta.downloadedPlaylistIds);
      added = meta.totalBytes - before;
    });
    // An update can drop songs: their shared files go if nothing else lists them.
    await collectSharedAudio(root).catch(() => {});

    store.finishDownload(playlist.id, added);
    await indexWebFiles(fresh);

    await notifySwIndex({
      type: 'index-add',
      entries: completed.map((t) => ({
        videoId: t.sourceId,
        playlistId: playlist.id,
        audioFilePath: audioPath(playlist.id, t.audioFile),
      })),
    });
    return { saved: completed.length - keptCopies, failed };
  } catch (e) {
    noteDownloadEnd(playlist.id, e);
    store.failDownload(playlist.id);
    if ((e as Error)?.name === 'AbortError') {
      // Partial state intentionally left for resume. Rejecting (not
      // resolving with counts) is what tells the caller it was cancelled:
      // a resolve read as a finished download and toasted "Downloaded".
      throw e;
    }
    // A failed update puts the earlier download back; only a first
    // download that saved nothing is removed.
    if (previous) {
      await atomicWriteJson(playlistDir, 'manifest.json', previous).catch(() => {});
    } else {
      const playlistsRoot = await getDirIfExists(root, [PLAYLISTS_DIR]);
      if (playlistsRoot) {
        await deleteEntry(playlistsRoot, playlist.id, { recursive: true }).catch(() => {});
      }
    }
    releaseClaims();
    await collectSharedAudio(root).catch(() => {});
    throw e;
  } finally {
    releaseClaims();
    aborters.delete(playlist.id);
  }
}

/** Pins the Liked songs list for offline playback. Native-only: there's no
 *  OPFS fallback for Liked (it isn't a playlist the web offline flow knows
 *  about), and the button that calls this is itself gated on the plugin's
 *  presence. */
export const pinLiked = (tracks: Track[]) => pinList(LIKED_PIN, 'Liked songs', tracks);

export async function removeDownload(playlistId: string): Promise<void> {
  if (nativeOfflinePresent()) {
    useOfflineStore.getState().setNativeStatus(await nativeUnpin(playlistId));
    useOfflineStore.getState().setPinMode(playlistId);
    return;
  }
  const root = await getOpfsRoot();
  const playlistsDir = await getDirIfExists(root, [PLAYLISTS_DIR]);
  if (!playlistsDir) return;

  const playlistDir = await getDirIfExists(root, [PLAYLISTS_DIR, playlistId]);
  let bytesRemoved = 0;
  let videoIds: string[] = [];
  const removedIds = new Set<string>();
  if (playlistDir) {
    const manifest = await readJson<OfflineManifest>(playlistDir, 'manifest.json');
    if (manifest) {
      for (const track of manifest.tracks) removedIds.add(track.id);
      videoIds = manifest.tracks.map((t) => t.sourceId);
    }
  }

  if (videoIds.length > 0) {
    await notifySwIndex({ type: 'index-remove', videoIds });
  }
  await deleteEntry(playlistsDir, playlistId, { recursive: true });
  // Its songs no other playlist lists go; shared ones stay.
  await collectSharedAudio(root).catch(() => {});

  await updateMeta(async (meta) => {
    meta.downloadedPlaylistIds = meta.downloadedPlaylistIds.filter((id) => id !== playlistId);
    const before = meta.totalBytes;
    meta.totalBytes = await countBytes(meta.downloadedPlaylistIds);
    bytesRemoved = Math.max(0, before - meta.totalBytes);
  });

  useOfflineStore.getState().removeDownload(playlistId, bytesRemoved);
  useOfflineStore.getState().setPinMode(playlistId);
  await indexWebFiles(removedIds);
}

export function cancelDownload(playlistId: string): void {
  if (nativeOfflinePresent()) {
    // A refused cancel changes nothing: the plugin's next status event still
    // says what it is doing.
    void nativeCancel(playlistId).then((s) => useOfflineStore.getState().setNativeStatus(s), () => {});
    return;
  }
  const ac = aborters.get(playlistId);
  ac?.abort();
}

export async function clearAllDownloads(): Promise<void> {
  if (nativeOfflinePresent()) {
    useOfflineStore.getState().setNativeStatus(await nativeClearAll());
    useOfflineStore.setState({ pinModes: {} });
    return;
  }
  const root = await getOpfsRoot();
  await deleteEntry(root, PLAYLISTS_DIR, { recursive: true });
  await deleteEntry(root, SHARED_DIR, { recursive: true });
  await deleteEntry(root, META_FILE);
  await notifySwIndex({ type: 'index-remove', videoIds: '*' });
  useOfflineStore.setState({ downloaded: [], totalBytes: 0, inFlight: {}, pinModes: {} });
  await indexWebFiles();
}
