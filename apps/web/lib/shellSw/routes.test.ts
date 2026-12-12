import { describe, expect, it, vi } from 'vitest';
import { SHELL_ROUTES_KEY, pinnedPlaylistRoutes, syncShellRoutes } from './routes';

function storage() {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), map };
}
const worker = (build: string) => ({ scriptURL: `https://ember.test/shell-sw.js?build=${build}`, postMessage: vi.fn() });

describe('pinnedPlaylistRoutes', () => {
  it('a page per downloaded playlist, sorted; system lists and odd ids left out', () => {
    expect(pinnedPlaylistRoutes(['zz9', 'liked', 'abc123', 'recent', 'uploads', 'bad/id', 'abc123'])).toEqual([
      '/playlist/abc123',
      '/playlist/zz9',
    ]);
  });
});

describe('syncShellRoutes', () => {
  it('asks the worker once for a set of pages, and again when the set changes', () => {
    const store = storage();
    const w = worker('b1');
    expect(syncShellRoutes(['/playlist/a'], w, store)).toBe(true);
    expect(w.postMessage).toHaveBeenCalledWith({ type: 'cacheRoutes', routes: ['/playlist/a'] });
    expect(syncShellRoutes(['/playlist/a'], w, store)).toBe(false);
    expect(syncShellRoutes(['/playlist/a', '/playlist/b'], w, store)).toBe(true);
    expect(w.postMessage).toHaveBeenCalledTimes(2);
    expect(store.map.get(SHELL_ROUTES_KEY)).toContain('build=b1');
  });

  it("a new build's worker is asked again (its snapshot is new)", () => {
    const store = storage();
    syncShellRoutes(['/playlist/a'], worker('b1'), store);
    const next = worker('b2');
    expect(syncShellRoutes(['/playlist/a'], next, store)).toBe(true);
    expect(next.postMessage).toHaveBeenCalled();
  });

  it('nothing to ask without a controlling worker or without pages', () => {
    const store = storage();
    expect(syncShellRoutes(['/playlist/a'], null, store)).toBe(false);
    const w = worker('b1');
    expect(syncShellRoutes([], w, store)).toBe(false);
    expect(w.postMessage).not.toHaveBeenCalled();
  });
});
