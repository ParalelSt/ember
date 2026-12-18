import { Suspense, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** Offline, a playlist that is not on the device says "Not downloaded"
 *  (with the way to the downloads), instead of loading forever. */

const online = vi.hoisted(() => ({ value: false }));
const playlist = vi.hoisted(() => ({ data: undefined as unknown }));
// The paged view (online, big playlists): what it was asked for and holds.
const paged = vi.hoisted(() => ({ data: undefined as unknown, fullEnabled: [] as boolean[], pageEnabled: [] as boolean[] }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/playlist/p1' }));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => online.value }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1', name: 'A' } }) }));
vi.mock('@/components/library/CollectionPage', () => ({
  CollectionPage: ({ title, tracks, belowTitle, onCoverClick, coverLabel, moreActions, reorder, children }: {
    title: string;
    tracks: { id: string }[];
    belowTitle?: ReactNode;
    onCoverClick?: () => void;
    coverLabel?: string;
    moreActions?: { key: string }[];
    reorder?: unknown;
    children?: ReactNode;
  }) => (
    <div>
      <h1>{title}: {tracks.length}</h1>
      <div
        data-testid="controls"
        data-cover={onCoverClick ? coverLabel : ''}
        data-more={(moreActions ?? []).map((a) => a.key).join(',')}
        data-reorder={reorder ? 'yes' : 'no'}
      >
        {belowTitle}
      </div>
      {children}
    </div>
  ),
}));
vi.mock('@/components/library/PeopleChip', () => ({ PeopleChip: () => <button type="button">People on it</button> }));
vi.mock('@/components/library/CollaborateSheet', () => ({ CollaborateSheet: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: () => null }));
vi.mock('@/components/library/RenamePlaylistDialog', () => ({ RenamePlaylistDialog: () => null }));
vi.mock('@/components/track/menus/TrackSearchPicker', () => ({ TrackSearchPicker: () => <p>Recommended for this playlist</p> }));
vi.mock('@/components/track/menus/ReplaceTrackDialog', () => ({ ReplaceTrackDialog: () => null }));
vi.mock('@/components/track/menus/TrackMenu', () => ({ TrackMenu: () => null }));
vi.mock('@/components/track/menus/CopySongsBar', () => ({ CopySongsBar: () => null }));
vi.mock('@/components/import/ReviewSheet', () => ({ ReviewSheet: () => null }));
vi.mock('@/components/import/ImportBanner', () => ({ ImportBanner: () => null }));
vi.mock('@/components/import/ImportTrackList', () => ({ ImportTrackList: () => null }));
vi.mock('@/hooks/useImports', () => ({ useImportActions: () => ({}), useImportJob: () => ({ data: null }) }));
vi.mock('@/hooks/useImportReview', () => ({ useImportReview: () => ({}) }));
vi.mock('@/hooks/usePlaylistCollab', () => ({ useQueryPlaylistCollab: () => ({ data: null }) }));
vi.mock('@/hooks/useCollaborateSheet', () => ({ useCollaborateSheet: () => ({}) }));
vi.mock('@/hooks/useTrackActions', () => ({ useTrackActions: () => ({}) }));
vi.mock('@/hooks/useCollectionPlayback', () => ({ useCollectionPlayback: () => ({}) }));
vi.mock('@/hooks/usePlaylistPlayback', () => ({ usePlaylistPlayback: () => ({ playFrom: vi.fn() }) }));
// The playlist's own order (the default sort), so paging is allowed.
vi.mock('@/hooks/useCollectionSort', () => ({ useCollectionSort: () => [{ key: 'added', dir: 'asc' }, vi.fn()] }));
vi.mock('@/hooks/useTrackSelection', () => ({ useTrackSelection: () => ({}) }));
vi.mock('@/hooks/useOfflinePin', () => ({ useOfflinePin: () => null }));
vi.mock('@/hooks/useLibrary', () => {
  const m = () => ({ mutate: vi.fn(), mutateAsync: vi.fn() });
  return {
    QK: { playlist: (id: string) => ['playlist', id], playlistPage: (id: string, n: number, per: number) => ['playlist', id, 'page', n, per] },
    isPlaylistGone: () => false,
    useQueryPlaylist: (_id: string, enabled = true) => {
      paged.fullEnabled.push(enabled);
      return { data: playlist.data, isLoading: false, error: null, refetch: vi.fn() };
    },
    useQueryPlaylistPage: (_id: string, _n: number, enabled: boolean) => {
      paged.pageEnabled.push(enabled);
      return { data: paged.data, isLoading: false, error: null, refetch: vi.fn() };
    },
    useExecuteAddToPlaylist: m, useExecuteDeletePlaylist: m, useExecuteRemoveFromPlaylist: m,
    useExecuteReorderPlaylist: m, useExecuteRenamePlaylist: m, useExecuteReplaceInPlaylist: m,
    useExecuteUpdatePlaylistArtwork: m,
  };
});
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn(), prefetchQuery: vi.fn() }) }));

const { default: PlaylistPage } = await import('./page');

async function open(id = 'p1') {
  const params = Promise.resolve({ id });
  await act(async () => {
    render(<Suspense fallback={null}><PlaylistPage params={params} /></Suspense>);
    await params;
  });
}

beforeEach(() => {
  online.value = false;
  playlist.data = undefined;
  paged.data = undefined;
  paged.fullEnabled = [];
  paged.pageEnabled = [];
  useOfflineStore.setState({ pins: [], downloaded: [] });
});
afterEach(() => useOfflineStore.setState({ pins: [], downloaded: [] }));

