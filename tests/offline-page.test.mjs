/** The bundled cold-start page (apps/mobile/public/offline.html).
 *
 *      node tests/offline-page.test.mjs      # or: npm run test:offline-page
 *
 *  The page ships inside the APK and is shown by Capacitor's server.errorPath
 *  when the live server cannot be reached, so it must work from the plugin
 *  alone. No server and no phone here: the file is loaded over file:// with a
 *  fake `Capacitor` (EmberOffline + MediaSession + convertFileSrc) injected
 *  before it runs, which is exactly the surface the real shell gives it.
 *  The emulator run in the task report covers the real bridge. */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let chromium;
try { ({ chromium } = await import('playwright-core')); }
catch { console.error('needs playwright-core: npm i -D playwright-core'); process.exit(2); }

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(here, '..', 'apps', 'mobile', 'public', 'offline.html');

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

// Where "Try again" should land. A real file so the navigation can be observed.
const serverStub = path.join(os.tmpdir(), `ember-offline-server-${process.pid}.html`);
fs.writeFileSync(serverStub, '<title>Server</title><h1>THE SERVER UI</h1>');

let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };

const browser = await chromium.launch({ executablePath: findChrome(), args: ['--allow-file-access-from-files'] });

/** One page with the fake plugin injected. `pins`/`files` shape the status;
 *  `art` is trackId -> absolute local art path (status().artFiles). */
async function open({ plugin = true, pins, files, art = {}, artBytes = null, themeScript = null, reachOn = 0, clock = false, online = true } = {}) {
  const ctx = await browser.newContext();
  // What MainActivity registers as a document-start script for this page.
  if (themeScript) await ctx.addInitScript({ content: themeScript });
  await ctx.addInitScript(({ plugin, pins, files, art, artBytes, serverUrl, reachOn, online }) => {
    window.__calls = [];
    window.__probes = 0;
    // reachOn: 0 = the retry probe always passes; N = passes from the Nth
    // probe on; -1 = never passes. The probe is the page's no-cors fetch.
    window.__reachOn = reachOn;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: online });
    // The page re-reads local art through fetch to hand the native plugin a
    // data: URL; a capfile:// path cannot really be fetched in a browser.
    if (artBytes) window.fetch = async () => ({ blob: async () => new Blob([artBytes], { type: 'image/jpeg' }) });
    else window.fetch = async () => {
      const n = ++window.__probes, on = window.__reachOn;
      if (on < 0 || (on > 0 && n < on)) throw new TypeError('Failed to fetch');
      return { type: 'opaque' };
    };
    if (!plugin) return;                    // no plugin: the fallback path
    const tracksById = {
      p1: [
        { id: 't1', title: 'First Song', artist: 'Artist One' },
        { id: 't2', title: 'Second Song', artist: 'Artist Two' },
        { id: 't3', title: 'Undownloaded', artist: 'Artist Three' },
      ],
      p2: [{ id: 't4', title: 'Liked Song', artist: 'Artist Four' }],
    };
    window.Capacitor = {
      convertFileSrc: (p) => `capfile://${p}`,
      Plugins: {
        EmberOffline: {
          status: async () => ({ pins, trackFiles: files, artFiles: art, totalBytes: 327155712 }),
          tracks: async ({ id }) => ({ tracks: tracksById[id] ?? [] }),
          retry: async ({ id }) => { window.__calls.push(['retry', id]); },
          serverUrl: async () => ({ url: serverUrl }),
        },
        MediaSession: {
          setMetadata: async (o) => { window.__calls.push(['meta', o.title, o.artwork ?? null]); },
          setPlaybackState: async (o) => { window.__calls.push(['state', o.playbackState]); },
          setActionHandler: async (o, cb) => { (window.__handlers ??= {})[o.action] = cb; },
        },
      },
    };
  }, { plugin, pins, files, art, artBytes, serverUrl: `file://${serverStub}`, reachOn, online });
  const page = await ctx.newPage();
  if (clock) await page.clock.install();
  // Nothing here needs real decoding, and a fake path would stall on load.
  await page.addInitScript(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', { configurable: true, get() { return !this.__playing; } });
    HTMLMediaElement.prototype.play = function () { this.__playing = true; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
    HTMLMediaElement.prototype.pause = function () { this.__playing = false; this.dispatchEvent(new Event('pause')); };
  });
  await page.goto(`file://${PAGE}`);
  return { ctx, page };
}

