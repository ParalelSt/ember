import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { connectivityStore } from '@/stores/useConnectivity';
import type { PinStatus } from '@/lib/offlineNative';
import { logger } from './client';
import { connectivityCrumb, downloadReason, installStoreCrumbs, noteDownloadEnd, offlineCrumbs } from './crumbs';

type Slice = Parameters<typeof offlineCrumbs>[0];
const base = (over: Partial<Slice> = {}): Slice => ({
  downloaded: [], inFlight: {}, pinModes: {}, totalBytes: 0, hydrated: true, pins: [], ...over,
});
const pin = (over: Partial<PinStatus>): PinStatus => ({
  id: 'p1', name: 'Private name', total: 10, done: 0, failed: 0, downloading: true, trackIds: [], ...over,
});

describe('offlineCrumbs', () => {
  it('a download that starts and finishes: ids, counts and bytes, never the name', () => {
    const a = base();
    const b = base({ inFlight: { p1: { current: 0, total: 12, trackTitle: 'Secret song' } } });
    const c = base({ downloaded: ['p1'], totalBytes: 5000 });
    expect(offlineCrumbs(a, b, new Map())).toEqual([{ message: 'download.start', data: { id: 'p1', tracks: 12 } }]);
    expect(offlineCrumbs(b, c, new Map())).toEqual([{ message: 'download.finish', data: { id: 'p1', tracks: 12, bytes: 5000 } }]);
    expect(JSON.stringify([offlineCrumbs(a, b, new Map()), offlineCrumbs(b, c, new Map())])).not.toContain('Secret');
  });

  it('a browser download that fails or is stopped carries its reason code', () => {
    const flying = base({ inFlight: { p1: { current: 3, total: 12, trackTitle: '' } } });
    const reasons = new Map([['p1', 'storage']]);
    expect(offlineCrumbs(flying, base(), reasons)).toEqual([
      { message: 'download.fail', data: { id: 'p1', reason: 'storage', done: 3, tracks: 12 } },
    ]);
    expect(reasons.size).toBe(0);
    expect(offlineCrumbs(flying, base(), new Map([['p1', 'stopped']]))[0]).toMatchObject({ message: 'download.stop', data: { id: 'p1', done: 3 } });
    const stopping = base({ inFlight: { p1: { current: 3, total: 12, trackTitle: '', stopping: true } } });
    expect(offlineCrumbs(stopping, base(), new Map())[0].message).toBe('download.stop');
  });

  it('a native pin that fails says why; one that is unpinned mid-download reads as stopped', () => {
    const flying = base({ pins: [pin({})], inFlight: { p1: { current: 2, total: 10, trackTitle: '' } } });
    const failed = base({ pins: [pin({ downloading: false, done: 2, failed: 1, failedReason: 'auth' })] });
    expect(offlineCrumbs(flying, failed, new Map())).toEqual([
      { message: 'download.fail', data: { id: 'p1', reason: 'auth', done: 2, tracks: 10, failed: 1 } },
    ]);
    expect(offlineCrumbs(flying, base(), new Map())[0].message).toBe('download.stop');
  });

  it('removing one, clearing all, and a pin mode change', () => {
    expect(offlineCrumbs(base({ downloaded: ['p1', 'p2'] }), base({ downloaded: ['p2'] }), new Map()))
      .toEqual([{ message: 'download.remove', data: { id: 'p1' } }]);
    expect(offlineCrumbs(base({ downloaded: ['p1', 'p2'], totalBytes: 900 }), base(), new Map()))
      .toEqual([{ message: 'download.clear', data: { count: 2, bytes: 900 } }]);
    expect(offlineCrumbs(base(), base({ pinModes: { p1: 'some' } }), new Map()))
      .toEqual([{ message: 'download.mode', data: { id: 'p1', mode: 'some' } }]);
    // Cleared after a remove: not a change the user made.
    expect(offlineCrumbs(base({ pinModes: { p1: 'some' } }), base(), new Map())).toEqual([]);
  });

  it('nothing before hydration (the persisted copy or the first native status)', () => {
    expect(offlineCrumbs(base({ hydrated: false }), base({ downloaded: ['p1'] }), new Map())).toEqual([]);
  });
});

