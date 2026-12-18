import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearNativeCache,
  nativeAutoCacheAvailable,
  nativeCacheStats,
  nativeCachedTracks,
  backfillCachedTracks,
  nativeQueueContext,
  readNativeCacheState,
  resetNativeCacheRelayForTests,
  setNativeAutoCache,
  subscribeNativeCacheState,
} from './native';
import { createAndroidBackend } from '../playback/androidBackend';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { makeFakeEvents, makeTrack } from '@/test-utils/fakeBackend';

vi.mock('@/lib/logger/client', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

// The Android app's auto cache from the web side: settings go down, cache
// state comes up, and an app build without the methods is a quiet no-op.

type Listener = (d: unknown) => void;

function install(methods: Record<string, unknown>) {
  const listeners = new Map<string, Listener[]>();
  const removed: string[] = [];
  const plugin: Record<string, unknown> = {
    addListener: vi.fn((event: string, cb: Listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), cb]);
      return Promise.resolve({ remove: () => removed.push(event) });
    }),
    getState: vi.fn(() => new Promise(() => {})),
    ...methods,
  };
  (window as unknown as { Capacitor: unknown }).Capacitor = { Plugins: { EmberPlayer: plugin } };
  return {
    plugin,
    removed,
    emit: (event: string, d: unknown) => listeners.get(event)?.forEach((cb) => cb(d)),
  };
}

afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  resetNativeCacheRelayForTests();
});