const twoPins = {
  pins: [
    { id: 'p1', name: 'Roadtrip', total: 3, done: 2, failed: 0, downloading: false },
    { id: 'p2', name: 'Liked songs', total: 1, done: 0, failed: 0, downloading: false },
  ],
  files: { t1: '/data/offline/t1.m4a', t2: '/data/offline/t2.m4a' },
};

const openRoadtrip = async (page) => page.locator('.collection').filter({ hasText: 'Roadtrip' }).click();

// 1. Pins render as collection cards, including empty pins.
{
  const { ctx, page } = await open(twoPins);
  const text = await page.locator('body').innerText();
  check('the header says Offline', text.includes('Offline'));
  check('the pin is listed by name with downloaded count', text.includes('Roadtrip') && text.includes('2 of 3 downloaded'));
  check('Liked songs is ordered before Roadtrip', (await page.locator('.collection h2').allTextContents()).join(',') === 'Liked songs,Roadtrip');
  check('a pin with nothing downloaded remains visible and disabled', await page.locator('.collection').first().getAttribute('tabindex') === '-1');
  check('storage text is formatted on the home screen', text.includes('312.0 MB on this phone') || text.includes('312 MB on this phone'));

  // 2. Tapping a row plays it from the local file, with session metadata.
  await openRoadtrip(page);
  check('opening a collection shows Back and labels missing tracks', (await page.locator('body').innerText()).includes('Not downloaded') && await page.getByRole('button', { name: 'Back' }).count() === 1);
  await page.locator('.row:not(.missing)').first().click();
  const src = await page.locator('audio').evaluate((a) => a.src);
  check('the row plays the local file through convertFileSrc', src === 'capfile:///data/offline/t1.m4a');
  check('the now-playing bar shows the track', (await page.locator('#nowTitle').innerText()) === 'First Song');
  const calls = await page.evaluate(() => window.__calls);
  check('the native media session gets the metadata', calls.some(([k, v]) => k === 'meta' && v === 'First Song'));
  check('the native media session goes to playing', calls.some(([k, v]) => k === 'state' && v === 'playing'));

  // 3. Next, previous and the lock-screen handlers move within the pin.
  await page.locator('#next').click();
  check('next plays the second track', (await page.locator('#nowTitle').innerText()) === 'Second Song');
  await page.locator('#prev').click();
  check('previous goes back', (await page.locator('#nowTitle').innerText()) === 'First Song');
  await page.evaluate(() => window.__handlers.nexttrack());
  check('the lock-screen next handler advances', (await page.locator('#nowTitle').innerText()) === 'Second Song');
  await page.evaluate(() => window.__handlers.previoustrack());
  check('the lock-screen previous handler goes back', (await page.locator('#nowTitle').innerText()) === 'First Song');
  await page.evaluate(() => window.__handlers.nexttrack());
  await page.evaluate(() => window.__handlers.nexttrack());
  check('next stops at the end of the pin', (await page.locator('#nowTitle').innerText()) === 'Second Song');

  // 4. A finished track auto-advances.
  await page.evaluate(() => window.__handlers.previoustrack());
  await page.locator('audio').evaluate((a) => a.dispatchEvent(new Event('ended')));
  check('a finished track advances to the next', (await page.locator('#nowTitle').innerText()) === 'Second Song');

  // 5. Pause and play keep the button and the session in step.
  await page.locator('#toggle').click();
  check('pausing updates the button', (await page.locator('#toggle').innerText()) === '▶');
  const after = await page.evaluate(() => window.__calls);
  check('pausing tells the native session', after.some(([k, v]) => k === 'state' && v === 'paused'));

  // 6. A file that will not play says so instead of failing silently.
  await page.locator('audio').evaluate((a) => a.dispatchEvent(new Event('error')));
  check('an unplayable download is reported', (await page.locator('#nowArtist').innerText()).includes('could not be played'));

  // 7. Try again goes to the server URL the plugin reports.
  await Promise.all([page.waitForURL(`file://${serverStub}`), page.getByRole('button', { name: 'Try again' }).click()]);
  check('Try again loads the server URL', (await page.locator('h1').innerText()) === 'THE SERVER UI');
  await ctx.close();
}

