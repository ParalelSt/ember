import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { makeTrack } from '@/test-utils/fakeBackend';
import { CONSOLE_SEEN_MAX, RING_MAX, logger } from './client';

beforeEach(() => {
  usePlayerStore.setState({
    queue: [],
    index: -1,
    isPlaying: false,
    loopMode: 'off',
    shuffle: false,
  });
  useOfflineStore.setState({ downloaded: [] });
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ClientLogger: context envelope', () => {
  it('snapshot() builds context from the seeded stores plus setContext overrides', () => {
    const track = makeTrack({ id: 'youtube:a1', source: 'youtube', title: 'Song' });
    usePlayerStore.setState({
      queue: [track],
      index: 0,
      isPlaying: true,
      loopMode: 'all',
      shuffle: true,
    });
    useOfflineStore.setState({ downloaded: ['p1', 'p2'] });
    logger.boot();
    logger.setContext({ backendKind: 'tauri-native' });

    const { context } = logger.snapshot();
    expect(context.track).toEqual({ id: 'youtube:a1', source: 'youtube', title: 'Song' });
    expect(context.queue).toEqual({ index: 0, length: 1 });
    expect(context.isPlaying).toBe(true);
    expect(context.loopMode).toBe('all');
    expect(context.shuffle).toBe(true);
    expect(context.offlinePins).toBe(2);
    expect(context.backendKind).toBe('tauri-native');
    expect(context.shell).toBe('web');
    expect(typeof context.appVersion).toBe('string');
    expect(context.route).toBe(window.location.pathname);
  });

  it('reports no current track when the queue is empty', () => {
    logger.boot();
    const { context } = logger.snapshot();
    expect(context.track).toBeNull();
    expect(context.queue).toEqual({ index: -1, length: 0 });
  });
});

describe('ClientLogger: console breadcrumbs', () => {
  it('dedupes an identical console.error within 1s but not when 2s apart', () => {
    vi.useFakeTimers();
    logger.boot();

    console.error('client-test: boom');
    vi.advanceTimersByTime(500);
    console.error('client-test: boom');

    let entries = logger.snapshot().current.filter((e) => e.message === 'client-test: boom');
    expect(entries).toHaveLength(1);

    vi.advanceTimersByTime(1500); // 2000ms since the first call
    console.error('client-test: boom');

    entries = logger.snapshot().current.filter((e) => e.message === 'client-test: boom');
    expect(entries).toHaveLength(2);
  });

  it('remembers a bounded number of console texts', () => {
    vi.useFakeTimers();
    logger.boot();
    for (let i = 0; i < CONSOLE_SEEN_MAX * 3; i++) console.warn(`client-test: id ${i}`);
    expect(logger.consoleSeenCount()).toBeLessThanOrEqual(CONSOLE_SEEN_MAX);
    // The newest still dedupes.
    const last = `client-test: id ${CONSOLE_SEEN_MAX * 3 - 1}`;
    console.warn(last);
    expect(logger.snapshot().current.filter((e) => e.message === last)).toHaveLength(1);
  });

  it('does not dedupe across different messages', () => {
    vi.useFakeTimers();
    logger.boot();

    console.error('client-test: alpha');
    console.error('client-test: beta');

    const entries = logger
      .snapshot()
      .current.filter((e) => e.message === 'client-test: alpha' || e.message === 'client-test: beta');
    expect(entries).toHaveLength(2);
  });
});

describe('ClientLogger: click breadcrumbs', () => {
  it('records only the aria-label + route for a click on a labelled button, never its text', () => {
    logger.boot();

    const btn = document.createElement('button');
    btn.setAttribute('aria-label', 'Play button label');
    btn.textContent = 'Secret track title must not leak';
    document.body.appendChild(btn);

    try {
      btn.click();
      const entries = logger.snapshot().current.filter((e) => e.category === 'ui');
      expect(entries).toHaveLength(1);
      expect(entries[0].data).toEqual({ label: 'Play button label', route: window.location.pathname });
      expect(JSON.stringify(entries[0])).not.toContain('Secret track title');
    } finally {
      document.body.removeChild(btn);
    }
  });

  it('walks up to the closest aria-labelled ancestor (e.g. an icon inside a button)', () => {
    logger.boot();

    const btn = document.createElement('button');
    btn.setAttribute('aria-label', 'Shuffle');
    const icon = document.createElement('span');
    btn.appendChild(icon);
    document.body.appendChild(btn);

    try {
      icon.click();
      const entries = logger.snapshot().current.filter((e) => e.category === 'ui');
      expect(entries.some((e) => (e.data as { label: string }).label === 'Shuffle')).toBe(true);
    } finally {
      document.body.removeChild(btn);
    }
  });

  it('ignores clicks on elements with no aria-label', () => {
    logger.boot();

    const div = document.createElement('div');
    document.body.appendChild(div);

    try {
      const before = logger.snapshot().current.filter((e) => e.category === 'ui').length;
      div.click();
      const after = logger.snapshot().current.filter((e) => e.category === 'ui').length;
      expect(after).toBe(before);
    } finally {
      document.body.removeChild(div);
    }
  });
});