describe('native auto cache: an app build without it', () => {
  it('reports unavailable and every call is a no-op', async () => {
    install({});
    expect(nativeAutoCacheAvailable()).toBe(false);
    await expect(setNativeAutoCache({ enabled: true })).resolves.toBe(false);
    await expect(nativeCacheStats()).resolves.toBeNull();
    await expect(clearNativeCache()).resolves.toBeNull();
  });

  it('outside the app (no Capacitor at all) too', async () => {
    expect(nativeAutoCacheAvailable()).toBe(false);
    await expect(setNativeAutoCache({ enabled: true })).resolves.toBe(false);
    const cb = vi.fn();
    subscribeNativeCacheState(cb)();
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('native auto cache: settings and stats', () => {
  it('hands the setting to setAutoCache, with mobile data always on for older app builds', async () => {
    const setAutoCache = vi.fn().mockResolvedValue({ enabled: false });
    install({ setAutoCache });
    expect(nativeAutoCacheAvailable()).toBe(true);
    await expect(setNativeAutoCache({ enabled: false })).resolves.toBe(true);
    // A build that still has the mobile data setting (off by default there)
    // gets it on; newer builds ignore it.
    expect(setAutoCache).toHaveBeenCalledWith({ enabled: false, onMetered: true });
  });

  it('a bridge error resolves false instead of throwing', async () => {
    install({ setAutoCache: vi.fn().mockRejectedValue(new Error('gone')) });
    await expect(setNativeAutoCache({ enabled: true })).resolves.toBe(false);
  });

  it('reads stats, and the stats after a clear', async () => {
    install({
      setAutoCache: vi.fn(),
      cacheStats: vi.fn().mockResolvedValue({ bytes: 34_000_000, count: 9, cap: 314_572_800, appBytes: 5e8, diskTotal: 1e10, diskFree: 0 }),
      clearCache: vi.fn().mockResolvedValue({ bytes: 0, count: 0, cap: 314_572_800 }),
    });
    await expect(nativeCacheStats()).resolves.toEqual({ bytes: 34_000_000, count: 9, cap: 314_572_800, appBytes: 5e8, diskTotal: 1e10, diskFree: 0 });
    await expect(clearNativeCache()).resolves.toEqual({ bytes: 0, count: 0, cap: 314_572_800 });
  });

  it('garbage from the bridge reads as zeros, not NaN', async () => {
    install({ cacheStats: vi.fn().mockResolvedValue({ bytes: 'x', count: -1 }) });
    await expect(nativeCacheStats()).resolves.toEqual({ bytes: 0, count: 0, cap: 0 });
  });
});

describe('native auto cache: state from the player', () => {
  it('parses the state fields, defaulting what an older build leaves out', () => {
    expect(readNativeCacheState({ cachedIds: ['youtube:b', 3], offlineStalled: true, offline: true })).toEqual({
      cachedIds: ['youtube:b'],
      offlineStalled: true,
      offline: true,
    });
    expect(readNativeCacheState({ playing: true })).toEqual({ cachedIds: [], offlineStalled: false, offline: false });
    expect(readNativeCacheState(null)).toEqual({ cachedIds: [], offlineStalled: false, offline: false });
  });

  it('subscribes to state events, catches up once, and unsubscribes', async () => {
    const n = install({
      setAutoCache: vi.fn(),
      getState: vi.fn().mockResolvedValue({ cachedIds: ['youtube:a'], offlineStalled: false, offline: false }),
    });
    const cb = vi.fn();
    const off = subscribeNativeCacheState(cb);
    await Promise.resolve();
    await Promise.resolve();
    expect(cb).toHaveBeenLastCalledWith({ cachedIds: ['youtube:a'], offlineStalled: false, offline: false });
    n.emit('state', { cachedIds: ['youtube:a', 'youtube:b'], offlineStalled: true, offline: true });
    expect(cb).toHaveBeenLastCalledWith({ cachedIds: ['youtube:a', 'youtube:b'], offlineStalled: true, offline: true });
    off();
    await Promise.resolve();
    expect(n.removed).toEqual(['state']);
    n.emit('state', { cachedIds: [] });
    expect(cb).toHaveBeenCalledTimes(2);
  });
});

describe('one state listener for the player and the auto cache', () => {
  const stateListeners = (n: ReturnType<typeof install>) =>
    (n.plugin.addListener as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'state').length;
  const tick = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it('with the Android backend listening, the cache adds no listener of its own and still hears every state', async () => {
    const n = install({ setAutoCache: vi.fn() });
    const events = makeFakeEvents();
    const b = createAndroidBackend(events);
    expect(stateListeners(n)).toBe(1);
    const cb = vi.fn();
    const off = subscribeNativeCacheState(cb);
    expect(stateListeners(n)).toBe(1);
    n.emit('state', { playing: true, index: 0, position: 3, duration: 200, cachedIds: ['youtube:a'], offline: false });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenLastCalledWith({ cachedIds: ['youtube:a'], offlineStalled: false, offline: false });
    expect(events.onTime).toHaveBeenCalledWith(3);
    off();
    n.emit('state', { playing: true, index: 0, position: 4, duration: 200, cachedIds: [] });
    expect(cb).toHaveBeenCalledTimes(1);
    b.destroy();
  });

  it('a cache subscribed before the backend drops its own listener once the backend relays', async () => {
    const n = install({ setAutoCache: vi.fn() });
    const cb = vi.fn();
    const off = subscribeNativeCacheState(cb);
    await tick();
    expect(stateListeners(n)).toBe(1);
    const b = createAndroidBackend(makeFakeEvents());
    await tick();
    expect(n.removed).toEqual(['state']);
    n.emit('state', { playing: false, index: 0, position: 0, duration: 0, cachedIds: ['youtube:z'] });
    // Once only, through the backend (the removed fake listener still fires here).
    expect(cb).toHaveBeenCalledTimes(1);
    b.destroy();
    off();
  });

  it('with the backend gone, the cache listens for itself again', async () => {
    const n = install({ setAutoCache: vi.fn() });
    const b = createAndroidBackend(makeFakeEvents());
    const cb = vi.fn();
    const off = subscribeNativeCacheState(cb);
    b.destroy();
    await tick();
    expect(stateListeners(n)).toBe(2);
    n.emit('state', { cachedIds: ['youtube:c'] });
    expect(cb).toHaveBeenLastCalledWith({ cachedIds: ['youtube:c'], offlineStalled: false, offline: false });
    off();
  });
});

describe('androidBackend.setQueue carries the queue context', () => {
  it('sends context type and baseCount from the store', () => {
    const n = install({ setQueue: vi.fn().mockResolvedValue(undefined) });
    usePlayerStore.setState({ context: { type: 'playlist', playlistId: 'p1', playlistName: 'Road' }, baseCount: 12 });
    const b = createAndroidBackend(makeFakeEvents());
    b.setQueue!([], 0, true);
    expect(n.plugin.setQueue).toHaveBeenCalledWith({ tracks: [], index: 0, play: true, context: { type: 'playlist' }, baseCount: 12 });
  });

  it('a queue origin passed in wins over the store (a tap sends before the store has the new list)', () => {
    const n = install({ setQueue: vi.fn().mockResolvedValue(undefined) });
    usePlayerStore.setState({ context: { type: 'playlist', playlistId: 'p1', playlistName: 'Road' }, baseCount: 12 });
    const b = createAndroidBackend(makeFakeEvents());
    b.setQueue!([], 0, true, { context: { type: 'album', albumId: 'a1' } as never, baseCount: 3 });
    expect(n.plugin.setQueue).toHaveBeenCalledWith({ tracks: [], index: 0, play: true, context: { type: 'album' }, baseCount: 3 });
  });

  it('no context means none, and a bad baseCount means 0', () => {
    usePlayerStore.setState({ context: null, baseCount: -4 });
    expect(nativeQueueContext()).toEqual({ context: null, baseCount: 0 });
  });
});

it('passes the device cap and reads the full offline index', async () => {
  const setAutoCache = vi.fn();
  const tracks = [{ id: 'outside', title: 'Song', artist: 'Band', artworkUrl: '/art', durationSec: 42 }];
  const stats = { bytes: 42, count: 1, cap: 5 * 1024 ** 3, cachedIds: ['outside'], tracks, recent: tracks };
  const cachedTracks = vi.fn(async () => ({ tracks, recent: tracks }));
  install({ setAutoCache, cachedTracks, cacheStats: async () => stats });
  await setNativeAutoCache({ enabled: true, capGb: 5 });
  expect(setAutoCache).toHaveBeenCalledWith({ enabled: true, capGb: 5, onMetered: true });
  expect(await nativeCacheStats()).toEqual({ bytes: 42, count: 1, cap: stats.cap, cachedIds: ['outside'] });
  expect(cachedTracks).not.toHaveBeenCalled();
  expect(await nativeCachedTracks()).toEqual({ tracks, recent: tracks });
  expect(cachedTracks).toHaveBeenCalledWith({ limit: 50 });
});

it('backfills at most 100 ids in small groups and skips failed lookups', async () => {
  const ids = Array.from({ length: 105 }, (_, i) => 'youtube:' + i);
  const saveCachedTracks = vi.fn();
  install({ missingCachedTracks: async () => ({ ids }), saveCachedTracks });
  const lookup = vi.fn(async (id: string) => {
    if (id === '2') throw Error();
    return { track: makeTrack({ id: 'youtube:' + id }) };
  });
  await backfillCachedTracks(() => true, { getTrack: lookup, listUploads: vi.fn() });
  expect(lookup).toHaveBeenCalledTimes(100);
  const batches = saveCachedTracks.mock.calls.map(([o]) => o.tracks);
  expect(batches.flat()).toHaveLength(99);
  expect(batches.every(b => b.length <= 5)).toBe(true);
});

it('reads uploads once and only saves matching cached ids', async () => {
  const saveCachedTracks = vi.fn();
  const ids = ['upload:a', 'upload:b'];
  const tracks = [...ids, 'upload:c'].map(id => makeTrack({ id }));
  const listUploads = vi.fn(async () => ({ tracks }));
  install({ missingCachedTracks: async () => ({ ids }), saveCachedTracks });
  await backfillCachedTracks(() => true, { getTrack: vi.fn(), listUploads });
  expect(listUploads).toHaveBeenCalledTimes(1);
  expect(saveCachedTracks).toHaveBeenCalledWith({ tracks: tracks.slice(0, 2) });
});
