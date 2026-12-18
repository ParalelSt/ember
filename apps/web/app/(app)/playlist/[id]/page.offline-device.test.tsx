import { Suspense, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** With paging (big playlists open on one page online): a downloaded
 *  playlist opened offline still shows its songs from the device, through
 *  the real useQueryPlaylist and its offline fallback, and never asks the
 *  server for a page. */

const online = vi.hoisted(() => ({ value: false }));
const calls = vi.hoisted(() => ({ getPlaylist: 0, getPlaylistPage: 0, deviceReads: [] as string[] }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/playlist/p1' }));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => online.value }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1', name: 'A' } }) }));
vi.mock('@/components/library/CollectionPage', () => ({
  CollectionPage: ({ title, tracks, remote }: { title: string; tracks: { id: string; title: string }[]; remote?: unknown }) => (
    <div>
      <h1>{title}</h1>
      <p data-testid="paged">{remote ? 'paged' : 'whole'}</p>
      <ul>{tracks.map((t) => <li key={t.id}>{t.title}</li>)}</ul>
    </div>
  ),
}));
vi.mock('@/components/library/PeopleChip', () => ({ PeopleChip: () => null }));
vi.mock('@/components/library/CollaborateSheet', () => ({ CollaborateSheet: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: () => null }));
vi.mock('@/components/library/RenamePlaylistDialog', () => ({ RenamePlaylistDialog: () => null }));
vi.mock('@/components/track/menus/TrackSearchPicker', () => ({ TrackSearchPicker: () => null }));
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
// The playlist's own order, the one that pages online.
vi.mock('@/hooks/useCollectionSort', () => ({ useCollectionSort: () => [{ key: 'added', dir: 'asc' }, vi.fn()] }));
vi.mock('@/hooks/useTrackSelection', () => ({ useTrackSelection: () => ({}) }));
vi.mock('@/hooks/useOfflinePin', () => ({ useOfflinePin: () => null }));
vi.mock('@/lib/offline/source', () => ({
  offlineSource: () => ({
    collections: async () => [],
    tracks: async (pinId: string) => {
      calls.deviceReads.push(pinId);
      return pinId === 'p1'
        ? [
            { id: 'a', title: 'Device song A', artist: 'X' },
            { id: 'b', title: 'Device song B', artist: 'Y' },
          ]
        : [];
    },
    isLocal: () => true,
  }),
}));
vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...mod,
    api: {
      ...mod.api,
      getPlaylist: async () => {
        calls.getPlaylist++;
        throw new Error('offline');
      },
      getPlaylistPage: async () => {
        calls.getPlaylistPage++;
        throw new Error('offline');
      },
    },
  };
});

const { default: PlaylistPage } = await import('./page');

async function open(id = 'p1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const params = Promise.resolve({ id });
  await act(async () => {
    render(
      <QueryClientProvider client={client}>
        <Suspense fallback={null}><PlaylistPage params={params} /></Suspense>
      </QueryClientProvider>,
    );
    await params;
  });
}

beforeEach(() => {
  online.value = false;
  onlineManager.setOnline(false);
  calls.getPlaylist = 0;
  calls.getPlaylistPage = 0;
  calls.deviceReads = [];
  useOfflineStore.setState({ pins: [], downloaded: [] });
});
afterEach(() => {
  onlineManager.setOnline(true);
  useOfflineStore.setState({ pins: [], downloaded: [] });
});

describe('/playlist/[id] offline, downloaded, with paging', () => {
  it('Android pin: the device songs, as a whole list, no server page asked for', async () => {
    useOfflineStore.setState({ pins: [{ id: 'p1', name: 'Road trip', total: 2, done: 2, failed: 0, downloading: false, trackIds: ['a', 'b'] }] });
    await open();
    expect(await screen.findByText('Device song A')).toBeInTheDocument();
    expect(screen.getByText('Device song B')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Road trip' })).toBeInTheDocument();
    expect(screen.getByTestId('paged')).toHaveTextContent('whole');
    expect(calls.deviceReads).toContain('p1');
    expect(calls.getPlaylistPage).toBe(0);
    expect(calls.getPlaylist).toBe(0);
  });

  it('browser download: the device songs too', async () => {
    useOfflineStore.setState({ downloaded: ['p1'] });
    await open();
    expect(await screen.findByText('Device song A')).toBeInTheDocument();
    expect(screen.getByTestId('paged')).toHaveTextContent('whole');
    expect(calls.getPlaylistPage).toBe(0);
  });

  it('not downloaded: Not downloaded, and the device is not read', async () => {
    await open();
    expect(screen.getByRole('heading', { name: 'Not downloaded' })).toBeInTheDocument();
    expect(calls.deviceReads).toEqual([]);
    expect(calls.getPlaylistPage).toBe(0);
  });
});
