import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, update: vi.fn().mockResolvedValue(undefined), results: [] as unknown[] }));
vi.mock('@/lib/pocketbase/server', () => ({ createAdminClient: async () => ({ collection: () => ({
  getFirstListItem: async () => { if (!fake.row) throw new Error('missing'); return fake.row; },
  update: fake.update,
}) }) }));
vi.mock('@/lib/sources/youtube', () => ({ searchTracks: async () => fake.results }));
const { replacementVideoId } = await import('./youtubeReplacement');

const track = (sourceId: string, title: string, artist: string, durationSec: number) => ({
  id: `youtube:${sourceId}`, source: 'youtube', sourceId, title, artist, artistId: null,
  album: null, albumId: null, durationSec, artworkUrl: null, streamUrl: `/api/youtube/stream/${sourceId}`,
});

afterEach(() => { fake.row = null; fake.results = []; fake.update.mockReset().mockResolvedValue(undefined); });

describe('replacementVideoId', () => {
  it('remembers an exact song replacement while preserving the original row id', async () => {
    fake.row = { id: 'pb-row', title: 'Lost Song', artist: 'The Band', duration_sec: 210 };
    fake.results = [track('newup000001', 'Lost Song', 'The Band', 217)];
    expect(await replacementVideoId('oldup000001')).toBe('newup000001');
    expect(fake.update).toHaveBeenCalledWith('pb-row', { replacement_video_id: 'newup000001' });
  });

  it('rejects a different song and durations outside the ten second window', async () => {
    fake.row = { id: 'pb-row', title: 'Lost Song', artist: 'The Band', duration_sec: 210 };
    fake.results = [track('wrong000001', 'Other Song', 'The Band', 210), track('long0000001', 'Lost Song', 'The Band', 221)];
    expect(await replacementVideoId('oldup000001')).toBeNull();
    expect(fake.update).not.toHaveBeenCalled();
  });
});