// Collection navigation and missing download retry.
{
  const { ctx, page } = await open(twoPins);
  await openRoadtrip(page);
  check('collection reports missing song count', (await page.locator('body').innerText()).includes('1 song not downloaded'));
  await page.getByRole('button', { name: 'Retry' }).click();
  check('Retry calls the plugin with the pin id', JSON.stringify(await page.evaluate(() => window.__calls)).includes('["retry","p1"]'));
  await page.getByRole('button', { name: 'Back' }).click();
  check('Back button returns home', await page.locator('.collection').count() === 2);
  await openRoadtrip(page);
  await page.evaluate(() => history.back());
  await page.waitForFunction(() => !!document.querySelector('.collection'));
  check('Android history back returns home', await page.locator('.collection').count() === 2);
  await ctx.close();
  const offline = await open({ ...twoPins, online: false });
  await openRoadtrip(offline.page);
  const retry = offline.page.getByRole('button', { name: 'Retry when online' });
  check('Retry is disabled offline', await retry.isDisabled());
  await offline.ctx.close();
}

// 7b. A track with local art renders it in the list and in MediaMetadata;
// a track with none is graceful (no broken <img>, no artwork entry).
{
  const { ctx, page } = await open({ ...twoPins, art: { t1: '/data/offline/art/t1.jpg' } });
  await openRoadtrip(page);
  const artImgs = await page.locator('.row .art').count();
  check('exactly one row has an art thumbnail (only t1 has local art)', artImgs === 1);
  const artSrc = await page.locator('.row .art').first().evaluate((img) => img.src);
  check('the art thumbnail is the converted local path', artSrc === 'capfile:///data/offline/art/t1.jpg');

  await page.locator('.row').first().click(); // t1: has art
  let calls = await page.evaluate(() => window.__calls);
  const t1Meta = calls.find(([k, v]) => k === 'meta' && v === 'First Song');
  check('MediaMetadata artwork uses the converted local art path for t1',
    !!t1Meta && JSON.stringify(t1Meta[2]) === JSON.stringify([{ src: 'capfile:///data/offline/art/t1.jpg', sizes: '512x512' }]));

  await page.locator('#next').click(); // t2: no art
  calls = await page.evaluate(() => window.__calls);
  const t2Meta = [...calls].reverse().find(([k, v]) => k === 'meta' && v === 'Second Song');
  check('a track with no local art sends no artwork entry (graceful)', !!t2Meta && t2Meta[2] == null);
  await ctx.close();
}

// 7c. The lock screen gets the art as a data: URL: the native media-session
// plugin fetches artwork over HTTP, so the _capacitor_file_ URL that works
// inside this page leaves the lock screen with no cover at all.
{
  const { ctx, page } = await open({ ...twoPins, art: { t1: '/data/offline/art/t1.jpg' }, artBytes: 'foo' });
  await openRoadtrip(page);
  await page.locator('.row').first().click();                 // t1: has art
  await page.waitForFunction(() => window.__calls.filter(([k]) => k === 'meta').length >= 2);
  const metas = (await page.evaluate(() => window.__calls)).filter(([k]) => k === 'meta');
  check('the lock screen is given the art inline as a data: URL',
    JSON.stringify(metas.at(-1)[2]) === JSON.stringify([{ src: 'data:image/jpeg;base64,Zm9v', sizes: '512x512' }]));
  check('the data: URL follow-up keeps the track title', metas.at(-1)[1] === 'First Song');

  // Skipping on before the read lands must not leave the previous cover up.
  await page.evaluate(() => { window.__calls.length = 0; });
  await page.locator('#next').click();                        // t2: no art
  await page.waitForTimeout(150);
  const after = (await page.evaluate(() => window.__calls)).filter(([k]) => k === 'meta');
  check('no stale art follow-up arrives for a track with none',
    after.length === 1 && after[0][1] === 'Second Song' && after[0][2] == null);
  await ctx.close();
}

// 8. Nothing downloaded at all: a plain explanation, no empty sections.
{
  const { ctx, page } = await open({ pins: [], files: {}, reachOn: -1, clock: true });
  await page.clock.runFor(100);
  check('with no pins it first shows Connecting, not Offline', (await page.locator('body').innerText()).includes('Attempt 1 of 5'));
  await page.clock.runFor(16000);
  const text = await page.locator('body').innerText();
  check('with no pins the page says so', text.includes('Nothing downloaded yet'));
  check('with no pins there are no rows', (await page.locator('.row').count()) === 0);
  await ctx.close();
}

