// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type { Track } from '@/types/track';

// The likes route against a stub PocketBase: what matters here is the sort
// the list asks for and the liked_at/origin a new like is created with
// (pocketbase/pb_hooks/ensure_likes_fields.pb.js).

const listOptions: Record<string, unknown>[] = [];
const created: Record<string, unknown>[] = [];
const getFullList = vi.fn(async (opts: Record<string, unknown>) => {
  listOptions.push(opts);
  return [] as unknown[];
});
const create = vi.fn(async (data: Record<string, unknown>) => {
  created.push(data);
  return { id: 'l1' };
});
const getList = vi.fn(async (page: number, perPage: number, opts: Record<string, unknown>) => {
  listOptions.push({ page, perPage, ...opts });
  return { page, perPage, totalItems: 120, totalPages: Math.ceil(120 / perPage), items: [] as unknown[] };
});
const pb = { collection: () => ({ getFullList, getList, create }) };

const requireUserMock = vi.fn(async () => ({ pb, user: { id: 'u1', email: 'dev@ember.test' } }));
vi.mock('@/lib/auth', () => ({
  requireUser: () => requireUserMock(),
  UnauthorizedError: class UnauthorizedError extends Error {},
  unauthorizedResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/upsertTrack', () => ({
  upsertTrack: vi.fn(async () => 'trk1'),
  upsertCatalogTrack: vi.fn(async () => 'trk1'),
  jsonError: (error: string, status: number) => Response.json({ error }, { status }),
  fromError: (e: unknown) => Response.json({ error: String(e) }, { status: 500 }),
}));
vi.mock('@/lib/logger/withRequestLog', () => ({
  withRequestLog: (_route: string, handler: unknown) => handler,
}));

const { GET, POST } = await import('./route');

const track: Track = {
  id: 'youtube:abcdefghijk',
  source: 'youtube',
  sourceId: 'abcdefghijk',
  title: 'Song',
  artist: 'A',
  artistId: null,
  album: null,
  albumId: null,
  durationSec: 200,
  artworkUrl: null,
  streamUrl: '',
};

const request = (body: unknown) => ({ json: async () => body, headers: new Headers() }) as unknown as NextRequest;

beforeEach(() => {
  listOptions.length = 0;
  created.length = 0;
  getFullList.mockClear();
  getList.mockClear();
  create.mockClear();
});

describe('GET /api/likes', () => {
  it('sorts newest liked_at first, with created as the tie-break', async () => {
    await GET(request(null), {});
    expect(listOptions[0]).toMatchObject({ filter: 'user = "u1"', sort: '-liked_at,-created', expand: 'track' });
  });

  it('returns the expanded tracks', async () => {
    getFullList.mockResolvedValueOnce([
      { liked_at: '2026-06-02 10:00:00.000Z', created: '2026-06-01 10:00:00.000Z', expand: { track: { id: 't1', external_id: 'youtube:abcdefghijk', source: 'youtube', source_id: 'abcdefghijk', title: 'Song' } } },
      { liked_at: '', created: '2026-05-01 10:00:00.000Z', expand: { track: { id: 't2', external_id: 'youtube:bbbbbbbbbbb', source: 'youtube', source_id: 'bbbbbbbbbbb', title: 'Old' } } },
      { expand: { track: null } },
    ]);
    const body = (await (await GET(request(null), {})).json()) as { tracks: (Track & { addedAt: string })[] };
    expect(body.tracks.map((t) => t.id)).toEqual(['youtube:abcdefghijk', 'youtube:bbbbbbbbbbb']);
    // addedAt is when it was liked, or the row's created before liked_at existed.
    expect(body.tracks.map((t) => t.addedAt)).toEqual(['2026-06-02 10:00:00.000Z', '2026-05-01 10:00:00.000Z']);
  });
});

const paged = (query: string) =>
  ({ nextUrl: new URL(`http://localhost/api/likes${query}`), headers: new Headers() }) as unknown as NextRequest;

describe('GET /api/likes?page=', () => {
  it('without a page it is still every liked song (the apps, the car browse tree, the offline download)', async () => {
    await GET(paged(''), {});
    expect(getFullList).toHaveBeenCalledTimes(1);
    expect(getList).not.toHaveBeenCalled();
  });

  it('with a page: just that page, newest first, and the size of the whole list', async () => {
    getList.mockResolvedValueOnce({
      page: 2, perPage: 50, totalItems: 120, totalPages: 3,
      items: [{ liked_at: '2026-06-02 10:00:00.000Z', expand: { track: { id: 't1', external_id: 'youtube:abcdefghijk', source: 'youtube', source_id: 'abcdefghijk', title: 'Song' } } }],
    });
    const body = await (await GET(paged('?page=2&perPage=50'), {})).json();
    expect(getFullList).not.toHaveBeenCalled();
    expect(getList).toHaveBeenCalledWith(2, 50, expect.objectContaining({ filter: 'user = "u1"', sort: '-liked_at,-created', expand: 'track' }));
    expect(body).toMatchObject({ page: 2, perPage: 50, totalItems: 120, totalPages: 3 });
    expect(body.tracks.map((t: Track) => t.id)).toEqual(['youtube:abcdefghijk']);
  });

  it('caps perPage at 100 and falls back to page 1 and 50 a page', async () => {
    await GET(paged('?page=0&perPage=5000'), {});
    await GET(paged('?page=abc'), {});
    expect(listOptions[0]).toMatchObject({ page: 1, perPage: 100 });
    expect(listOptions[1]).toMatchObject({ page: 1, perPage: 50 });
  });
});

describe('POST /api/likes', () => {
  it('stamps liked_at now and origin user', async () => {
    const before = Date.now();
    const res = await POST(request({ track }), {});
    expect(res.status).toBe(201);
    const data = created[0] as { user: string; track: string; liked_at: string; origin: string };
    expect(data).toMatchObject({ user: 'u1', track: 'trk1', origin: 'user' });
    const stamped = Date.parse(data.liked_at);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });

  it('a second like of the same song is not an error', async () => {
    create.mockRejectedValueOnce(Object.assign(new Error('Failed to create record.'), { status: 400, data: { data: { track: { code: 'validation_not_unique', message: 'Value must be unique.' } } } }));
    expect((await POST(request({ track }), {})).status).toBe(201);
  });

  it('any other 400 (a refused write) is an error, not an idempotent like', async () => {
    create.mockRejectedValueOnce(
      Object.assign(new Error('Failed to create record.'), {
        status: 400,
        data: { data: { track: { code: 'validation_missing_rel_records', message: 'Failed to find all relation records with the provided ids.' } } },
      }),
    );
    expect((await POST(request({ track }), {})).status).not.toBe(201);
  });

  it('needs a track', async () => {
    expect((await POST(request({}), {})).status).toBe(400);
  });
});
