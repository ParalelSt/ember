/** useAutoCache with a fake adapter and fake timers: when a prefetch starts,
 *  that only one runs, that it is aborted when the window moves, that
 *  backoff is respected, that offline and the settings stop it, and that a
 *  track start bumps its cached copy. The policy itself is policy.test.ts. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeBackend, makeTrack, type FakeBackend } from '@/test-utils/fakeBackend';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { CacheAdapter, CacheEntry } from '@/lib/autoCache/adapter';
import type { FetchResult } from '@/lib/autoCache/policy';
import type { Track } from '@/types/track';
import { downloadedHere, TICK_MS, useAutoCache } from './useAutoCache';
import { createAndroidCacheAdapter } from '@/lib/autoCache/androidAdapter';
import type { NativeCacheState } from '@/lib/autoCache/native';
import type { BackendKind } from '@/lib/autoCache/select';
import { resetServerReach, serverUnreachable } from '@/lib/playback/serverReach';
import { connectionOk } from '@/lib/connectionBlip';

vi.mock('@/lib/logger/client', () => ({ logger: { breadcrumb: vi.fn(), error: vi.fn() } }));

const t = (n: string) => makeTrack({ id: `upload:${n}`, source: 'upload', sourceId: n, streamUrl: `/api/uploads/${n}/stream`, durationSec: 180 });
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map(t);

interface Pending { track: Track; signal: AbortSignal; resolve: (r: FetchResult) => void }

function makeFakeAdapter() {
  const cached = new Map<string, CacheEntry>();
  const pending: Pending[] = [];
  const a = {
    kind: 'opfs' as const,
    writesThrough: false,
    ready: vi.fn(async () => true),
    has: (id: string) => cached.has(id),
    localSrcFor: (id: string) => (cached.has(id) ? `blob:${id}` : null),
    prefetch: vi.fn((track: Track, signal: AbortSignal) =>
      new Promise<FetchResult>((resolve) => pending.push({ track, signal, resolve }))),
    touch: vi.fn((id: string) => {
      const e = cached.get(id);
      if (e) e.lastUsedAt = Date.now();
    }),
    evict: vi.fn(async (ids: string[]) => { for (const id of ids) cached.delete(id); }),
    entries: () => cached,
    stats: () => ({ bytes: [...cached.values()].reduce((n, e) => n + e.bytes, 0), count: cached.size, cap: 250 * 1024 * 1024 }),
    clear: vi.fn(async () => cached.clear()),
    cached,
    pending,
    started: () => (a.prefetch.mock.calls as [Track, AbortSignal][]).map(([tr]) => tr.id),
    /** Answer the oldest open download. */
    async finish(result: FetchResult) {
      const p = pending.shift()!;
      if (result.kind === 'done') cached.set(p.track.id, { bytes: result.bytes, lastUsedAt: Date.now() });
      await act(async () => { p.resolve(result); });
    },
  };
  return a;
}

let adapter: ReturnType<typeof makeFakeAdapter>;
let backend: FakeBackend & { buffered: boolean | null };

async function mount(onGone?: (id: string) => void) {
  const backendRef = { current: backend };
  const hook = renderHook(() => useAutoCache({
    backendRef,
    backendKind: 'web',
    createAdapter: () => adapter as unknown as CacheAdapter,
    onGone,
  }));
  await act(async () => {});
  return hook;
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  adapter = makeFakeAdapter();
  backend = Object.assign(makeFakeBackend(), { buffered: true as boolean | null });
  backend.getBufferedToEnd = () => backend.buffered;
  backend.currentTime = 0;
  usePlayerStore.setState({ queue: [A, B, C, D], index: 0, isPlaying: true, loopMode: 'off', context: null, baseCount: 4 });
  useSettingsStore.setState({ autoCacheEnabled: true });
  useAutoCacheStore.setState({ online: true, offlineStalled: false, stalledTrackId: null, inFlight: null });
});

