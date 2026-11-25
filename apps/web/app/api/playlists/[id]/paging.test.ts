// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import PocketBase from 'pocketbase';
import type { NextRequest } from 'next/server';
import { BASE, createHttpWorld } from '@/test-utils/fakePbHttp';

// GET /api/playlists/[id] used to read and expand every song before it
// answered, so a 3000-song playlist took seconds to open. It now serves one
// page (?page=&perPage=) with the total, and /ids gives the whole order
// cheaply. No page param keeps the old full answer for old app versions.

let world = createHttpWorld();
const me = 'alice00000000001';

const userClient = () => {
  const pb = new PocketBase(BASE);
  pb.authStore.save(`token-of-${me}`, { id: me } as never);
  return pb;
};
vi.mock('@/lib/auth', () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
  unauthorizedResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
  requireUser: async () => ({ pb: userClient(), user: { id: me, email: '', isAdmin: false } }),
}));
vi.mock('@/lib/pocketbase/server', () => ({
  createCatalogClient: async () => userClient(),
  createClient: async () => userClient(),
}));
vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_n: string, h: unknown) => h }));
vi.mock('@/lib/logger/server', () => ({ serverLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const route = await import('./route');
const idsRoute = await import('./ids/route');

type Body = { tracks: { id: string; title: string; artist?: string }[]; totalItems?: number; page?: number; perPage?: number; playlist?: { name: string } };
async function get(playlistId: string, query = ''): Promise<Body> {
  const req = { nextUrl: new URL(`http://ember.test/api/playlists/${playlistId}${query}`), headers: new Headers() } as unknown as NextRequest;
  const res = await (route.GET as unknown as (r: NextRequest, c: unknown) => Promise<Response>)(req, { params: Promise.resolve({ id: playlistId }) });
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}
async function ids(playlistId: string): Promise<Body> {
  const req = { nextUrl: new URL(`http://ember.test/api/playlists/${playlistId}/ids`), headers: new Headers() } as unknown as NextRequest;
  const res = await (idsRoute.GET as unknown as (r: NextRequest, c: unknown) => Promise<Response>)(req, { params: Promise.resolve({ id: playlistId }) });
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}

function bigPlaylist(songs: number) {
  world = createHttpWorld();
  world.addUser(me);
  vi.stubGlobal('fetch', vi.fn(world.fetch));
  const pl = world.addPlaylist(me, 'Big');
  for (let s = 0; s < songs; s++) {
    const t = world.addTrack(`art-${s}`, { external_id: `yt_${s}`, source: 'youtube', source_id: `v${s}`, title: `Song ${s}`, artist: `Artist ${s}` });
    world.addRow(pl.id, t.id, s + 1);
  }
  return pl.id;
}

beforeEach(() => { world = createHttpWorld(); });
afterEach(() => vi.unstubAllGlobals());

describe('GET /api/playlists/[id] with a page', () => {
  it('sends the same number of PocketBase requests for 50 and for 3000 songs', async () => {
    const small = bigPlaylist(50);
    await get(small, '?page=1&perPage=50');
    const few = world.requests.length;
    const big = bigPlaylist(3000);
    const body = await get(big, '?page=1&perPage=50');
    expect(world.requests.length).toBe(few);
    expect(body.tracks).toHaveLength(50);
    expect(body.totalItems).toBe(3000);
  });

  it('serves the asked page of the playlist order', async () => {
    const id = bigPlaylist(130);
    const body = await get(id, '?page=3&perPage=50');
    expect(body.tracks.map((t) => t.id)).toEqual(Array.from({ length: 30 }, (_, i) => `yt_${100 + i}`));
    expect(body.page).toBe(3);
    expect(body.totalItems).toBe(130);
  });

  it('caps perPage at 100', async () => {
    const id = bigPlaylist(150);
    const body = await get(id, '?page=1&perPage=500');
    expect(body.tracks).toHaveLength(100);
    expect(body.perPage).toBe(100);
  });

  it('without a page still answers with every song and no paging fields', async () => {
    const id = bigPlaylist(130);
    const body = await get(id);
    expect(body.tracks).toHaveLength(130);
    expect(body.tracks[0].id).toBe('yt_0');
    expect(body.tracks[129].id).toBe('yt_129');
    expect('totalItems' in body).toBe(false);
    expect('page' in body).toBe(false);
  });
});

describe('GET /api/playlists/[id]/ids', () => {
  it('lists every song in playlist order by app id, with title and artist', async () => {
    const id = bigPlaylist(260);
    const body = await ids(id);
    expect(body.tracks).toHaveLength(260);
    expect(body.tracks.map((t) => t.id)).toEqual(Array.from({ length: 260 }, (_, i) => `yt_${i}`));
    expect(body.tracks[40]).toEqual({ id: 'yt_40', title: 'Song 40', artist: 'Artist 40' });
  });
});
