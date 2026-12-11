// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { loadPolicy } from '@/test-utils/shellWorker';

// The shell worker's rules (public/shell-sw/policy.js), loaded exactly the way
// the worker loads them (a classic script that sets self.EmberShellPolicy).
// The old worker died of serving dynamic content and images from a cache
// (public/sw.js): these pin down that the new one never does.

const P = loadPolicy();
const ORIGIN = 'http://localhost:3050';

function req(path: string, opts: { method?: string; mode?: string; headers?: Record<string, string>; origin?: string } = {}) {
  return {
    method: opts.method ?? 'GET',
    url: (opts.origin ?? ORIGIN) + path,
    mode: opts.mode ?? 'cors',
    headers: new Headers(opts.headers ?? {}),
  };
}

function res(opts: { status?: number; type?: string; redirected?: boolean; headers?: Record<string, string> } = {}) {
  return {
    status: opts.status ?? 200,
    type: opts.type ?? 'basic',
    redirected: opts.redirected ?? false,
    headers: new Headers(opts.headers ?? { 'content-type': 'text/html; charset=utf-8', 'x-ember-build': 'b2' }),
  };
}

describe('classify: what the worker may answer', () => {
  it('answers hashed static files cache-first', () => {
    expect(P.classify(req('/_next/static/chunks/main-1a2b.js'), ORIGIN)).toBe('static');
    expect(P.classify(req('/_next/static/css/app.css'), ORIGIN)).toBe('static');
    expect(P.classify(req('/_next/static/media/font.woff2'), ORIGIN)).toBe('static');
  });

  it('handles page navigations, query and all', () => {
    for (const p of ['/', '/library', '/library/liked?x=1', '/playlist/abc', '/settings', '/?ember-offline=1']) {
      expect(P.classify(req(p, { mode: 'navigate' }), ORIGIN), p).toBe('document');
    }
  });

  it('never touches data, PocketBase, streams, images or the native file server', () => {
    for (const p of [
      '/api/playlists',
      '/api/youtube/stream/abc',
      '/api/art/x.jpg',
      '/api/version',
      '/pb/api/collections/users/records',
      '/pb',
      '/_next/image?url=%2Fx.png&w=64',
      '/_capacitor_file_/data/user/0/app/files/t1.m4a',
      '/icon-192.png',
      '/manifest.webmanifest',
      '/shell-sw.js',
    ]) {
      expect(P.classify(req(p), ORIGIN), p).toBe('bypass');
      expect(P.classify(req(p, { mode: 'navigate' }), ORIGIN), `${p} as a navigation`).toBe('bypass');
    }
  });

  it('never stores or serves sign-in, link, admin or session pages', () => {
    for (const p of ['/auth', '/auth?next=%2F', '/link/abc', '/admin', '/admin/users', '/session', '/apk']) {
      expect(P.classify(req(p, { mode: 'navigate' }), ORIGIN), p).toBe('bypass');
    }
  });

  it('leaves non-GET, range and cross-origin requests alone', () => {
    expect(P.classify(req('/_next/static/chunks/a.js', { method: 'POST' }), ORIGIN)).toBe('bypass');
    expect(P.classify(req('/library', { method: 'POST', mode: 'navigate' }), ORIGIN)).toBe('bypass');
    expect(P.classify(req('/_next/static/media/a.mp4', { headers: { range: 'bytes=0-' } }), ORIGIN)).toBe('bypass');
    expect(P.classify(req('/_next/static/chunks/a.js', { origin: 'https://cdn.example' }), ORIGIN)).toBe('bypass');
    expect(P.classify(req('/', { mode: 'navigate', origin: 'https://accounts.google.com' }), ORIGIN)).toBe('bypass');
  });

  it('tells a client navigation data request (RSC) apart from other fetches', () => {
    expect(P.classify(req('/library?_rsc=1x2y'), ORIGIN)).toBe('rsc');
    expect(P.classify(req('/library', { headers: { RSC: '1' } }), ORIGIN)).toBe('rsc');
    expect(P.classify(req('/library'), ORIGIN)).toBe('bypass');
  });

  it('works for an http://localhost server (the emulator through adb reverse)', () => {
    expect(P.classify(req('/', { mode: 'navigate', origin: 'http://localhost:3050' }), 'http://localhost:3050')).toBe('document');
    expect(P.classify(req('/', { mode: 'navigate', origin: 'http://localhost:3000' }), 'http://localhost:3050')).toBe('bypass');
  });
});

describe('docKey and the offline hint', () => {
  it('stores a page under its path alone', () => {
    expect(P.docKey('/library?offline=1', ORIGIN)).toBe(`${ORIGIN}/library`);
    expect(P.docKey(`${ORIGIN}/library/`, ORIGIN)).toBe(`${ORIGIN}/library`);
    expect(P.docKey('/?ember-offline=1', ORIGIN)).toBe(`${ORIGIN}/`);
    expect(P.docKey(ORIGIN, ORIGIN)).toBe(`${ORIGIN}/`);
  });

  it('reads the native hint only as ember-offline=1', () => {
    expect(P.hasOfflineHint(`${ORIGIN}/?ember-offline=1`)).toBe(true);
    expect(P.hasOfflineHint(`${ORIGIN}/library?a=b&ember-offline=1`)).toBe(true);
    expect(P.hasOfflineHint(`${ORIGIN}/?ember-offline=0`)).toBe(false);
    expect(P.hasOfflineHint(`${ORIGIN}/`)).toBe(false);
  });
});

