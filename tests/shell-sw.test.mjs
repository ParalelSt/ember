/** The shell service worker (apps/web/public/shell-sw.js) in a real Chromium.
 *
 *      node tests/shell-sw.test.mjs      # or: npm run test:shell-sw
 *
 *  The unit tests (apps/web/lib/shellSw/*.test.ts) run the worker in a vm
 *  with a fake Cache API; this runs the same files as a real worker, so the
 *  browser's own rules apply: importScripts with a query, Cache Storage key
 *  matching, redirects answered to a navigation, the kill switch replacing
 *  the script. The server is a tiny stand-in for Ember on a free localhost
 *  port (a secure context, like the emulator's http://localhost:3050). Its
 *  "down" switch drops every connection, the way a dead network looks to
 *  the worker. No Next build, no PocketBase, never ports 3000/8090. */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let chromium;
try { ({ chromium } = await import('playwright-core')); }
catch { console.error('needs playwright-core: npm i -D playwright-core'); process.exit(2); }

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, '..', 'apps', 'web', 'public');

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = path.join(process.env.HOME ?? '', 'Library/Caches/ms-playwright');
  if (!fs.existsSync(root)) throw new Error('no Playwright browser cache: set CHROME_PATH');
  for (const d of fs.readdirSync(root).filter((x) => x.startsWith('chromium-')).sort().reverse()) {
    const found = execSync(
      `find "${path.join(root, d)}" -maxdepth 6 -type f \\( -name "Google Chrome for Testing" -o -name "Chromium" \\) 2>/dev/null | head -1`,
      { encoding: 'utf8' },
    ).trim();
    if (found) return found;
  }
  throw new Error('no Chromium binary found: set CHROME_PATH');
}

const BUILD = 't1';
const ROUTE_CHUNK = '/_next/static/chunks/app/(app)/playlist/[id]/page-2.js';
// `build` is what the host runs now: a release swaps it, and the old build's
// files are gone from the server at once, as when .next is replaced.
// bigPages: pages larger than Chromium takes in without the reader asking.
// On the emulator (2026-12-12) five unread key pages plus the page's own
// requests used up Chromium's six connections per host and the install
// queued forever. Desktop Chromium does not stall the same way, so section
// 10 is a smoke check; the regression test is in lib/shellSw/worker.test.ts
// (every page body is read before the next fetch). `held` are the
// responses to /hold, which never finish.
const state = { down: false, kill: false, hits: [], build: BUILD, failing: new Set(), bigPages: false, held: [] };
const PAD = `<!--${'x'.repeat(16 * 1024 * 1024)}-->`;

/** The static files of a build, as its manifest lists them. t1 is the
 *  first checks' build; the handover checks use builds with a boot chunk
 *  and two lazy chunks each (loaded later, like NowPlaying or LyricsPanel). */
function filesOf(build) {
  if (build === BUILD) return ['/_next/static/chunks/app-1.js', ROUTE_CHUNK];
  return [`/_next/static/chunks/app-${build}.js`, `/_next/static/chunks/lazy-${build}.js`, `/_next/static/chunks/lazy2-${build}.js`];
}

function chunkBody(file) {
  const m = /\/(app|lazy|lazy2)-([\w]+)\.js$/.exec(file);
  if (!m) return 'document.body.dataset.route = "yes";';
  if (m[1] === 'app') return `document.body.dataset.boot = ${JSON.stringify(m[2] === '1' ? 'yes' : m[2])};`;
  return `document.body.dataset.${m[1]} = ${JSON.stringify(m[2])};`;
}

function page(pathname) {
  const build = state.build;
  // The cached chunk marks the page as started, the way the app's scripts
  // would hydrate it; the route chunk is asked for in Next's spelling.
  const scripts = build === BUILD
    ? `<script src="/_next/static/chunks/app-1.js"></script>
<script src="/_next/static/chunks/app/(app)/playlist/%5Bid%5D/page-2.js"></script>`
    : `<script src="/_next/static/chunks/app-${build}.js"></script>`;
  return `<!doctype html><title>${pathname}</title><body><h1>${pathname} of ${build}</h1>
${scripts}
<script>
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'ember-shell-ready') window.__ready = e.data.buildId; });
  navigator.serviceWorker.startMessages();
  navigator.serviceWorker.register('/shell-sw.js?build=${build}', { scope: '/', updateViaCache: 'none' }).then((r) => {
    const w = r.installing;
    if (w) w.addEventListener('statechange', () => { if (w.state === 'redundant') window.__failed = '${build}'; });
  });
</script></body>`;
}

