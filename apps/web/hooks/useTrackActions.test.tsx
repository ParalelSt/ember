import type { ReactNode } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useTrackActions } from './useTrackActions';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { Track } from '@/types/track';

const player = vi.hoisted(() => ({
  current: null as Track | null,
  isPlaying: false,
  playTrack: vi.fn(),
  toggle: vi.fn(),
}));
vi.mock('@/components/player/PlayerProvider', () => ({ usePlayer: () => player }));

const auth = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => auth }));

const api = vi.hoisted(() => ({
  listLikes: vi.fn(),
  listLikeIds: vi.fn(),
  like: vi.fn(),
  unlike: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ api }));

const toast = vi.hoisted(() => ({ message: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

function makeTrack(over: Partial<Track> = {}): Track {
  return {
    id: 'youtube:a1',
    source: 'youtube',
    sourceId: 'a1',
    title: 'Midnight Drive',
    artist: 'The Nulls',
    artistId: 'art1',
    album: 'Night Shift',
    albumId: 'alb1',
    durationSec: 191,
    artworkUrl: null,
    streamUrl: '',
    ...over,
  };
}

const likedTrack = makeTrack();
// Same title and artist, different upload: a look-alike that is NOT liked.
const variant = makeTrack({
  id: 'youtube:b2',
  sourceId: 'b2',
  title: 'Midnight Drive (Official Video)',
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function setup() {
  return renderHook(() => useTrackActions(), { wrapper });
}

beforeEach(() => {
  player.current = null;
  player.isPlaying = false;
  auth.user = { id: 'u1' };
  vi.clearAllMocks();
  api.listLikeIds.mockResolvedValue({ ids: [likedTrack.id] });
  api.like.mockResolvedValue({ ok: true });
  api.unlike.mockResolvedValue({ ok: true });
  useOfflineStore.setState({ artFiles: {} });
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
});

describe('useTrackActions', () => {
  it('reports the player state', async () => {
    player.current = variant;
    player.isPlaying = true;
    const { result } = setup();
    expect(result.current.currentId).toBe('youtube:b2');
    expect(result.current.isPlaying).toBe(true);
    expect(result.current.onPlay).toBe(player.playTrack);

    result.current.onToggle();
    expect(player.toggle).toHaveBeenCalledTimes(1);
  });

  it('reports no current track when nothing is playing', () => {
    const { result } = setup();
    expect(result.current.currentId).toBeNull();
  });

  it('puts only the liked ids in likedIds, never a look-alike key', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.likedIds.size).toBe(1));
    expect(result.current.likedIds.has(likedTrack.id)).toBe(true);
    expect(result.current.likedIds.has(variant.id)).toBe(false);
  });

  it('likes a look-alike variant as its own track and never unlikes the other', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.likedIds.size).toBe(1));

    await act(async () => { result.current.onLike(variant); });
    await waitFor(() => expect(api.like).toHaveBeenCalledWith(variant));
    expect(api.unlike).not.toHaveBeenCalled();
  });

  it('unlikes exactly the track toggled when its own id is liked', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.likedIds.size).toBe(1));

    await act(async () => { result.current.onLike(likedTrack); });
    await waitFor(() => expect(api.unlike).toHaveBeenCalledWith(likedTrack.id));
    expect(api.like).not.toHaveBeenCalled();
  });

  it('treats a doubled youtube: prefix as the same id as the liked one', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.likedIds.size).toBe(1));
    expect(result.current.likedIds.has('youtube:a1')).toBe(true);

    await act(async () => { result.current.onLike(makeTrack({ id: 'youtube:youtube:a1' })); });
    await waitFor(() => expect(api.unlike).toHaveBeenCalledWith(likedTrack.id));
  });

  it('likes a track that has no liked variant yet', async () => {
    const other = makeTrack({ id: 'youtube:c3', sourceId: 'c3', title: 'Second Wind' });
    const { result } = setup();
    await waitFor(() => expect(result.current.likedIds.size).toBe(1));

    await act(async () => { result.current.onLike(other); });
    await waitFor(() => expect(api.like).toHaveBeenCalledWith(other));
    expect(api.unlike).not.toHaveBeenCalled();
  });

  it('asks a signed-out visitor to sign in instead of mutating', async () => {
    auth.user = null;
    const { result } = setup();

    await act(async () => { result.current.onLike(variant); });
    expect(toast.message).toHaveBeenCalledWith('Sign in to like tracks', expect.anything());
    expect(api.like).not.toHaveBeenCalled();
    expect(api.unlike).not.toHaveBeenCalled();
  });

  it('artworkSrcFor returns the converted local path when the track has a downloaded art file', () => {
    (window as unknown as { Capacitor: unknown }).Capacitor = {
      convertFileSrc: (p: string) => `capfile://${p}`,
    };
    useOfflineStore.setState({ artFiles: { 'youtube:a1': '/data/art/a1.jpg' } });
    const { result } = setup();
    expect(result.current.artworkSrcFor(likedTrack)).toBe('capfile:///data/art/a1.jpg');
  });

  it('artworkSrcFor falls back to the remote artworkUrl when there is no local art file', () => {
    const remote = makeTrack({ id: 'youtube:c3', sourceId: 'c3', artworkUrl: 'https://example.test/c3.jpg' });
    const { result } = setup();
    expect(result.current.artworkSrcFor(remote)).toBe('https://example.test/c3.jpg');
  });
});

describe('useTrackActions offline', () => {
  it('online nothing is out of reach; offline what has no copy here is', async () => {
    const { setConnectivity, resetConnectivityForTests } = await import('@/stores/useConnectivity');
    useOfflineStore.setState({ trackFiles: { 'youtube:a1': '/f/a1' }, webFiles: {} });
    const { result } = setup();
    expect(result.current.isOutOfReach(likedTrack)).toBe(false);
    expect(result.current.isOutOfReach(variant)).toBe(false);
    act(() => setConnectivity('offline'));
    expect(result.current.isOutOfReach(likedTrack)).toBe(false);
    expect(result.current.isOutOfReach(variant)).toBe(true);
    expect(result.current.offline).toBe(true);
    act(() => resetConnectivityForTests('online'));
    expect(result.current.isOutOfReach(variant)).toBe(false);
    expect(result.current.offline).toBe(false);
    useOfflineStore.setState({ trackFiles: {} });
  });
});