describe('ClientLogger: nav link breadcrumbs', () => {
  it('logs a drawer or side nav link by its data-nav name, area and path with ids taken out, never its text', () => {
    logger.boot();
    const area = document.createElement('div');
    area.setAttribute('data-nav-area', 'drawer');
    const a = document.createElement('a');
    a.setAttribute('href', '/playlist/abc123def456ghi');
    a.setAttribute('data-nav', 'Playlist');
    a.textContent = 'My private playlist name';
    // Keep happy-dom from following the link.
    a.addEventListener('click', (e) => e.preventDefault());
    area.appendChild(a);
    document.body.appendChild(area);
    try {
      a.click();
      const entries = logger.snapshot().current.filter((e) => e.category === 'ui' && e.message === 'nav');
      expect(entries).toHaveLength(1);
      expect(entries[0].data).toEqual({ label: 'Playlist', to: '/playlist/:id', area: 'drawer', route: window.location.pathname });
      expect(JSON.stringify(entries[0])).not.toContain('private');
    } finally {
      document.body.removeChild(area);
    }
  });
});

describe('ClientLogger: route listeners', () => {
  it('tells listeners about each route change with the path before it', () => {
    logger.boot();
    const seen: string[] = [];
    const off = logger.onRoute((path, from, how) => seen.push(`${from}>${path}:${how}`));
    const start = window.location.pathname;
    history.pushState({}, '', '/perf-route-a');
    history.pushState({}, '', '/perf-route-a');
    off();
    history.pushState({}, '', '/perf-route-b');
    expect(seen).toEqual([`${start}>/perf-route-a:push`]);
    history.pushState({}, '', start);
  });
});

describe('ClientLogger: warn', () => {
  it('records a warn-level breadcrumb, distinct from breadcrumb()s default info level', () => {
    logger.warn('native:offline', 'pin rejected: id required', { foo: 'bar' });
    const entry = logger.snapshot().current.at(-1)!;
    expect(entry.kind).toBe('breadcrumb');
    expect(entry.level).toBe('warn');
    expect(entry.category).toBe('native:offline');
    expect(entry.message).toBe('pin rejected: id required');
    expect(entry.data).toEqual({ foo: 'bar' });
  });
});

describe('ClientLogger: ring buffer', () => {
  it('holds at most RING_MAX (500) entries, dropping the oldest first', () => {
    expect(RING_MAX).toBe(500);
    for (let i = 0; i < 550; i++) logger.breadcrumb('test', `entry ${i}`);
    const { current } = logger.snapshot();
    expect(current).toHaveLength(500);
    expect(current[0].message).toBe('entry 50');
    expect(current[current.length - 1].message).toBe('entry 549');
  });

  it('a flood of 1,000 console warnings keeps only its share; the playback steps survive', async () => {
    vi.resetModules();
    const { logger: fresh, CATEGORY_CAPS: caps } = await import('./client');
    for (let i = 0; i < 20; i++) fresh.breadcrumb('playback', `step ${i}`);
    for (let i = 0; i < 1000; i++) fresh.breadcrumb('console', `noise ${i}`, { level: 'warn' });
    const { current } = fresh.snapshot();
    expect(current.filter((e) => e.category === 'playback')).toHaveLength(20);
    const consoleEntries = current.filter((e) => e.category === 'console');
    expect(consoleEntries).toHaveLength(caps.console);
    // The newest of the flood are the ones kept.
    expect(consoleEntries.at(-1)!.message).toBe('noise 999');
    expect(consoleEntries[0].message).toBe(`noise ${1000 - caps.console}`);
  });

  it('caps cache and click crumbs on their own, but never nav crumbs or errors', async () => {
    vi.resetModules();
    const { logger: fresh, CATEGORY_CAPS: caps } = await import('./client');
    for (let i = 0; i < 300; i++) {
      fresh.breadcrumb('cache', `prefetch ${i}`);
      fresh.breadcrumb('ui', 'click', { label: `b${i}` });
    }
    for (let i = 0; i < 150; i++) fresh.breadcrumb('ui', 'nav', { label: `n${i}` });
    const { current } = fresh.snapshot();
    expect(current.filter((e) => e.category === 'cache')).toHaveLength(caps.cache);
    expect(current.filter((e) => e.message === 'click')).toHaveLength(caps.click);
    expect(current.filter((e) => e.message === 'nav')).toHaveLength(150);
  });

  it('keeps the counts right when the ring itself drops capped entries', async () => {
    vi.resetModules();
    const { logger: fresh, CATEGORY_CAPS: caps } = await import('./client');
    for (let i = 0; i < 50; i++) fresh.breadcrumb('cache', `old ${i}`);
    // Pushes the 50 cache crumbs out of the ring's front.
    for (let i = 0; i < 600; i++) fresh.breadcrumb('test', `t ${i}`);
    for (let i = 0; i < caps.cache; i++) fresh.breadcrumb('cache', `new ${i}`);
    const cache = fresh.snapshot().current.filter((e) => e.category === 'cache');
    expect(cache).toHaveLength(caps.cache);
    expect(cache[0].message).toBe('new 0');
  });
});

