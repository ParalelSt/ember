import { QueryClient, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryProvider } from '@/components/providers/QueryProvider';
import { QueryPersistence } from '@/components/providers/QueryPersistence';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

let authUser: { id: string } | null = null;
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: authUser }) }));
import {
  MAX_AGE_MS,
  MAX_TOTAL_CHARS,
  OFFLINE_CRITICAL_KEYS,
  PERSISTED_QUERY_KEYS,
  queryCacheStorageKey,
  removeQueryCache,
  restoreQueryCache,
  saveQueryCache,
} from '@/lib/query/persist';

function storage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
    clear: () => map.clear(), key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
}

afterEach(() => {
  act(() => resetConnectivityForTests('online'));
  vi.unstubAllGlobals();
  vi.useRealTimers();
  authUser = null;
});

describe('persisted query cache', () => {
  it('round trips allow-listed entries (an opened playlist too) and excludes unrelated keys', () => {
    const store = storage();
    const source = new QueryClient();
    source.setQueryData(['playlists'], [{ id: 'p' }]);
    source.setQueryData(['likes'], [{ id: 't' }]);
    source.setQueryData(['playlist', 'p1'], { playlist: { id: 'p1' }, tracks: [] });
    source.setQueryData(['search', 'term'], [{ id: 'secret-result' }]);
    saveQueryCache(source, 'u1', store, 1000);
    const dest = new QueryClient();
    restoreQueryCache(dest, 'u1', { storage: store, now: 1001 });
    expect(dest.getQueryData(['playlists'])).toEqual([{ id: 'p' }]);
    expect(dest.getQueryData(['likes'])).toEqual([{ id: 't' }]);
    expect(dest.getQueryData(['playlist', 'p1'])).toEqual({ playlist: { id: 'p1' }, tracks: [] });
    expect(dest.getQueryData(['search', 'term'])).toBeUndefined();
  });

  it('keeps the whole liked list and the heart ids, never the Liked page\'s server pages', () => {
    const store = storage();
    const source = new QueryClient();
    source.setQueryData(['likes'], [{ id: 't1' }, { id: 't2' }]);
    source.setQueryData(['likes', 'ids'], ['t1', 't2']);
    source.setQueryData(['likes', 'page', 1], { page: 1, tracks: [{ id: 't1' }], totalItems: 2 });
    saveQueryCache(source, 'u1', store, 1000);
    // Offline, a day later: the whole list is what the Liked page shows.
    const dest = new QueryClient();
    restoreQueryCache(dest, 'u1', { storage: store, now: 1001 + MAX_AGE_MS, offline: true });
    expect(dest.getQueryData(['likes'])).toEqual([{ id: 't1' }, { id: 't2' }]);
    expect(dest.getQueryData(['likes', 'ids'])).toEqual(['t1', 't2']);
    expect(dest.getQueryData(['likes', 'page', 1])).toBeUndefined();
  });

  it('restores only the requested user', () => {
    const store = storage();
    const source = new QueryClient(); source.setQueryData(['likes'], ['u1']);
    saveQueryCache(source, 'u1', store, 1000);
    const other = new QueryClient();
    restoreQueryCache(other, 'u2', { storage: store, now: 1001 });
    expect(other.getQueryData(['likes'])).toBeUndefined();
  });

  it('version tolerance: a cache saved by another app version still restores; another schema does not', () => {
    const store = storage();
    vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '0.7.55');
    const source = new QueryClient(); source.setQueryData(['likes'], ['old-build']);
    saveQueryCache(source, 'u1', store, 1000);
    vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '0.7.56');
    const dest = new QueryClient();
    expect(restoreQueryCache(dest, 'u1', { storage: store, now: 1001 })).toBe(true);
    expect(dest.getQueryData(['likes'])).toEqual(['old-build']);
    vi.unstubAllEnvs();
    // A v1 blob (perf/launch-cache) sits under another key: never read.
    const v1 = storage();
    v1.setItem('ember.qcache.v1:u1', JSON.stringify({ version: 'x', savedAt: 1000, state: { mutations: [], queries: [] } }));
    expect(restoreQueryCache(new QueryClient(), 'u1', { storage: v1, now: 1001 })).toBe(false);
    expect(queryCacheStorageKey('u1')).toBe('ember.qcache.v2:u1');
  });

  it('max-age split: online a day-old cache is not shown; offline its offline-critical lists are', () => {
    const store = storage();
    const source = new QueryClient();
    source.setQueryData(['likes'], ['liked']);
    source.setQueryData(['playlist', 'p1'], { tracks: ['song'] });
    source.setQueryData(['trending'], ['shelf']);
    saveQueryCache(source, 'u1', store, 1000);
    const later = 1000 + MAX_AGE_MS + 60_000;

    const online = new QueryClient();
    expect(restoreQueryCache(online, 'u1', { storage: store, now: later })).toBe(false);
    expect(online.getQueryData(['likes'])).toBeUndefined();
    // Left in place for an offline start.
    expect(store.getItem(queryCacheStorageKey('u1'))).not.toBeNull();

    const offline = new QueryClient();
    expect(restoreQueryCache(offline, 'u1', { storage: store, now: later + 30 * MAX_AGE_MS, offline: true })).toBe(true);
    expect(offline.getQueryData(['likes'])).toEqual(['liked']);
    expect(offline.getQueryData(['playlist', 'p1'])).toEqual({ tracks: ['song'] });
    // A Home shelf follows the age rule even offline.
    expect(offline.getQueryData(['trending'])).toBeUndefined();
  });

  it('a fresh cache restores everything online', () => {
    const store = storage();
    const source = new QueryClient(); source.setQueryData(['trending'], ['shelf']);
    saveQueryCache(source, 'u1', store, 1000);
    const dest = new QueryClient();
    expect(restoreQueryCache(dest, 'u1', { storage: store, now: 1000 + MAX_AGE_MS - 1 })).toBe(true);
    expect(dest.getQueryData(['trending'])).toEqual(['shelf']);
  });

  it('ignores corrupt JSON and removes an account cache on sign-out', () => {
    const store = storage();
    store.setItem(queryCacheStorageKey('u1'), '{bad');
    expect(restoreQueryCache(new QueryClient(), 'u1', { storage: store })).toBe(false);
    removeQueryCache('u1', store);
    expect(store.getItem(queryCacheStorageKey('u1'))).toBeNull();
  });

  it('over the size cap (1M characters, about 2 MB of storage) the Home shelves go first, then the largest', () => {
    const store = storage(); const client = new QueryClient();
    client.setQueryData(['likes'], 'l'.repeat(300 * 1024));
    client.setQueryData(['history'], 'h'.repeat(450 * 1024));
    client.setQueryData(['trending'], 't'.repeat(100 * 1024));
    client.setQueryData(['playlists'], 'y'.repeat(300 * 1024));
    saveQueryCache(client, 'u1', store);
    const raw = store.getItem(queryCacheStorageKey('u1'))!;
    const keys = JSON.parse(raw).state.queries.map((q: { queryKey: unknown[] }) => q.queryKey[0]);
    expect(keys).not.toContain('trending');
    expect(keys).not.toContain('history');
    expect(keys).toContain('likes');
    expect(keys).toContain('playlists');
    expect(raw.length).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
    expect(MAX_TOTAL_CHARS).toBeLessThanOrEqual(1024 * 1024);
  });

  it("evicts other accounts' saved lists (and the old v1 format) before saving", () => {
    const store = storage();
    store.setItem('ember.qcache.v2:someone-else', 'x'.repeat(1000));
    store.setItem('ember.qcache.v1:u1', 'x'.repeat(1000));
    store.setItem('ember.player.v1', 'keep me');
    const client = new QueryClient(); client.setQueryData(['likes'], ['mine']);
    saveQueryCache(client, 'u1', store);
    expect(store.getItem('ember.qcache.v2:someone-else')).toBeNull();
    expect(store.getItem('ember.qcache.v1:u1')).toBeNull();
    expect(store.getItem('ember.player.v1')).toBe('keep me');
    expect(store.getItem(queryCacheStorageKey('u1'))).toContain('mine');
  });

  it('a full storage never throws: it saves a smaller blob, or keeps the old one', () => {
    const store = storage();
    const limit = { chars: 300 * 1024 };
    const tight: Storage = {
      ...store,
      getItem: store.getItem, removeItem: store.removeItem, key: store.key, clear: store.clear,
      get length() { return store.length; },
      setItem: (k, v) => {
        if (v.length > limit.chars) throw new DOMException('full', 'QuotaExceededError');
        store.setItem(k, v);
      },
    };
    const client = new QueryClient();
    client.setQueryData(['likes'], 'l'.repeat(200 * 1024));
    client.setQueryData(['history'], 'h'.repeat(200 * 1024));
    expect(() => saveQueryCache(client, 'u1', tight)).not.toThrow();
    const saved = JSON.parse(store.getItem(queryCacheStorageKey('u1'))!);
    expect(saved.state.queries).toHaveLength(1);
    limit.chars = 10;
    expect(() => saveQueryCache(client, 'u1', tight)).not.toThrow();
    expect(store.getItem(queryCacheStorageKey('u1'))).not.toBeNull();
  });

  it('shows the cached lists before paint, and an account switch swaps them without remounting', () => {
    const store = storage();
    const a = new QueryClient(); a.setQueryData(['likes'], ['cached-u1']); saveQueryCache(a, 'u1', store);
    vi.stubGlobal('localStorage', store);
    let mounts = 0;
    function Probe() {
      const q = useQuery({ queryKey: ['likes'], queryFn: () => new Promise<string[]>(() => {}) });
      return <div>{q.data?.[0] ?? 'loading'}</div>;
    }
    function Counter() { const [n] = [++mounts]; return <span data-testid="m">{n}</span>; }
    authUser = { id: 'u1' };
    const view = render(<QueryProvider><QueryPersistence /><Probe /><Counter /></QueryProvider>);
    expect(screen.getByText('cached-u1')).toBeInTheDocument();
    // The second account's lists were saved on this device meanwhile (a save
    // keeps only the signed-in account's, so it comes after the first restore).
    const b = new QueryClient(); b.setQueryData(['likes'], ['cached-u2']); saveQueryCache(b, 'u2', store);
    authUser = { id: 'u2' };
    act(() => { view.rerender(<QueryProvider><QueryPersistence /><Probe /><Counter /></QueryProvider>); });
    expect(screen.getByText('cached-u2')).toBeInTheDocument();
  });

  it('an offline start shows a week-old Liked list at once', () => {
    const store = storage();
    const a = new QueryClient(); a.setQueryData(['likes'], ['from-last-week']);
    saveQueryCache(a, 'u1', store, Date.now() - 7 * MAX_AGE_MS);
    vi.stubGlobal('localStorage', store);
    act(() => setConnectivity('offline'));
    function Probe() {
      const q = useQuery({ queryKey: ['likes'], queryFn: () => new Promise<string[]>(() => {}) });
      return <div>{q.data?.[0] ?? 'nothing'}</div>;
    }
    authUser = { id: 'u1' };
    render(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>);
    expect(screen.getByText('from-last-week')).toBeInTheDocument();
  });

  it('saves on pagehide and when the page is hidden, and not while offline', async () => {
    const store = storage();
    vi.stubGlobal('localStorage', store);
    authUser = { id: 'u1' };
    function Writer() {
      const q = useQuery({ queryKey: ['likes'], queryFn: async () => ['saved-on-hide'] });
      return <div>{q.data?.[0] ?? ''}</div>;
    }
    render(<QueryProvider><QueryPersistence /><Writer /></QueryProvider>);
    await screen.findByText('saved-on-hide');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(JSON.parse(store.getItem(queryCacheStorageKey('u1'))!).state.queries[0].state.data).toEqual(['saved-on-hide']);

    store.removeItem(queryCacheStorageKey('u1'));
    const hide = () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    act(() => setConnectivity('offline'));
    act(hide);
    expect(store.getItem(queryCacheStorageKey('u1'))).toBeNull();
    act(() => setConnectivity('online'));
    act(hide);
    expect(store.getItem(queryCacheStorageKey('u1'))).not.toBeNull();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });
});

