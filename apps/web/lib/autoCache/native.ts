'use client';

import { diskSpace } from './adapter';
import { usePlayerStore } from '@/stores/usePlayerStore';
import type { PlaybackContext, Track } from '@/types/track';

/** The Android app's auto cache, as the web side sees it.
 *
 *  On Android the native player owns the queue and caches the current song
 *  and the upcoming songs itself (Media3 SimpleCache, least recently used
 *  first out; see apps/mobile/android/.../AutoCacher.kt), so it keeps working
 *  with the screen off and in the car. The web side only hands down the
 *  device setting and reads back what is cached. Everything here goes
 *  through the EmberPlayer Capacitor plugin and quietly does nothing on an
 *  app build that predates it (the plugin object only carries the methods the
 *  installed APK registered), so callers never need to guard.
 *
 *  Plugin methods (EmberPlayerPlugin.kt):
 *  - `setAutoCache({ enabled, capGb })` -> `{ enabled }` (it always caches on
 *    mobile data; app builds from before that also get `onMetered: true`)
 *  - `cacheStats()` -> `{ bytes, count, cap, cachedIds }`
 *  - `cachedTracks({ limit })` -> `{ tracks, recent }`
 *  - `clearCache()` -> `{ bytes, count, cap }` after clearing
 *  - `state` events and `getState()` carry `cachedIds`, `offlineStalled`,
 *    `offline`
 *  - `setQueue` also takes `context: { type } | null` and `baseCount`. */

export interface NativeCacheStats {
  appBytes?: number;
  diskTotal?: number;
  diskFree?: number;
  cachedIds?: string[];
  bytes: number;
  /** Whole songs in the cache. */
  count: number;
  cap: number;
}

export interface NativeCacheState {
  /** Queued songs the phone can play without the network (auto cache or a
   *  pinned download). */
  cachedIds: string[];
  /** Offline and nothing ahead is on the phone: playback paused. */
  offlineStalled: boolean;
  offline: boolean;
}

export interface NativeAutoCacheSettings {
  capGb?: number;
  /** `autoCacheEnabled` */
  enabled: boolean;
  /** Data saver (lib/dataSaver): the app fetches the small copy. An app
   *  older than it ignores the field. */
  dataSaver?: boolean;
}

interface Handle {
  remove(): unknown;
}

interface CachePlugin {
  addListener?(event: string, cb: (d: never) => void): Promise<Handle> | Handle | unknown;
  getState?(): Promise<unknown>;
  setAutoCache?(o: NativeAutoCacheSettings & { onMetered?: boolean }): Promise<unknown>;
  cachedTracks?(options: { limit: number }): Promise<CacheRows>;
  missingCachedTracks?(): Promise<{ ids: string[] }>;
  saveCachedTracks?(options: { tracks: Track[] }): Promise<void>;
  cacheStats?(): Promise<unknown>;
  clearCache?(): Promise<unknown>;
}

function plugin(): CachePlugin | null {
  if (typeof window === 'undefined') return null;
  const cap = (window as unknown as { Capacitor?: { Plugins?: { EmberPlayer?: CachePlugin } } }).Capacitor;
  return cap?.Plugins?.EmberPlayer ?? null;
}

/** True on an app build whose native player caches by itself. False on the
 *  web, the desktop app, and older Android builds (Settings then says
 *  "update the app"). */
export function nativeAutoCacheAvailable(): boolean {
  return typeof plugin()?.setAutoCache === 'function';
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function toStats(v: unknown): NativeCacheStats | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const stats: NativeCacheStats = { bytes: num(o.bytes), count: num(o.count), cap: num(o.cap) };
  if (typeof o.appBytes === 'number' && Number.isFinite(o.appBytes) && o.appBytes >= 0) stats.appBytes = o.appBytes;
  const disk = diskSpace(o.diskTotal, o.diskFree);
  if (disk) {
    stats.diskTotal = disk.total;
    stats.diskFree = disk.free;
  }
  if (Array.isArray(o.cachedIds)) stats.cachedIds = o.cachedIds.filter(id => typeof id === 'string');
  return stats;
}

/** Hands the device setting down. Resolves false when the app cannot take
 *  them (old build, bridge error); never throws. */
export async function setNativeAutoCache(settings: NativeAutoCacheSettings): Promise<boolean> {
  const p = plugin();
  if (typeof p?.setAutoCache !== 'function') return false;
  try {
    // `onMetered: true` is for app builds that still have the mobile data
    // setting (off by default there); newer ones ignore it.
    await p.setAutoCache({ ...settings, enabled: !!settings.enabled, onMetered: true });
    return true;
  } catch {
    return false;
  }
}

export interface CacheRows {
  tracks: Track[];
  recent: Track[];
}

export async function nativeCachedTracks(): Promise<CacheRows | undefined> {
  const p = plugin();
  try {
    // Older builds carried the rows in stats. Only read them on demand.
    const rows = p?.cachedTracks ? await p.cachedTracks({ limit: 50 }) : await p?.cacheStats?.() as CacheRows;
    if (Array.isArray(rows?.tracks) && Array.isArray(rows.recent)) return rows;
  } catch { /* use local history */ }
}

