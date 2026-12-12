import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCacheStorage, loadPolicy } from '@/test-utils/shellWorker';
import {
  OFFLINE_HINT_PARAM,
  SHELL_CACHE_PREFIX,
  SHELL_MARKER_PATH,
  SHELL_READY_MESSAGE,
  completeSnapshots,
  activateWaitingShell,
  isShellRegistration,
  mayTakeOverAtStart,
  newestSnapshot,
  purgeShellSw,
  readShellSwitch,
  resumeShellSw,
  shellScriptUrl,
  shellSwWanted,
  startShellSw,
  withoutOfflineHint,
  workerBuild,
} from './client';
import { usePlayerStore } from '@/stores/usePlayerStore';

// The page's half of the Android offline shell: when the worker is
// registered, what is cleared, and what the app is told about the snapshot.

const ORIGIN = 'http://localhost:3050';

function worker(path: string) {
  return { scriptURL: ORIGIN + path, state: 'activated', postMessage: vi.fn() } as unknown as ServiceWorker;
}

/** A waiting worker whose state moves when it is told to skip waiting, the
 *  way a real one activates. */
function waitingWorker(path: string, activates = true) {
  const listeners: (() => void)[] = [];
  const w = {
    scriptURL: ORIGIN + path,
    state: 'installed',
    postMessage: vi.fn((m: { type?: string }) => {
      if (m?.type !== 'skipWaiting' || !activates) return;
      setTimeout(() => {
        w.state = 'activating';
        for (const fn of listeners) fn();
      }, 5);
    }),
    addEventListener: (_t: string, fn: () => void) => listeners.push(fn),
    removeEventListener: vi.fn(),
  };
  return w;
}

function registration(path: string, slot: 'active' | 'waiting' | 'installing' = 'active') {
  return { active: null, waiting: null, installing: null, [slot]: worker(path), unregister: vi.fn(async () => true) };
}

function android(plugin: Record<string, unknown> = {}) {
  (window as unknown as { Capacitor: unknown }).Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: { EmberApp: plugin },
  };
}

async function snapshot(store: FakeCacheStorage, build: string, completedAt: number | null) {
  const cache = await store.open(SHELL_CACHE_PREFIX + build);
  await cache.put('/', new Response('<html></html>'));
  if (completedAt !== null) await cache.put(SHELL_MARKER_PATH, Response.json({ buildId: build, completedAt }));
}

afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('names shared with the worker', () => {
  it('match public/shell-sw/policy.js', () => {
    const P = loadPolicy();
    expect(SHELL_CACHE_PREFIX).toBe(P.CACHE_PREFIX);
    expect(SHELL_MARKER_PATH).toBe(P.MARKER_PATH);
    expect(OFFLINE_HINT_PARAM).toBe(P.OFFLINE_HINT);
  });
});

describe('shellSwWanted', () => {
  it('only inside the Android app, in a production build with a build id', () => {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {} });
    expect(shellSwWanted({ nodeEnv: 'production', buildId: 'b2' })).toBe(false);
    android();
    expect(shellSwWanted({ nodeEnv: 'production', buildId: 'b2' })).toBe(true);
    expect(shellSwWanted({ nodeEnv: 'development', buildId: 'b2' })).toBe(false);
    expect(shellSwWanted({ nodeEnv: 'production', buildId: '' })).toBe(false);
    (window as unknown as { Capacitor: { getPlatform: () => string } }).Capacitor.getPlatform = () => 'ios';
    expect(shellSwWanted({ nodeEnv: 'production', buildId: 'b2' })).toBe(false);
  });
});

