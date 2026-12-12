import { afterEach, describe, expect, it, vi } from 'vitest';
import { isShellWorker, purgeShellBuild } from './purge';

// The chunk failure's purge: one build's snapshot, asked of the shell worker
// that controls the page, at once (a reload follows straight after).

const ORIGIN = 'http://localhost:3050';

function controlledBy(scriptPath: string | null) {
  const controller = scriptPath ? { scriptURL: ORIGIN + scriptPath, postMessage: vi.fn() } : null;
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller } });
  return controller;
}

afterEach(() => {
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
});

describe('purgeShellBuild', () => {
  it('asks the controlling shell worker to drop this build only', () => {
    const c = controlledBy('/shell-sw.js?build=b2');
    expect(purgeShellBuild('b2')).toBe(true);
    expect(c!.postMessage).toHaveBeenCalledWith({ type: 'purge', buildId: 'b2' });
  });

  it('asks nothing of another worker, of no worker, or without a build', () => {
    const old = controlledBy('/sw.js');
    expect(purgeShellBuild('b2')).toBe(false);
    expect(old!.postMessage).not.toHaveBeenCalled();
    controlledBy(null);
    expect(purgeShellBuild('b2')).toBe(false);
    const c = controlledBy('/shell-sw.js?build=b2');
    expect(purgeShellBuild('')).toBe(false);
    expect(c!.postMessage).not.toHaveBeenCalled();
  });

  it('tells the shell worker by its path', () => {
    expect(isShellWorker({ scriptURL: `${ORIGIN}/shell-sw.js?build=x` })).toBe(true);
    expect(isShellWorker({ scriptURL: `${ORIGIN}/shell-sw/policy.js` })).toBe(false);
    expect(isShellWorker({ scriptURL: 'not a url' })).toBe(false);
    expect(isShellWorker(null)).toBe(false);
  });
});
