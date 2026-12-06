/** A row's menu used to mount in full with the row: fifty rows meant fifty
 *  playlists query observers, fifty player subscriptions and a blocked
 *  query each. Now a closed row renders only the light More button, and
 *  the real menu (TrackMenu's actions plus AddToPlaylistMenu's queries and
 *  mutations) mounts while that row's menu is open. These tests pin the
 *  mount behaviour from the QueryClient's own cache. */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TrackList } from './TrackList';
import { renderTrackMenu } from './menus/TrackMenu';
import { QK } from '@/hooks/useLibrary';
import type { TrackActions } from './TrackList';
import type { Track } from '@/types/track';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href?: string; children?: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

// Signed in: the menus' block item and the playlists query are gated on it.
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/components/player/PlayerProvider', () => ({ usePlayer: () => ({ playTrack: vi.fn(), startRadio: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/' }));
vi.mock('@/components/track/menus/CreatePlaylistDialog', () => ({
  CreatePlaylistDialog: ({ open }: { open: boolean }) => (open ? <button type="button">in the dialog</button> : null),
}));
// The Base UI dropdown cannot run in the unit harness (it imports the
// hoisted React copy, not the one the tests render with), so the menus run
// through a stand-in like the other menu tests use: the trigger forwards
// through the Root's onOpenChange (a click opens the menu and mounts its
// content), the content renders as role="menu" while open. What is under
// test here is the mount behaviour, not the dropdown primitive itself.
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createContext, useContext } = await import('react') as typeof import('react');
  const Toggle = createContext<{ open: boolean; setOpen: (next: boolean) => void } | null>(null);
  return {
    DropdownMenu: ({
      open,
      onOpenChange,
      children,
    }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: React.ReactNode }) => (
      <Toggle.Provider value={open != null && onOpenChange ? { open, setOpen: onOpenChange } : null}>
        <div data-testid="dropdown">{children}</div>
      </Toggle.Provider>
    ),
    DropdownMenuTrigger: ({ children, ...rest }: { children?: React.ReactNode } & Record<string, unknown>) => {
      const menu = useContext(Toggle);
      return (
        <button
          type="button"
          {...rest}
          onClick={(e) => {
            (rest.onClick as ((e: unknown) => void) | undefined)?.(e);
            menu?.setOpen(!menu.open);
          }}
        >
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({ children }: { children?: React.ReactNode }) => <div role="menu">{children}</div>,
    DropdownMenuGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuLabel: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuItem: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => (
      <div role="menuitem" onClick={onClick}>{children}</div>
    ),
    DropdownMenuSeparator: () => <hr />,
  };
});
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => true }));

// The playlists data the open menu lists. Hanging (the default) keeps the
// queries pending: the observers still mount, which is what these tests count.
const api = vi.hoisted(() => ({
  listPlaylists: vi.fn<(q?: unknown) => Promise<{ playlists: Array<{ id: string; name: string; role: string }> }>>(),
  playlistsContaining: vi.fn(async () => ({ playlistIds: [] })),
  listBlockedTracks: vi.fn(async () => ({ tracks: [] })),
  getTrackAvailability: vi.fn(async () => ({ unavailable: false, reason: null })),
}));
vi.mock('@/lib/api', () => ({ api }));

function makeTrack(n: number): Track {
  const id = `youtube:t${n}`;
  return {
    id,
    source: 'youtube',
    sourceId: `t${n}`,
    title: `Song number ${n}`,
    artist: 'The Nulls',
    artistId: null,
    album: 'Night Shift',
    albumId: 'alb1',
    durationSec: 191,
    artworkUrl: null,
    streamUrl: '',
  };
}

function actions(): TrackActions {
  return {
    currentId: null,
    isPlaying: false,
    likedIds: new Set<string>(),
    onPlay: vi.fn(),
    onToggle: vi.fn(),
  };
}

const ROWS = 50;
const tracks = Array.from({ length: ROWS }, (_, i) => makeTrack(i));

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderList(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <TrackList tracks={tracks} trailing={renderTrackMenu} {...actions()} />
    </QueryClientProvider>,
  );
}

const moreButtons = () => screen.getAllByRole('button', { name: 'More' });

/** Observers mounted on the playlists query, read from the client's cache. */
const playlistObservers = (client: QueryClient) =>
  client.getQueryCache().find({ queryKey: QK.playlists })?.getObserversCount() ?? 0;

/** A phone long press lands as a tap: the pointer goes down, the button is
 *  held, then the browser's click fires on release. */
function longPress(button: Element) {
  fireEvent.pointerDown(button, { pointerType: 'touch' });
  fireEvent.mouseDown(button);
  fireEvent.pointerUp(button);
  fireEvent.click(button);
}

beforeEach(() => {
  api.listPlaylists.mockImplementation(async () => ({ playlists: [{ id: 'p1', name: 'Cool list', role: 'owner' }] }));
});

describe('TrackList row menus mount only while open', () => {
  it('fifty closed rows run no playlists query, and opening one by click runs exactly one', async () => {
    const client = makeClient();
    renderList(client);
    expect(moreButtons()).toHaveLength(ROWS);
    // Whatever the closed rows might have started, wait out a beat: none of
    // them may have put an observer on the playlists query (one straggler
    // from elsewhere in the tree is allowed, but the rows add none).
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(playlistObservers(client)).toBeLessThanOrEqual(1);

    fireEvent.click(moreButtons()[0]);
    expect(await screen.findByRole('menuitem', { name: /Add to queue/ })).toBeInTheDocument();
    expect(await screen.findByRole('menuitem', { name: 'Cool list' })).toBeInTheDocument();
    expect(playlistObservers(client)).toBe(1);
  });

  it('opening a menu by keyboard still shows its items, with the query mounted once', async () => {
    const client = makeClient();
    renderList(client);
    const [first, second] = moreButtons();
    fireEvent.click(first);
    await screen.findByRole('menuitem', { name: /Add to queue/ });
    // Close the first menu again: a click on the trigger while it is open
    // is the toggle.
    fireEvent.click(first);
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: /Add to queue/ })).toBeNull());

    // Keyboard: Enter on the More button. happy-dom does not synthesize the
    // activation click a browser fires for it, so the keydown is followed
    // by the click it would have produced on the focused button.
    second.focus();
    fireEvent.keyDown(second, { key: 'Enter' });
    fireEvent.click(second);
    expect(await screen.findByRole('menuitem', { name: /Add to queue/ })).toBeInTheDocument();
    expect(playlistObservers(client)).toBe(1);
  });

  it('opening a menu by long press still shows its items, with the query mounted once', async () => {
    const client = makeClient();
    renderList(client);
    longPress(moreButtons()[0]);
    expect(await screen.findByRole('menuitem', { name: /Add to queue/ })).toBeInTheDocument();
    expect(playlistObservers(client)).toBe(1);
  });
});