describe('/playlist/[id] offline', () => {
  it('not on the device: Not downloaded, with the way to the downloads', async () => {
    await open();
    expect(screen.getByRole('heading', { name: 'Not downloaded' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Downloaded' })).toHaveAttribute('href', '/library');
  });

  it('downloaded but not read yet: Loading, not Not downloaded', async () => {
    useOfflineStore.setState({ pins: [{ id: 'p1', name: 'Road trip', total: 1, done: 1, failed: 0, downloading: false, trackIds: ['a'] }] });
    await open();
    expect(screen.queryByRole('heading', { name: 'Not downloaded' })).toBeNull();
    expect(screen.getByText('Loading…')).toBeInTheDocument();
  });

  it('with data (the device copy or a saved one): the playlist itself', async () => {
    playlist.data = { playlist: { id: 'p1', name: 'Road trip', created_at: '', artwork_url: null }, tracks: [{ id: 'a', title: 'A' }] };
    await open();
    expect(screen.getByRole('heading', { name: 'Road trip: 1' })).toBeInTheDocument();
  });

  it('offline, nothing that changes the playlist on the server is there at all', async () => {
    playlist.data = { playlist: { id: 'p1', name: 'Road trip', created_at: '', artwork_url: null, role: 'owner' }, tracks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] };
    await open();
    const controls = screen.getByTestId('controls');
    expect(controls.dataset.cover).toBe('');
    expect(controls.dataset.more).toBe('');
    expect(controls.dataset.reorder).toBe('no');
    expect(screen.queryByRole('button', { name: 'People on it' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Add songs' })).toBeNull();
    expect(screen.queryByText('Recommended for this playlist')).toBeNull();
  });

  it('online, the owner has them all', async () => {
    online.value = true;
    // Online and not downloaded, the playlist opens on its first page.
    paged.data = {
      playlist: { id: 'p1', name: 'Road trip', created_at: '', artwork_url: null, role: 'owner' },
      tracks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
      totalItems: 2, page: 1, perPage: 50,
    };
    await open();
    const controls = screen.getByTestId('controls');
    expect(controls.dataset.cover).toBe('Change playlist cover');
    expect(controls.dataset.more).toBe('collaborate,rename,delete');
    expect(controls.dataset.reorder).toBe('yes');
    expect(screen.getByRole('button', { name: 'People on it' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Add songs' })).toBeInTheDocument();
    expect(screen.getByText('Recommended for this playlist')).toBeInTheDocument();
  });

  it("offline, someone else's playlist keeps its Shared by badge but loses Leave", async () => {
    playlist.data = {
      playlist: { id: 'p1', name: 'Road trip', created_at: '', artwork_url: null, role: 'editor', owner_name: 'Bo', collaborative: true },
      tracks: [{ id: 'a', title: 'A' }],
    };
    await open();
    expect(screen.getByTestId('controls').dataset.more).toBe('');
    expect(screen.getByText(/Bo/)).toBeInTheDocument();
  });

  it('online it loads as before', async () => {
    online.value = true;
    await open();
    expect(screen.getByText('Loading…')).toBeInTheDocument();
  });

  it('online, a playlist on the device opens from its whole list, not pages', async () => {
    online.value = true;
    useOfflineStore.setState({ downloaded: ['p1'] });
    playlist.data = { playlist: { id: 'p1', name: 'Road trip', created_at: '', artwork_url: null }, tracks: [{ id: 'a', title: 'A' }] };
    await open();
    expect(paged.fullEnabled.at(-1)).toBe(true);
    expect(paged.pageEnabled.at(-1)).toBe(false);
    expect(screen.getByRole('heading', { name: 'Road trip: 1' })).toBeInTheDocument();
  });
});

describe('/playlist/[id] paging and offline', () => {
  const page = (n: number) => ({
    playlist: { id: 'p1', name: 'Big one', created_at: '', artwork_url: null },
    tracks: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `S${i}` })),
    totalItems: 500,
    page: 1,
    perPage: 50,
  });

  it('online and not downloaded: the first page, the whole list held back', async () => {
    online.value = true;
    paged.data = page(50);
    await open();
    expect(paged.pageEnabled.at(-1)).toBe(true);
    expect(paged.fullEnabled.at(-1)).toBe(false);
    expect(screen.getByRole('heading', { name: 'Big one: 50' })).toBeInTheDocument();
  });

  it('offline and downloaded: the whole list (the device copy), never a page fetch', async () => {
    useOfflineStore.setState({ pins: [{ id: 'p1', name: 'Big one', total: 2, done: 2, failed: 0, downloading: false, trackIds: ['a', 'b'] }] });
    paged.data = page(50); // a page saved from an online visit is not used
    playlist.data = { playlist: { id: 'p1', name: 'Big one', created_at: '', artwork_url: null }, tracks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] };
    await open();
    expect(paged.fullEnabled.every(Boolean)).toBe(true);
    expect(paged.pageEnabled.some(Boolean)).toBe(false);
    expect(screen.getByRole('heading', { name: 'Big one: 2' })).toBeInTheDocument();
  });

  it('offline, not downloaded, only a page saved from the last visit: that page', async () => {
    paged.data = page(50);
    await open();
    expect(paged.pageEnabled.some(Boolean)).toBe(false);
    expect(screen.queryByRole('heading', { name: 'Not downloaded' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Big one: 50' })).toBeInTheDocument();
  });
});
