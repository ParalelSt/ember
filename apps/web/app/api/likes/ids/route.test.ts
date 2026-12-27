// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The hearts' id list: just the liked songs' app-facing ids, asked for with
// the narrowest fields PocketBase can return.
const calls: Record<string, unknown>[] = [];
const getFullList = vi.fn(async (options: Record<string, unknown>) => {
  calls.push(options);
  return [
    { expand: { track: { external_id: 'youtube:one' } } },
    { expand: { track: null } },
    { expand: { track: { external_id: 'youtube:youtube:two' } } },
  ];
});
const pb = { collection: () => ({ getFullList }) };
const requireUserMock = vi.fn(async () => ({ pb, user: { id: 'u1' } }));
class UnauthorizedError extends Error {}
vi.mock('@/lib/auth', () => ({
  requireUser: () => requireUserMock(),
  UnauthorizedError,
  unauthorizedResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/upsertTrack', () => ({ fromError: (e: unknown) => Response.json({ error: String(e) }, { status: 500 }) }));
vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_name: string, handler: unknown) => handler }));

const { GET } = await import('./route');

beforeEach(() => {
  calls.length = 0;
  getFullList.mockClear();
  requireUserMock.mockClear();
});

describe('GET /api/likes/ids', () => {
  it('returns every liked id as stored (a doubled prefix too), skipping rows whose song is gone', async () => {
    const response = await GET(undefined as never, {});
    expect(await response.json()).toEqual({ ids: ['youtube:one', 'youtube:youtube:two'] });
  });

  it("asks for this member's rows, only the external id, in big batches", async () => {
    await GET(undefined as never, {});
    expect(calls[0]).toMatchObject({ filter: 'user = "u1"', fields: 'expand.track.external_id', expand: 'track', batch: 1000 });
  });

  it('a signed-out request is a 401', async () => {
    requireUserMock.mockRejectedValueOnce(new UnauthorizedError());
    expect((await GET(undefined as never, {})).status).toBe(401);
  });
});