describe('ClientLogger: previous-session archive', () => {
  it('survives a flush (pagehide) / reload cycle via localStorage', async () => {
    window.localStorage.removeItem('ember.logs.last');

    // Simulate the tab that generated the logs: a fresh ClientLogger module
    // instance (a page load gets one singleton), boot, log, then flush like
    // pagehide/visibilitychange does.
    vi.resetModules();
    const first = await import('./client');
    first.logger.boot();
    first.logger.breadcrumb('test', 'hello');
    first.logger.breadcrumb('test', 'world');
    window.dispatchEvent(new Event('pagehide'));

    // Simulate the reload: a brand new module instance hydrating from
    // whatever the previous one flushed.
    vi.resetModules();
    const second = await import('./client');
    second.logger.boot();

    // first.logger.boot() also records the initial route breadcrumb; only
    // the two explicit breadcrumbs are this test's concern.
    const { previous } = second.logger.snapshot();
    expect(previous.map((e) => e.message)).toEqual(expect.arrayContaining(['hello', 'world']));
    expect(previous.filter((e) => e.category === 'test')).toHaveLength(2);
  });
});

describe('ClientLogger: benign browser errors', () => {
  /** "ResizeObserver loop completed with undelivered notifications" is the
   *  browser saying it will deliver some size changes a frame late. Nothing
   *  broke, yet as an error it went out as an automatic report (Luka,
   *  2026-09-24) and used up one of the session's three. */
  it('keeps a ResizeObserver loop as a warn breadcrumb, not an error', async () => {
    vi.resetModules();
    const auto = vi.fn();
    vi.doMock('@/lib/autoReport', () => ({ maybeAutoReport: auto }));
    const { logger: fresh } = await import('./client');
    fresh.boot();
    for (const message of [
      'ResizeObserver loop completed with undelivered notifications.',
      'ResizeObserver loop limit exceeded',
    ]) {
      window.dispatchEvent(new ErrorEvent('error', { message }));
      const entry = fresh.snapshot().current.at(-1)!;
      expect(entry).toMatchObject({ kind: 'breadcrumb', level: 'warn', category: 'js', message });
    }
    expect(auto).not.toHaveBeenCalled();

    // A real error still is one.
    window.dispatchEvent(new ErrorEvent('error', { message: 'x is not a function' }));
    expect(fresh.snapshot().current.at(-1)).toMatchObject({ kind: 'error', message: 'x is not a function' });
    expect(auto).toHaveBeenCalledTimes(1);
    vi.doUnmock('@/lib/autoReport');
  });
});

describe('ClientLogger: stale chunk load failure', () => {
  const msg = 'Loading chunk 5897 failed. (error: /_next/static/chunks/app/(app)/settings/help/page-abc.js)';

  async function setup() {
    vi.resetModules();
    window.sessionStorage.clear();
    const auto = vi.fn();
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, pathname: '/settings', search: '', hash: '', origin: window.location.origin, reload, assign: vi.fn() });
    vi.doMock('@/lib/autoReport', () => ({ maybeAutoReport: auto }));
    const { logger: fresh } = await import('./client');
    fresh.boot();
    return { fresh, auto, reload };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('@/lib/autoReport');
  });

  it('hands the failed file to the reload (the Android shell worker checks its snapshot for it)', async () => {
    const { fresh } = await setup();
    const chunkReload = await import('@/lib/chunkReload');
    const spy = vi.spyOn(chunkReload, 'reloadForChunkFailure');
    fresh.error('react', msg, undefined, new Error(msg));
    expect(spy).toHaveBeenCalledWith(expect.any(Number), '/_next/static/chunks/app/(app)/settings/help/page-abc.js');
    spy.mockRestore();
  });

  it('reloads once, logs a warn, and does not auto-report', async () => {
    const { fresh, auto, reload } = await setup();
    fresh.error('react', msg, undefined, new Error(msg));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(auto).not.toHaveBeenCalled();
    expect(fresh.snapshot().current.at(-1)).toMatchObject({ kind: 'breadcrumb', level: 'warn', category: 'chunk' });
  });

  it('a repeat inside the window is a normal error again (reported, no second reload)', async () => {
    const { fresh, auto, reload } = await setup();
    fresh.error('react', msg, undefined, new Error(msg));
    fresh.error('react', msg, undefined, new Error(msg));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(auto).toHaveBeenCalledTimes(1);
    expect(fresh.snapshot().current.at(-1)).toMatchObject({ kind: 'error' });
  });
});

