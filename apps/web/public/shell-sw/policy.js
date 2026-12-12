// The rules of the Ember shell service worker (shell-sw.js), as plain
// functions with no dependencies and no I/O: shell-sw.js loads this file
// with importScripts, and the unit tests (lib/shellSw/policy.test.ts) load
// the very same file, so what is tested is what the phone runs.
//
// Why a second service worker after the old one was killed (public/sw.js):
// the old one served dynamic content and images cache-first and kept serving
// stale or broken assets after rebuilds. These rules exist so that cannot
// happen again (docs: ~/.ember-tools/full-offline-plan-2026-12-11.md):
//   1. Online the worker is invisible: documents go to the network first,
//      and /api, /pb, streams, images, range and non-GET requests are never
//      answered by it at all.
//   2. Only /_next/static is cache-first: those names are content hashed, so
//      a cached copy can never be a stale copy.
//   3. Snapshots are per build and only count once complete (the marker is
//      written last), so a half-written one is never served.
(function (root) {
  'use strict';

  var CACHE_PREFIX = 'ember-shell-';
  // Written last by the install, so its presence means every file and page
  // of that build is in the cache. A path no page of the app uses.
  var MARKER_PATH = '/__complete__';
  // The pages a cold start offline most likely needs, cached at install.
  var KEY_ROUTES = ['/', '/library', '/library/liked', '/library/recent', '/settings'];
  // Where a page that was never cached sends the person offline.
  var UNCACHED_FALLBACK = '/library?offline=1';
  // The native app adds ?ember-offline=1 when it knows there is no network
  // (EmberActivity): skip the network wait and answer from the snapshot.
  var OFFLINE_HINT = 'ember-offline';
  var BUILD_HEADER = 'x-ember-build';
  // How long a page may take before the snapshot answers instead. A dead
  // connection (lie-fi, a tunnel with the host asleep) can otherwise hold a
  // cold start on a blank screen for a minute.
  var NAV_TIMEOUT_MS = 3000;
  var BATCH_SIZE = 20;
  // Install deadlines, for one page or the manifest (body included) and for
  // one batch of static files. A fetch that hangs then fails the install
  // (the next start tries again) instead of holding it forever.
  var INSTALL_FETCH_MS = 30000;
  var INSTALL_BATCH_MS = 120000;
  // Pages that hold sign-in state or one-time tokens, or are not the app
  // shell at all: never stored, never served from a cache.
  var NEVER_CACHE = ['/auth', '/link', '/admin', '/session', '/apk'];
  // Never answered by the worker, whatever the request: data, PocketBase,
  // image resizing and the native app's local file server.
  var BYPASS = ['/api', '/pb', '/_next/image', '/_capacitor_file_', '/_capacitor_content_', '/_capacitor_http_interceptor_'];
  // A pinned playlist page, cached when the page asks (cacheRoutes).
  var PLAYLIST_ROUTE = /^\/playlist\/[A-Za-z0-9_-]{1,64}$/;

  function under(path, prefix) {
    return path === prefix || path.indexOf(prefix + '/') === 0;
  }

  function header(req, name) {
    var h = req && req.headers;
    if (!h) return null;
    return typeof h.get === 'function' ? h.get(name) : h[name] || null;
  }

  function cacheName(buildId) {
    return CACHE_PREFIX + buildId;
  }

  /** The build a cache belongs to, or null for a cache that is not ours
   *  (which the worker must never touch). */
  function buildOf(name) {
    return typeof name === 'string' && name.indexOf(CACHE_PREFIX) === 0 && name.length > CACHE_PREFIX.length
      ? name.slice(CACHE_PREFIX.length)
      : null;
  }

  /** What the worker does with a request:
   *  'static'   cache-first (hashed /_next/static files)
   *  'document' network-first, the snapshot when the network fails
   *  'rsc'      a client navigation's data: left alone online, refused
   *             at once offline so Next falls back to a full page load
   *  'bypass'   no respondWith at all, exactly as if there were no worker */
  function classify(req, origin) {
    if (!req || req.method !== 'GET') return 'bypass';
    var url;
    try {
      url = new URL(req.url);
    } catch {
      return 'bypass';
    }
    if (url.origin !== origin) return 'bypass';
    if (header(req, 'range')) return 'bypass';
    var path = url.pathname;
    for (var i = 0; i < BYPASS.length; i++) if (under(path, BYPASS[i])) return 'bypass';
    if (path.indexOf('/_next/static/') === 0) return 'static';
    if (req.mode === 'navigate') {
      for (var j = 0; j < NEVER_CACHE.length; j++) if (under(path, NEVER_CACHE[j])) return 'bypass';
      // A file opened directly (an image, an APK, a script): the app's pages
      // have no extension, and a file must never come out of a snapshot.
      if (/\.[A-Za-z0-9]+$/.test(path)) return 'bypass';
      return 'document';
    }
    if (header(req, 'rsc') === '1' || url.searchParams.has('_rsc')) return 'rsc';
    return 'bypass';
  }

  /** The key a page is stored under: the path alone, so /library?offline=1
   *  and /library share one entry, and a trailing slash makes no copy. */
  function docKey(pathOrUrl, origin) {
    var url = new URL(pathOrUrl, origin);
    var path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    return origin + (path || '/');
  }

  function hasOfflineHint(url) {
    return new URL(url).searchParams.get(OFFLINE_HINT) === '1';
  }

  function sameOriginOk(res) {
    return !!res && res.status === 200 && !res.redirected && (res.type === 'basic' || res.type === 'default');
  }

  /** A page worth keeping in the snapshot of `buildId`: a 200 HTML page
   *  that was not redirected (a signed-out request lands on /auth through a
   *  redirect) and was rendered by that very build, so its script tags name
   *  chunks the snapshot holds. */
  function shouldCacheDocument(res, buildId) {
    if (!sameOriginOk(res) || !buildId) return false;
    if (header(res, BUILD_HEADER) !== buildId) return false;
    var type = header(res, 'content-type') || '';
    return type.indexOf('text/html') !== -1;
  }

  /** The host could not answer (the tunnel is up but the server is not):
   *  the snapshot is a better answer than an error page. */
  function isServerDown(status) {
    return status === 502 || status === 503 || status === 504;
  }

  /** One spelling for a static path: every segment percent-encoded the way
   *  Next writes script tags (encodeURIComponent per segment), whichever
   *  spelling came in. Route chunks have names like playlist/[id]/page.js,
   *  which a page may ask for as %5Bid%5D; without this the snapshot would
   *  hold one spelling and the page ask for the other. */
  function normalizeStaticPath(path) {
    return path
      .split('/')
      .map(function (seg) {
        var plain = seg;
        try {
          plain = decodeURIComponent(seg);
        } catch {
          // A malformed escape: keep the segment as it came.
        }
        return encodeURIComponent(plain);
      })
      .join('/');
  }

  /** The key a static file is stored and looked up under. */
  function staticKey(url, origin) {
    return origin + normalizeStaticPath(new URL(url, origin).pathname);
  }

  /** The manifest's files that may go in a snapshot, in their one
   *  spelling: only hashed static files, never source maps. */
  function staticFiles(files) {
    var out = [];
    if (!Array.isArray(files)) return out;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (typeof f !== 'string' || f.indexOf('/_next/static/') !== 0) continue;
      if (/\.map$/.test(f) || f.split('/').indexOf('..') !== -1) continue;
      out.push(normalizeStaticPath(f));
    }
    return out;
  }

  function batches(list, size) {
    var out = [];
    var n = size > 0 ? size : BATCH_SIZE;
    for (var i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
    return out;
  }

  /** Whether the page may ask for this route to be cached. */
  function isCacheableRoute(path) {
    if (typeof path !== 'string') return false;
    return KEY_ROUTES.indexOf(path) !== -1 || PLAYLIST_ROUTE.test(path);
  }

  /** The body of the completion marker: which build, and when, so the
   *  newest complete snapshot can be told apart from an older one. */
  function markerBody(buildId, completedAt, files) {
    return JSON.stringify({ buildId: buildId, completedAt: completedAt, files: files });
  }

  /** The snapshot offline pages come from, out of the complete ones
   *  ({ buildId, completedAt }): this worker's own build when it is
   *  complete, else the newest complete one (a page and its chunks always
   *  come from the same snapshot, so an older one still renders). */
  function pickSnapshot(complete, ownBuild) {
    var best = null;
    for (var i = 0; i < complete.length; i++) {
      var s = complete[i];
      if (s.buildId === ownBuild) return s;
      if (!best || (s.completedAt || 0) > (best.completedAt || 0)) best = s;
    }
    return best;
  }

  /** Cache names to delete when a build activates: every snapshot but this
   *  build's own and the newest other complete one (a page still open on
   *  the previous build keeps finding its chunks). Caches that are not
   *  snapshots are never on the list. */
  function pruneList(names, complete, ownBuild) {
    var previous = null;
    for (var i = 0; i < complete.length; i++) {
      var s = complete[i];
      if (s.buildId === ownBuild) continue;
      if (!previous || (s.completedAt || 0) > (previous.completedAt || 0)) previous = s;
    }
    var out = [];
    for (var j = 0; j < names.length; j++) {
      var build = buildOf(names[j]);
      if (build === null || build === ownBuild) continue;
      if (previous && build === previous.buildId) continue;
      out.push(names[j]);
    }
    return out;
  }

  root.EmberShellPolicy = {
    CACHE_PREFIX: CACHE_PREFIX,
    MARKER_PATH: MARKER_PATH,
    KEY_ROUTES: KEY_ROUTES,
    UNCACHED_FALLBACK: UNCACHED_FALLBACK,
    OFFLINE_HINT: OFFLINE_HINT,
    BUILD_HEADER: BUILD_HEADER,
    NAV_TIMEOUT_MS: NAV_TIMEOUT_MS,
    BATCH_SIZE: BATCH_SIZE,
    INSTALL_FETCH_MS: INSTALL_FETCH_MS,
    INSTALL_BATCH_MS: INSTALL_BATCH_MS,
    cacheName: cacheName,
    buildOf: buildOf,
    classify: classify,
    docKey: docKey,
    hasOfflineHint: hasOfflineHint,
    shouldCacheDocument: shouldCacheDocument,
    isServerDown: isServerDown,
    normalizeStaticPath: normalizeStaticPath,
    staticKey: staticKey,
    staticFiles: staticFiles,
    batches: batches,
    isCacheableRoute: isCacheableRoute,
    markerBody: markerBody,
    pickSnapshot: pickSnapshot,
    pruneList: pruneList,
  };
})(typeof self !== 'undefined' ? self : globalThis);
