// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { FakeCacheStorage, loadPolicy, request, startWorker } from '@/test-utils/shellWorker';

// The shell service worker (public/shell-sw.js) run for real against a fake
// server and fake Cache Storage: the install is all or nothing, offline pages
// come only from a complete snapshot, and online the worker stays out of the
// way (the rules the old worker broke, public/sw.js).

const ORIGIN = 'http://localhost:3050';
const P = loadPolicy();
const KEY_ROUTES: string[] = P.KEY_ROUTES;
const FILES = ['/_next/static/chunks/main-1.js', '/_next/static/css/app-2.css', '/_next/static/chunks/app/(app)/playlist/[id]/page-3.js'];

interface Server {
  build: string;
  offline: boolean;
  hang: boolean;
  status: number;
  /** Paths that answer as a redirect to /auth (signed out). */
  redirect: Set<string>;
  failing: Set<string>;
  calls: string[];
  manifestBuild?: string;
}

function server(build = 'b2'): Server {
  return { build, offline: false, hang: false, status: 200, redirect: new Set(), failing: new Set(), calls: [] };
}

function fetcher(s: Server) {
  return async (input: unknown): Promise<Response> => {
    const href = typeof input === 'string' ? new URL(input, ORIGIN).href : (input as { url: string }).url;
    const url = new URL(href);
    s.calls.push(url.pathname + url.search);
    if (s.offline) throw new TypeError('Failed to fetch');
    if (s.hang) return new Promise(() => {});
    if (s.failing.has(url.pathname)) return new Response('nope', { status: 500 });
    if (url.pathname === '/api/app/shell-manifest') {
      return Response.json({ buildId: s.manifestBuild ?? s.build, files: FILES });
    }
    if (url.pathname.startsWith('/_next/static/')) return new Response(`file ${url.pathname}`, { headers: { 'content-type': 'text/javascript' } });
    if (s.redirect.has(url.pathname)) {
      const r = new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
      Object.defineProperty(r, 'redirected', { value: true });
      return r;
    }
    return new Response(`<html>${url.pathname} of ${s.build}</html>`, {
      status: s.status,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-ember-build': s.build },
    });
  };
}

function nav(path: string) {
  return request(ORIGIN + path, { mode: 'navigate' });
}

async function installed(build = 'b2', s = server(build), caches?: FakeCacheStorage) {
  const w = startWorker({ origin: ORIGIN, build, fetch: fetcher(s), caches, timerScale: 0.001 });
  await w.install();
  await w.activate();
  return { w, s };
}

describe('install: a complete snapshot or none', () => {
  it('stores every static file, the key pages and then the marker, and tells the pages', async () => {
    const { w } = await installed();
    const cache = w.caches.stores.get('ember-shell-b2')!;
    const keys = cache.keys();
    for (const f of FILES) expect(keys).toContain(ORIGIN + P.normalizeStaticPath(f));
    for (const r of KEY_ROUTES) expect(keys).toContain(P.docKey(r, ORIGIN));
    expect(keys[keys.length - 1]).toBe(`${ORIGIN}${P.MARKER_PATH}`);
    const marker = await (await cache.match(P.MARKER_PATH))!.json();
    expect(marker.buildId).toBe('b2');
    expect(w.messages).toEqual([{ type: 'ember-shell-ready', buildId: 'b2' }]);
  });

  it('gives up when the server already runs another build (host mid-update)', async () => {
    const s = server('b2');
    s.manifestBuild = 'b3';
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s) });
    await expect(w.install()).rejects.toThrow(/manifest is b3/);
    expect(await w.caches.keys()).toEqual([]);
  });

  it('gives up when a key page is not a signed-in page of this build, leaving nothing behind', async () => {
    const s = server('b2');
    s.redirect.add('/settings');
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s) });
    await expect(w.install()).rejects.toThrow(/\/settings/);
    expect(await w.caches.keys()).toEqual([]);
  });

  it('signed out, it gives up after the first page, before any static file', async () => {
    const s = server('b2');
    s.redirect.add('/');
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s) });
    await expect(w.install()).rejects.toThrow();
    expect(s.calls).toEqual(['/api/app/shell-manifest', '/']);
    expect(await w.caches.keys()).toEqual([]);
  });

  it('gives up when a page was rendered by another build', async () => {
    const s = server('b2');
    const w = startWorker({ origin: ORIGIN, build: 'b1', fetch: fetcher({ ...s, manifestBuild: 'b1' }) });
    await expect(w.install()).rejects.toThrow(/is not a page of b1/);
    expect(await w.caches.keys()).toEqual([]);
  });

  it('a failed install leaves the previous snapshot alone', async () => {
    const { w: old } = await installed('b1');
    const s = server('b2');
    s.failing.add('/_next/static/css/app-2.css');
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s), caches: old.caches });
    await expect(w.install()).rejects.toThrow();
    expect(await old.caches.keys()).toEqual(['ember-shell-b1']);
  });

  it('refuses to install without a build id', async () => {
    const w = startWorker({ origin: ORIGIN, build: '', fetch: fetcher(server()) });
    await expect(w.install()).rejects.toThrow(/without a build id/);
  });
});

