// @vitest-environment node
/** createAdminClient signs in once and reuses the token. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [] }) }));

process.env.POCKETBASE_ADMIN_EMAIL = 'admin@example.test';
process.env.POCKETBASE_ADMIN_PASSWORD = 'secret';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A JWT whose exp is `secs` seconds from the (fake) now. */
const jwt = (secs: number, tag: string) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secs, tag })).toString('base64url')}.s`;

let logins = 0;
let lifetime = 3600;
/** Tokens that records requests refuse with 401. */
const revoked = new Set<string>();
let issued: string[] = [];
let calls: string[] = [];

function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input)).pathname;
  if (path === '/api/collections/_superusers/auth-with-password') return Promise.resolve(json(404, { message: 'no' }));
  if (path === '/api/admins/auth-with-password') {
    logins += 1;
    const token = jwt(lifetime, `t${logins}`);
    issued.push(token);
    return new Promise((r) => setTimeout(() => r(json(200, { token, admin: { id: 'a1' } })), 20));
  }
  const auth = new Headers(init?.headers).get('Authorization') ?? '';
  calls.push(auth);
  if (revoked.has(auth)) return Promise.resolve(json(401, { message: 'bad token' }));
  return Promise.resolve(json(200, { id: 'r1' }));
}

async function fresh() {
  vi.resetModules();
  return import('./server');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  logins = 0;
  lifetime = 3600;
  revoked.clear();
  issued = [];
  calls = [];
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
});

/** Runs a promise while advancing the fake timers. */
const run = async <T>(p: Promise<T>) => {
  await vi.advanceTimersByTimeAsync(50);
  return p;
};

describe('createAdminClient token reuse', () => {
  it('two calls make one sign-in', async () => {
    const { createAdminClient } = await fresh();
    const a = await run(createAdminClient());
    const b = await run(createAdminClient());
    expect(logins).toBe(1);
    expect(a.authStore.token).toBe(b.authStore.token);
  });

  it('a token near its expiry triggers a new sign-in', async () => {
    const { createAdminClient } = await fresh();
    await run(createAdminClient());
    vi.setSystemTime(Date.now() + 3600_000 - 30_000); // inside the 60 s early window
    await run(createAdminClient());
    expect(logins).toBe(2);
  });

  it('a token still well before expiry is kept', async () => {
    const { createAdminClient } = await fresh();
    await run(createAdminClient());
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await run(createAdminClient());
    expect(logins).toBe(1);
  });

  it('a long-lived token is still refreshed after 10 minutes', async () => {
    lifetime = 14 * 24 * 3600; // PB admin tokens last about 2 weeks
    const { createAdminClient } = await fresh();
    await run(createAdminClient());
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await run(createAdminClient());
    expect(logins).toBe(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await run(createAdminClient());
    expect(logins).toBe(2);
  });

  it('a 401 re-signs in once and retries', async () => {
    const { createAdminClient } = await fresh();
    const pb = await run(createAdminClient());
    revoked.add(issued[0]);
    const res = await run(pb.send('/api/collections/x/records/r1', { method: 'GET' }));
    expect(res).toEqual({ id: 'r1' });
    expect(logins).toBe(2);
    expect(calls).toEqual([issued[0], issued[1]]);
    // The new token is reused afterwards.
    await run(createAdminClient());
    expect(logins).toBe(2);
  });

  it('concurrent callers share one sign-in', async () => {
    const { createAdminClient } = await fresh();
    const all = Promise.all([createAdminClient(), createAdminClient(), createAdminClient()]);
    const pbs = await run(all);
    expect(logins).toBe(1);
    expect(new Set(pbs.map((p) => p.authStore.token)).size).toBe(1);
  });
});