// 8b. The retry rounds (no downloads). Fake clock: 1s, 2s, 3s, 4s, 5s apart.
const empty = { pins: [], files: {} };
const body = (page) => page.locator('body').innerText();
{
  // Success on attempt 3 navigates, and not before.
  const { ctx, page } = await open({ ...empty, reachOn: 3, clock: true });
  await page.clock.runFor(3100);                       // attempts 1 (1s) and 2 (3s) fail
  check('attempt 2 shows progress', (await body(page)).includes('Attempt 2 of 5'));
  check('still on the page while the probes fail', (await page.evaluate(() => window.__probes)) === 2 && page.url().endsWith('offline.html'));
  await page.clock.runFor(3000);                       // attempt 3 at 6s passes
  await page.waitForURL(`file://${serverStub}`);
  check('success on attempt 3 navigates to the server', (await page.locator('h1').innerText()) === 'THE SERVER UI');
  await ctx.close();
}
{
  // Five failures, then Offline unchanged; Try again runs five more.
  const { ctx, page } = await open({ ...empty, reachOn: -1, clock: true });
  await page.clock.runFor(14000);
  check('no Offline screen before the fifth failure', (await body(page)).includes('Attempt'));
  await page.clock.runFor(2000);
  check('five probes were made', (await page.evaluate(() => window.__probes)) === 5);
  check('then the Offline screen shows', (await body(page)).includes('Nothing downloaded yet') && (await body(page)).includes('Try again'));
  await page.getByRole('button', { name: 'Try again' }).click();
  check('Try again returns to the Connecting state', (await body(page)).includes('Attempt 1 of 5'));
  await page.clock.runFor(16000);
  check('Try again runs five more probes', (await page.evaluate(() => window.__probes)) === 10);
  check('and ends on the Offline screen again', (await body(page)).includes('Nothing downloaded yet'));
  await ctx.close();
}
{
  // The loop guard: three auto-returns in a minute and the next goes to Offline.
  const { ctx, page } = await open({ ...empty, reachOn: 0, clock: true });
  await page.evaluate(() => sessionStorage.setItem('emberReturns', JSON.stringify([Date.now(), Date.now(), Date.now()])));
  await page.reload();
  await page.clock.runFor(2000);
  check('a tripped loop guard shows Offline instead of navigating', page.url().endsWith('offline.html') && (await body(page)).includes('Nothing downloaded yet'));
  await ctx.close();
}
{
  // Downloads exist: the library is up at once; the server answering returns
  // there unless a song was started.
  const idle = await open({ ...twoPins, reachOn: 2, clock: true });
  check('the library shows with no waiting', (await idle.page.locator('.collection').count()) === 2);
  await idle.page.clock.runFor(9000);
  await idle.page.waitForURL(`file://${serverStub}`);
  check('idle in the library, it returns to the server in the background', true);
  await idle.ctx.close();

  const playing = await open({ ...twoPins, reachOn: 2, clock: true });
  await openRoadtrip(playing.page);
  await playing.page.locator('.row').first().click();
  await playing.page.clock.runFor(60000);
  check('music playing: no navigation', playing.page.url().endsWith('offline.html'));
  check('music playing: the song is still playing', !(await playing.page.locator('audio').evaluate((a) => a.paused)));
  check('the probes kept going in the background', (await playing.page.evaluate(() => window.__probes)) > 5);
  await playing.page.locator('#toggle').click();
  await playing.page.clock.runFor(60000);
  await playing.page.waitForURL(`file://${serverStub}`);
  check('paused: it returns to the server', (await playing.page.locator('h1').innerText()) === 'THE SERVER UI');
  await playing.ctx.close();
}

// 9. No plugin (the page opened outside the shell): the old fallback copy.
{
  const { ctx, page } = await open({ plugin: false });
  const text = await page.locator('body').innerText();
  check('without the plugin it falls back to Connecting to server', text.includes('Connecting to server'));
  await ctx.close();
}