it('exports the explicit small-query allow-list, offline-critical keys included', () => {
  expect(PERSISTED_QUERY_KEYS).toContainEqual(['playlists']);
  for (const key of OFFLINE_CRITICAL_KEYS) expect(PERSISTED_QUERY_KEYS).toContainEqual(key);
  expect(OFFLINE_CRITICAL_KEYS).toEqual([['playlists'], ['likes'], ['playlist'], ['history'], ['mixes']]);
});

describe('QueryPersistence account changes', () => {
  it('sign-out (A -> nobody) refetches nothing: the lists go, no request goes out without a session', async () => {
    const store = storage();
    vi.stubGlobal('localStorage', store);
    const fn = vi.fn(async () => ['mine']);
    function Probe() {
      const q = useQuery({ queryKey: ['likes'], queryFn: fn, enabled: !!authUser });
      return <div>{q.data?.[0] ?? 'none'}</div>;
    }
    authUser = { id: 'u1' };
    const view = render(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>);
    await screen.findByText('mine');
    expect(fn).toHaveBeenCalledTimes(1);
    authUser = null;
    act(() => { view.rerender(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>); });
    await new Promise((r) => setTimeout(r, 20));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("an account switch drops the old account's answer still on its way, and never saves it under the new one", async () => {
    const store = storage();
    vi.stubGlobal('localStorage', store);
    let resolveA!: (v: string[]) => void;
    const fn = vi.fn((): Promise<string[]> => (authUser?.id === 'u1'
      ? new Promise<string[]>((r) => { resolveA = r; })
      : Promise.resolve(['b-data'])));
    function Probe() {
      const q = useQuery({ queryKey: ['likes'], queryFn: fn });
      return <div>{q.data?.[0] ?? 'none'}</div>;
    }
    authUser = { id: 'u1' };
    const view = render(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>);
    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    authUser = { id: 'u2' };
    act(() => { view.rerender(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>); });
    await act(async () => { resolveA(['a-data']); await new Promise((r) => setTimeout(r, 0)); });
    await screen.findByText('b-data');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    const saved = store.getItem(queryCacheStorageKey('u2'));
    expect(saved).not.toBeNull();
    expect(saved).not.toContain('a-data');
    expect(screen.queryByText('a-data')).toBeNull();
  });
});

describe('QueryPersistence switch settling', () => {
  it("a late write of the old account's data during the switch is not saved under the new account", async () => {
    const store = storage();
    vi.stubGlobal('localStorage', store);
    let resolveB!: (v: string[]) => void;
    let grabbed!: QueryClient;
    const { useQueryClient } = await import('@tanstack/react-query');
    function Probe() {
      grabbed = useQueryClient();
      const q = useQuery({
        queryKey: ['likes'],
        queryFn: (): Promise<string[]> => (authUser?.id === 'u1' ? Promise.resolve(['a-data']) : new Promise((r) => { resolveB = r; })),
      });
      return <div>{q.data?.[0] ?? 'none'}</div>;
    }
    authUser = { id: 'u1' };
    const view = render(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>);
    await screen.findByText('a-data');
    authUser = { id: 'u2' };
    act(() => { view.rerender(<QueryProvider><QueryPersistence /><Probe /></QueryProvider>); });
    // An old edit rolling back writes the first account's list meanwhile.
    act(() => { grabbed.setQueryData(['playlists'], ['a-playlists']); });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(store.getItem(queryCacheStorageKey('u2'))).toBeNull();
    await act(async () => { resolveB(['b-data']); await new Promise((r) => setTimeout(r, 0)); });
    await screen.findByText('b-data');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(store.getItem(queryCacheStorageKey('u2'))).toContain('b-data');
  });
});
