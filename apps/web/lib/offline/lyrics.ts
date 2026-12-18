'use client';

import { atomicWriteJson, deleteEntry, ensureDir, getDirIfExists, getOpfsRoot, listEntries, opfsWritable, readJson } from '@/lib/opfs';
import { fetchLyrics, LYRICS_BUSY_MESSAGE, type LyricsResult } from '@/lib/lyrics/fetch';
import { NO_ANSWER_MESSAGE } from '@/lib/connectionBlip';
import { isLiveTrack } from '@/lib/radio/station';
import { offlineSource, type OfflineSource } from '@/lib/offline/source';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { connectivityStore, isOnlineNow } from '@/stores/useConnectivity';
import type { Track } from '@/types/track';

/** Lyrics saved with downloads, so the lyrics view works with no connection
 *  and does not ask the server for a song already on the device.
 *
 *  One small JSON file per song in browser storage (OPFS `lyrics/`), keyed
 *  by track id, for every engine: the browser and desktop downloads (OPFS
 *  themselves) and the Android app's (EmberOffline keeps the audio; the page
 *  keeps the words). `syncSavedLyrics` keeps the folder in step with what is
 *  downloaded: a downloaded song without lyrics gets them (online, one
 *  request at a time), a saved file whose song is no longer downloaded goes.
 *  It runs whenever the downloads change (startLyricsSync). */

const LYRICS_DIR = 'lyrics';
/** Pause between two lookups of one run: a playlist of hundreds of songs
 *  must not arrive at the server as a burst. */
export const LYRICS_SYNC_GAP_MS = 250;
/** After the server's limit (429), wait this long before going on. */
export const LYRICS_SYNC_BUSY_RETRY_MS = 60_000;
/** How long the downloads must stay unchanged before a run starts: a
 *  download in progress changes them once per song. */
export const LYRICS_SYNC_DEBOUNCE_MS = 3_000;

interface SavedFile {
  v: 1;
  savedAt: number;
  result: LyricsResult;
}

const fileName = (trackId: string) => `${encodeURIComponent(trackId)}.json`;

function readable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

async function lyricsDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  const root = await getOpfsRoot();
  return create ? ensureDir(root, [LYRICS_DIR]) : getDirIfExists(root, [LYRICS_DIR]);
}

/** The saved copy of one song's lyrics, or null. Never throws. */
export async function readSavedLyrics(trackId: string): Promise<LyricsResult | null> {
  if (!readable()) return null;
  try {
    const dir = await lyricsDir(false);
    const saved = dir && (await readJson<SavedFile>(dir, fileName(trackId)));
    return saved && saved.result ? saved.result : null;
  } catch {
    return null;
  }
}

/** Saves one song's lyrics. A no-op where the page cannot write storage. */
export async function saveLyrics(trackId: string, result: LyricsResult): Promise<void> {
  if (!opfsWritable()) return;
  const dir = await lyricsDir(true);
  if (!dir) return;
  const file: SavedFile = { v: 1, savedAt: Date.now(), result };
  await atomicWriteJson(dir, fileName(trackId), file);
}

/** Track ids with a saved copy. */
export async function savedLyricsIds(): Promise<string[]> {
  if (!readable()) return [];
  const dir = await lyricsDir(false).catch(() => null);
  if (!dir) return [];
  const out: string[] = [];
  for (const { name, kind } of await listEntries(dir)) {
    if (kind !== 'file' || !name.endsWith('.json')) continue;
    try {
      out.push(decodeURIComponent(name.slice(0, -'.json'.length)));
    } catch {
      // not a name this module wrote
    }
  }
  return out;
}

export async function removeSavedLyrics(trackIds: Iterable<string>): Promise<void> {
  if (!readable()) return;
  const dir = await lyricsDir(false).catch(() => null);
  if (!dir) return;
  for (const id of trackIds) await deleteEntry(dir, fileName(id)).catch(() => {});
}