describe('shouldCacheDocument', () => {
  it('keeps a signed-in HTML page of this build', () => {
    expect(P.shouldCacheDocument(res(), 'b2')).toBe(true);
  });

  it('refuses a page of another build, a redirect, an error or something that is not HTML', () => {
    expect(P.shouldCacheDocument(res({ headers: { 'content-type': 'text/html', 'x-ember-build': 'b1' } }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res({ headers: { 'content-type': 'text/html' } }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res({ redirected: true }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res({ type: 'opaqueredirect', status: 0 }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res({ status: 404 }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res({ status: 500 }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res({ headers: { 'content-type': 'application/json', 'x-ember-build': 'b2' } }), 'b2')).toBe(false);
    expect(P.shouldCacheDocument(null, 'b2')).toBe(false);
    expect(P.shouldCacheDocument(res(), '')).toBe(false);
  });
});

describe('static files', () => {
  it('keeps only /_next/static files, without source maps or path tricks', () => {
    expect(
      P.staticFiles([
        '/_next/static/chunks/a.js',
        '/_next/static/chunks/a.js.map',
        '/api/version',
        '/_next/static/../../etc/passwd',
        42,
        '/_next/static/css/b.css',
      ]),
    ).toEqual(['/_next/static/chunks/a.js', '/_next/static/css/b.css']);
    expect(P.staticFiles(undefined)).toEqual([]);
  });

  it('spells a route chunk one way, however it is asked for', () => {
    const raw = '/_next/static/chunks/app/(app)/playlist/[id]/page-5c.js';
    const encoded = '/_next/static/chunks/app/(app)/playlist/%5Bid%5D/page-5c.js';
    expect(P.normalizeStaticPath(raw)).toBe(encoded);
    expect(P.normalizeStaticPath(encoded)).toBe(encoded);
    expect(P.staticKey(`${ORIGIN}${raw}?v=1`, ORIGIN)).toBe(`${ORIGIN}${encoded}`);
    expect(P.staticFiles([raw])).toEqual([encoded]);
  });

  it('splits the install into batches', () => {
    expect(P.batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(P.batches([], 2)).toEqual([]);
  });
});

describe('snapshots: which one serves, which ones go', () => {
  const complete = [
    { buildId: 'b1', completedAt: 100 },
    { buildId: 'b2', completedAt: 200 },
    { buildId: 'b0', completedAt: 50 },
  ];

  it("serves this worker's own build when it is complete", () => {
    expect(P.pickSnapshot(complete, 'b1')?.buildId).toBe('b1');
  });

  it('otherwise the newest complete one, and nothing when none is complete', () => {
    expect(P.pickSnapshot(complete, 'b3')?.buildId).toBe('b2');
    expect(P.pickSnapshot([], 'b3')).toBeNull();
  });

  it('keeps the current and the previous snapshot and deletes the older ones', () => {
    const names = ['ember-shell-b0', 'ember-shell-b1', 'ember-shell-b2', 'ember-shell-b3', 'ember-shell-half'];
    expect(P.pruneList(names, complete, 'b3').sort()).toEqual(['ember-shell-b0', 'ember-shell-b1', 'ember-shell-half']);
  });

  it('never deletes a cache that is not a snapshot', () => {
    expect(P.pruneList(['other', 'workbox-precache', 'ember-shell-'], [], 'b1')).toEqual([]);
  });

  it('keeps an incomplete cache of its own build (its install is still writing it)', () => {
    expect(P.pruneList(['ember-shell-b9'], [], 'b9')).toEqual([]);
  });

  it('names a build from its cache and back', () => {
    expect(P.cacheName('0.7.56-abc')).toBe('ember-shell-0.7.56-abc');
    expect(P.buildOf('ember-shell-0.7.56-abc')).toBe('0.7.56-abc');
    expect(P.buildOf('ember-shell-')).toBeNull();
    expect(P.buildOf('something-else')).toBeNull();
  });
});

describe('pages the app may ask to cache', () => {
  it('allows the key pages and pinned playlists only', () => {
    expect(P.isCacheableRoute('/library')).toBe(true);
    expect(P.isCacheableRoute('/playlist/abc123')).toBe(true);
    expect(P.isCacheableRoute('/playlist/abc/../../auth')).toBe(false);
    expect(P.isCacheableRoute('/auth')).toBe(false);
    expect(P.isCacheableRoute('/search?q=x')).toBe(false);
    expect(P.isCacheableRoute(null)).toBe(false);
  });
});

describe('isServerDown', () => {
  it('is the gateway answers a tunnel gives with the host away', () => {
    expect([502, 503, 504].every((s) => P.isServerDown(s))).toBe(true);
    expect([200, 404, 500].some((s) => P.isServerDown(s))).toBe(false);
  });
});
