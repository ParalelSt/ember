import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCacheStorage, loadPolicy } from '@/test-utils/shellWorker';
import {
  OFFLINE_HINT_PARAM,
  SHELL_CACHE_PREFIX,
  SHELL_MARKER_PATH,
  SHELL_READY_MESSAGE,
  SHELL_SCRIPT,
  completeSnapshots,
  isShellRegistration,
  newestSnapshot,
  readShellSwitch,
  shellScriptUrl,
  shellSwWanted,
  startShellSw,
  withoutOfflineHint,
} from './client';

// The page's half of the Android offline shell: when the worker is
// registered, what is cleared, and what the app is told about the snapshot.

const ORIGIN = 'http://localhost:3050';

function worker(path: string) {
  return { scriptURL: ORIGIN + path } as ServiceWorker;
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
});