export interface LyricsSyncDeps {
  source: () => OfflineSource;
  fetch: (track: Track) => Promise<LyricsResult>;
  online: () => boolean;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: LyricsSyncDeps = {
  source: offlineSource,
  fetch: (t) => fetchLyrics(t.title, t.artist, t.durationSec ?? 0),
  online: isOnlineNow,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface LyricsSyncReport {
  saved: number;
  removed: number;
  failed: number;
  /** Why a run stopped before every song had lyrics: no connection, or
   *  the server's limit (try again after LYRICS_SYNC_BUSY_RETRY_MS). */
  stopped?: 'offline' | 'busy';
}

/** One pass: drop saved lyrics of songs no longer downloaded, then fetch the
 *  missing ones. Never throws. */
async function runSync(deps: LyricsSyncDeps): Promise<LyricsSyncReport> {
  const report: LyricsSyncReport = { saved: 0, removed: 0, failed: 0 };
  if (!opfsWritable()) return report;
  const source = deps.source();
  const collections = await source.collections().catch(() => null);
  if (!collections) return report;

  const keep = new Set(collections.flatMap((c) => c.trackIds));
  const saved = new Set(await savedLyricsIds().catch(() => [] as string[]));

  // Nothing downloaded while the store says otherwise is a read that went
  // wrong (storage refusing for a moment): delete nothing on its word.
  const store = useOfflineStore.getState();
  const trustEmpty = store.downloaded.length === 0 && store.pins.length === 0;
  if (keep.size > 0 || trustEmpty) {
    const gone = [...saved].filter((id) => !keep.has(id));
    if (gone.length) {
      await removeSavedLyrics(gone);
      report.removed = gone.length;
    }
  }

  const missing = new Set([...keep].filter((id) => !saved.has(id)));
  if (missing.size === 0) return report;
  if (!deps.online()) return { ...report, stopped: 'offline' };

  // The songs' titles: only the collections that hold a missing song.
  const tracks = new Map<string, Track>();
  for (const c of collections) {
    if (!c.trackIds.some((id) => missing.has(id) && !tracks.has(id))) continue;
    for (const t of await source.tracks(c.id).catch(() => [])) {
      if (missing.has(t.id) && !tracks.has(t.id)) tracks.set(t.id, t);
    }
  }

  let first = true;
  for (const t of tracks.values()) {
    if (isLiveTrack(t)) continue;
    if (!deps.online()) return { ...report, stopped: 'offline' };
    if (!first) await deps.sleep(LYRICS_SYNC_GAP_MS);
    first = false;
    let result: LyricsResult;
    try {
      result = await deps.fetch(t);
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (message === LYRICS_BUSY_MESSAGE) return { ...report, stopped: 'busy' };
      // The server did not answer at all: the rest would fail the same way.
      if (message === NO_ANSWER_MESSAGE || e instanceof TypeError) return { ...report, stopped: 'offline' };
      report.failed++;
      continue;
    }
    try {
      // "No lyrics" is saved too: offline, the view then says so, and the
      // next run does not ask again.
      await saveLyrics(t.id, result);
      report.saved++;
    } catch {
      report.failed++;
    }
  }
  return report;
}

let running: Promise<LyricsSyncReport> | null = null;
let again = false;

/** Brings the saved lyrics in step with the downloads. One run at a time: a
 *  call during a run makes one more run after it. */
export function syncSavedLyrics(deps: LyricsSyncDeps = defaultDeps): Promise<LyricsSyncReport> {
  if (running) {
    again = true;
    return running;
  }
  const run = (async () => {
    let report: LyricsSyncReport;
    do {
      again = false;
      report = await runSync(deps).catch(() => ({ saved: 0, removed: 0, failed: 0 }));
    } while (again && report.stopped === undefined);
    return report;
  })();
  running = run;
  void run.finally(() => {
    if (running === run) running = null;
  });
  return run;
}

/** What about the downloads a lyrics run cares for: which songs are pinned
 *  (not how far their files are, which changes once per song). */
function downloadsSignature(): string {
  const s = useOfflineStore.getState();
  if (!s.hydrated) return '';
  const pins = s.pins.map((p) => `${p.id}:${p.trackIds?.length ?? 0}`).join(',');
  return `${s.downloaded.join(',')}|${pins}|${Object.keys(s.webFiles).length}`;
}

let started = false;
let stopSync: (() => void) | null = null;

/** Keeps the saved lyrics in step with the downloads for the life of the
 *  page: a run after the downloads change (debounced), when the connection
 *  comes back, and after the server's limit has passed. Idempotent. */
export function startLyricsSync(deps: LyricsSyncDeps = defaultDeps): () => void {
  if (started && stopSync) return stopSync;
  if (!opfsWritable()) return () => {};
  started = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = '';
  let pendingOffline = false;

  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void syncSavedLyrics(deps).then((r) => {
        pendingOffline = r.stopped === 'offline';
        if (r.stopped === 'busy') schedule(LYRICS_SYNC_BUSY_RETRY_MS);
      });
    }, ms);
  };
  const onDownloads = () => {
    const sig = downloadsSignature();
    if (!sig || sig === last) return;
    last = sig;
    schedule(LYRICS_SYNC_DEBOUNCE_MS);
  };
  const unsubStore = useOfflineStore.subscribe(onDownloads);
  const unsubNet = connectivityStore.subscribe((s, prev) => {
    if (s.status === 'online' && prev.status !== 'online' && pendingOffline) schedule(LYRICS_SYNC_DEBOUNCE_MS);
  });
  onDownloads();

  stopSync = () => {
    unsubStore();
    unsubNet();
    if (timer) clearTimeout(timer);
    started = false;
    stopSync = null;
  };
  return stopSync;
}