export async function backfillCachedTracks(
  available: () => boolean,
  api: Pick<typeof import('@/lib/api').api, 'getTrack' | 'listUploads'>,
): Promise<void> {
  const p = plugin();
  if (!p?.missingCachedTracks || !p.saveCachedTracks || !available()) return;
  try {
    const { ids } = await p.missingCachedTracks();
    let uploads: Promise<{ tracks: Track[] }> | undefined;
    for (let i = 0; i < Math.min(ids.length, 100) && available(); i += 5) {
      const results = await Promise.all(ids.slice(i, i + 5).map(async id => {
        try {
          if (id.startsWith('upload:')) {
            uploads ??= api.listUploads();
            return (await uploads).tracks.find(track => track.id === id);
          }
          if (!id.startsWith('youtube:')) return;
          const { track } = await api.getTrack(id.slice(8));
          if (track.id === id) return track;
        } catch { /* deleted or unavailable */ }
      }));
      const tracks = results.filter(t => t !== undefined);
      if (tracks.length) await p.saveCachedTracks({ tracks });
    }
  } catch { /* best effort, retry next app start */ }
}

/** Cache size for Settings, or null when unavailable. */
export async function nativeCacheStats(): Promise<NativeCacheStats | null> {
  const p = plugin();
  if (typeof p?.cacheStats !== 'function') return null;
  try {
    return toStats(await p.cacheStats());
  } catch {
    return null;
  }
}

/** Empties the auto cache (pinned downloads stay). The stats after, or null. */
export async function clearNativeCache(): Promise<NativeCacheStats | null> {
  const p = plugin();
  if (typeof p?.clearCache !== 'function') return null;
  try {
    return toStats(await p.clearCache());
  } catch {
    return null;
  }
}

/** The cache fields of a plugin `state` payload. Anything missing (an older
 *  build) reads as nothing cached, online. */
export function readNativeCacheState(s: unknown): NativeCacheState {
  const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
  const ids = Array.isArray(o.cachedIds) ? o.cachedIds.filter((x): x is string => typeof x === 'string') : [];
  return { cachedIds: ids, offlineStalled: o.offlineStalled === true, offline: o.offline === true };
}

/** One subscriber to the cache state: its own bridge listener only while
 *  no Android backend relays the player's `state` events. */
interface CacheSub {
  emit: (d: unknown) => void;
  live: boolean;
  /** Its own `state` listener (a handle, or the promise of one). */
  direct: Promise<Handle | null> | null;
}

const cacheSubs = new Set<CacheSub>();
/** Android backends relaying `state` (androidBackend); normally one. */
let relays = 0;

function attachDirect(sub: CacheSub): void {
  const p = plugin();
  if (!sub.live || sub.direct || !p || typeof p.addListener !== 'function') return;
  try {
    const h = p.addListener('state', ((d: unknown) => {
      if (sub.live && relays === 0) sub.emit(d);
    }) as (d: never) => void);
    sub.direct = Promise.resolve(h as Handle | Promise<Handle> | null | undefined).then(
      (x) => (x && typeof (x as Handle).remove === 'function' ? (x as Handle) : null),
      () => null,
    );
  } catch {
    sub.direct = null;
  }
}

function detachDirect(sub: CacheSub): void {
  const d = sub.direct;
  sub.direct = null;
  void d?.then((h) => {
    try {
      h?.remove();
    } catch {
      /* the bridge is going away with the WebView */
    }
  });
}

/** The Android backend listens to the player's `state` events anyway (a
 *  position 4 times a second), and hands each one here: the cache state
 *  then needs no listener of its own, and the bridge sends every state
 *  once instead of twice. Returns the stop (the backend going away); with
 *  no relay left, subscribers listen for themselves again. */
export function startNativeStateRelay(): () => void {
  relays += 1;
  if (relays === 1) for (const sub of cacheSubs) detachDirect(sub);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    relays -= 1;
    if (relays === 0) for (const sub of cacheSubs) attachDirect(sub);
  };
}

/** One native `state` event, from the relaying backend. */
export function relayNativeState(d: unknown): void {
  if (relays === 0) return;
  for (const sub of cacheSubs) {
    if (sub.live) sub.emit(d);
  }
}

/** Calls `cb` with the cache state now and whenever the native player
 *  reports. Returns an unsubscribe. A no-op on builds without the plugin. */
export function subscribeNativeCacheState(cb: (s: NativeCacheState) => void): () => void {
  const p = plugin();
  if (!p || typeof p.addListener !== 'function') return () => {};
  const sub: CacheSub = {
    emit: (d) => {
      if (sub.live) cb(readNativeCacheState(d));
    },
    live: true,
    direct: null,
  };
  cacheSubs.add(sub);
  if (relays === 0) attachDirect(sub);
  if (typeof p.getState === 'function') {
    try {
      p.getState().then(sub.emit, () => {});
    } catch {
      /* the events still come */
    }
  }
  return () => {
    sub.live = false;
    cacheSubs.delete(sub);
    detachDirect(sub);
  };
}

/** Test seam: forget every subscriber and relay. */
export function resetNativeCacheRelayForTests(): void {
  cacheSubs.clear();
  relays = 0;
}

/** Where a queue came from: the store's `context` and `baseCount`. */
export interface QueueOrigin {
  context: PlaybackContext | null;
  baseCount: number;
}

/** Where the queue came from, for the native prefetch window (loop-all wraps
 *  at the end of a playlist, not its radio tail). Read from the store at call
 *  time, unless `origin` says otherwise: a tap in a new list hands native the
 *  list BEFORE the store holds it (the user-gesture token must survive), and
 *  that one setQueue is the only one, so it carries the new list's origin. */
export function nativeQueueContext(origin?: QueueOrigin): { context: { type: string } | null; baseCount: number } {
  const st = origin ?? usePlayerStore.getState();
  return {
    context: st.context ? { type: st.context.type } : null,
    baseCount: Number.isFinite(st.baseCount) && st.baseCount > 0 ? st.baseCount : 0,
  };
}
