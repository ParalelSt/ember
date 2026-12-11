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
const state = { down: false, kill: false, hits: [] };

function page(pathname) {
  // The cached chunk marks the page as started, the way the app's scripts
  // would hydrate it; the route chunk is asked for in Next's spelling.
  return `<!doctype html><title>${pathname}</title><body><h1>${pathname} of ${BUILD}</h1>
<script src="/_next/static/chunks/app-1.js"></script>
<script src="/_next/static/chunks/app/(app)/playlist/%5Bid%5D/page-2.js"></script>
<script>
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'ember-shell-ready') window.__ready = e.data.buildId; });
  navigator.serviceWorker.startMessages();
  navigator.serviceWorker.register('/shell-sw.js?build=${BUILD}', { scope: '/', updateViaCache: 'none' });
</script></body>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  state.hits.push(url.pathname + url.search);
  if (state.down) return req.socket.destroy();
  const send = (status, type, body, headers = {}) => {
    res.writeHead(status, { 'content-type': type, 'x-ember-build': BUILD, 'cache-control': 'no-cache', ...headers });
    res.end(body);
  };
  const p = url.pathname;
  if (p === '/shell-sw.js') return send(200, 'text/javascript', fs.readFileSync(path.join(PUBLIC, state.kill ? 'shell-sw-kill.js' : 'shell-sw.js')));
  if (p === '/shell-sw/policy.js') return send(200, 'text/javascript', fs.readFileSync(path.join(PUBLIC, 'shell-sw', 'policy.js')));
  if (p === '/api/app/shell-manifest') return send(200, 'application/json', JSON.stringify({ buildId: BUILD, files: ['/_next/static/chunks/app-1.js', ROUTE_CHUNK] }));
  if (p === '/api/version') return send(200, 'application/json', JSON.stringify({ shellSw: 'on' }));
  if (p === '/_next/static/chunks/app-1.js') return send(200, 'text/javascript', 'document.body.dataset.boot = "yes";');
  if (decodeURIComponent(p) === ROUTE_CHUNK) return send(200, 'text/javascript', 'document.body.dataset.route = "yes";');
  if (p === '/auth') return send(200, 'text/html', '<h1>sign in</h1>');
  if (p.startsWith('/_next/') || p.startsWith('/api/')) return send(404, 'text/plain', 'not found');
  return send(200, 'text/html; charset=utf-8', page(p));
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
  await tab2.waitForFunction(async () => (await navigator.serviceWorker.getRegistrations()).length === 0 && (await caches.keys()).length === 0, null, { timeout: 15000, polling: 200 });
  check('the kill switch unregisters the worker and drops its snapshots', true);
  state.kill = false;
} catch (e) {
  console.error(e);
  fail++;
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
