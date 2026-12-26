import type { ComponentProps, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Track } from '@/types/track';

// Liked songs paints the server's first page at once and gives way to the
// whole list when it is in. Whatever acts on "the list" (Play, Shuffle, a
// tapped row, search, select, the download) acts on every song, never just
// the pages loaded. Offline it is the whole list saved on the device.
const online = vi.hoisted(() => ({ value: true }));
type Q = { data?: unknown; isLoading?: boolean; isError?: boolean; isFetching?: boolean; refetch?: () => Promise<{ data?: unknown }> };
const full = vi.hoisted(() => ({ value: {} as Q }));
const pageQ = vi.hoisted(() => ({ value: {} as Q, asked: [] as { page: number; enabled: boolean }[] }));
const sort = vi.hoisted(() => ({ value: { key: 'added', dir: 'desc' } }));
const fetchAllLikes = vi.hoisted(() => vi.fn());
const playback = vi.hoisted(() => ({ loadAll: undefined as undefined | (() => Promise<Track[]>), tracks: [] as Track[] }));
const onPlay = vi.hoisted(() => vi.fn());
const pin = vi.hoisted(() => ({ onDownload: vi.fn(), tracks: [] as Track[] }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => online.value }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
type Seen = {
  tracks: Track[];
  meta: string[];
  remote?: { page: number; total: number; onPage: (n: number) => void; onPlayRow: (t: Track) => void };
  selection?: unknown;
  download: { onDownload: () => void; disabled: boolean } | null;
};
const seen = vi.hoisted(() => ({ props: null as null | Seen }));
vi.mock('@/components/library/CollectionPage', () => ({
  CollectionPage: (props: Seen) => { seen.props = props; return null; },
}));
vi.mock('@/components/track/menus/ReplaceTrackDialog', () => ({ ReplaceTrackDialog: () => null }));
vi.mock('@/components/track/menus/TrackMenu', () => ({ renderTrackMenu: () => null, TrackMenu: () => null }));
vi.mock('@/components/track/menus/CopySongsBar', () => ({ CopySongsBar: () => null }));
vi.mock('@/components/import/ReviewSheet', () => ({ ReviewSheet: () => null }));
vi.mock('@/hooks/useImports', () => ({ useImportActions: () => ({}), useLikedImportJob: () => ({ job: null, items: [] }) }));
vi.mock('@/hooks/useImportReview', () => ({ useImportReview: () => ({}) }));
vi.mock('@/hooks/useTrackActions', () => ({ useTrackActions: () => ({ onPlay }) }));
vi.mock('@/hooks/useCollectionPlayback', () => ({
  useCollectionPlayback: (tracks: Track[], _c: unknown, loadAll?: () => Promise<Track[]>) => {
    playback.tracks = tracks;
    playback.loadAll = loadAll;
    return {};
  },
}));
vi.mock('@/hooks/useCollectionSort', () => ({ useCollectionSort: () => [sort.value, vi.fn()] }));
vi.mock('@/hooks/useTrackSelection', () => ({ useTrackSelection: () => ({ selecting: false }) }));
vi.mock('@/hooks/useOfflinePin', () => ({
  useOfflinePin: (_r: unknown, _n: string, tracks: Track[]) => {
    pin.tracks = tracks;
    return { onDownload: pin.onDownload, disabled: tracks.length === 0 };
  },
}));
vi.mock('@/lib/api', () => ({ api: { listLikesPage: vi.fn(() => new Promise(() => {})) } }));
vi.mock('@/hooks/useLibrary', () => ({
  QK: { likes: ['likes'], likedPage: (n: number) => ['likes', 'page', n] },
  LIKED_PAGE_SIZE: 50,
  fetchAllLikes,
  useQueryLikes: () => full.value,
  useQueryLikedPage: (page: number, enabled: boolean) => {
    pageQ.asked.push({ page, enabled });
    return enabled ? pageQ.value : { data: undefined, isLoading: false };
  },
  useExecuteReplaceLike: () => ({}),
}));

const { default: LikedPage } = await import('./liked/page');

const t = (id: string): Track => ({
  id, source: 'youtube', sourceId: id, title: id, artist: 'A', artistId: null,
  album: null, albumId: null, durationSec: 100, artworkUrl: null, streamUrl: '',
});
const first = Array.from({ length: 50 }, (_, i) => t(`s${i}`));
const everySong = Array.from({ length: 120 }, (_, i) => t(`s${i}`));
const page1 = { tracks: first, page: 1, perPage: 50, totalItems: 120, totalPages: 3 };

let client: QueryClient;
const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const renderPage = () => render(<LikedPage />, { wrapper: wrap });
const shownIds = () => seen.props!.tracks.map((x) => x.id);

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seen.props = null;
  online.value = true;
  sort.value = { key: 'added', dir: 'desc' };
  pageQ.asked = [];
  full.value = { data: undefined, isLoading: true, isFetching: true, refetch: () => new Promise(() => {}) };
  pageQ.value = { data: page1, isLoading: false, isFetching: false };
  fetchAllLikes.mockResolvedValue(everySong);
});

