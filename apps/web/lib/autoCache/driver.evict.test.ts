import { describe, expect, it, vi } from 'vitest';
import { createAutoCacheDriver } from './driver';
import type { CacheAdapter, CacheEntry } from './adapter';
import { makeTrack } from '@/test-utils/fakeBackend';

/** Eviction before a prefetch goes by play count and recency together
 *  (policy evictionScore): a song played often stays even when it was not
 *  played lately; a song heard once goes first. */

const DAY = 24 * 60 * 60 * 1000;
const song = (id: string) => makeTrack({ id: `youtube:${id}`, sourceId: id, streamUrl: `/api/youtube/stream/${id}`, durationSec: 0.05 });
const [A, B] = [song('aaaaaaaaaaa'), song('bbbbbbbbbbb')];

function fakeAdapter(start: Record<string, CacheEntry>) {
  const entries = new Map(Object.entries(start));
  const evict = vi.fn(async (ids: string[]) => { for (const id of ids) entries.delete(id); });
  const adapter = {
    kind: 'opfs',
    writesThrough: false,
    entries: () => new Map(entries),
    // Room for two 1000-byte songs.
    stats: () => ({ bytes: [...entries.values()].reduce((n, e) => n + e.bytes, 0), count: entries.size, cap: 2000 }),
    has: (id: string) => entries.has(id),
    prefetch: vi.fn(async (t: { id: string }) => {
      entries.set(t.id, { bytes: 1000, lastUsedAt: 30 * DAY, plays: 0 });
      return { kind: 'done' as const, bytes: 1000 };
    }),
    evict,
    touch: vi.fn(),
  } as unknown as CacheAdapter;
  return { adapter, evict };
}

describe('auto cache eviction order', () => {
  it('evicts the song heard once before the favourite not played for weeks', async () => {
    const { adapter, evict } = fakeAdapter({
      'youtube:fav': { bytes: 1000, lastUsedAt: 1 * DAY, plays: 6 },
      'youtube:once': { bytes: 1000, lastUsedAt: 20 * DAY, plays: 1 },
    });
    const driver = createAutoCacheDriver({
      adapter,
      player: () => ({ queue: [A, B], index: 0, loopMode: 'off', context: null, baseCount: 2, playing: true }),
      playback: () => ({ playedSec: 600, bufferedToEnd: true }),
      conditions: () => ({ online: true, metered: false, saveData: false, batterySaver: false }),
      settings: () => ({ enabled: true }),
      now: () => 30 * DAY,
    });
    driver.tick();
    await vi.waitFor(() => expect(evict).toHaveBeenCalled());
    expect(evict.mock.calls[0][0]).toEqual(['youtube:once']);
    driver.dispose();
  });
});
