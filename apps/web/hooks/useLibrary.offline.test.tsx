import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

/** Offline, Liked songs and a downloaded playlist open from the device when
 *  nothing was loaded or saved here: the queries are paused (not failed),
 *  and the hooks hand the pages the pinned songs instead. */

vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
const api = vi.hoisted(() => ({
  listLikes: vi.fn(() => new Promise(() => {})),
  listPlaylists: vi.fn(() => new Promise(() => {})),
  getPlaylist: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@/lib/api', () => ({ api, apiUrl: (p: string) => p }));

const { useQueryLikes, useQueryPlaylist, useQueryPlaylists, QK } = await import('./useLibrary');
const { bindQueryOnline } = await import('@/stores/useConnectivity');
const { onlineManager } = await import('@tanstack/react-query');
bindQueryOnline(onlineManager);

const liked = [
  { id: 'youtube:a', title: 'A', artist: 'X', addedAt: '2026-11-02' },
  { id: 'youtube:b', title: 'B', artist: 'Y', addedAt: '2026-11-01' },
];
const roadTrip = [{ id: 'youtube:r', title: 'Road', artist: 'Z' }];
const nativeTracks = vi.fn(async ({ id }: { id: string }) => ({ tracks: id === 'liked' ? liked : id === 'p1' ? roadTrip : [] }));
const pins = [
  { id: 'liked', name: 'Liked songs', total: 2, done: 2, failed: 0, downloading: false, trackIds: ['youtube:a', 'youtube:b'] },
  { id: 'p1', name: 'Road trip', total: 1, done: 1, failed: 0, downloading: false, trackIds: ['youtube:r'] },
];

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  nativeTracks.mockClear();
  (window as unknown as { Capacitor?: unknown }).Capacitor = {
    Plugins: { EmberOffline: { status: async () => ({ pins, trackFiles: {}, totalBytes: 0 }), tracks: nativeTracks } },
  };
  useOfflineStore.setState({ pins, downloaded: ['liked', 'p1'], trackFiles: { 'youtube:a': '/f/a' }, webFiles: {} });
  act(() => setConnectivity('offline'));
});

afterEach(() => {
  (window as unknown as { Capacitor?: unknown }).Capacitor = undefined;
  act(() => resetConnectivityForTests('online'));
  client.clear();
});

describe('offline fallbacks in the library hooks', () => {
  it('Liked songs: the liked pin\'s songs, as loaded data (not loading, not an error)', async () => {
    const { result } = renderHook(() => useQueryLikes(), { wrapper });
    await waitFor(() => expect(result.current.data?.map((t) => t.id)).toEqual(['youtube:a', 'youtube:b']));
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isError).toBe(false);
    expect(api.listLikes).not.toHaveBeenCalled();
  });

  it('Liked songs saved on the device win over the pin (all likes, the missing ones dimmed by the page)', async () => {
    client.setQueryData(QK.likes, [{ id: 'youtube:saved', title: 'Saved' }]);
    const { result } = renderHook(() => useQueryLikes(), { wrapper });
    expect(result.current.data?.map((t) => t.id)).toEqual(['youtube:saved']);
    expect(nativeTracks).not.toHaveBeenCalled();
  });

  it('online the query is untouched and the device is never read', async () => {
    act(() => resetConnectivityForTests('online'));
    const { result } = renderHook(() => useQueryLikes(), { wrapper });
    await new Promise((r) => setTimeout(r, 10));
    expect(result.current.data).toBeUndefined();
    expect(nativeTracks).not.toHaveBeenCalled();
  });

  it('a downloaded playlist: its songs under the pinned name', async () => {
    const { result } = renderHook(() => useQueryPlaylist('p1'), { wrapper });
    await waitFor(() => expect(result.current.data?.playlist.name).toBe('Road trip'));
    expect(result.current.data?.tracks.map((t) => t.id)).toEqual(['youtube:r']);
    expect(result.current.data?.playlist.id).toBe('p1');
  });

  it('a playlist that is not downloaded stays without data', async () => {
    const { result } = renderHook(() => useQueryPlaylist('p2'), { wrapper });
    await new Promise((r) => setTimeout(r, 10));
    expect(result.current.data).toBeUndefined();
    expect(result.current.isError).toBe(false);
  });

  it('the playlist list: the downloaded playlists, the system lists left out', async () => {
    const { result } = renderHook(() => useQueryPlaylists({ poll: false }), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data?.map((p) => [p.id, p.name, p.track_count])).toEqual([['p1', 'Road trip', 1]]);
  });

  it('the fallback is the same songs the player resolves locally by id', async () => {
    const { result } = renderHook(() => useQueryLikes(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    const files = useOfflineStore.getState().trackFiles;
    expect(result.current.data!.filter((t) => t.id in files).map((t) => t.id)).toEqual(['youtube:a']);
    // PlayerProvider's load step: localSrcFor(track, trackFiles) by id.
    const cap = (window as unknown as { Capacitor: { convertFileSrc?: (p: string) => string } }).Capacitor;
    cap.convertFileSrc = (path) => `https://localhost/_capacitor_file_${path}`;
    const { localSrcFor } = await import('@/lib/offlineNative');
    expect(localSrcFor(result.current.data![0] as never, files)).toBe('https://localhost/_capacitor_file_/f/a');
    expect(localSrcFor(result.current.data![1] as never, files)).toBeNull();
  });
});
