/** The Download button's message for a browser-storage download that skipped
 *  some tracks (bughunt P09): it says how many could not be saved instead of
 *  failing the whole playlist. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { makeTrack } from '@/test-utils/fakeBackend';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const downloadPlaylist = vi.hoisted(() => vi.fn());
vi.mock('@/lib/offline', () => ({
  downloadPlaylist,
  cancelDownload: vi.fn(),
  isStale: vi.fn().mockResolvedValue(false),
  pinList: vi.fn(),
  playableFor: (t: unknown[]) => t,
  removeDownload: vi.fn(),
}));

import { useOfflinePin } from './useOfflinePin';

const tracks = Array.from({ length: 40 }, (_, i) => makeTrack({ id: `youtube:t${i}` }));

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: vi.fn() } });
  vi.stubGlobal('FileSystemFileHandle', class { createWritable() {} });
});
afterEach(() => vi.unstubAllGlobals());

describe('useOfflinePin where the browser cannot save files', () => {
  it('offers no Download button on Safari before 26 (iPhone), where every song would fail to save', () => {
    vi.stubGlobal('FileSystemFileHandle', class {});
    const { result } = renderHook(() => useOfflinePin({ kind: 'playlist', id: 'pl1' }, 'Mix', tracks));
    expect(result.current).toBeNull();
  });
});

describe('useOfflinePin (browser storage)', () => {
  it('says how many tracks could not be saved', async () => {
    downloadPlaylist.mockResolvedValue({ saved: 37, failed: 3 });
    const { result } = renderHook(() => useOfflinePin({ kind: 'playlist', id: 'pl1' }, 'Mix', tracks));

    await act(() => result.current!.onDownload());

    expect(result.current?.summary).toMatchObject({ saved: 37, failed: 3 });
    expect(toast.success).toHaveBeenCalledWith('Downloaded "Mix", 3 of 40 couldn\'t be saved');
  });

  it('says plain Downloaded when every track was saved', async () => {
    downloadPlaylist.mockResolvedValue({ saved: 40, failed: 0 });
    const { result } = renderHook(() => useOfflinePin({ kind: 'playlist', id: 'pl1' }, 'Mix', tracks));

    await act(() => result.current!.onDownload());

    expect(toast.success).toHaveBeenCalledWith('Downloaded "Mix"');
  });
});

it('summarizes native completion on this page and ignores an earlier pin', () => {
  vi.stubGlobal('Capacitor', { Plugins: { EmberOffline: {} } });
  const status = (done: number, failed: number, downloading: boolean) => {
    useOfflineStore.getState().setNativeStatus({
      pins: [{ id: 'liked', name: 'Likes', trackIds: [], total: 40, done, failed, downloading }],
      trackFiles: {},
      totalBytes: 0,
    });
  };
  status(40, 0, false);
  const { result, unmount } = renderHook(() => useOfflinePin({ kind: 'liked' }, 'Likes', tracks));
  expect(result.current?.summary).toBeUndefined();
  act(() => status(23, 0, true));
  expect(result.current?.state).toBe('downloading');
  act(() => status(38, 2, false));
  expect(result.current?.summary).toMatchObject({ saved: 38, failed: 2 });
  unmount();
  useOfflineStore.setState(useOfflineStore.getInitialState());
});

it('pins the newest songs by date and keeps the limit across a remount and Update', async () => {
  const songs = Array.from({ length: 201 }, (_, i) => ({
    ...makeTrack({ id: String(i) }), addedAt: new Date(2026, 0, i + 1).toISOString(),
  }));
  const ref = { kind: 'playlist', id: 'limited' } as const;
  downloadPlaylist.mockResolvedValue({ saved: 100, failed: 0 });
  const first = renderHook(() => useOfflinePin(ref, 'Mix', songs));
  await act(() => first.result.current!.onDownload(100));
  expect(downloadPlaylist).toHaveBeenCalledWith(expect.anything(), songs.slice(-100).reverse());
  first.unmount();
  useOfflineStore.setState({ downloaded: [ref.id] });
  const changed = [...songs, { ...songs[0], id: 'new', addedAt: '2027-01-01' }];
  const { isStale } = await import('@/lib/offline');
  vi.mocked(isStale).mockResolvedValueOnce(true);
  const next = renderHook(() => useOfflinePin(ref, 'Mix', changed));
  await act(async () => {});
  expect(next.result.current!.state).toBe('stale');
  expect(downloadPlaylist).toHaveBeenCalledTimes(1);
  await act(() => next.result.current!.onUpdate());
  expect(downloadPlaylist).toHaveBeenLastCalledWith(expect.anything(), changed.slice(-100).reverse());
  next.unmount();
  useOfflineStore.setState(useOfflineStore.getInitialState());
});

it('updates a native liked pin with the newest likes only', async () => {
  vi.stubGlobal('Capacitor', { Plugins: { EmberOffline: {} } });
  const { pinList } = await import('@/lib/offline');
  vi.mocked(pinList).mockResolvedValue(undefined);
  const likes = Array.from({ length: 205 }, (_, i) => makeTrack({ id: String(i) }));
  const { result, rerender, unmount } = renderHook(
    (songs) => useOfflinePin({ kind: 'liked' }, 'Likes', songs), { initialProps: likes },
  );
  await act(() => result.current!.onDownload(100));
  expect(pinList).toHaveBeenCalledWith('liked', 'Likes', likes.slice(0, 100));
  const changed = [makeTrack({ id: 'new' }), ...likes];
  rerender(changed);
  expect(pinList).toHaveBeenCalledTimes(1);
  await act(() => result.current!.onUpdate());
  expect(pinList).toHaveBeenLastCalledWith('liked', 'Likes', changed.slice(0, 100));
  unmount();
  useOfflineStore.setState(useOfflineStore.getInitialState());
});
