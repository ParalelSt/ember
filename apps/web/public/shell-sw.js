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
  else if (msg.type === 'purge') event.waitUntil(purge(typeof msg.buildId === 'string' && msg.buildId ? msg.buildId : null));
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
    const res = await fetch('/api/app/shell-manifest', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`shell-sw: manifest answered ${res.status}`);
    const manifest = await res.json();
    // The host is mid-update: its files belong to another build than the
    // one this worker was registered for. Try again on a later start.
    if (manifest.buildId !== BUILD) throw new Error(`shell-sw: manifest is ${manifest.buildId}, worker is ${BUILD}`);
    // The pages first: signed out (after a sign-out's purge, on /auth) they
    // are redirects, and the install stops after one small request instead
    // of after downloading every static file.
    const docs = [];
    for (const route of P.KEY_ROUTES) {
      const doc = await fetch(route, { cache: 'no-store', credentials: 'same-origin' });
      if (!P.shouldCacheDocument(doc, BUILD)) throw new Error(`shell-sw: ${route} is not a page of ${BUILD}`);
      docs.push([route, doc]);
    }
    // A leftover from an install that failed half way: start clean.
    await caches.delete(name);
    const cache = await caches.open(name);
    const files = P.staticFiles(manifest.files);
    for (const batch of P.batches(files, P.BATCH_SIZE)) await cache.addAll(batch);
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
    const marker = await (await caches.open(name)).match(P.MARKER_PATH);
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

/** With a build: only that build's snapshot goes (a page of it could not
 *  load one of its chunks, so it cannot be trusted); offline then falls back
 *  to the previous complete snapshot. Without: every snapshot goes and the
 *  worker unregisters itself (sign-out: the cached pages hold the account),
 *  so the next signed-in start registers it again and builds a new one. */
async function purge(buildId) {
  if (buildId) {
    await caches.delete(P.cacheName(buildId));
    return;
  }
  for (const name of await caches.keys()) if (P.buildOf(name) !== null) await caches.delete(name);
  try {
    await self.registration.unregister();
  } catch {
    // Already gone, or an odd state: the snapshots are gone either way.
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
    const hit = await (await caches.open(name)).match(key, { ignoreVary: true, ignoreSearch: true });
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
  const cache = await caches.open(snap.name);
  const hit = await cache.match(P.docKey(url.href, ORIGIN), { ignoreVary: true });
  if (hit) return hit;
  const library = await cache.match(P.docKey('/library', ORIGIN), { ignoreVary: true });
  if (library) return Response.redirect(new URL(P.UNCACHED_FALLBACK, ORIGIN).href, 302);
  return null;
}

/** Keep the snapshot's copy of a page current, but only for pages it
 *  already holds, only from this build and only for a signed-in render
 *  (shouldCacheDocument). */
async function refresh(url, response) {
  if (!P.shouldCacheDocument(response, BUILD)) return;
  const cache = await caches.open(P.cacheName(BUILD));
  if (!(await cache.match(P.MARKER_PATH))) return;
  const key = P.docKey(url.href, ORIGIN);
  if (!(await cache.match(key, { ignoreVary: true }))) return;
  await cache.put(key, response);
}

async function cacheRoutes(routes) {
  const cache = await caches.open(P.cacheName(BUILD));
  if (!(await cache.match(P.MARKER_PATH))) return;
  for (const route of routes) {
    if (!P.isCacheableRoute(route)) continue;
    try {
      const doc = await fetch(route, { cache: 'no-store', credentials: 'same-origin' });
      if (P.shouldCacheDocument(doc, BUILD)) await cache.put(P.docKey(route, ORIGIN), doc);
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
      offlineMode = true;
      return cached;
    }
  }
  offlineMode = false;
  event.waitUntil(refresh(url, response.clone()).catch(() => {}));
  return response;
}