describe('ClientLogger: no tokens or codes in a report', () => {
  const TOKEN = 'Ab3_dE-fGh1jK2lMn3oPq4rSt5uVw6xYz7AbCdEfGhI';
  const CODE = 'Zx9-yW8_vU7tS6rQ5pO4nM3lK2jI1hGf';

  it('shapes route crumbs, click routes and the context route; an entity page keeps only its id', () => {
    logger.boot();
    const start = window.location.pathname;
    const btn = document.createElement('button');
    btn.setAttribute('aria-label', 'Approve');
    document.body.appendChild(btn);
    try {
      history.pushState({}, '', `/link/${TOKEN}`);
      btn.click();
      history.pushState({}, '', `/playlist/join/${CODE}`);
      btn.click();
      const snap = logger.snapshot();
      window.dispatchEvent(new Event('pagehide'));
      const all = JSON.stringify(snap) + (window.localStorage.getItem('ember.logs.last') ?? '');
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain(CODE);
      const routes = snap.current.filter((e) => e.category === 'route').map((e) => e.message);
      expect(routes).toEqual(expect.arrayContaining(['/link/:id', '/playlist/join/:id']));
      expect(snap.context.route).toBe('/playlist/join/:id');
      const clicks = snap.current.filter((e) => e.category === 'ui' && e.message === 'click');
      expect(clicks.map((e) => (e.data as { route: string }).route)).toEqual(['/link/:id', '/playlist/join/:id']);

      history.pushState({}, '', '/album/MPREb_abc');
      const album = logger.snapshot().current.at(-1)!;
      expect(album).toMatchObject({ category: 'route', message: '/album/:id', data: { id: 'MPREb_abc' } });
    } finally {
      document.body.removeChild(btn);
      history.pushState({}, '', start);
    }
  });

  it('shapes the raw routes an older build left in the previous session archive', async () => {
    window.localStorage.setItem('ember.logs.last', JSON.stringify([
      { ts: 1, kind: 'breadcrumb', level: 'info', category: 'route', message: `/link/${TOKEN}`, sessionId: 'old' },
      { ts: 2, kind: 'breadcrumb', level: 'info', category: 'route', message: '/album/MPREb_abc', sessionId: 'old' },
      { ts: 3, kind: 'breadcrumb', level: 'info', category: 'ui', message: 'click', data: { label: 'Join', route: `/playlist/join/${CODE}` }, sessionId: 'old' },
    ]));
    vi.resetModules();
    const { logger: fresh } = await import('./client');
    fresh.boot();
    const { previous } = fresh.snapshot();
    expect(JSON.stringify(previous)).not.toContain(TOKEN);
    expect(JSON.stringify(previous)).not.toContain(CODE);
    expect(previous.map((e) => e.message)).toEqual(['/link/:id', '/album/:id', 'click']);
    expect(previous[1].data).toEqual({ id: 'MPREb_abc' });
    expect(previous[2].data).toEqual({ label: 'Join', route: '/playlist/join/:id' });
  });
});

describe('ClientLogger: lifecycle and network crumbs', () => {
  const setVisibility = (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('visibilitychange'));
  };

  it('hidden then visible with the time away, and the hidden crumb reaches the archive', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { logger: fresh } = await import('./client');
    fresh.boot();
    setVisibility('hidden');
    expect(window.localStorage.getItem('ember.logs.last')).toContain('"hidden"');
    vi.advanceTimersByTime(42_000);
    setVisibility('visible');
    const crumbs = fresh.snapshot().current.filter((e) => e.category === 'lifecycle');
    expect(crumbs.map((e) => e.message)).toEqual(['hidden', 'visible']);
    expect(crumbs[1].data).toEqual({ awayMs: 42_000 });
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('online, offline, pause and resume, each at most once a second', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { logger: fresh } = await import('./client');
    fresh.boot();
    for (let i = 0; i < 5; i++) {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    }
    document.dispatchEvent(new Event('pause'));
    document.dispatchEvent(new Event('resume'));
    vi.advanceTimersByTime(1500);
    window.dispatchEvent(new Event('offline'));
    const msgs = fresh.snapshot().current
      .filter((e) => e.category === 'network' || e.category === 'lifecycle')
      .map((e) => e.message);
    expect(msgs).toEqual(['browser offline', 'browser online', 'app pause', 'app resume', 'browser offline']);
    expect(fresh.snapshot().current.every((e) => e.kind !== 'error')).toBe(true);
  });
});