/** Loads a script the way a lazy chunk loads: true when it ran. */
function lazyLoad(tab, src) {
  return tab.evaluate((s) => new Promise((resolve) => {
    const el = document.createElement('script');
    el.src = s;
    el.onload = () => resolve(true);
    el.onerror = () => resolve(false);
    document.head.appendChild(el);
  }), src);
}

/** Polls fn in the page until it returns true: false after ms. (Playwright's
 *  waitForFunction takes the promise of an async predicate as truthy, so it
 *  cannot wait on Cache Storage or registrations.) */
async function until(tab, fn, arg, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await tab.evaluate(fn, arg)) === true) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

const allGone = async () => (await navigator.serviceWorker.getRegistrations()).length === 0 && (await caches.keys()).length === 0;

async function snapshots(tab) {
  return (await tab.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('ember-shell-')))).sort();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  state.hits.push(url.pathname + url.search);
  if (state.down) return req.socket.destroy();
  const send = (status, type, body, headers = {}) => {
    res.writeHead(status, { 'content-type': type, 'x-ember-build': state.build, 'cache-control': 'no-cache', ...headers });
    res.end(body);
  };
  const p = url.pathname;
  if (p === '/shell-sw.js') return send(200, 'text/javascript', fs.readFileSync(path.join(PUBLIC, state.kill ? 'shell-sw-kill.js' : 'shell-sw.js')));
  if (p === '/shell-sw/policy.js') return send(200, 'text/javascript', fs.readFileSync(path.join(PUBLIC, 'shell-sw', 'policy.js')));
  if (p === '/api/app/shell-manifest') return send(200, 'application/json', JSON.stringify({ buildId: state.build, files: filesOf(state.build) }));
  if (p === '/api/version') return send(200, 'application/json', JSON.stringify({ shellSw: 'on' }));
  if (p.startsWith('/_next/static/')) {
    const file = decodeURIComponent(p);
    if (state.failing.has(file)) return send(500, 'text/plain', 'broken');
    if (filesOf(state.build).includes(file)) return send(200, 'text/javascript', chunkBody(file));
  }
  if (p === '/auth') return send(200, 'text/html', '<h1>sign in</h1>');
  if (p === '/hold') return void state.held.push(res);
  if (p.startsWith('/_next/') || p.startsWith('/api/')) return send(404, 'text/plain', 'not found');
  return send(200, 'text/html; charset=utf-8', state.bigPages ? page(p) + PAD : page(p));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://localhost:${server.address().port}`;

let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };

