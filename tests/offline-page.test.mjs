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
async function open({ native = false, cache = {}, plugin = true, pins, files, saved = [], art = {}, artBytes = null, themeScript = null, reachOn = -1, clock = false, online = true } = {}) {
  const ctx = await browser.newContext();
  // What MainActivity registers as a document-start script for this page.
  if (themeScript) await ctx.addInitScript({ content: themeScript });
  await ctx.addInitScript(({ native, cache, plugin, pins, files, saved, art, artBytes, serverUrl, reachOn, online }) => {
    window.__calls = [];
    window.__probes = 0;
    // reachOn: 0 = the retry probe always passes; N = passes from the Nth
    // probe on; -1 = never passes. The probe is the page's no-cors fetch.
    window.__reachOn = reachOn;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: online });
    // The page re-reads local art through fetch to hand the native plugin a
    // data: URL; a capfile:// path cannot really be fetched in a browser.
    window.fetch = async (url) => {
      if (artBytes && url.startsWith('capfile:')) return { blob: async () => new Blob([artBytes], { type: 'image/jpeg' }) };
      const n = ++window.__probes, on = window.__reachOn;
      if (on < 0 || (on > 0 && n < on)) throw new TypeError('Failed to fetch');
      return { type: 'opaque' };
    };
    if (!plugin) return;                    // no plugin: the fallback path
    const tracksById = {
      p1: [
        { id: 't1', title: 'First Song', artist: 'Artist One', genres: [' Rock ', 'ROCK'], genreTags: 'Jazz, Blues' },
        { id: 't2', streamUrl: '/stream/t2', title: 'Second Song', artist: 'Artist Two', genre: 'Pop, rock' },
        { id: 't3', title: 'Undownloaded', artist: 'Artist Three', genreTags: ['Jazz'] },
      ],
      p2: [{ id: 't4', title: 'Liked Song', artist: 'Artist Four' }],
    };
    window.Capacitor = {
      convertFileSrc: (p) => `capfile://${p}`,
      Plugins: {
        EmberOffline: {
          status: async () => ({ pins, trackFiles: files, artFiles: art, totalBytes: 327155712, saved }),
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
    if (native) {
      const player = window.Capacitor.Plugins.EmberPlayer = {
        cacheStats: async () => ({ cachedIds: cache?.cachedIds }),
        cachedTracks: async ({ limit }) => {
          window.__cacheLimit = limit;
          return { tracks: cache?.tracks, recent: cache?.recent };
        },
        addListener(event, cb) { if (event === 'state') window.__state = cb; },
      };
      for (const method of ['setQueue', 'play', 'pause', 'next', 'prev', 'seek']) {
        player[method] = async (args) => { window.__calls.push([method, args]); };
      }
    }
  }, { native, cache, plugin, pins, files, saved, art, artBytes, serverUrl: `file://${serverStub}`, reachOn, online });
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

const openLibrary = (page) => page.getByRole('button', { name: 'Library' }).click();
async function openRoadtrip(page) {
  await openLibrary(page);
  await page.locator('.collection').filter({ hasText: 'Roadtrip' }).click();
  // Ignore metadata and paused state from priming the mini player on Home.
  await page.evaluate(() => { window.__calls.length = 0; });
}

// Native playback survives the return to the server.
{
  const { ctx, page } = await open({ ...twoPins, native: true, clock: true });
  check('native owns the media session', await page.evaluate(() => !window.__handlers && !window.__calls.length));
  await openRoadtrip(page);
  await page.locator('.row').nth(1).click();
  const request = await page.evaluate(() => window.__calls.find(([k]) => k === 'setQueue')?.[1]);
  check('native gets the downloaded queue and tapped index', request?.play === true && request.index === 1 &&
    request.tracks.map(t => t.id).join() === 't1,t2' && request.tracks[1].streamUrl === '/stream/t2' &&
    !('file' in request.tracks[1]));
  check('native leaves audio untouched', await page.locator('audio').getAttribute('src') === null);
  if (request) {
    const emit = playing => page.evaluate(playing => window.__state({
      playing, index: 1, trackId: 't2', position: 30, duration: 120,
    }), playing);
    const icon = () => page.locator('#toggle').innerHTML();
    const paused = await icon();
    await emit(true);
    check('native state drives title, pause icon and progress', await page.locator('#nowTitle').innerText() === 'Second Song' &&
      await icon() !== paused && await page.locator('#progress').inputValue() === '250');
    await page.locator('#toggle').click();
    await emit(false);
    check('native pause restores the play icon', await icon() === paused);
    await page.locator('#toggle').click();
    await page.locator('#next').click();
    await page.locator('#progress').evaluate(el => { el.value = '500'; el.dispatchEvent(new Event('input')); });
    check('controls use native and seek in seconds', await page.evaluate(() =>
      window.__calls.map(([k]) => k).join() === 'setQueue,pause,play,next,seek' && window.__calls.at(-1)[1].sec === 60));
    await emit(true);
    await page.evaluate(() => { window.__reachOn = 0; });
    await page.clock.runFor(60000);
    await page.waitForURL(`file://${serverStub}`);
    check('returns during native playback', await page.title() === 'Server');
  }
  await ctx.close();
}

{
  const song = { id: 'outside', title: 'Cached Song', artist: 'Band', streamUrl: '/stream/outside', durationSec: 123 };
  const { ctx, page } = await open({ native: true, pins: [], files: {}, online: false,
    cache: { cachedIds: [song.id], tracks: [song], recent: [{ id: 'gone', title: 'Gone' }, song] } });
  const shelf = page.locator('.home-section').filter({ hasText: 'Recently played' });
  check('Recently played shows only songs still here', await shelf.locator('.track-name').innerText() === song.title);
  await shelf.getByRole('button', { name: 'Play Cached Song' }).click();
  const request = await page.evaluate(() => window.__calls.find(([k]) => k === 'setQueue')?.[1]);
  check('a cached song plays offline without a pin', request?.play && request.index === 0 &&
    request.tracks.length === 1 && request.tracks[0].streamUrl === song.streamUrl);
  await ctx.close();
}

{
  const tracks = Array.from({ length: 102 }, (_, i) => ({ id: String(i), title: 'Song ' + i }));
  const { ctx, page } = await open({ native: true, pins: [], files: {}, online: false,
    cache: { cachedIds: tracks.map(t => t.id), tracks, recent: tracks.slice(0, 51) } });
  check('asks for bounded metadata', await page.evaluate(() => window.__cacheLimit === 50));
  for (const [title, start] of [['Recently played', 0], ['Cached songs', 50]]) {
    const names = await page.locator('.home-section').filter({ hasText: title }).locator('.track-name').allTextContents();
    check(title + ' keeps the newest 50 in order', names.length === 50 && names.every((name, i) => name === tracks[start + i].title));
  }
  await ctx.close();
}

// 1. Home shows downloads immediately. Library lists all pins, including empty ones.
{
  const { ctx, page } = await open(twoPins);
  check('Home identifies Ember and offline availability', await page.locator('header .brand').innerText() === 'Ember' &&
    (await page.locator('.offline-summary').innerText()).includes('2 songs available offline'));
  const playIcon = await page.locator('#toggle').innerHTML();
  await openLibrary(page);
  const text = await page.locator('body').innerText();
  check('the pin is listed by name with downloaded count', text.includes('Roadtrip') && text.includes('2 of 3 downloaded'));
  check('Liked songs is ordered before Roadtrip', (await page.locator('.collection h2').allTextContents()).join(',') === 'Liked songs,Roadtrip');
  const emptyPin = page.locator('.collection').first();
  await emptyPin.click();
  check('an empty pin stays visible and cannot start playback', await emptyPin.isVisible() &&
    await page.locator('audio').evaluate((a) => a.paused) && await page.locator('.row').count() === 0);
  check('storage text is formatted in Library', text.includes('312.0 MB on this phone') || text.includes('312 MB on this phone'));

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
  await page.evaluate(() => window.__handlers.previoustrack());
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
  const pauseIcon = await page.locator('#toggle').innerHTML();
  await page.locator('#toggle').click();
  check('pausing restores the play icon', pauseIcon !== playIcon && await page.locator('#toggle').innerHTML() === playIcon);
  const after = await page.evaluate(() => window.__calls);
  check('pausing tells the native session', after.some(([k, v]) => k === 'state' && v === 'paused'));

  // 6. A file that will not play says so instead of failing silently.
  await page.locator('audio').evaluate((a) => a.dispatchEvent(new Event('error')));
  check('an unplayable download is reported', (await page.locator('#nowArtist').innerText()).includes('could not be played'));

  await ctx.close();
}

// The collection page header and actions: a playlist opens like the real
// app's playlist page.
{
  const { ctx, page } = await open(twoPins);
  await openRoadtrip(page);
  check('the collection header shows the title and eyebrow', await page.locator('.collection-title').innerText() === 'Roadtrip' &&
    (await page.locator('.collection-eyebrow').textContent()) === 'Playlist');
  check('the collection header counts downloaded songs', (await page.locator('.collection-meta').innerText()).includes('2 of 3 songs downloaded'));
  await page.locator('.collection-play').click();
  check('the collection Play button plays the first downloaded song', await page.locator('audio').evaluate((a) =>
    !a.paused && a.src === 'capfile:///data/offline/t1.m4a'));
  await page.locator('.collection-shuffle').click();
  const shuffled = await page.locator('audio').evaluate((a) => a.src);
  check('Shuffle starts a downloaded song', shuffled === 'capfile:///data/offline/t1.m4a' || shuffled === 'capfile:///data/offline/t2.m4a');
  await ctx.close();
}

// Home playback uses downloaded tracks only.
{
  const { ctx, page } = await open({ ...twoPins, files: { ...twoPins.files, t4: '/data/offline/t4.m4a' } });
  await page.locator('.liked-actions').getByRole('button', { name: 'Play' }).click();
  check('Liked songs Play starts the liked song', await page.locator('audio').evaluate((a) =>
    !a.paused && a.src === 'capfile:///data/offline/t4.m4a'));
  await page.locator('#toggle').click();
  const mix = page.locator('.mix-card');
  check('only Rock qualifies, counting each download once', await mix.count() === 1 &&
    await mix.locator('strong').innerText() === 'Rock Mix' && await mix.locator('small').innerText() === '2 downloaded songs');
  await mix.click();
  check('the mix starts its first song', await page.locator('audio').evaluate((a) =>
    !a.paused && a.src === 'capfile:///data/offline/t1.m4a'));
  await ctx.close();
}
{
  const { ctx, page } = await open({ ...twoPins, files: { t1: twoPins.files.t1 } });
  check('no mix section for one song', !(await page.locator('body').innerText()).includes('Your offline mixes'));
  await page.getByRole('button', { name: 'Mixes', exact: true }).click();
  check('Mixes explains the minimum', await page.locator('.home-note').innerText() ===
    'Mixes appear when your downloads include at least 2 songs of a genre.');
  await ctx.close();
}

// Collection navigation and missing download retry.
{
  const { ctx, page } = await open(twoPins);
  await openRoadtrip(page);
  check('collection reports missing song count', (await page.locator('body').innerText()).includes('1 song not downloaded'));
  await page.getByRole('button', { name: 'Retry' }).click();
  check('Retry calls the plugin with the pin id', JSON.stringify(await page.evaluate(() => window.__calls)).includes('["retry","p1"]'));
  await page.evaluate(() => history.back());
  await page.locator('.offline-playlist').waitFor();
  check('Android history back returns home', await page.locator('.offline-playlist strong').innerText() === 'Roadtrip');
  await openRoadtrip(page);
  await page.getByRole('button', { name: 'Back' }).click();
  check('Back returns to the Library list', await page.locator('.collection').count() === 2);
  await page.getByRole('button', { name: 'Home' }).click();
  check('Home restores downloaded playlists', await page.locator('.offline-playlist').isVisible());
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
  check('with no pins the page says so', text.includes('No songs downloaded yet'));
  check('empty Home explains how to download', text.includes('Connect to the internet, then download songs or playlists in Ember to play them here offline.'));
  check('only Try again appears in Home content', await page.locator('.home-content button').innerText() === 'Try again' &&
    await page.locator('.row, .home-chips, .quick-grid, .liked-summary, .home-section').count() === 0);
  check('empty Home keeps the header and navigation', await page.locator('header').isVisible() && await page.locator('nav').isVisible());
  await page.evaluate(() => { window.__reachOn = 0; });
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.clock.runFor(1100);
  await page.waitForURL(`file://${serverStub}`);
  check('Try again loads the server URL', (await page.locator('h1').innerText()) === 'THE SERVER UI');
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
  check('then the Offline screen shows', (await body(page)).includes('No songs downloaded yet') && (await body(page)).includes('Try again'));
  await page.getByRole('button', { name: 'Try again' }).click();
  check('Try again returns to the Connecting state', (await body(page)).includes('Attempt 1 of 5'));
  await page.clock.runFor(16000);
  check('Try again runs five more probes', (await page.evaluate(() => window.__probes)) === 10);
  check('and ends on the Offline screen again', (await body(page)).includes('No songs downloaded yet'));
  await ctx.close();
}
{
  // The loop guard: three auto-returns in a minute and the next goes to Offline.
  const { ctx, page } = await open({ ...empty, reachOn: 0, clock: true });
  await page.evaluate(() => sessionStorage.setItem('emberReturns', JSON.stringify([Date.now(), Date.now(), Date.now()])));
  await page.reload();
  await page.clock.runFor(2000);
  check('a tripped loop guard shows Offline instead of navigating', page.url().endsWith('offline.html') && (await body(page)).includes('No songs downloaded yet'));
  await ctx.close();
}
{
  // Downloads exist: the library is up at once; the server answering returns
  // there unless a song was started.
  const idle = await open({ ...twoPins, reachOn: 2, clock: true });
  check('the library shows with no waiting', await idle.page.locator('.offline-playlist').isVisible() && await idle.page.locator('.liked-summary').isVisible());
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
    (await bgOf(page, '.bar')) === 'rgb(9, 9, 9)');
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
      nav: getComputedStyle(document.querySelector('.nav')).paddingBottom,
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
  check('without insets the header and bar keep their own padding', p0.header === '0px' && p0.nav === '0px' && p0.body === '160px' && p0.barBottom === p0.h - 53, JSON.stringify(p0));
  await plain.ctx.close();

  const { ctx, page } = await open({ ...twoPins, themeScript: INSET_SCRIPT });
  await openRoadtrip(page);
  await page.locator('.row').first().click();
  const p = await pads(page);
  check('the header clears the status bar', p.header === '24px', p.header);
  check('the player sits above the inset navigation', p.nav === '48px' && p.barBottom === p.h - 53 - 48, JSON.stringify(p));
  check('the playing song in the bar sits above the navigation buttons', p.nowBottom <= p.h - 48, `${p.nowBottom} vs ${p.h - 48}`);
  check('the list scrolls clear of the taller bar', p.body === '208px', p.body);
  await ctx.close();
}

// 9d. Saved song files: the plugin lists them as `saved`, not among the
// pins, and the page shows them as their own "Saved songs" collection that
// plays with no connection.
{
  const saved = [
    { id: 's1', title: 'Kept Song', artist: 'Saver', fileName: 'Saver - Kept Song.m4a', location: 'Music/Ember', bytes: 5, state: 'saved', savedAt: 1,
      track: { id: 's1', title: 'Kept Song', artist: 'Saver' } },
    { id: 's2', title: 'Still Saving', artist: 'Saver', fileName: 'Saver - Still Saving.m4a', location: 'Music/Ember', bytes: 0, state: 'saving', savedAt: 2,
      track: { id: 's2', title: 'Still Saving', artist: 'Saver' } },
  ];
  // Nothing but the saved song is on the phone: the page must not fall back
  // to the "nothing downloaded" retry screen.
  const { ctx, page } = await open({ pins: [], files: { s1: '/data/offline/s1.m4a' }, saved });
  await openLibrary(page);
  const card = page.locator('.collection').filter({ hasText: 'Saved songs' });
  check('saved songs show as their own collection', await card.count() === 1);
  await card.click();
  check('the saved collection lists both songs', await page.locator('.row').count() === 2);
  check('a song still saving is not playable yet', await page.locator('.row.missing').count() === 1);
  await page.locator('.row').first().click();
  check('a saved song plays offline', await page.evaluate(() => document.getElementById('audio').src.includes('s1.m4a')));
  await ctx.close();
}

// 10. The copy carries no em dashes (repo rule) and the page stays small.
{
  const source = fs.readFileSync(PAGE, 'utf8');
  check('no em dashes in the page', !source.includes('\u2014'));
  check('no placeholder mix copy', !source.includes('Layout preview'));
  check('the bundled page stays under 50 KiB', Buffer.byteLength(source) < 50 * 1024);
  // The page only sees plugins EmberActivity exports to it; a missing one is
  // silently undefined (EmberPlayer was, so songs played in-page and stopped
  // on reconnect instead of handing over to the native player).
  const activity = fs.readFileSync(new URL('../apps/mobile/android/app/src/main/java/app/ember/music/EmberActivity.java', import.meta.url), 'utf8');
  const exported = (activity.match(/for \(String name : new String\[\] \{([^}]*)\}/) || [, ''])[1];
  for (const name of new Set([...source.matchAll(/Plugins\??\.(\w+)/g)].map((m) => m[1]))) {
    check(`the native app exports ${name} to the page`, exported.includes(`"${name}"`));
  }
}

await browser.close();
fs.rmSync(serverStub, { force: true });
console.log(`${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
