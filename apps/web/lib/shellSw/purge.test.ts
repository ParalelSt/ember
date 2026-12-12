import { afterEach, describe, expect, it, vi } from 'vitest';
import { failedChunkUrl, isShellWorker, purgeShellBuild, workerBuild } from './purge';

// A chunk failure asks the shell worker of this very build to check its
// snapshot for the file that failed, at once (a reload follows straight after).

const ORIGIN = 'http://localhost:3050';
const URL_A = `${ORIGIN}/_next/static/chunks/a-1.js`;

function controlledBy(scriptPath: string | null) {
  const controller = scriptPath ? { scriptURL: ORIGIN + scriptPath, postMessage: vi.fn() } : null;
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller } });
  return controller;
}

afterEach(() => {
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
});

describe('purgeShellBuild', () => {
  it('asks the shell worker of this build to check the file that failed', () => {
    const c = controlledBy('/shell-sw.js?build=b2');
    expect(purgeShellBuild(URL_A, 'b2')).toBe(true);
    expect(c!.postMessage).toHaveBeenCalledWith({ type: 'purge', buildId: 'b2', url: URL_A });
  });

  it('never asks a worker of another build (an older one wiped every snapshot on any purge)', () => {
    const older = controlledBy('/shell-sw.js?build=b1');
    expect(purgeShellBuild(URL_A, 'b2')).toBe(false);
    expect(older!.postMessage).not.toHaveBeenCalled();
  });

  it('asks nothing without the failed file, of another worker, of no worker, or without a build', () => {
    const c = controlledBy('/shell-sw.js?build=b2');
    expect(purgeShellBuild(null, 'b2')).toBe(false);
    expect(purgeShellBuild(URL_A, '')).toBe(false);
    expect(c!.postMessage).not.toHaveBeenCalled();
    const old = controlledBy('/sw.js?build=b2');
    expect(purgeShellBuild(URL_A, 'b2')).toBe(false);
    expect(old!.postMessage).not.toHaveBeenCalled();
    controlledBy(null);
    expect(purgeShellBuild(URL_A, 'b2')).toBe(false);
  });

  it('tells the shell worker and its build by its address', () => {
    expect(isShellWorker({ scriptURL: `${ORIGIN}/shell-sw.js?build=x` })).toBe(true);
    expect(isShellWorker({ scriptURL: `${ORIGIN}/shell-sw/policy.js` })).toBe(false);
    expect(isShellWorker({ scriptURL: 'not a url' })).toBe(false);
    expect(isShellWorker(null)).toBe(false);
    expect(workerBuild({ scriptURL: `${ORIGIN}/shell-sw.js?build=0.7.57-abc` })).toBe('0.7.57-abc');
    expect(workerBuild({ scriptURL: `${ORIGIN}/sw.js?build=x` })).toBeNull();
  });
});

describe('failedChunkUrl', () => {
  it("reads webpack's request, or the address in the message", () => {
    expect(failedChunkUrl(Object.assign(new Error('Loading chunk 1 failed.'), { name: 'ChunkLoadError', request: URL_A }))).toBe(URL_A);
    expect(failedChunkUrl(new Error(`Loading chunk 5897 failed.\n(error: ${URL_A})`))).toBe(URL_A);
    expect(failedChunkUrl(new TypeError(`Failed to fetch dynamically imported module: ${URL_A}`))).toBe(URL_A);
    expect(failedChunkUrl(undefined, 'Loading CSS chunk 12 failed. (/_next/static/css/b-2.css)')).toBe('/_next/static/css/b-2.css');
  });

  it('keeps a route group in the name and drops the message\'s own closing bracket', () => {
    const route = `${ORIGIN}/_next/static/chunks/app/(app)/settings/help/page-abc.js`;
    expect(failedChunkUrl(new Error(`Loading chunk 5897 failed. (error: ${route})`))).toBe(route);
    expect(failedChunkUrl(new Error('Loading chunk 5897 failed. (error: /_next/static/chunks/app/(app)/x/page-1.js)'))).toBe('/_next/static/chunks/app/(app)/x/page-1.js');
  });

  it('none when the failure names no static file', () => {
    expect(failedChunkUrl(new TypeError('Importing a module script failed.'))).toBeNull();
    expect(failedChunkUrl(null)).toBeNull();
  });
});