describe('downloadReason', () => {
  it('maps errors to short codes', () => {
    expect(downloadReason(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('stopped');
    expect(downloadReason(Object.assign(new Error('x'), { name: 'QuotaExceededError' }))).toBe('storage');
    expect(downloadReason(Object.assign(new Error('x'), { status: 502 }))).toBe('http');
    expect(downloadReason(new Error('Playlist is empty'))).toBe('empty');
    expect(downloadReason('weird')).toBe('error');
  });
});

describe('connectivityCrumb', () => {
  it('names the new state and how long the old one lasted', () => {
    expect(connectivityCrumb('online', 'server-down', 10)).toEqual({ message: 'connection server-down', data: { from: 'online', ms: 10 } });
    expect(connectivityCrumb('online', 'online', 10)).toBeNull();
  });
});

describe('installStoreCrumbs', () => {
  let off: () => void = () => {};
  beforeEach(() => {
    useOfflineStore.setState({ downloaded: [], inFlight: {}, pinModes: {}, totalBytes: 0, hydrated: true, pins: [] });
    connectivityStore.setState({ status: 'online' });
  });
  afterEach(() => off());

  it('logs store changes into the ring; an outage is a warning with its length at the end', () => {
    let t = 1000;
    off = installStoreCrumbs(() => t);
    const store = useOfflineStore.getState();
    store.beginDownload('p1', 4);
    noteDownloadEnd('p1', Object.assign(new Error('nope'), { name: 'QuotaExceededError' }));
    store.failDownload('p1');
    connectivityStore.setState({ status: 'server-down' });
    t = 61_000;
    connectivityStore.setState({ status: 'online' });

    const mine = logger.snapshot().current.filter((e) => e.category === 'offline' || e.category === 'network');
    expect(mine.map((e) => [e.category, e.level, e.message])).toEqual([
      ['offline', 'info', 'download.start'],
      ['offline', 'info', 'download.fail'],
      ['network', 'warn', 'connection server-down'],
      ['network', 'info', 'connection online'],
    ]);
    expect(mine[1].data).toMatchObject({ reason: 'storage' });
    expect(mine[3].data).toEqual({ from: 'server-down', ms: 60_000 });
    expect(mine.every((e) => e.kind === 'breadcrumb')).toBe(true);
  });
});

describe('player crumbs', () => {
  it('shuffle and loop changes', async () => {
    const { playerModeCrumbs } = await import('./crumbs');
    expect(playerModeCrumbs({ shuffle: false, loopMode: 'off' }, { shuffle: true, loopMode: 'all' })).toEqual([
      { message: 'shuffle', data: { on: true } },
      { message: 'loop', data: { mode: 'all' } },
    ]);
    expect(playerModeCrumbs({ shuffle: true, loopMode: 'one' }, { shuffle: true, loopMode: 'one' })).toEqual([]);
  });

  it('the installed listener logs a shuffle toggle from the store', () => {
    const off = installStoreCrumbs();
    try {
      usePlayerStore.setState({ shuffle: false, loopMode: 'off' });
      usePlayerStore.getState().toggleShuffle();
      usePlayerStore.getState().cycleLoopMode();
      const last = logger.snapshot().current.filter((e) => e.category === 'playback').slice(-2);
      expect(last.map((e) => e.message)).toEqual(['shuffle', 'loop']);
      expect(last[0].data).toEqual({ on: true });
    } finally {
      off();
    }
  });

  it('queue and skip crumbs carry ids and counts only', async () => {
    const { queueCrumb, skipCrumb } = await import('./crumbs');
    usePlayerStore.setState({ queue: [{ id: 'youtube:x', title: 'Hidden title' } as never], index: 0 });
    queueCrumb({ type: 'search' }, 1, 0);
    skipCrumb('next', 'error');
    const [q, s] = logger.snapshot().current.slice(-2);
    expect(q).toMatchObject({ category: 'playback', message: 'queue replaced', data: { context: 'search', length: 1, at: 0 } });
    expect(s).toMatchObject({ message: 'skip next', data: { reason: 'error', trackId: 'youtube:x' } });
    expect(JSON.stringify([q, s])).not.toContain('Hidden');
  });
});

describe('searchCrumbData', () => {
  it('the query length and the counts, never the words', async () => {
    const { searchCrumbData } = await import('./crumbs');
    const data = searchCrumbData('secret words', { uploads: [], artists: [1, 2], songs: [1, 2, 3], videos: null, error: null });
    expect(data).toEqual({ length: 12, uploads: 0, artists: 2, songs: 3, videos: 0 });
    expect(searchCrumbData('abc', null, 429)).toMatchObject({ length: 3, failed: 429 });
    expect(JSON.stringify(data)).not.toContain('secret');
  });
});