afterEach(() => {
  resetServerReach();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useAutoCache', () => {
  it('a song downloaded here drops its auto cache copy, and is not fetched again', async () => {
    useOfflineStore.setState({ webFiles: {}, trackFiles: {} });
    adapter.cached.set(C.id, { bytes: 100, lastUsedAt: 1 });
    const hook = await mount();
    expect(adapter.evict).not.toHaveBeenCalled();

    await act(async () => { useOfflineStore.setState({ webFiles: { [C.id]: 'blob:dl/c', [A.id]: 'blob:dl/a' } }); });

    expect(adapter.evict).toHaveBeenCalledWith([C.id]);
    expect(adapter.cached.has(C.id)).toBe(false);
    backend.currentTime = 16;
    await advance(TICK_MS);
    // A (playing) and C are downloaded: B is the first song to fetch.
    expect(adapter.started()).toEqual([B.id]);
    hook.unmount();
    useOfflineStore.setState({ webFiles: {} });
  });

  it('waits for 15 s of a fully buffered song, then downloads one at a time in window order', async () => {
    const hook = await mount();
    backend.currentTime = 10;
    await advance(TICK_MS);
    expect(adapter.prefetch).not.toHaveBeenCalled();

    backend.currentTime = 16;
    await advance(TICK_MS);
    // Web: the current song first (the audio element does not write through).
    expect(adapter.started()).toEqual([A.id]);
    expect(useAutoCacheStore.getState().inFlight).toBe(A.id);
    await advance(TICK_MS * 3);
    expect(adapter.prefetch).toHaveBeenCalledTimes(1);

    await adapter.finish({ kind: 'done', bytes: 100 });
    expect(adapter.started()).toEqual([A.id, B.id]);
    await adapter.finish({ kind: 'done', bytes: 100 });
    expect(adapter.started()).toEqual([A.id, B.id, C.id]);
    await adapter.finish({ kind: 'done', bytes: 100 });
    // D is past the window of current + 2.
    await advance(TICK_MS);
    expect(adapter.started()).toEqual([A.id, B.id, C.id]);
    expect([...useAutoCacheStore.getState().cachedIds].sort()).toEqual([A.id, B.id, C.id].sort());
    expect(useAutoCacheStore.getState().inFlight).toBeNull();
    hook.unmount();
  });

  it('holds back while the song is still downloading, and falls back to 45 s when the engine cannot tell', async () => {
    const hook = await mount();
    backend.currentTime = 60;
    backend.buffered = false;
    await advance(TICK_MS);
    expect(adapter.prefetch).not.toHaveBeenCalled();

    backend.buffered = null;
    backend.currentTime = 44;
    await advance(TICK_MS);
    expect(adapter.prefetch).not.toHaveBeenCalled();
    backend.currentTime = 45;
    await advance(TICK_MS);
    expect(adapter.started()).toEqual([A.id]);
    hook.unmount();
  });

  it('aborts the download in flight when the window moves away from it', async () => {
    const hook = await mount();
    backend.currentTime = 20;
    await advance(TICK_MS);
    await adapter.finish({ kind: 'done', bytes: 100 });
    await adapter.finish({ kind: 'done', bytes: 100 });
    expect(adapter.started().at(-1)).toBe(C.id);
    const cSignal = adapter.pending[0].signal;

    // The listener jumps to D: C is behind them now.
    act(() => usePlayerStore.setState({ index: 3 }));
    expect(cSignal.aborted).toBe(true);
    expect(adapter.started().at(-1)).toBe(D.id);
    hook.unmount();
  });

  it('respects the backoff after a busy host, and tries again when it ends', async () => {
    const hook = await mount();
    backend.currentTime = 20;
    await advance(TICK_MS);
    await adapter.finish({ kind: 'retry-after', status: 503, seconds: 30 });
    // A waits; the next in the window goes ahead.
    expect(adapter.started()).toEqual([A.id, B.id]);
    await adapter.finish({ kind: 'done', bytes: 100 });
    await adapter.finish({ kind: 'done', bytes: 100 });
    expect(adapter.started()).toEqual([A.id, B.id, C.id]);
    await advance(20_000);
    expect(adapter.prefetch).toHaveBeenCalledTimes(3);
    await advance(10_000);
    expect(adapter.started()).toEqual([A.id, B.id, C.id, A.id]);
    hook.unmount();
  });

  it('tells the player about a 410, so the song is greyed before it is reached', async () => {
    const onGone = vi.fn();
    const hook = await mount(onGone);
    backend.currentTime = 20;
    await advance(TICK_MS);
    await adapter.finish({ kind: 'gone' });
    expect(onGone).toHaveBeenCalledWith(A.id);
    await adapter.finish({ kind: 'failed' });
    expect(onGone).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('drops a song after a 410 for the rest of the session', async () => {
    const hook = await mount();
    backend.currentTime = 20;
    await advance(TICK_MS);
    await adapter.finish({ kind: 'gone' });
    await adapter.finish({ kind: 'done', bytes: 100 });
    await adapter.finish({ kind: 'done', bytes: 100 });
    await advance(10 * 60_000);
    expect(adapter.started().filter((id) => id === A.id)).toHaveLength(1);
    hook.unmount();
  });

  it('stops when the connection drops (costing no attempt) and picks up again when it returns', async () => {
    const hook = await mount();
    backend.currentTime = 20;
    await advance(TICK_MS);
    const first = adapter.pending[0].signal;

    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(first.aborted).toBe(true);
    expect(useAutoCacheStore.getState().online).toBe(false);
    await advance(TICK_MS * 4);
    expect(adapter.prefetch).toHaveBeenCalledTimes(1);

    act(() => { window.dispatchEvent(new Event('online')); });
    expect(useAutoCacheStore.getState().online).toBe(true);
    expect(adapter.started()).toEqual([A.id, A.id]);
    hook.unmount();
  });

  it('a server found unreachable stays offline whatever the browser says, until it answers', async () => {
    const hook = await mount();
    act(() => { serverUnreachable(); });
    expect(useAutoCacheStore.getState().online).toBe(false);
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(useAutoCacheStore.getState().online).toBe(false);
    act(() => { connectionOk(); });
    expect(useAutoCacheStore.getState().online).toBe(true);
    hook.unmount();
  });

  it('does nothing while the setting is off, and starts when it is turned on', async () => {
    useSettingsStore.setState({ autoCacheEnabled: false });
    const hook = await mount();
    backend.currentTime = 20;
    await advance(TICK_MS * 2);
    expect(adapter.prefetch).not.toHaveBeenCalled();

    act(() => useSettingsStore.getState().setAutoCacheEnabled(true));
    expect(adapter.started()).toEqual([A.id]);

    act(() => useSettingsStore.getState().setAutoCacheEnabled(false));
    expect(adapter.pending[0].signal.aborted).toBe(true);
    hook.unmount();
  });

  it('runs on mobile data, whatever an older build stored about it', async () => {
    const conn = Object.assign(new EventTarget(), { type: 'cellular', saveData: false });
    Object.defineProperty(navigator, 'connection', { configurable: true, get: () => conn });
    // A leftover of the old "Also on mobile data" setting means nothing.
    useSettingsStore.setState({ autoCacheOnMetered: false } as never);
    try {
      const hook = await mount();
      backend.currentTime = 20;
      await advance(TICK_MS);
      expect(adapter.started()).toEqual([A.id]);
      hook.unmount();
    } finally {
      Object.defineProperty(navigator, 'connection', { configurable: true, get: () => undefined });
    }
  });

  it('Data Saver still holds it back on mobile data', async () => {
    const conn = Object.assign(new EventTarget(), { type: 'cellular', saveData: true });
    Object.defineProperty(navigator, 'connection', { configurable: true, get: () => conn });
    try {
      const hook = await mount();
      backend.currentTime = 20;
      await advance(TICK_MS * 2);
      expect(adapter.prefetch).not.toHaveBeenCalled();
      hook.unmount();
    } finally {
      Object.defineProperty(navigator, 'connection', { configurable: true, get: () => undefined });
    }
  });

  it('bumps a cached song when it starts playing', async () => {
    adapter.cached.set(B.id, { bytes: 100, lastUsedAt: 1 });
    const hook = await mount();
    act(() => usePlayerStore.setState({ index: 1 }));
    expect(adapter.touch).toHaveBeenCalledWith(B.id);
    hook.unmount();
  });

  it('publishes the adapter as unsupported when it is not ready, and never downloads', async () => {
    adapter.ready.mockResolvedValue(false);
    const hook = await mount();
    backend.currentTime = 60;
    await advance(TICK_MS * 2);
    expect(useAutoCacheStore.getState().supported).toBe(false);
    expect(adapter.prefetch).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('an app engine whose adapter is not ready says the app needs updating', async () => {
    adapter.ready.mockResolvedValue(false);
    const backendRef = { current: backend };
    const hook = renderHook(() => useAutoCache({
      backendRef,
      backendKind: 'tauri-native',
      createAdapter: () => adapter as unknown as CacheAdapter,
    }));
    await act(async () => {});
    expect(useAutoCacheStore.getState().supported).toBe(false);
    expect(useAutoCacheStore.getState().needsAppUpdate).toBe(true);
    hook.unmount();
  });
});

describe('useAutoCache on the Android engine', () => {
  function native() {
    let cb: ((s: NativeCacheState) => void) | null = null;
    const deps = {
      available: () => true,
      stats: vi.fn(async () => ({ bytes: 4_000_000, count: 1, cap: 300 * 1024 * 1024 })),
      clear: vi.fn(async () => null),
      setSettings: vi.fn(async () => true),
      subscribeState: (f: (s: NativeCacheState) => void) => {
        cb = f;
        f({ cachedIds: [], offline: false, offlineStalled: false });
        return () => { cb = null; };
      },
    };
    return {
      deps,
      emit: (s: Partial<NativeCacheState>) => act(() => { cb?.({ cachedIds: [], offline: false, offlineStalled: false, ...s }); }),
      live: () => cb !== null,
    };
  }

  async function mountAndroid(n: ReturnType<typeof native>) {
    const a = createAndroidCacheAdapter(n.deps);
    const hook = renderHook(() => useAutoCache({
      backendRef: { current: backend },
      backendKind: 'android' as BackendKind,
      createAdapter: () => a,
    }));
    await act(async () => {});
    return hook;
  }

  it('hands the setting to native now and whenever it changes, and never downloads from JS', async () => {
    const n = native();
    const hook = await mountAndroid(n);
    expect(n.deps.setSettings).toHaveBeenLastCalledWith({ capGb: 2, enabled: true, dataSaver: false });
    act(() => { useSettingsStore.setState({ autoCacheEnabled: false }); });
    expect(n.deps.setSettings).toHaveBeenLastCalledWith({ capGb: 2, enabled: false, dataSaver: false });
    expect(useAutoCacheStore.getState().supported).toBe(true);
    expect(useAutoCacheStore.getState().stats.bytes).toBe(4_000_000);
    hook.unmount();
    expect(n.live()).toBe(false);
  });

  it('hands Data saver to the Android app when it is turned on', async () => {
    const w = window as unknown as { Capacitor?: unknown };
    w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
    try {
      useSettingsStore.setState({ autoCacheEnabled: true, dataSaver: false });
      const n = native();
      const hook = await mountAndroid(n);
      expect(n.deps.setSettings).toHaveBeenLastCalledWith({ capGb: 2, enabled: true, dataSaver: false });
      act(() => { useSettingsStore.getState().setDataSaver(true); });
      expect(n.deps.setSettings).toHaveBeenLastCalledWith({ capGb: 2, enabled: true, dataSaver: true });
      hook.unmount();
    } finally {
      delete w.Capacitor;
      useSettingsStore.setState({ dataSaver: false });
    }
  });

  it('defers migration until online and paused, then runs once', async () => {
    const bridge = await import('@/lib/autoCache/native');
    const migrate = vi.spyOn(bridge, 'backfillCachedTracks').mockResolvedValue();
    const n = native();
    const hook = await mountAndroid(n);
    await advance(15_000);
    await n.emit({ offline: true });
    act(() => usePlayerStore.setState({ isPlaying: false }));
    await advance(15_000);
    expect(migrate).not.toHaveBeenCalled();
    await n.emit({ offline: false });
    await advance(45_000);
    await vi.dynamicImportSettled();
    expect(migrate).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('mirrors the native offline state into the badge store', async () => {
    const n = native();
    const hook = await mountAndroid(n);

    await n.emit({ cachedIds: [B.id], offline: true });
    expect(useAutoCacheStore.getState().online).toBe(false);
    expect(useAutoCacheStore.getState().offlineStalled).toBe(false);
    expect(useAutoCacheStore.getState().cachedIds.has(B.id)).toBe(true);

    await n.emit({ cachedIds: [B.id], offline: true, offlineStalled: true });
    expect(useAutoCacheStore.getState().offlineStalled).toBe(true);
    expect(useAutoCacheStore.getState().stalledTrackId).toBe(A.id);

    await n.emit({ cachedIds: [B.id], offline: false, offlineStalled: false });
    expect(useAutoCacheStore.getState().online).toBe(true);
    expect(useAutoCacheStore.getState().offlineStalled).toBe(false);
    hook.unmount();
  });
});

it('records plays newest first, skipping paused selections and duplicate plays', async () => {
  const { useRecentSongs } = await import('@/stores/useRecentSongs');
  useRecentSongs.setState({ songs: [] });
  const hook = await mount();
  act(() => usePlayerStore.setState({ index: 1, isPlaying: false }));
  expect(useRecentSongs.getState().songs).toEqual([A]);
  act(() => usePlayerStore.setState({ isPlaying: true }));
  act(() => usePlayerStore.setState({ index: 0 }));
  expect(useRecentSongs.getState().songs).toEqual([A, B]);
  hook.unmount();
});

describe('downloadedHere', () => {
  afterEach(() => useOfflineStore.setState({ webFiles: {}, trackFiles: {} }));

  it('a browser-storage download counts on web and Android, not on desktop (its engine streams it, so the cache copy stays)', () => {
    useOfflineStore.setState({ webFiles: { s1: 'blob:dl/s1' }, trackFiles: {} });
    expect(downloadedHere('s1', 'web')).toBe(true);
    expect(downloadedHere('s1', 'capacitor')).toBe(true);
    expect(downloadedHere('s1', 'tauri-native')).toBe(false);
  });

  it('an app-file download counts everywhere', () => {
    useOfflineStore.setState({ webFiles: {}, trackFiles: { s2: { path: '/x' } as never } });
    expect(downloadedHere('s2', 'android')).toBe(true);
    expect(downloadedHere('s2', 'tauri-native')).toBe(true);
  });
});