describe('activate: keep the current and the previous snapshot', () => {
  it('deletes older snapshots and never a cache that is not ours', async () => {
    const caches = new FakeCacheStorage(ORIGIN, fetcher(server()));
    await installed('b0', server('b0'), caches);
    // Completed at different times (the marker's completedAt is Date.now()):
    // two installs in the same millisecond tied, and which one counted as
    // the previous snapshot was up to the order of the keys.
    await new Promise((r) => setTimeout(r, 5));
    await installed('b1', server('b1'), caches);
    await caches.open('someone-else');
    await installed('b2', server('b2'), caches);
    expect((await caches.keys()).sort()).toEqual(['ember-shell-b1', 'ember-shell-b2', 'someone-else']);
  });
});

describe('pages', () => {
  it('online: the network answers and the worker only refreshes the copy it already holds', async () => {
    const { w, s } = await installed();
    s.calls.length = 0;
    const out = await w.fetch(nav('/library'));
    expect(await out.response!.text()).toBe('<html>/library of b2</html>');
    expect(s.calls).toEqual(['/library']);
    const unknown = await w.fetch(nav('/search?q=x'));
    expect(unknown.response!.status).toBe(200);
    expect(w.caches.stores.get('ember-shell-b2')!.keys()).not.toContain(`${ORIGIN}/search`);
  });

  it('offline: the snapshot answers, query or not', async () => {
    const { w, s } = await installed();
    s.offline = true;
    const out = await w.fetch(nav('/library/liked?from=home'));
    expect(await out.response!.text()).toBe('<html>/library/liked of b2</html>');
  });

  it('offline: a page that was never cached goes to the Library', async () => {
    const { w, s } = await installed();
    s.offline = true;
    const out = await w.fetch(nav('/artist/xyz'));
    expect(out.response!.status).toBe(302);
    expect(out.response!.headers.get('location')).toBe(`${ORIGIN}/library?offline=1`);
  });

  it('offline with no snapshot: the navigation fails, so the app shows offline.html', async () => {
    const s = server();
    s.offline = true;
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s) });
    const out = await w.fetch(nav('/'));
    expect(out.error).toBeInstanceOf(TypeError);
  });

  it('never serves a snapshot whose marker is missing (a half-written install)', async () => {
    const { w, s } = await installed();
    await w.caches.stores.get('ember-shell-b2')!.entries.delete(`${ORIGIN}${P.MARKER_PATH}`);
    s.offline = true;
    expect((await w.fetch(nav('/'))).error).toBeDefined();
  });

  it('the native hint answers from the snapshot without waiting on the network', async () => {
    const { w, s } = await installed();
    s.calls.length = 0;
    s.hang = true;
    const out = await w.fetch(nav('/?ember-offline=1'));
    expect(await out.response!.text()).toBe('<html>/ of b2</html>');
    expect(s.calls).toEqual([]);
  });

  it('a page that takes too long comes from the snapshot', async () => {
    const { w, s } = await installed();
    s.hang = true;
    const out = await w.fetch(nav('/settings'));
    expect(await out.response!.text()).toBe('<html>/settings of b2</html>');
  });

  it('a gateway error (tunnel up, host away) comes from the snapshot', async () => {
    const { w, s } = await installed();
    s.status = 502;
    const out = await w.fetch(nav('/library'));
    expect(out.response!.status).toBe(200);
    expect(await out.response!.text()).toBe('<html>/library of b2</html>');
  });

  it('a new build activating before its own snapshot is complete still serves the previous one', async () => {
    const caches = new FakeCacheStorage(ORIGIN, fetcher(server()));
    await installed('b1', server('b1'), caches);
    const s = server('b2');
    s.offline = true;
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s), caches });
    const out = await w.fetch(nav('/library'));
    expect(await out.response!.text()).toBe('<html>/library of b1</html>');
  });

  it('never refreshes the snapshot with a page of another build or a signed-out render', async () => {
    const { w, s } = await installed();
    s.build = 'b3';
    await w.fetch(nav('/library'));
    s.build = 'b2';
    s.redirect.add('/settings');
    await w.fetch(nav('/settings'));
    s.offline = true;
    expect(await (await w.fetch(nav('/library'))).response!.text()).toBe('<html>/library of b2</html>');
    expect((await w.fetch(nav('/settings'))).response!.status).toBe(200);
  });
});

