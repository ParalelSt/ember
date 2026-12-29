'use client';

import { useOfflineStore } from '@/stores/useOfflineStore';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { connectivityStore, type Connectivity } from '@/stores/useConnectivity';
import { logger } from './client';

/** Breadcrumbs read off the stores, so a report shows what the downloads
 *  and the connection were doing: no store action has to remember to log.
 *  Only ids, counts, bytes and reason codes: never a playlist or song name. */

type OfflineSlice = Pick<
  ReturnType<typeof useOfflineStore.getState>,
  'downloaded' | 'inFlight' | 'pinModes' | 'totalBytes' | 'hydrated' | 'pins'
>;

export interface Crumb {
  message: string;
  data: Record<string, unknown>;
}

/** Why a browser-storage download ended without finishing, told by
 *  lib/offline.ts just before it calls failDownload (read once). */
const failReasons = new Map<string, string>();

/** lib/offline.ts: the download of `id` is about to end with `error`. A
 *  cancel (AbortError) reads as stopped, anything else as failed with a
 *  short code. */
export function noteDownloadEnd(id: string, error: unknown): void {
  failReasons.set(id, downloadReason(error));
}

export function downloadReason(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'AbortError') return 'stopped';
  if (name === 'QuotaExceededError') return 'storage';
  if (typeof (error as { status?: unknown } | null)?.status === 'number') return 'http';
  if (error instanceof Error && /empty/i.test(error.message)) return 'empty';
  return 'error';
}

/** What changed between two offline store states, as breadcrumbs. Pure, so
 *  the rules are tested without a store. Nothing before the first
 *  hydration (the persisted copy and the first native status arriving are
 *  not things the user did). */
export function offlineCrumbs(prev: OfflineSlice, next: OfflineSlice, reasons: Map<string, string> = failReasons): Crumb[] {
  if (!prev.hydrated || !next.hydrated) return [];
  const out: Crumb[] = [];
  for (const [id, flight] of Object.entries(next.inFlight)) {
    if (!prev.inFlight[id]) out.push({ message: 'download.start', data: { id, tracks: flight.total } });
  }
  for (const [id, flight] of Object.entries(prev.inFlight)) {
    if (next.inFlight[id]) continue;
    const reason = reasons.get(id);
    reasons.delete(id);
    if (next.downloaded.includes(id) && reason === undefined) {
      out.push({ message: 'download.finish', data: { id, tracks: flight.total, bytes: next.totalBytes - prev.totalBytes } });
      continue;
    }
    const pin = next.pins.find((p) => p.id === id);
    if (reason === 'stopped' || flight.stopping || (reason === undefined && !pin && prev.pins.length > 0)) {
      out.push({ message: 'download.stop', data: { id, done: flight.current, tracks: flight.total } });
      continue;
    }
    const code = reason ?? pin?.failedReason ?? 'error';
    out.push({ message: 'download.fail', data: { id, reason: code, done: flight.current, tracks: flight.total, ...(pin ? { failed: pin.failed } : {}) } });
  }
  const gone = prev.downloaded.filter((id) => !next.downloaded.includes(id));
  if (gone.length > 1 && next.downloaded.length === 0) {
    out.push({ message: 'download.clear', data: { count: gone.length, bytes: prev.totalBytes - next.totalBytes } });
  } else {
    for (const id of gone) out.push({ message: 'download.remove', data: { id } });
  }
  for (const [id, mode] of Object.entries(next.pinModes)) {
    if (prev.pinModes[id] !== mode) out.push({ message: 'download.mode', data: { id, mode } });
  }
  return out;
}

/** The connection changing state: `ms` is how long the previous one lasted,
 *  so an outage's end carries its length. */
export function connectivityCrumb(from: Connectivity, to: Connectivity, ms: number): Crumb | null {
  if (from === to) return null;
  return { message: `connection ${to}`, data: { from, ms } };
}

type PlayerModes = Pick<ReturnType<typeof usePlayerStore.getState>, 'shuffle' | 'loopMode'>;

/** Shuffle and loop changing, from any button (the app, the notification,
 *  the car mirrored into the store). */
