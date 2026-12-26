// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type { Track } from '@/types/track';

/** Two plays of the same search result at once (a double click, two
 *  devices): both find no row and both create one; the second meets the
 *  (user, track) unique index. That is the same as finding the row: bump
 *  it, not a 400 (which the client also files as a bug report). */

type Row = { id: string; user: string; track: string; played_at: string };
const rows: Row[] = [];
let n = 0;
/** The other request's create lands between this one's look-up and create. */
let raceOnce = false;
const unique = () => Object.assign(new Error('Failed to create record.'), { status: 400 });
const notFound = () => Object.assign(new Error('not found'), { status: 404 });

const pb = {
  collection: () => ({
    getFirstListItem: vi.fn(async (filter: string) => {
      const m = /user = "(\w+)" && track = "(\w+)"/.exec(filter);
      const row = rows.find((r) => r.user === m?.[1] && r.track === m?.[2]);
      if (!row) throw notFound();
      return row;
    }),
    create: vi.fn(async (data: Omit<Row, 'id'>) => {
      if (raceOnce) {
        raceOnce = false;
        rows.push({ id: `r${++n}`, ...data });
      }
      if (rows.some((r) => r.user === data.user && r.track === data.track)) throw unique();
      const row = { id: `r${++n}`, ...data };
      rows.push(row);
      return row;
    }),
    update: vi.fn(async (id: string, patch: Partial<Row>) => Object.assign(rows.find((r) => r.id === id)!, patch)),
    getFullList: vi.fn(async (opts?: { filter?: string }) => {
      const m = /user = "(\w+)"/.exec(opts?.filter ?? '');
      return rows.filter((r) => !m || r.user === m[1]);
    }),
    delete: vi.fn(async (id: string) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
      return true;
    }),
  }),
};

class UnauthorizedError extends Error {}
let signedIn = true;
vi.mock('@/lib/auth', () => ({
  requireUser: async () => {
    if (!signedIn) throw new UnauthorizedError();
    return { pb, user: { id: 'u1', email: 'dev@ember.test' } };
  },
  UnauthorizedError,
  unauthorizedResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/upsertTrack', () => ({
  upsertCatalogTrack: vi.fn(async () => 'trk1'),
  jsonError: (error: string, status: number) => Response.json({ error }, { status }),
  fromError: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}));
vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_r: string, handler: unknown) => handler }));

const { POST, DELETE } = await import('./route');

const track = { id: 'youtube:abcdefghijk', source: 'youtube', sourceId: 'abcdefghijk', title: 'Song' } as Track;
const request = (body: unknown) => ({ json: async () => body, headers: new Headers() }) as unknown as NextRequest;

beforeEach(() => {
  rows.length = 0;
  raceOnce = false;
  signedIn = true;
});

describe('POST /api/recent-searches', () => {
  it('a second play at the same moment bumps the row the first one made', async () => {
    raceOnce = true;
    const res = await POST(request({ track }), {} as never);
    expect(res.status).toBe(201);
    expect(rows).toHaveLength(1);
  });

  it('a first play still creates the row', async () => {
    const res = await POST(request({ track }), {} as never);
    expect(res.status).toBe(201);
    expect(rows).toHaveLength(1);
  });
});

describe('DELETE /api/recent-searches', () => {
  it('removes every entry of the signed-in user and nobody else', async () => {
    rows.push(
      { id: 'a', user: 'u1', track: 't1', played_at: '1' },
      { id: 'b', user: 'u1', track: 't2', played_at: '2' },
      { id: 'c', user: 'u2', track: 't1', played_at: '3' },
    );
    const res = await DELETE(request(null), {} as never);
    expect(res.status).toBe(200);
    expect(rows.map((r) => r.id)).toEqual(['c']);
  });

  it('needs a signed-in user and deletes nothing without one', async () => {
    rows.push({ id: 'a', user: 'u1', track: 't1', played_at: '1' });
    signedIn = false;
    const res = await DELETE(request(null), {} as never);
    expect(res.status).toBe(401);
    expect(rows).toHaveLength(1);
  });
});
