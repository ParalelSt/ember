import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePlaylistPlayback } from './usePlaylistPlayback';
import { usePlayerStore } from '@/stores/usePlayerStore';
import type { PlaybackContext, Track } from '@/types/track';

const playTrack = vi.hoisted(() => vi.fn());
vi.mock('@/components/player/PlayerProvider', () => ({ usePlayer: () => ({ playTrack }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const api = vi.hoisted(() => ({ getPlaylistIds: vi.fn(), getPlaylistPage: vi.fn() }));
vi.mock('@/lib/api', () => ({ api }));

const N = 450;
const t = (n: number): Track => ({
  id: `yt_${n}`, source: 'youtube', sourceId: `v${n}`, title: `Song ${n}`, artist: 'A', artistId: null, album: null, albumId: null,
  durationSec: 100, artworkUrl: null, streamUrl: '',
});
const all = Array.from({ length: N }, (_, i) => t(i));
const ALL_IDS = all.map((x) => x.id);
const context = { type: 'playlist', playlistId: 'p1', playlistName: 'P' } as PlaybackContext;

let pageGate: Promise<void> | null = null;
let pageRequestsAtStart = -1;
beforeEach(() => {
  pageGate = null;
  pageRequestsAtStart = -1;
  playTrack.mockReset().mockImplementation((track: Track, list: Track[], ctx: PlaybackContext) => {
    if (pageRequestsAtStart < 0) pageRequestsAtStart = api.getPlaylistPage.mock.calls.length;
    usePlayerStore.setState({ queue: list, index: list.indexOf(track), context: ctx, shuffle: false, orderBackup: null, baseCount: list.length });
  });
  api.getPlaylistIds.mockReset().mockResolvedValue({ tracks: all.map((x) => ({ id: x.id, title: x.title, artist: x.artist })) });
  api.getPlaylistPage.mockReset().mockImplementation(async (_id: string, page: number, perPage: number) => {
    if (pageGate && page > 1) await pageGate;
    return { tracks: all.slice((page - 1) * perPage, page * perPage), totalItems: N, page, perPage, playlist: {} };
  });
  usePlayerStore.setState({ queue: [], index: 0, context: null, shuffle: false, orderBackup: null, baseCount: 0 });
});

function setup(loaded: Track[] = all.slice(0, 50)) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return renderHook(() => usePlaylistPlayback('p1', loaded, context), { wrapper });
}
const queueIds = () => usePlayerStore.getState().queue.map((s) => s.id);
const filled = () => waitFor(() => expect(usePlayerStore.getState().queue).toHaveLength(N));

describe('usePlaylistPlayback', () => {
  it('play-all starts on the first song from the page on screen, then queues every song in order', async () => {
    const { result } = setup();
    act(() => result.current.play());
    await waitFor(() => expect(playTrack).toHaveBeenCalledTimes(1));
    expect(playTrack.mock.calls[0][0].id).toBe('yt_0');
    // The start did not wait for any song data: the page on screen had it.
    expect(pageRequestsAtStart).toBe(0);
    await filled();
    expect(queueIds()).toEqual(ALL_IDS);
    expect(usePlayerStore.getState().index).toBe(0);
    expect(usePlayerStore.getState().baseCount).toBe(N);
  });

  it('starts at once even while the other chunks are still loading', async () => {
    let release!: () => void;
    pageGate = new Promise<void>((r) => { release = r; });
    const { result } = setup();
    act(() => result.current.play());
    await waitFor(() => expect(playTrack).toHaveBeenCalledTimes(1));
    expect(queueIds().length).toBeLessThan(N);
    release();
    await filled();
    expect(queueIds()).toEqual(ALL_IDS);
  });

  it('shuffle covers every song exactly once, starts on a random one and keeps the order to restore', async () => {
    const { result } = setup();
    act(() => result.current.shuffle());
    await filled();
    const st = usePlayerStore.getState();
    expect(st.shuffle).toBe(true);
    expect([...queueIds()].sort()).toEqual([...ALL_IDS].sort());
    expect(queueIds()).not.toEqual(ALL_IDS);
    expect(st.orderBackup?.map((x) => x.id)).toEqual(ALL_IDS);
    expect(st.queue[st.index].id).toBe(playTrack.mock.calls[0][0].id);
  });

  it('shuffle starting on a song that is not on the loaded page loads its chunk first', async () => {
    const { result } = setup(all.slice(0, 5));
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    act(() => result.current.shuffle());
    await filled();
    expect([...queueIds()].sort()).toEqual([...ALL_IDS].sort());
    vi.restoreAllMocks();
  });

  it('tapping a song queues the whole playlist and plays on from that song', async () => {
    const { result } = setup(all.slice(50, 100));
    act(() => result.current.playFrom(all[60]));
    await filled();
    expect(queueIds()).toEqual(ALL_IDS);
    expect(usePlayerStore.getState().index).toBe(60);
    expect(playTrack.mock.calls[0][0].id).toBe('yt_60');
  });

  it('a newer start stops an older one that is still loading', async () => {
    let release!: () => void;
    pageGate = new Promise<void>((r) => { release = r; });
    const { result } = setup();
    act(() => result.current.play());
    await waitFor(() => expect(playTrack).toHaveBeenCalledTimes(1));
    act(() => result.current.playFrom(all[7]));
    await waitFor(() => expect(playTrack).toHaveBeenCalledTimes(2));
    release();
    await filled();
    expect(usePlayerStore.getState().queue[usePlayerStore.getState().index].id).toBe('yt_7');
  });
});
