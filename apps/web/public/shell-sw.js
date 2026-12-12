// Ember's shell service worker: lets the Android app open its real UI with
// no network, from a snapshot of the last build it saw.
//
// Registered only inside the Android app (lib/shellSw/client.ts), always as
// /shell-sw.js?build=<build id>, so every build is a new worker and a new
// snapshot. Every rule lives in shell-sw/policy.js (tested there); this file
// is only the wiring between those rules and the browser.
//
// Kill switches: EMBER_SHELL_SW=off on the host makes /api/version say
// shellSw:"off" (the page unregisters this worker and drops the snapshots)
// and makes proxy.ts answer this URL with shell-sw-kill.js, which removes it
// even when the page itself is broken.
//
// No skipWaiting on install: a new build's worker takes over on the next cold
// start, so a page that is open never has its worker swapped underneath it.
// Only the page asks for it early (the skipWaiting message): a page that just
// started on the waiting worker's own build with nothing playing, and the
// reload into a new release (lib/shellSw/client.ts). Either way the old
// build's chunks stay served from its kept snapshot.

importScripts('/shell-sw/policy.js' + self.location.search);

const P = self.EmberShellPolicy;
const BUILD = new URL(self.location.href).searchParams.get('build') || '';
const ORIGIN = self.location.origin;

// Set when a page had to come from the snapshot, cleared when one comes from
// the network again. While set, a client navigation's data request is
// refused at once instead of waiting on a network that is not there.
let offlineMode = false;

self.addEventListener('install', (event) => {
  event.waitUntil(install());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(prune());
});

self.addEventListener('fetch', (event) => {
  const kind = P.classify(event.request, ORIGIN);
  if (kind === 'static') event.respondWith(serveStatic(event.request));
  else if (kind === 'document') event.respondWith(serveDocument(event));
  else if (kind === 'rsc' && isOffline()) event.respondWith(Response.error());
  // Anything else gets no respondWith: the browser fetches it as if there
  // were no worker at all.
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'skipWaiting') self.skipWaiting();
  else if (msg.type === 'cacheRoutes' && Array.isArray(msg.routes)) event.waitUntil(cacheRoutes(msg.routes));
  else if (msg.type === 'purge' && typeof msg.buildId === 'string' && msg.buildId) event.waitUntil(repairBuild(msg.buildId, msg.url));
  else if (msg.type === 'purge') event.waitUntil(purge());
});

function isOffline() {
  return offlineMode || self.navigator.onLine === false;
}

/** Build this worker's snapshot: every static file the server lists, then
 *  the key pages, then the marker. Throws on any failure, which discards
 *  this worker; the previous one (if any) keeps serving its own snapshot. */
async function install() {
  if (!BUILD) throw new Error('shell-sw: registered without a build id');
  const name = P.cacheName(BUILD);
  try {
    const manifest = await fetchWithin('/api/app/shell-manifest', P.INSTALL_FETCH_MS, (res) => {
      if (res.ok) return res.json();
      discard(res);
      throw new Error(`shell-sw: manifest answered ${res.status}`);
    });
    // The host is mid-update: its files belong to another build than the
    // one this worker was registered for. Try again on a later start.
    if (manifest.buildId !== BUILD) throw new Error(`shell-sw: manifest is ${manifest.buildId}, worker is ${BUILD}`);
    // The pages first: signed out (after a sign-out's purge, on /auth) they
    // are redirects, and the install stops after one small request instead
    // of after downloading every static file.
    // Each page is read in full right after its check: an unread body keeps
    // its connection, and five of them (with one more busy elsewhere) used
    // up Chromium's six per host, so the static files below queued forever.
    const docs = [];
    for (const route of P.KEY_ROUTES) {
      const doc = await fetchWithin(route, P.INSTALL_FETCH_MS, (res) => {
        if (P.shouldCacheDocument(res, BUILD)) return buffered(res);
        discard(res);
        throw new Error(`shell-sw: ${route} is not a page of ${BUILD}`);
      });
      docs.push([route, doc]);
    }
    // A leftover from an install that failed half way: start clean.
    await caches.delete(name);
    const cache = await caches.open(name);
    const files = P.staticFiles(manifest.files);
    for (const batch of P.batches(files, P.BATCH_SIZE)) await within(cache.addAll(batch), P.INSTALL_BATCH_MS);
    for (const [route, doc] of docs) await cache.put(P.docKey(route, ORIGIN), doc);
    await cache.put(P.MARKER_PATH, new Response(P.markerBody(BUILD, Date.now(), files.length), {
      headers: { 'content-type': 'application/json' },
    }));
  } catch (e) {
    await caches.delete(name).catch(() => {});
    throw e;
  }
  await tellPages({ type: 'ember-shell-ready', buildId: BUILD });
}