const browser = await chromium.launch({ executablePath: findChrome() });
try {
  const ctx = await browser.newContext();
  const tab = await ctx.newPage();

  // 1. Online: the worker installs a complete snapshot and says so.
  await tab.goto(`${ORIGIN}/`);
  await tab.waitForFunction(() => window.__ready, null, { timeout: 15000 });
  check('the worker reports a complete snapshot for its build', (await tab.evaluate(() => window.__ready)) === BUILD);
  const cached = await tab.evaluate(async () => {
    const c = await caches.open('ember-shell-t1');
    return (await c.keys()).map((r) => new URL(r.url).pathname);
  });
  check('the snapshot holds the key pages, the chunks and the marker', ['/', '/library', '/library/liked', '/library/recent', '/settings', '/_next/static/chunks/app-1.js', '/__complete__'].every((p) => cached.includes(p)));

  // 2. Online: data requests never reach the worker.
  const api = await tab.evaluate(async () => (await fetch('/api/version')).status);
  check('an /api request still goes to the server online', api === 200);

  // 3. Offline (every connection dropped): pages come from the snapshot.
  state.down = true;
  await tab.goto(`${ORIGIN}/?ember-offline=1`);
  check('the hinted start opens the cached home page', (await tab.locator('h1').innerText()) === `/ of ${BUILD}`);
  check('its chunk runs from the snapshot', (await tab.evaluate(() => document.body.dataset.boot)) === 'yes');
  check('the route chunk is found in Next\'s %5B spelling', (await tab.evaluate(() => document.body.dataset.route)) === 'yes');

  await tab.goto(`${ORIGIN}/library/liked?from=home`);
  check('a key page opens offline, query and all', (await tab.locator('h1').innerText()) === `/library/liked of ${BUILD}`);

  await tab.goto(`${ORIGIN}/artist/xyz`);
  check('a page never cached lands on the Library', new URL(tab.url()).pathname === '/library' && new URL(tab.url()).searchParams.get('offline') === '1');

  const apiOffline = await tab.evaluate(async () => { try { await fetch('/api/version'); return 'answered'; } catch { return 'failed'; } });
  check('offline, /api is not answered from any cache', apiOffline === 'failed');

  const rsc = await tab.evaluate(async () => {
    const t0 = performance.now();
    try { await fetch('/library?_rsc=1', { headers: { RSC: '1' } }); return 'answered'; } catch { return performance.now() - t0 < 1000 ? 'refused' : 'slow'; }
  });
  check('offline, a client navigation data request is refused at once', rsc === 'refused');

  // 4. Back online: the network answers pages again.
  state.down = false;
  state.hits = [];
  await tab.goto(`${ORIGIN}/library`);
  check('online again, pages come from the server', state.hits.includes('/library'));

  // 5. With no snapshot, an offline start fails (the app then shows offline.html).
  await tab.evaluate(async () => { for (const k of await caches.keys()) await caches.delete(k); });
  state.down = true;
  const failed = await tab.goto(`${ORIGIN}/?ember-offline=1`).then(() => false, () => true);
  check('with no snapshot the offline start is a failed load', failed);
  state.down = false;

  // 6. Kill switch: the next check of the script removes the worker.
  const ctx2 = await browser.newContext();
  const tab2 = await ctx2.newPage();
  await tab2.goto(`${ORIGIN}/`);
  await tab2.waitForFunction(() => window.__ready, null, { timeout: 15000 });
  state.kill = true;
  await tab2.evaluate(async () => (await navigator.serviceWorker.getRegistration('/')).update());
  check('the kill switch unregisters the worker and drops its snapshots', await until(tab2, allGone));
  state.kill = false;
  await ctx2.close();

  // 7. A release, N -> N+1, with a page of N still open (slice 6).
  state.build = 'n1';
  const ctx3 = await browser.newContext();
  const a = await ctx3.newPage();
  await a.goto(`${ORIGIN}/`);
  await a.waitForFunction(() => window.__ready === 'n1', null, { timeout: 15000 });
  // The first page of an install is not controlled (no clients.claim): the
  // page as the app has it from its next start on.
  await a.reload();
  check('N: the page runs under the N worker', (await a.evaluate(() => navigator.serviceWorker.controller && navigator.serviceWorker.controller.scriptURL)).endsWith('build=n1'));

  state.build = 'n2';
  check('N+1 on the host: N\'s chunks are gone from the server', (await fetch(`${ORIGIN}/_next/static/chunks/lazy-n1.js`)).status === 404);
  check('the open N page still lazy-loads its own chunk (from N\'s snapshot)', (await lazyLoad(a, '/_next/static/chunks/lazy-n1.js')) && (await a.evaluate(() => document.body.dataset.lazy)) === 'n1');

  // N+1's install fails half way (a chunk the host cannot serve).
  state.failing.add('/_next/static/chunks/lazy2-n2.js');
  const b = await ctx3.newPage();
  await b.goto(`${ORIGIN}/library`);
  check('the next page comes from the host, built by N+1', (await b.locator('h1').innerText()) === '/library of n2');
  await b.waitForFunction(() => window.__failed === 'n2', null, { timeout: 15000 });
  check('a failed N+1 install leaves no N+1 snapshot', !(await snapshots(b)).includes('ember-shell-n2'));
  state.down = true;
  await b.goto(`${ORIGIN}/?ember-offline=1`);
  check('offline before N+1 is complete: N\'s snapshot answers', (await b.locator('h1').innerText()) === '/ of n1' && (await b.evaluate(() => document.body.dataset.boot)) === 'n1');
  state.down = false;
  state.failing.clear();

  // N+1 installs for real and waits (no skipWaiting on install).
  await b.goto(`${ORIGIN}/library`);
  await b.waitForFunction(() => window.__ready === 'n2', null, { timeout: 15000 });
  const regB = await b.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration('/');
    return { active: r.active && r.active.scriptURL, waiting: r.waiting && r.waiting.scriptURL };
  });
  check('N+1 complete: it waits while N stays in charge', regB.active.endsWith('build=n1') && regB.waiting.endsWith('build=n2'));

  // The release reload's skipWaiting: N+1 takes over the open N page.
  await a.evaluate(() => new Promise((resolve) => {
    navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true });
    navigator.serviceWorker.getRegistration('/').then((r) => r.waiting.postMessage({ type: 'skipWaiting' }));
  }));
  check('skipWaiting: N+1 takes over at once', (await a.evaluate(() => navigator.serviceWorker.controller.scriptURL)).endsWith('build=n2'));
  check('the N page, now under N+1, still lazy-loads its own chunk', (await lazyLoad(a, '/_next/static/chunks/lazy2-n1.js')) && (await a.evaluate(() => document.body.dataset.lazy2)) === 'n1');
  check('N+1 keeps N\'s snapshot as the previous one', JSON.stringify(await snapshots(a)) === JSON.stringify(['ember-shell-n1', 'ember-shell-n2']));
  state.down = true;
  await b.goto(`${ORIGIN}/?ember-offline=1`);
  check('offline after the upgrade: N+1\'s snapshot answers', (await b.locator('h1').innerText()) === '/ of n2' && (await b.evaluate(() => document.body.dataset.boot)) === 'n2');
  state.down = false;
  await ctx3.close();

  // 8. The plain upgrade: N+1 waits, the app is closed, the next start is offline.
  state.build = 'm1';
  const ctx4 = await browser.newContext();
  let c = await ctx4.newPage();
  await c.goto(`${ORIGIN}/`);
  await c.waitForFunction(() => window.__ready === 'm1', null, { timeout: 15000 });
  state.build = 'm2';
  await c.goto(`${ORIGIN}/library`);
  await c.waitForFunction(() => window.__ready === 'm2', null, { timeout: 15000 });
  await c.close();
  state.down = true;
  c = await ctx4.newPage();
  await c.goto(`${ORIGIN}/?ember-offline=1`);
  check('a cold start after the upgrade activates N+1 and serves its snapshot', (await c.locator('h1').innerText()) === '/ of m2' && (await c.evaluate(() => navigator.serviceWorker.controller.scriptURL)).endsWith('build=m2'));

  // 9. A chunk failure (purge with the build and the file), then sign-out
  // (purge of everything).
  const LAZY = '/_next/static/chunks/lazy-m2.js';
  const askRepair = () => c.evaluate((url) => navigator.serviceWorker.controller.postMessage({ type: 'purge', buildId: 'm2', url }), LAZY);
  // caches.match with a cacheName never creates the cache (caches.open
  // would, and could bring back one the worker just dropped).
  const holds = () => c.evaluate(async (url) => {
    if (!(await caches.has('ember-shell-m2'))) return 'gone';
    const at = { cacheName: 'ember-shell-m2' };
    return (await caches.match(url, at)) && (await caches.match('/__complete__', at)) ? 'whole' : 'broken';
  }, LAZY);
  const dropLazy = () => c.evaluate(async (url) => (await caches.open('ember-shell-m2')).delete(url), LAZY);
  const settle = (want) => until(c, async ([url, w]) => {
    if (!(await caches.keys()).includes('ember-shell-m2')) return w === 'gone';
    const at = { cacheName: 'ember-shell-m2' };
    return w === 'whole' && !!(await caches.match(url, at)) && !!(await caches.match('/__complete__', at));
  }, [LAZY, want]);

  state.down = false;
  await askRepair();
  await c.waitForTimeout(500);
  check('a failed chunk its snapshot holds (a passing network error) leaves the snapshot alone', (await holds()) === 'whole');
  await dropLazy();
  await askRepair();
  check('a snapshot that lacks the failed chunk is built again from the host', await settle('whole'));
  state.down = true;
  await dropLazy();
  await askRepair();
  check('with no host to rebuild from, the broken snapshot is dropped', (await settle('gone')) && JSON.stringify(await snapshots(c)) === JSON.stringify(['ember-shell-m1']));
  await c.goto(`${ORIGIN}/?ember-offline=1`);
  check('offline, the previous complete snapshot then answers', (await c.locator('h1').innerText()) === '/ of m1');
  state.down = false;
  await c.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: 'purge' }));
  check('a full purge drops every snapshot and unregisters the worker', await until(c, allGone));
  await ctx4.close();

  // 10. Real-sized pages with two connections kept busy by the page: the
  // install still completes.
  state.bigPages = true;
  state.build = 'k1';
  const ctx5 = await browser.newContext();
  const k = await ctx5.newPage();
  // Connections the page keeps busy the whole time, as the app does.
  await k.addInitScript(() => { for (let i = 0; i < 2; i++) fetch(`/hold?${i}`).catch(() => {}); });
  await k.goto(`${ORIGIN}/`);
  const installedBig = await k.waitForFunction(() => window.__ready === 'k1', null, { timeout: 20000 }).then(() => true, () => false);
  check('with real-sized pages and busy connections the install still completes', installedBig);
  check('and its snapshot is complete', installedBig && (await k.evaluate(async () => !!(await caches.match('/__complete__', { cacheName: 'ember-shell-k1' })))));
  state.bigPages = false;
  for (const res of state.held.splice(0)) res.destroy();
  await ctx5.close();
} catch (e) {
  console.error(e);
  fail++;
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