export function playerModeCrumbs(prev: PlayerModes, next: PlayerModes): Crumb[] {
  const out: Crumb[] = [];
  if (prev.shuffle !== next.shuffle) out.push({ message: 'shuffle', data: { on: next.shuffle } });
  if (prev.loopMode !== next.loopMode) out.push({ message: 'loop', data: { mode: next.loopMode } });
  return out;
}

let installed = false;

/** Idempotent. Started next to logger.boot() (components/LoggerInit.tsx). */
export function installStoreCrumbs(now: () => number = Date.now): () => void {
  if (installed) return () => {};
  installed = true;
  const offOffline = useOfflineStore.subscribe((next, prev) => {
    for (const c of offlineCrumbs(prev, next)) logger.breadcrumb('offline', c.message, c.data);
    const started = Object.keys(next.inFlight).some((id) => !prev.inFlight[id]);
    if (started && prev.hydrated) void logStorageEstimate();
  });
  const offPlayer = usePlayerStore.subscribe((next, prev) => {
    // The saved modes coming back at start are not a change.
    if (usePlayerStore.persist?.hasHydrated && !usePlayerStore.persist.hasHydrated()) return;
    for (const c of playerModeCrumbs(prev, next)) logger.breadcrumb('playback', c.message, c.data);
  });
  let status = connectivityStore.getState().status;
  let since = now();
  const offConnectivity = connectivityStore.subscribe(({ status: to }) => {
    const at = now();
    const c = connectivityCrumb(status, to, at - since);
    if (!c) return;
    status = to;
    since = at;
    // Not reachable is a warning, never an error: a crumb must not start
    // an automatic report.
    if (to === 'online') logger.breadcrumb('network', c.message, c.data);
    else logger.warn('network', c.message, c.data);
  });
  return () => {
    offOffline();
    offPlayer();
    offConnectivity();
    installed = false;
  };
}

/** How full the device's storage is when a download starts, in MB. */
async function logStorageEstimate(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
  try {
    const est = await navigator.storage.estimate();
    logger.breadcrumb('offline', 'storage', {
      usageMB: Math.round((est.usage ?? 0) / 1e6),
      quotaMB: Math.round((est.quota ?? 0) / 1e6),
    });
  } catch {
    // Unsupported or denied: no crumb.
  }
}

/** Why the player moved on: the listener (a button, a media key, another
 *  device), the song ending, or a song that could not play. */
export type SkipReason = 'user' | 'auto' | 'error';

/** A skip, with the song being left (an id, never a title). `via` says
 *  which control when it was not the app's own button. */
export function skipCrumb(direction: 'next' | 'previous', reason: SkipReason, via?: 'media' | 'remote'): void {
  const st = usePlayerStore.getState();
  logger.breadcrumb('playback', `skip ${direction}`, {
    reason,
    ...(via ? { via } : {}),
    trackId: st.queue[st.index]?.id ?? null,
  });
}

/** A new queue: what kind of list it came from and how long it is, never
 *  its name, the search text or the titles. */
export function queueCrumb(context: { type: string } | null, length: number, at: number, via?: 'remote'): void {
  logger.breadcrumb('playback', 'queue replaced', {
    context: context?.type ?? 'single',
    length,
    at,
    ...(via ? { via } : {}),
  });
}

interface SearchCounts {
  uploads: unknown[] | null;
  artists: unknown[] | null;
  songs: unknown[] | null;
  videos: unknown[] | null;
  error: { status: number } | null;
}

/** A search that settled: how long the query was and how much came back,
 *  never the words. */
export function searchCrumbData(q: string, parts: SearchCounts | null | undefined, failedStatus?: number): Record<string, unknown> {
  const n = (list: unknown[] | null | undefined) => list?.length ?? 0;
  return {
    length: q.length,
    uploads: n(parts?.uploads),
    artists: n(parts?.artists),
    songs: n(parts?.songs),
    videos: n(parts?.videos),
    ...(failedStatus !== undefined ? { failed: failedStatus } : parts?.error ? { failed: parts.error.status } : {}),
  };
}