/** fetch(url) with a deadline that covers reading the body as well:
 *  read(res) runs under the same abort signal and must read or discard
 *  the body. */
async function fetchWithin(url, ms, read) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: ctl.signal });
    return await read(res);
  } finally {
    clearTimeout(timer);
  }
}

/** A response whose body is already read, so it holds no connection. */
async function buffered(res) {
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** Lets go of a body nobody will read, and with it the connection. */
function discard(res) {
  try {
    if (res && res.body && !res.bodyUsed) res.body.cancel().catch(() => {});
  } catch {
    // Locked or already read: nothing is held then.
  }
}

/** p, or a rejection once ms have passed. */
function within(p, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('shell-sw: timed out')), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

async function tellPages(msg) {
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const page of pages) page.postMessage(msg);
}

/** Every complete snapshot, as { name, buildId, completedAt }. */
async function completeSnapshots() {
  const out = [];
  for (const name of await caches.keys()) {
    const buildId = P.buildOf(name);
    if (buildId === null) continue;
    const marker = await caches.match(P.MARKER_PATH, { cacheName: name });
    if (!marker) continue;
    let info = {};
    try {
      info = await marker.json();
    } catch {
      // A marker that does not parse still marks a complete snapshot.
    }
    out.push({ name, buildId, completedAt: Number(info.completedAt) || 0 });
  }
  return out;
}

async function prune() {
  const names = await caches.keys();
  for (const name of P.pruneList(names, await completeSnapshots(), BUILD)) await caches.delete(name);
}

/** Sign-out: every snapshot goes (the cached pages hold the account) and
 *  the worker unregisters itself, so the next signed-in start registers it
 *  again and builds a new one. */
async function purge() {
  for (const name of await caches.keys()) if (P.buildOf(name) !== null) await caches.delete(name);
  try {
    await self.registration.unregister();
  } catch {
    // Already gone, or an odd state: the snapshots are gone either way.
  }
}

/** A page of `buildId` could not load the static file `url`. Only a
 *  snapshot that lacks that file is broken: one that holds it would have
 *  answered, so the failure was elsewhere (a passing network error) and the
 *  snapshot stays. A broken snapshot of this worker's own build is built
 *  again from the host at once (a failed rebuild leaves it out, and offline
 *  falls back to the previous complete snapshot); another build's is
 *  dropped, since only its own worker could build it. */
async function repairBuild(buildId, url) {
  if (typeof url !== 'string' || !url) return;
  let key;
  try {
    key = P.staticKey(url, ORIGIN);
  } catch {
    return;
  }
  if (new URL(key).pathname.indexOf('/_next/static/') !== 0) return;
  const name = P.cacheName(buildId);
  if (!(await caches.has(name))) return;
  const hit = await caches.match(key, { cacheName: name, ignoreVary: true, ignoreSearch: true });
  if (hit) {
    discard(hit);
    return;
  }
  if (buildId !== BUILD) {
    await caches.delete(name);
    return;
  }
  try {
    await install();
  } catch {
    // install() already removed the half-built snapshot.
  }
}

