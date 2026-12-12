import { Suspense, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** Offline, a playlist that is not on the device says "Not downloaded"
 *  (with the way to the downloads), instead of loading forever. */

const online = vi.hoisted(() => ({ value: false }));
const playlist = vi.hoisted(() => ({ data: undefined as unknown }));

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
vi.mock('@/hooks/useCollectionSort', () => ({ useCollectionSort: () => ['position', vi.fn()] }));
vi.mock('@/hooks/useTrackSelection', () => ({ useTrackSelection: () => ({}) }));
vi.mock('@/hooks/useOfflinePin', () => ({ useOfflinePin: () => null }));
vi.mock('@/hooks/useLibrary', () => {
  const m = () => ({ mutate: vi.fn(), mutateAsync: vi.fn() });
  return {
    QK: { playlist: (id: string) => ['playlist', id] },
    isPlaylistGone: () => false,
    useQueryPlaylist: () => ({ data: playlist.data, isLoading: false, error: null, refetch: vi.fn() }),
    useExecuteAddToPlaylist: m, useExecuteDeletePlaylist: m, useExecuteRemoveFromPlaylist: m,
    useExecuteReorderPlaylist: m, useExecuteRenamePlaylist: m, useExecuteReplaceInPlaylist: m,
    useExecuteUpdatePlaylistArtwork: m,
  };
});
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));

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
    playlist.data = { playlist: { id: 'p1', name: 'Road trip', created_at: '', artwork_url: null, role: 'owner' }, tracks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] };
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
});
