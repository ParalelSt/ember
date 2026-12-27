import type { ReactNode } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { LikedPage } from '@/lib/api';
import type { Track } from '@/types/track';

/** Liked songs as three caches: the whole list (offline, downloads, car),
 *  the ids (hearts) and the Liked page's server pages. A like or unlike
 *  shows in all three at once, and a failed one puts all three back. */

vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
const api = vi.hoisted(() => ({ like: vi.fn(), unlike: vi.fn(), listLikes: vi.fn(), listLikeIds: vi.fn(), listLikesPage: vi.fn() }));
vi.mock('@/lib/api', () => ({ api }));
const native = vi.hoisted(() => ({ present: false }));
vi.mock('@/lib/offlineNative', () => ({ nativeOfflinePresent: () => native.present }));
const pinLiked = vi.hoisted(() => vi.fn(async (_tracks: unknown[]) => {}));
vi.mock('@/lib/offline', async (orig) => ({ ...(await orig<typeof import('@/lib/offline')>()), pinLiked }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), message: vi.fn() } }));

const { QK, applyLikeToggle, useExecuteToggleLike, useQueryLikeIds } = await import('./useLibrary');
const { useLikeRule } = await import('./useLikeToggle');
const { useOfflineStore } = await import('@/stores/useOfflineStore');

const t = (id: string): Track => ({
  id, source: 'youtube', sourceId: id.split(':').pop()!, title: id, artist: 'A', artistId: null,
  album: null, albumId: null, durationSec: 100, artworkUrl: null, streamUrl: '',
});
const ids = (list: { id: string }[] | undefined) => list?.map((x) => x.id);
const page = (n: number, tracks: Track[], totalItems: number): LikedPage =>
  ({ page: n, perPage: 2, totalItems, totalPages: Math.ceil(totalItems / 2), tracks: tracks.map((x) => ({ ...x, addedAt: '' })) });

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  vi.clearAllMocks();
  native.present = false;
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  api.like.mockResolvedValue({ ok: true });
  api.unlike.mockResolvedValue({ ok: true });
  api.listLikes.mockReturnValue(new Promise(() => {}));
  api.listLikeIds.mockReturnValue(new Promise(() => {}));
  api.listLikesPage.mockReturnValue(new Promise(() => {}));
  useOfflineStore.setState({ pins: [], pinModes: {} });
});

describe('applyLikeToggle', () => {
  const [a, b, c, d] = [t('youtube:a'), t('youtube:b'), t('youtube:c'), t('youtube:d')];

  it('a like goes to the top of the whole list, the ids and page 1 (page 1 keeps its size), every count grows', () => {
    client.setQueryData(QK.likes, [b, c]);
    client.setQueryData(QK.likeIds, ['youtube:b', 'youtube:c']);
    client.setQueryData(QK.likedPage(1), page(1, [b, c], 3));
    client.setQueryData(QK.likedPage(2), page(2, [d], 3));
    applyLikeToggle(client, a, false);
    expect(ids(client.getQueryData<Track[]>(QK.likes))).toEqual(['youtube:a', 'youtube:b', 'youtube:c']);
    expect(client.getQueryData(QK.likeIds)).toEqual(['youtube:a', 'youtube:b', 'youtube:c']);
    const p1 = client.getQueryData<LikedPage>(QK.likedPage(1))!;
    const p2 = client.getQueryData<LikedPage>(QK.likedPage(2))!;
    expect(ids(p1.tracks)).toEqual(['youtube:a', 'youtube:b']);
    expect([p1.totalItems, p2.totalItems, p1.totalPages]).toEqual([4, 4, 2]);
    expect(ids(p2.tracks)).toEqual(['youtube:d']);
    // "Date added" has something to show at once.
    expect((client.getQueryData<(Track & { addedAt?: string })[]>(QK.likes)![0]).addedAt).toBeTruthy();
  });

  it('an unlike leaves the whole list, the ids and whichever page held it; every count shrinks', () => {
    client.setQueryData(QK.likes, [a, b, c]);
    client.setQueryData(QK.likeIds, ['youtube:a', 'youtube:b', 'youtube:c']);
    client.setQueryData(QK.likedPage(1), page(1, [a, b], 3));
    client.setQueryData(QK.likedPage(2), page(2, [c], 3));
    applyLikeToggle(client, c, true);
    expect(ids(client.getQueryData<Track[]>(QK.likes))).toEqual(['youtube:a', 'youtube:b']);
    expect(client.getQueryData(QK.likeIds)).toEqual(['youtube:a', 'youtube:b']);
    const p1 = client.getQueryData<LikedPage>(QK.likedPage(1))!;
    const p2 = client.getQueryData<LikedPage>(QK.likedPage(2))!;
    expect(ids(p1.tracks)).toEqual(['youtube:a', 'youtube:b']);
    expect(ids(p2.tracks)).toEqual([]);
    expect([p1.totalItems, p2.totalItems, p2.totalPages]).toEqual([2, 2, 1]);
  });

  it('never makes up a list from one song: what is not cached stays not cached', () => {
    applyLikeToggle(client, a, false);
    expect(client.getQueryData(QK.likes)).toBeUndefined();
    expect(client.getQueryData(QK.likeIds)).toBeUndefined();
    expect(client.getQueryData(QK.likedPage(1))).toBeUndefined();
  });
});

