import { describe, expect, it, vi } from 'vitest';
import { createAutoCacheDriver } from './driver';
import type { CacheAdapter, CacheEntry } from './adapter';
import { makeTrack } from '@/test-utils/fakeBackend';

/** A song is stored once: a downloaded song is never fetched into the auto
 *  cache (web requests even the song playing), and a cached copy of one is
 *  dropped once it is downloaded, except while it plays. */

const song = (id: string) => makeTrack({ id: `youtube:${id}`, sourceId: id, streamUrl: `/api/youtube/stream/${id}`, durationSec: 10 });
const A = song('aaaaaaaaaaa');
const B = song('bbbbbbbbbbb');
const C = song('ccccccccccc');

function fakeAdapter(cached: string[] = []) {
  const entries = new Map<string, CacheEntry>(cached.map((id, i) => [id, { bytes: 100, lastUsedAt: i }]));
  const prefetch = vi.fn(async (t: { id: string }) => {
    entries.set(t.id, { bytes: 100, lastUsedAt: 9 });
    return { kind: 'done' as const, bytes: 100 };
  });
  const evict = vi.fn(async (ids: string[]) => { for (const id of ids) entries.delete(id); });
  const adapter = {
    kind: 'opfs',
    writesThrough: false,
    entries: () => new Map(entries),
    stats: () => ({ bytes: entries.size * 100, count: entries.size, cap: 1_000_000_000 }),
    has: (id: string) => entries.has(id),
    prefetch,
    evict,
    touch: vi.fn(),
  } as unknown as CacheAdapter;
  return { adapter, prefetch, evict, entries };
}

function drive(adapter: CacheAdapter, downloaded: Set<string>, index = 0) {
  const queue = [A, B, C];
  return createAutoCacheDriver({
    adapter,
    player: () => ({ queue, index, loopMode: 'off', context: null, baseCount: queue.length, playing: true }),
    playback: () => ({ playedSec: 600, bufferedToEnd: true }),
    conditions: () => ({ online: true, metered: false, saveData: false, batterySaver: false }),
    settings: () => ({ enabled: true }),
    now: () => 1_000,
    isLocal: (id) => downloaded.has(id),
  });
}

describe('auto cache and downloads', () => {
  it('never fetches a downloaded song, the one playing included', async () => {
    const { adapter, prefetch } = fakeAdapter();
    const driver = drive(adapter, new Set([A.id, B.id]));
    driver.tick();
    await vi.waitFor(() => expect(prefetch).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(prefetch.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual([C.id]);
    driver.dispose();
  });

  it('without downloads it fetches the song playing first, as before', async () => {
    const { adapter, prefetch } = fakeAdapter();
    const driver = drive(adapter, new Set());
    driver.tick();
    await vi.waitFor(() => expect(prefetch).toHaveBeenCalled());
    expect((prefetch.mock.calls[0][0] as { id: string }).id).toBe(A.id);
    driver.dispose();
  });

  it('drops the cached copy of downloaded songs, but not the one playing', async () => {
    const { adapter, evict, entries } = fakeAdapter([A.id, B.id, C.id]);
    const driver = drive(adapter, new Set([A.id, B.id]), 0);

    expect(await driver.dropDownloaded()).toEqual([B.id]);

    expect(evict).toHaveBeenCalledWith([B.id]);
    expect([...entries.keys()].sort()).toEqual([A.id, C.id]);
    driver.dispose();
  });

  it('drops nothing when no song is downloaded', async () => {
    const { adapter, evict } = fakeAdapter([A.id, B.id]);
    const driver = drive(adapter, new Set());
    expect(await driver.dropDownloaded()).toEqual([]);
    expect(evict).not.toHaveBeenCalled();
    driver.dispose();
  });
});
