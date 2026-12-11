import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { RegisterSW } from './RegisterSW';

// RegisterSW clears service workers and Cache Storage on every start. The
// Origin Private File System holds pinned downloads and the auto cache of
// upcoming songs, so it must stay out of that wipe.

const unregister = vi.fn(async () => true);
const cacheDelete = vi.fn(async () => true);
const storageAccess = vi.fn();

afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RegisterSW', () => {
  it('clears service workers and Cache Storage, and never touches navigator.storage', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistrations: async () => [{ unregister }] },
    });
    vi.stubGlobal('caches', { keys: async () => ['old'], delete: cacheDelete });
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      get: () => {
        storageAccess();
        return { getDirectory: storageAccess, estimate: storageAccess, persist: storageAccess };
      },
    });

    render(<RegisterSW />);

    await waitFor(() => expect(cacheDelete).toHaveBeenCalledWith('old'));
    expect(unregister).toHaveBeenCalled();
    expect(storageAccess).not.toHaveBeenCalled();
  });

  // Inside the Android app the shell worker (public/shell-sw.js) and its
  // snapshots are what open the app offline: everything else still goes.
  it('inside the Android app keeps the shell worker and its snapshots and clears the rest', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_BUILD_ID', 'b2');
    (window as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: { EmberApp: {} },
    };
    const oldSw = { active: { scriptURL: 'http://localhost/sw.js' }, unregister: vi.fn(async () => true) };
    const shell = { active: { scriptURL: 'http://localhost/shell-sw.js?build=b1' }, unregister: vi.fn(async () => true) };
    const register = vi.fn(async () => ({}));
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistrations: async () => [oldSw, shell], register, addEventListener: vi.fn(), startMessages: vi.fn() },
    });
    const deleted: string[] = [];
    vi.stubGlobal('caches', {
      keys: async () => ['old', 'ember-shell-b1'],
      delete: async (k: string) => deleted.push(k),
      open: async () => ({ match: async () => undefined }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ shellSw: 'on' })));

    render(<RegisterSW />);

    await waitFor(() => expect(register).toHaveBeenCalledWith('/shell-sw.js?build=b2', { scope: '/', updateViaCache: 'none' }));
    expect(oldSw.unregister).toHaveBeenCalled();
    expect(shell.unregister).not.toHaveBeenCalled();
    expect(deleted).toEqual(['old']);
  });
});
