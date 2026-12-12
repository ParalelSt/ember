import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

/** The pinned playlists' pages go to the shell worker in charge, and again
 *  to a new build's worker that takes over while the page runs. */

const shell = vi.hoisted(() => ({ wanted: true }));
vi.mock('@/lib/shellSw/client', () => ({ shellSwWanted: () => shell.wanted }));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => true }));

const { useShellRoutes } = await import('./useShellRoutes');
const { useOfflineStore } = await import('@/stores/useOfflineStore');

const ORIGIN = 'http://localhost:3050';
let listeners: (() => void)[];
let sw: { controller: { scriptURL: string; postMessage: ReturnType<typeof vi.fn> } };

beforeEach(() => {
  localStorage.clear();
  shell.wanted = true;
  listeners = [];
  sw = { controller: { scriptURL: `${ORIGIN}/shell-sw.js?build=b1`, postMessage: vi.fn() } };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      get controller() {
        return sw.controller;
      },
      addEventListener: (_t: string, fn: () => void) => listeners.push(fn),
      removeEventListener: (_t: string, fn: () => void) => {
        listeners = listeners.filter((l) => l !== fn);
      },
    },
  });
  useOfflineStore.setState({ pins: [{ id: 'pl1', name: 'Road', total: 1, done: 1, trackIds: ['t1'] }] as never });
});
afterEach(() => {
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
});

describe('useShellRoutes', () => {
  it('asks the worker in charge, and the next build\'s worker once it takes over', () => {
    const first = sw.controller;
    const { unmount } = renderHook(() => useShellRoutes());
    expect(first.postMessage).toHaveBeenCalledWith({ type: 'cacheRoutes', routes: ['/playlist/pl1'] });

    sw.controller = { scriptURL: `${ORIGIN}/shell-sw.js?build=b2`, postMessage: vi.fn() };
    act(() => {
      for (const fn of listeners) fn();
    });
    expect(sw.controller.postMessage).toHaveBeenCalledWith({ type: 'cacheRoutes', routes: ['/playlist/pl1'] });
    unmount();
    expect(listeners).toEqual([]);
  });

  it('outside the Android app it listens to nothing and asks nothing', () => {
    shell.wanted = false;
    renderHook(() => useShellRoutes());
    expect(listeners).toEqual([]);
    expect(sw.controller.postMessage).not.toHaveBeenCalled();
  });
});