describe('helpers', () => {
  it('registers the worker under its build', () => {
    expect(shellScriptUrl('0.7.56-abc')).toBe('/shell-sw.js?build=0.7.56-abc');
  });

  it('tells the shell worker from the retired /sw.js, in any slot', () => {
    expect(isShellRegistration(registration('/shell-sw.js?build=b2'))).toBe(true);
    expect(isShellRegistration(registration('/shell-sw.js?build=b3', 'waiting'))).toBe(true);
    expect(isShellRegistration(registration('/sw.js'))).toBe(false);
    expect(isShellRegistration({ active: null, waiting: null, installing: null })).toBe(false);
  });

  it('drops the offline hint from the address and keeps the rest', () => {
    expect(withoutOfflineHint(`${ORIGIN}/?ember-offline=1`)).toBe('/');
    expect(withoutOfflineHint(`${ORIGIN}/library?offline=1&ember-offline=1#top`)).toBe('/library?offline=1#top');
    expect(withoutOfflineHint(`${ORIGIN}/library`)).toBeNull();
  });

  it('finds the complete snapshots and the newest of them', async () => {
    const store = new FakeCacheStorage(ORIGIN, async () => new Response(''));
    await snapshot(store, 'b1', 100);
    await snapshot(store, 'b2', 200);
    await snapshot(store, 'b3', null);
    await store.open('other');
    const list = await completeSnapshots(store as unknown as CacheStorage);
    expect(list).toEqual([
      { buildId: 'b1', completedAt: 100 },
      { buildId: 'b2', completedAt: 200 },
    ]);
    expect(newestSnapshot(list)).toBe('b2');
    expect(newestSnapshot([])).toBeNull();
  });

  it('reads the host switch, and says nothing when the server cannot be asked', async () => {
    const answer = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch;
    expect(await readShellSwitch(answer({ shellSw: 'off' }))).toBe('off');
    expect(await readShellSwitch(answer({ shellSw: 'on' }))).toBe('on');
    expect(await readShellSwitch(answer({ version: '0.7.55' }))).toBe('on');
    expect(await readShellSwitch(answer({}, 502))).toBeNull();
    expect(await readShellSwitch((async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch)).toBeNull();
  });
});

describe('startShellSw', () => {
  let store: FakeCacheStorage;
  let regs: ReturnType<typeof registration>[];
  let register: ReturnType<typeof vi.fn>;
  let listeners: ((e: MessageEvent) => void)[];
  let shellReady: ReturnType<typeof vi.fn>;
  let shellBooted: ReturnType<typeof vi.fn>;

  function serverSays(body: unknown | Error) {
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (body instanceof Error) throw body;
      return Response.json(body);
    }));
  }

  beforeEach(async () => {
    store = new FakeCacheStorage(ORIGIN, async () => new Response(''));
    vi.stubGlobal('caches', store);
    regs = [registration('/sw.js'), registration('/shell-sw.js?build=b1')];
    register = vi.fn(async () => ({}));
    listeners = [];
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistrations: async () => regs,
        register,
        startMessages: vi.fn(),
        addEventListener: (_t: string, fn: (e: MessageEvent) => void) => listeners.push(fn),
      },
    });
    shellReady = vi.fn(async () => undefined);
    shellBooted = vi.fn(async () => undefined);
    android({ shellReady, shellBooted });
    await snapshot(store, 'b1', 100);
    await store.open('workbox-old');
  });

  it('tells the app it booted, clears the old worker, registers this build and reports the snapshot', async () => {
    serverSays({ shellSw: 'on' });
    await startShellSw('b2');
    expect(shellBooted).toHaveBeenCalled();
    expect(regs[0].unregister).toHaveBeenCalled();
    expect(regs[1].unregister).not.toHaveBeenCalled();
    expect(await store.keys()).toEqual(['ember-shell-b1']);
    expect(register).toHaveBeenCalledWith('/shell-sw.js?build=b2', { scope: '/', updateViaCache: 'none' });
    expect(shellReady).toHaveBeenLastCalledWith({ buildId: 'b1' });
  });

  it('reports again when the worker finishes a new snapshot', async () => {
    serverSays({ shellSw: 'on' });
    await startShellSw('b2');
    await snapshot(store, 'b2', 200);
    for (const fn of listeners) fn({ data: { type: SHELL_READY_MESSAGE, buildId: 'b2' } } as MessageEvent);
    await vi.waitFor(() => expect(shellReady).toHaveBeenLastCalledWith({ buildId: 'b2' }));
  });

  it('offline: registers nothing new, but still reports what is there', async () => {
    serverSays(new TypeError('Failed to fetch'));
    await startShellSw('b2');
    expect(register).not.toHaveBeenCalled();
    expect(shellReady).toHaveBeenLastCalledWith({ buildId: 'b1' });
  });

  it('kill switch: unregisters the shell worker, drops its snapshots and tells the app', async () => {
    serverSays({ shellSw: 'off' });
    await startShellSw('b2');
    expect(register).not.toHaveBeenCalled();
    expect(regs[1].unregister).toHaveBeenCalled();
    expect(await store.keys()).toEqual([]);
    expect(shellReady).toHaveBeenLastCalledWith({ buildId: null });
  });

  it('a snapshot without its worker counts for nothing', async () => {
    regs = [];
    serverSays(new TypeError('Failed to fetch'));
    await startShellSw('b2');
    expect(shellReady).toHaveBeenLastCalledWith({ buildId: null });
  });

  it('takes the offline hint out of the address', async () => {
    serverSays({ shellSw: 'on' });
    window.history.replaceState(null, '', '/library?ember-offline=1');
    await startShellSw('b2');
    expect(window.location.pathname + window.location.search).toBe('/library');
  });

  it('works with an app from before the methods', async () => {
    android({});
    serverSays({ shellSw: 'on' });
    await expect(startShellSw('b2')).resolves.toBeUndefined();
    expect(register).toHaveBeenCalled();
  });

  describe('resumeShellSw (a sign-in inside a running page)', () => {
    it('registers this build again and reports, without the start-only steps', async () => {
      serverSays({ shellSw: 'on' });
      await resumeShellSw('b2');
      expect(register).toHaveBeenCalledWith('/shell-sw.js?build=b2', { scope: '/', updateViaCache: 'none' });
      expect(shellReady).toHaveBeenLastCalledWith({ buildId: 'b1' });
      expect(shellBooted).not.toHaveBeenCalled();
      expect(regs[0].unregister).not.toHaveBeenCalled();
      expect(listeners).toEqual([]);
    });

    it('offline registers nothing; the kill switch still removes everything', async () => {
      serverSays(new TypeError('Failed to fetch'));
      await resumeShellSw('b2');
      expect(register).not.toHaveBeenCalled();
      serverSays({ shellSw: 'off' });
      await resumeShellSw('b2');
      expect(register).not.toHaveBeenCalled();
      expect(regs[1].unregister).toHaveBeenCalled();
      expect(await store.keys()).toEqual(['workbox-old']);
      expect(shellReady).toHaveBeenLastCalledWith({ buildId: null });
    });

    it('never throws', async () => {
      serverSays({ shellSw: 'on' });
      register.mockRejectedValueOnce(new Error('SecurityError'));
      await expect(resumeShellSw('b2')).resolves.toBeUndefined();
    });
  });
});