// 9b. The theme. With nothing published the page keeps its own colours; with
// the script ThemeColors.script builds (this literal is pinned in
// ThemeColorsTest.kt) it takes the theme's background and accent.
{
  const bgOf = (page, sel) => page.locator(sel).evaluate((e) => getComputedStyle(e).backgroundColor);
  const plain = await open(twoPins);
  check('without a theme the page keeps its fallback background', (await bgOf(plain.page, 'body')) === 'rgb(10, 10, 10)');
  await plain.ctx.close();

  const THEME_SCRIPT =
    "(function(){var v={'--background':'oklch(0.17 0.03 262)','--ember':'oklch(0.75 0.14 225)'};" +
    'function a(){var e=document.documentElement;if(!e)return false;' +
    'for(var k in v)e.style.setProperty(k,v[k]);return true;}' +
    "if(!a())document.addEventListener('readystatechange',a);})();";
  const { ctx, page } = await open({ ...twoPins, themeScript: THEME_SCRIPT });
  const bg = await bgOf(page, 'body');
  check('the published theme background paints the page', bg !== 'rgb(10, 10, 10)' && /oklch\(0\.17|rgb\(8, 15, 28\)/.test(bg));
  await openRoadtrip(page);
  await page.locator('.row').first().click();
  const title = await page.locator('.row.on .title').evaluate((e) => getComputedStyle(e).color);
  check('the playing row takes the theme accent', title !== 'rgb(245, 158, 11)');
  check('a variable the theme did not send keeps its fallback',
    (await bgOf(page, '#toggle')) === 'rgb(31, 31, 31)');
  await ctx.close();
}

// 9c. The safe-area insets. On Android 15 the status bar and the navigation
// buttons are drawn over this page too; MainActivity publishes them on every
// origin with SafeAreaInsets.script (this literal is pinned in
// SafeAreaInsetsTest.kt, with the 24px status bar put in), and the header and
// the fixed player bar stand off them. With nothing published nothing moves.
{
  const INSET_SCRIPT =
    "(function(){var w=window;w.__emberInsets={'--ember-inset-top':'0px','--ember-inset-right':'0px','--ember-inset-bottom':'48px','--ember-inset-left':'0px'};function a(){var e=document.documentElement;if(!e)return false;var v=w.__emberInsets;for(var k in v)if(e.style.getPropertyValue(k)!==v[k])e.style.setProperty(k,v[k]);if(!w.__emberInsetsWatch&&w.MutationObserver){w.__emberInsetsWatch=new MutationObserver(a);w.__emberInsetsWatch.observe(e,{attributes:true,attributeFilter:['style']});}return true;}if(!a())document.addEventListener('readystatechange',a);})();"
      .replace("'--ember-inset-top':'0px'", "'--ember-inset-top':'24px'");
  const pads = (page) => page.evaluate(() => {
    const bar = document.querySelector('.bar').getBoundingClientRect();
    return {
      header: getComputedStyle(document.querySelector('header')).paddingTop,
      bar: getComputedStyle(document.querySelector('.bar')).paddingBottom,
      body: getComputedStyle(document.body).paddingBottom,
      barBottom: bar.bottom,
      nowBottom: document.querySelector('.bar .now').getBoundingClientRect().bottom,
      h: innerHeight,
    };
  });
  const plain = await open(twoPins);
  await openRoadtrip(plain.page);
  await plain.page.locator('.row').first().click();
  const p0 = await pads(plain.page);
  check('without insets the header and bar keep their own padding', p0.header === '20px' && p0.bar === '12px' && p0.body === '96px', JSON.stringify(p0));
  await plain.ctx.close();

  const { ctx, page } = await open({ ...twoPins, themeScript: INSET_SCRIPT });
  await openRoadtrip(page);
  await page.locator('.row').first().click();
  const p = await pads(page);
  check('the header clears the status bar', p.header === '44px', p.header);
  check('the player bar pads itself above the navigation buttons', p.bar === '60px' && p.barBottom === p.h, JSON.stringify(p));
  check('the playing song in the bar sits above the navigation buttons', p.nowBottom <= p.h - 48, `${p.nowBottom} vs ${p.h - 48}`);
  check('the list scrolls clear of the taller bar', p.body === '144px', p.body);
  await ctx.close();
}

// 10. The copy carries no em dashes (repo rule) and the page stays small.
{
  const source = fs.readFileSync(PAGE, 'utf8');
  check('no em dashes in the page', !source.includes('\u2014'));
  check('the page is one small file', source.split('\n').length < 400);
}

await browser.close();
fs.rmSync(serverStub, { force: true });
console.log(`${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