describe('static files', () => {
  it('come from any snapshot (an open page of the previous build finds its chunks)', async () => {
    const caches = new FakeCacheStorage(ORIGIN, fetcher(server()));
    await installed('b1', server('b1'), caches);
    const s = server('b2');
    s.offline = true;
    const w = startWorker({ origin: ORIGIN, build: 'b2', fetch: fetcher(s), caches });
    const out = await w.fetch(request(`${ORIGIN}/_next/static/chunks/main-1.js`));
    expect(await out.response!.text()).toBe('file /_next/static/chunks/main-1.js');
  });

  it('find a route chunk however its name is spelled', async () => {
    const { w, s } = await installed();
    s.offline = true;
    const out = await w.fetch(request(`${ORIGIN}/_next/static/chunks/app/(app)/playlist/%5Bid%5D/page-3.js`));
    expect(out.response!.status).toBe(200);
  });

  it('go to the network when no snapshot has them', async () => {
    const { w, s } = await installed();
    s.calls.length = 0;
    const out = await w.fetch(request(`${ORIGIN}/_next/static/chunks/new-9.js`));
    expect(out.response!.status).toBe(200);
    expect(s.calls).toEqual(['/_next/static/chunks/new-9.js']);
  });
});

describe('everything else is left alone', () => {
  it('never answers /api, /pb, images or the native file server', async () => {
    const { w, s } = await installed();
    s.offline = true;
    for (const p of ['/api/playlists', '/api/youtube/stream/x', '/pb/api/health', '/_next/image?url=x', '/_capacitor_file_/x.m4a', '/icon-192.png']) {
      expect((await w.fetch(request(ORIGIN + p))).responded, p).toBe(false);
    }
  });

  it('online, a client navigation data request (RSC) goes to the network untouched', async () => {
    const { w } = await installed();
    expect((await w.fetch(request(`${ORIGIN}/library?_rsc=abc`, { headers: { RSC: '1' } }))).responded).toBe(false);
  });

  it('offline, it is refused at once so Next falls back to a full page load', async () => {
    const { w, s } = await installed();
    s.offline = true;
    await w.fetch(nav('/'));
    const out = await w.fetch(request(`${ORIGIN}/library?_rsc=abc`, { headers: { RSC: '1' } }));
    expect(out.response!.type).toBe('error');
    // Back online: a page from the network ends offline mode.
    s.offline = false;
    await w.fetch(nav('/'));
    expect((await w.fetch(request(`${ORIGIN}/library?_rsc=abc`, { headers: { RSC: '1' } }))).responded).toBe(false);
  });

  it('when the browser says it is offline, RSC requests are refused too', async () => {
    const { w } = await installed();
    w.navigator.onLine = false;
    const out = await w.fetch(request(`${ORIGIN}/library?_rsc=abc`, { headers: { RSC: '1' } }));
    expect(out.response!.type).toBe('error');
  });
});

describe('messages from the page', () => {
  it('skipWaiting lets a waiting build take over (the forced reload of a required release)', async () => {
    const { w } = await installed();
    await w.message({ type: 'skipWaiting' });
    expect(w.skipWaitingCalls).toBe(1);
  });

  it('purge drops every snapshot (sign-out: the pages hold the account) and nothing else, then unregisters', async () => {
    const { w } = await installed();
    await w.caches.open('someone-else');
    await w.message({ type: 'purge' });
    expect(await w.caches.keys()).toEqual(['someone-else']);
    expect(w.unregisterCalls).toBe(1);
  });

  it('purge of one build drops only that snapshot, and the worker stays', async () => {
    const caches = new FakeCacheStorage(ORIGIN, fetcher(server()));
    await installed('b1', server('b1'), caches);
    const { w, s } = await installed('b2', server('b2'), caches);
    await w.message({ type: 'purge', buildId: 'b2' });
    expect((await w.caches.keys()).sort()).toEqual(['ember-shell-b1']);
    expect(w.unregisterCalls).toBe(0);
    // Offline, the previous complete snapshot answers.
    s.offline = true;
    expect(await (await w.fetch(nav('/library'))).response!.text()).toBe('<html>/library of b1</html>');
  });

  it('purge of a build it does not hold changes nothing', async () => {
    const { w } = await installed();
    await w.message({ type: 'purge', buildId: 'zz' });
    expect(await w.caches.keys()).toEqual(['ember-shell-b2']);
    expect(w.unregisterCalls).toBe(0);
  });

  it('cacheRoutes stores pinned playlist pages and ignores anything else', async () => {
    const { w } = await installed();
    await w.message({ type: 'cacheRoutes', routes: ['/playlist/abc', '/auth', '/search?q=x'] });
    const keys = w.caches.stores.get('ember-shell-b2')!.keys();
    expect(keys).toContain(`${ORIGIN}/playlist/abc`);
    expect(keys).not.toContain(`${ORIGIN}/auth`);
    expect(keys.some((k) => k.includes('/search'))).toBe(false);
  });
});