describe('release safety', () => {
  let store: FakeCacheStorage;

  beforeEach(() => {
    store = new FakeCacheStorage(ORIGIN, async () => new Response(''));
    vi.stubGlobal('caches', store);
  });

  function serviceWorker(value: Record<string, unknown>) {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value });
  }

  it('reads the build a shell worker was registered for', () => {
    expect(workerBuild(worker('/shell-sw.js?build=0.7.57-abc'))).toBe('0.7.57-abc');
    expect(workerBuild(worker('/sw.js?build=x'))).toBeNull();
    expect(workerBuild(null)).toBeNull();
  });

  it('sign-out: every shell worker is told to purge, the page drops worker and snapshots, the app forgets the snapshot', async () => {
    const shellReady = vi.fn(async () => undefined);
    android({ shellReady });
    await snapshot(store, 'b1', 100);
    await snapshot(store, 'b2', 200);
    await store.open('not-ours');
    const controller = worker('/shell-sw.js?build=b1');
    const reg = { active: controller, waiting: worker('/shell-sw.js?build=b2'), installing: null, unregister: vi.fn(async () => true) };
    const old = registration('/sw.js');
    serviceWorker({ controller, getRegistrations: async () => [reg, old] });
    await purgeShellSw();
    expect(controller.postMessage).toHaveBeenCalledWith({ type: 'purge' });
    expect(controller.postMessage).toHaveBeenCalledTimes(1);
    expect(reg.waiting.postMessage).toHaveBeenCalledWith({ type: 'purge' });
    expect(reg.unregister).toHaveBeenCalled();
    expect(old.unregister).not.toHaveBeenCalled();
    expect(await store.keys()).toEqual(['not-ours']);
    expect(shellReady).toHaveBeenLastCalledWith({ buildId: null });
  });

  it('sign-out with no worker at all still clears what is there and never throws', async () => {
    const shellReady = vi.fn(async () => undefined);
    android({ shellReady });
    await snapshot(store, 'b1', 100);
    serviceWorker({ controller: null, getRegistrations: async () => { throw new Error('denied'); } });
    await expect(purgeShellSw()).resolves.toBeUndefined();
  });

  it('a release reload lets the waiting build take over first', async () => {
    const waiting = waitingWorker('/shell-sw.js?build=b2');
    serviceWorker({ getRegistrations: async () => [{ active: worker('/shell-sw.js?build=b1'), waiting, installing: null }] });
    expect(await activateWaitingShell(500)).toBe(true);
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'skipWaiting' });
    expect(waiting.state).toBe('activating');
  });

  it('a waiting worker that does not move is waited on for a moment only', async () => {
    const waiting = waitingWorker('/shell-sw.js?build=b2', false);
    serviceWorker({ getRegistrations: async () => [{ active: null, waiting, installing: null }] });
    const t0 = Date.now();
    expect(await activateWaitingShell(50)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('with nothing waiting (or only a foreign worker) a release reload asks nothing', async () => {
    const foreign = waitingWorker('/sw.js');
    serviceWorker({ getRegistrations: async () => [{ active: null, waiting: foreign, installing: null }] });
    expect(await activateWaitingShell(50)).toBe(false);
    expect(foreign.postMessage).not.toHaveBeenCalled();
    serviceWorker({ getRegistrations: async () => [] });
    expect(await activateWaitingShell(50)).toBe(false);
  });

  describe('take over at start', () => {
    const complete = [{ buildId: 'b2', completedAt: 200 }];
    const reg = (active: string | null, waiting: string | null) => ({
      active: active ? worker(`/shell-sw.js?build=${active}`) : null,
      waiting: waiting ? worker(`/shell-sw.js?build=${waiting}`) : null,
    });

    it("only this page's own build, complete, over another build, with nothing playing", () => {
      expect(mayTakeOverAtStart(reg('b1', 'b2'), 'b2', complete, false)).toBe(true);
      // A first install: nothing in charge yet.
      expect(mayTakeOverAtStart(reg(null, 'b2'), 'b2', complete, false)).toBe(true);
    });

    it('never while something plays', () => {
      expect(mayTakeOverAtStart(reg('b1', 'b2'), 'b2', complete, true)).toBe(false);
    });

    it("never a worker of another build than the page's (the page would run under a foreign worker)", () => {
      expect(mayTakeOverAtStart(reg('b1', 'b3'), 'b2', [{ buildId: 'b3', completedAt: 300 }], false)).toBe(false);
      expect(mayTakeOverAtStart(reg('b2', 'b3'), 'b2', complete, false)).toBe(false);
    });

    it('never without its complete snapshot, and never with nothing waiting', () => {
      expect(mayTakeOverAtStart(reg('b1', 'b2'), 'b2', [], false)).toBe(false);
      expect(mayTakeOverAtStart(reg('b1', null), 'b2', complete, false)).toBe(false);
      expect(mayTakeOverAtStart(reg('b1', 'b2'), '', complete, false)).toBe(false);
    });

    it('startShellSw asks the waiting worker of this build to take over when it may', async () => {
      android({ shellReady: vi.fn(async () => undefined), shellBooted: vi.fn(async () => undefined) });
      await snapshot(store, 'b2', 200);
      const r = reg('b1', 'b2');
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ shellSw: 'on' })));
      serviceWorker({
        getRegistrations: async () => [{ ...r, installing: null }],
        register: vi.fn(async () => r),
        startMessages: vi.fn(),
        addEventListener: vi.fn(),
      });
      usePlayerStore.setState({ isPlaying: false });
      await startShellSw('b2');
      expect(r.waiting!.postMessage).toHaveBeenCalledWith({ type: 'skipWaiting' });
    });

    it('startShellSw leaves the waiting worker alone while a song plays', async () => {
      android({ shellReady: vi.fn(async () => undefined), shellBooted: vi.fn(async () => undefined) });
      await snapshot(store, 'b2', 200);
      const r = reg('b1', 'b2');
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ shellSw: 'on' })));
      serviceWorker({
        getRegistrations: async () => [{ ...r, installing: null }],
        register: vi.fn(async () => r),
        startMessages: vi.fn(),
        addEventListener: vi.fn(),
      });
      usePlayerStore.setState({ isPlaying: true });
      try {
        await startShellSw('b2');
      } finally {
        usePlayerStore.setState({ isPlaying: false });
      }
      expect(r.waiting!.postMessage).not.toHaveBeenCalled();
    });
  });
});