describe('Liked songs, page by page', () => {
  it('paints the server\'s first page at once, the count and the pager cover the whole list', () => {
    renderPage();
    expect(shownIds()).toEqual(first.map((x) => x.id));
    expect(seen.props!.remote).toMatchObject({ page: 1, total: 120 });
    expect(seen.props!.meta[0]).toMatch(/120/);
  });

  it('once the whole list is in, it drives the page: no server pages, every song', () => {
    full.value = { data: everySong, isLoading: false };
    renderPage();
    expect(shownIds()).toHaveLength(120);
    expect(seen.props!.remote).toBeUndefined();
    expect(pageQ.asked.every((a) => !a.enabled)).toBe(true);
  });

  it('another sort never pages: it waits for the whole list (a page cannot be sorted alone)', () => {
    sort.value = { key: 'title', dir: 'asc' };
    renderPage();
    expect(pageQ.asked.every((a) => !a.enabled)).toBe(true);
    expect(seen.props).toBeNull();
  });

  it('Play and Shuffle on a page load every liked song first', async () => {
    renderPage();
    expect(playback.loadAll).toBeDefined();
    await expect(playback.loadAll!()).resolves.toHaveLength(120);
    expect(fetchAllLikes).toHaveBeenCalled();
  });

  it('with the whole list here, Play and Shuffle use it as it is', () => {
    full.value = { data: everySong, isLoading: false };
    renderPage();
    expect(playback.loadAll).toBeUndefined();
    expect(playback.tracks).toHaveLength(120);
  });

  it('a song tapped on a page plays with every liked song queued behind it', async () => {
    renderPage();
    act(() => seen.props!.remote!.onPlayRow(first[3]));
    await waitFor(() => expect(onPlay).toHaveBeenCalled());
    const [start, queue] = onPlay.mock.calls[0];
    expect(start.id).toBe('s3');
    expect(queue).toHaveLength(120);
  });

  it('select (Copy songs to…) waits for the whole list', () => {
    renderPage();
    expect(seen.props!.selection).toBeUndefined();
    full.value = { data: everySong, isLoading: false };
    renderPage();
    expect(seen.props!.selection).toBeDefined();
  });

  it('the download goes by the whole list: asked for on a page, it waits for it and then saves every song', async () => {
    let arrive!: () => void;
    full.value = { ...full.value, refetch: () => new Promise((r) => { arrive = () => r({ data: everySong }); }) };
    const { rerender } = renderPage();
    expect(pin.tracks).toEqual([]);
    expect(seen.props!.download!.disabled).toBe(false);
    act(() => seen.props!.download!.onDownload());
    expect(pin.onDownload).not.toHaveBeenCalled();
    full.value = { data: everySong, isLoading: false };
    arrive();
    rerender(<LikedPage />);
    await waitFor(() => expect(pin.onDownload).toHaveBeenCalledTimes(1));
    expect(pin.tracks).toHaveLength(120);
  });

  it('offline: the whole list saved on the device, every song, no pages asked for', () => {
    online.value = false;
    full.value = { data: everySong, isLoading: false };
    renderPage();
    expect(shownIds()).toHaveLength(120);
    expect(seen.props!.remote).toBeUndefined();
    expect(pageQ.asked.every((a) => !a.enabled)).toBe(true);
  });

  it('offline with nothing saved: never a server page (the empty offline line instead)', () => {
    online.value = false;
    full.value = { data: undefined, isLoading: false };
    renderPage();
    expect(pageQ.asked.every((a) => !a.enabled)).toBe(true);
    expect(seen.props!.tracks).toEqual([]);
  });
});