describe('useExecuteToggleLike across the three caches', () => {
  const [a, b] = [t('youtube:a'), t('youtube:b')];

  it('a failed like puts the whole list, the ids and the pages back', async () => {
    api.like.mockRejectedValue(new TypeError('Failed to fetch'));
    client.setQueryData(QK.likes, [b]);
    client.setQueryData(QK.likeIds, ['youtube:b']);
    client.setQueryData(QK.likedPage(1), page(1, [b], 1));
    const { result } = renderHook(() => ({ toggle: useExecuteToggleLike(), qc: useQueryClient() }), { wrapper });
    act(() => { result.current.toggle.mutate({ track: a, wasLiked: false }); });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(ids(client.getQueryData<Track[]>(QK.likes))).toEqual(['youtube:b']);
    expect(client.getQueryData(QK.likeIds)).toEqual(['youtube:b']);
    expect(client.getQueryData<LikedPage>(QK.likedPage(1))).toMatchObject({ totalItems: 1 });
    expect(ids(client.getQueryData<LikedPage>(QK.likedPage(1))!.tracks)).toEqual(['youtube:b']);
  });

  it('a like lights the heart before the server answers, from the ids alone', async () => {
    let answer!: () => void;
    api.like.mockReturnValue(new Promise<void>((r) => { answer = r; }));
    client.setQueryData(QK.likeIds, []);
    const { result } = renderHook(() => useLikeRule(), { wrapper });
    act(() => result.current.toggle(a));
    await waitFor(() => expect(result.current.likedIds.has('youtube:a')).toBe(true));
    // The hearts never asked for the whole list.
    expect(api.listLikes).not.toHaveBeenCalled();
    answer();
  });
});

describe('the hearts read the id list', () => {
  it('lights hearts from /api/likes/ids without loading the whole list', async () => {
    api.listLikeIds.mockResolvedValue({ ids: ['youtube:a'] });
    const { result } = renderHook(() => useLikeRule(), { wrapper });
    await waitFor(() => expect(result.current.likedIds.has('youtube:a')).toBe(true));
    expect(api.listLikes).not.toHaveBeenCalled();
  });

  it('until the ids are in, the whole list already here lights them (saved lists from an older app)', () => {
    client.setQueryData(QK.likes, [t('youtube:a')]);
    const { result } = renderHook(() => useQueryLikeIds(), { wrapper });
    expect(result.current.data).toEqual(['youtube:a']);
  });

  it('unlike sends the liked row\'s own id when this copy spells it another way, and drops that row everywhere', async () => {
    const row = t('youtube:youtube:a');
    client.setQueryData(QK.likes, [row]);
    client.setQueryData(QK.likeIds, [row.id]);
    client.setQueryData(QK.likedPage(1), page(1, [row], 1));
    const { result } = renderHook(() => useLikeRule(), { wrapper });
    expect(result.current.likedIds.has('youtube:a')).toBe(true);
    act(() => result.current.toggle(t('youtube:a')));
    await waitFor(() => expect(api.unlike).toHaveBeenCalledWith('youtube:youtube:a'));
    expect(api.like).not.toHaveBeenCalled();
    expect(client.getQueryData(QK.likeIds)).toEqual([]);
    expect(client.getQueryData(QK.likes)).toEqual([]);
    expect(client.getQueryData<LikedPage>(QK.likedPage(1))).toMatchObject({ tracks: [], totalItems: 0 });
  });
});

describe('the downloaded Liked songs follow every like', () => {
  const pinned = () => useOfflineStore.setState({ pins: [{ id: 'liked', name: 'Liked songs', trackIds: ['youtube:b'], total: 1, done: 1, failed: 0 }] as never, pinModes: {} });

  it('with the whole list not here, it is loaded first and every liked song is pinned', async () => {
    native.present = true;
    pinned();
    const all = [t('youtube:a'), t('youtube:b'), t('youtube:c')];
    api.listLikes.mockResolvedValue({ tracks: all });
    const { result } = renderHook(() => useExecuteToggleLike(), { wrapper });
    act(() => { result.current.mutate({ track: t('youtube:a'), wasLiked: false }); });
    await waitFor(() => expect(pinLiked).toHaveBeenCalled());
    expect(ids(pinLiked.mock.calls[0][0] as Track[])).toEqual(['youtube:a', 'youtube:b', 'youtube:c']);
  });

  it('when the whole list cannot be loaded, nothing is re-pinned (a partial list would drop downloads)', async () => {
    native.present = true;
    pinned();
    api.listLikes.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useExecuteToggleLike(), { wrapper });
    act(() => { result.current.mutate({ track: t('youtube:a'), wasLiked: false }); });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await waitFor(() => expect(api.listLikes).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(pinLiked).not.toHaveBeenCalled();
  });
});
