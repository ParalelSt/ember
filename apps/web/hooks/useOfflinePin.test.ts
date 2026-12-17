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

  pinList: vi.fn().mockResolvedValue(undefined),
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

it('requires complete coverage and adds chosen songs to the native pin', async () => {
  vi.stubGlobal('Capacitor', { Plugins: { EmberOffline: {} } });
  const { pinList } = await import('@/lib/offline');
  const [a, b, c] = tracks;
  const { result, rerender, unmount } = renderHook(
    (songs) => useOfflinePin({ kind: 'liked' }, 'Likes', songs), { initialProps: [a, b] },
  );
  expect(result.current!.state).toBe('idle');
  const status = (songs: typeof tracks) => useOfflineStore.getState().setNativeStatus({
    pins: [{ id: 'liked', name: 'Likes', trackIds: songs.map(t => t.id), total: songs.length,
      done: songs.length, failed: 0, downloading: false }],
    trackFiles: Object.fromEntries(songs.map(t => [t.id, 'file'])), totalBytes: 10,
  });
  act(() => status([a]));
  expect(result.current!.state).toBe('idle');
  await act(() => result.current!.onDownload([b]));
  expect(pinList).toHaveBeenCalledWith('liked', 'Likes', [a, b]);
  expect(useOfflineStore.getState().pinModes.liked).toBe('some');
  act(() => status([a, b]));
  expect(result.current!.state).toBe('downloaded');
  rerender([a, b, c]);
  expect(result.current!.state).toBe('idle');
  await act(() => result.current!.onDownload());
  expect(pinList).toHaveBeenLastCalledWith('liked', 'Likes', [a, b, c]);
  expect(useOfflineStore.getState().pinModes.liked).toBe('all');
  unmount();
  useOfflineStore.setState(useOfflineStore.getInitialState());
});

it('orders amount choices by newest addition independently of display order', async () => {
  const songs = [1, 3, 2].map(day => ({
    ...makeTrack({ id: String(day) }), addedAt: `2026-01-0${day}`,
  }));
  const { result } = renderHook(() => useOfflinePin({ kind: 'playlist', id: 'mix' }, 'Mix', songs));
  await act(() => result.current!.onDownload(result.current!.newest.slice(0, 2)));
  expect(downloadPlaylist).toHaveBeenCalledWith(expect.anything(), [songs[1], songs[2]]);
  expect(useOfflineStore.getState().pinModes.mix).toBe('some');
});