/** A hashed static file: any snapshot that has it (this build's first, so
 *  a page still open on the previous build finds its chunks too), else the
 *  network. Nothing is stored here: the install already holds every file. */
async function serveStatic(request) {
  const key = P.staticKey(request.url, ORIGIN);
  const names = (await caches.keys()).filter((n) => P.buildOf(n) !== null);
  names.sort((a, b) => (P.buildOf(a) === BUILD ? -1 : P.buildOf(b) === BUILD ? 1 : 0));
  for (const name of names) {
    // Hashed names: neither the query nor Vary can make a copy stale.
    const hit = await caches.match(key, { cacheName: name, ignoreVary: true, ignoreSearch: true });
    if (hit) return hit;
  }
  return fetch(request);
}

/** A page offline: from the snapshot, or a redirect to the Library when
 *  this page was never cached; null when there is no snapshot at all (the
 *  navigation then fails, and the app falls back to offline.html). */
async function offlineDocument(url) {
  const snap = P.pickSnapshot(await completeSnapshots(), BUILD);
  if (!snap) return null;
  const at = { cacheName: snap.name, ignoreVary: true };
  const hit = await caches.match(P.docKey(url.href, ORIGIN), at);
  if (hit) return hit;
  const library = await caches.match(P.docKey('/library', ORIGIN), at);
  if (!library) return null;
  discard(library);
  return Response.redirect(new URL(P.UNCACHED_FALLBACK, ORIGIN).href, 302);
}

/** Keep the snapshot's copy of a page current, but only for pages it
 *  already holds, only from this build and only for a signed-in render
 *  (shouldCacheDocument). */
async function refresh(url, response) {
  const name = P.cacheName(BUILD);
  const key = P.docKey(url.href, ORIGIN);
  // caches.match never creates a cache (caches.open would, and could bring
  // back an empty one just dropped by a repair or a purge).
  const keep = P.shouldCacheDocument(response, BUILD)
    && !!(await caches.match(P.MARKER_PATH, { cacheName: name }))
    && !!(await caches.match(key, { cacheName: name, ignoreVary: true }));
  if (!keep) {
    discard(response);
    return;
  }
  await (await caches.open(name)).put(key, response);
}

async function cacheRoutes(routes) {
  const name = P.cacheName(BUILD);
  if (!(await caches.match(P.MARKER_PATH, { cacheName: name }))) return;
  const cache = await caches.open(name);
  for (const route of routes) {
    if (!P.isCacheableRoute(route)) continue;
    try {
      await fetchWithin(route, P.INSTALL_FETCH_MS, (doc) => {
        if (P.shouldCacheDocument(doc, BUILD)) return cache.put(P.docKey(route, ORIGIN), doc);
        discard(doc);
      });
    } catch {
      // Offline or the server is away: the pin page gets cached next time.
    }
  }
}

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));
}

async function serveDocument(event) {
  const request = event.request;
  const url = new URL(request.url);
  if (P.hasOfflineHint(url.href) || self.navigator.onLine === false) {
    const cached = await offlineDocument(url);
    if (cached) {
      offlineMode = true;
      return cached;
    }
    return fetch(request);
  }
  const network = fetch(request);
  let response;
  try {
    response = await Promise.race([network, timeout(P.NAV_TIMEOUT_MS)]);
  } catch {
    const cached = await offlineDocument(url);
    if (!cached) return network;
    offlineMode = true;
    // A slow page that does arrive still refreshes the snapshot.
    event.waitUntil(network.then((late) => refresh(url, late)).catch(() => {}));
    return cached;
  }
  if (P.isServerDown(response.status)) {
    const cached = await offlineDocument(url);
    if (cached) {
      discard(response);
      offlineMode = true;
      return cached;
    }
  }
  offlineMode = false;
  event.waitUntil(refresh(url, response.clone()).catch(() => {}));
  return response;
}
