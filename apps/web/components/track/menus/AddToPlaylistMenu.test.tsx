import type { ComponentProps, PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Track } from '@/types/track';

// The app's menus: a Base UI dropdown on desktop. The mock wires the
// trigger through the open/onOpenChange props the real Root carries, so a
// click opens the menu and mounts its content, exactly as the real one.
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createContext, useContext } = await import('react') as typeof import('react');
  const Toggle = createContext<null | ((next: boolean) => void)>(null);
  return {
    DropdownMenu: ({
      open: _open,
      onOpenChange,
      children,
    }: PropsWithChildren<{ open?: boolean; onOpenChange?: (next: boolean) => void }>) => (
      <Toggle.Provider value={onOpenChange ?? null}>{children}</Toggle.Provider>
    ),
    DropdownMenuTrigger: ({ children, ...rest }: PropsWithChildren<Record<string, unknown>>) => {
      const toggle = useContext(Toggle);
      return (
        <button
          {...rest}
          onClick={(e) => {
            (rest.onClick as ((e: unknown) => void) | undefined)?.(e);
            toggle?.(true);
          }}
        >
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({ children }: PropsWithChildren) => <div role="menu">{children}</div>,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuGroup: ({ children }: PropsWithChildren) => <div>{children}</div>,
    DropdownMenuLabel: ({ children }: PropsWithChildren) => <div data-testid="menu-label">{children}</div>,
    DropdownMenuItem: ({
      children,
      onClick,
      className,
      disabled,
    }: PropsWithChildren<{ onClick?: () => void; className?: string; disabled?: boolean }>) => (
      <div role="menuitem" onClick={disabled ? undefined : onClick} className={className} aria-disabled={disabled || undefined}>
        {children}
      </div>
    ),
  };
});
const dialog = vi.hoisted(() => ({ onCreate: null as null | ((name: string, tracks: unknown[]) => Promise<unknown>) }));
vi.mock('@/components/track/menus/CreatePlaylistDialog', () => ({
  CreatePlaylistDialog: ({ onCreate }: { onCreate: (name: string, tracks: unknown[]) => Promise<unknown> }) => {
    dialog.onCreate = onCreate;
    return null;
  },
}));
// Desktop by default; the phone tests flip it.
const screenSize = vi.hoisted(() => ({ desktop: true }));
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => screenSize.desktop }));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ open, children }: PropsWithChildren<{ open: boolean }>) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children }: PropsWithChildren) => <div role="dialog">{children}</div>,
  SheetHeader: ({ children }: PropsWithChildren) => <div>{children}</div>,
  SheetTitle: ({ children }: PropsWithChildren) => <h2>{children}</h2>,
}));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), message: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const lib = vi.hoisted(() => ({
  addMutateAsync: vi.fn(),
  createMutateAsync: vi.fn(),
  containing: vi.fn((): { data?: string[] } => ({ data: [] })),
}));
vi.mock('@/hooks/useLibrary', () => ({
  useQueryPlaylists: () => ({
    data: [
      { id: 'p1', name: 'Mine', role: 'owner' },
      { id: 'p2', name: 'Road trip', role: 'member', collaborative: true, owner_name: 'Olga' },
    ],
  }),
  useQueryPlaylistsContaining: lib.containing,
  useExecuteAddToPlaylist: () => ({ mutateAsync: lib.addMutateAsync }),
  useExecuteCreatePlaylist: () => ({ mutateAsync: lib.createMutateAsync }),
}));

const { AddToPlaylistMenu } = await import('./AddToPlaylistMenu');

const track = { id: 'youtube:x', source: 'youtube', sourceId: 'x', title: 'Song', artist: 'A' } as Track;

beforeEach(() => {
  vi.clearAllMocks();
  screenSize.desktop = true;
  lib.containing.mockImplementation(() => ({ data: [] }));
  lib.addMutateAsync.mockResolvedValue({ ok: true });
});

describe('AddToPlaylistMenu', () => {
  it('is a plain + button without extra items', () => {
    render(<AddToPlaylistMenu track={track} triggerClassName="max-xl:hidden" />);
    const trigger = screen.getByRole('button', { name: 'Add to playlist' });
    expect(trigger).toHaveClass('max-xl:hidden');
    expect(screen.queryByTestId('menu-label')).toBeNull();
  });

  it('becomes a More button with the caller\'s items above the playlists (bughunt V1)', () => {
    render(
      <AddToPlaylistMenu
        track={track}
        triggerClassName="xl:hidden"
        more={<div role="menuitem">Share</div>}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'More' });
    expect(trigger).toHaveClass('xl:hidden');
    expect(trigger).toHaveAttribute('title', 'More');
    fireEvent.click(trigger);
    const names = screen.getAllByRole('menuitem').map((i) => i.textContent?.trim());
    expect(names[0]).toBe('Share');
    expect(names).toContain('Mine');
    expect(screen.getByTestId('menu-label')).toHaveTextContent('Add to playlist');
  });

  it('has no Move up / Move down (Edit order replaces them)', () => {
    render(<AddToPlaylistMenu track={track} onRematch={vi.fn()} />);
    expect(screen.queryByRole('menuitem', { name: /Move (up|down)/ })).toBeNull();
  });

  it('lists playlists shared with you as places to add to', () => {
    render(<AddToPlaylistMenu track={track} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add to playlist' }));
    expect(screen.getByRole('menuitem', { name: 'Road trip' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Move/ })).toBeNull();
  });

  it('asks which playlists have the song only while the menu is open', () => {
    const { rerender } = render(<AddToPlaylistMenu track={track} open={false} />);
    // Closed, the menu's content (and with it the query) is not mounted at all.
    expect(lib.containing).not.toHaveBeenCalled();
    rerender(<AddToPlaylistMenu track={track} open />);
    expect(lib.containing).toHaveBeenLastCalledWith('youtube:x', true);
  });

  it('marks a playlist that already has the song as Added, and does not add to it again', () => {
    lib.containing.mockImplementation(() => ({ data: ['p1'] }));
    render(<AddToPlaylistMenu track={track} open />);
    const mine = screen.getByRole('menuitem', { name: /Mine/ });
    expect(mine).toHaveTextContent('Added');
    expect(mine).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(mine);
    expect(lib.addMutateAsync).not.toHaveBeenCalled();
    // The other playlist is still on offer.
    const road = screen.getByRole('menuitem', { name: 'Road trip' });
    expect(road).not.toHaveAttribute('aria-disabled');
    expect(road).not.toHaveTextContent('Added');
  });

  it('adds to a playlist and says so', async () => {
    render(<AddToPlaylistMenu track={track} open />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Road trip' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Added "Song" to Road trip'));
    expect(lib.addMutateAsync).toHaveBeenCalledWith({ id: 'p2', track });
  });

  it('a 409 (already there) is a friendly note, not an error', async () => {
    lib.addMutateAsync.mockRejectedValue(Object.assign(new Error('already in this playlist'), { status: 409 }));
    render(<AddToPlaylistMenu track={track} open />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mine' }));
    await waitFor(() => expect(toast.message).toHaveBeenCalledWith('Already in Mine'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('an older server\'s raw unique-index 400 reads the same', async () => {
    lib.addMutateAsync.mockRejectedValue(
      Object.assign(new Error('Failed to create record. (playlist: Value must be unique.; track: Value must be unique.)'), { status: 400 }),
    );
    render(<AddToPlaylistMenu track={track} open />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mine' }));
    await waitFor(() => expect(toast.message).toHaveBeenCalledWith('Already in Mine'));
  });

  it('any other failure is still an error', async () => {
    lib.addMutateAsync.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    render(<AddToPlaylistMenu track={track} open />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mine' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn\'t add "Song", please try again.'));
    expect(toast.message).not.toHaveBeenCalled();
  });
});

describe('AddToPlaylistMenu on a phone (popups1: a sheet from the bottom)', () => {
  const queue = vi.fn();
  const actions = [{ key: 'queue', label: 'Add to queue', icon: () => null, onSelect: queue }];
  beforeEach(() => {
    screenSize.desktop = false;
  });

  it('opens a sheet with the song on top, its actions and Add to playlist', () => {
    render(<AddToPlaylistMenu track={track} actions={actions} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const sheet = screen.getByRole('dialog');
    expect(sheet).toHaveTextContent('Song');
    expect(sheet).toHaveTextContent('A');
    expect(screen.getByRole('button', { name: /Add to queue/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mine/ })).toBeNull();
  });

  it('an action runs and the sheet closes', () => {
    render(<AddToPlaylistMenu track={track} actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: /Add to queue/ }));
    expect(queue).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Add to playlist opens the list, with Back, Added marks and adding', async () => {
    lib.containing.mockImplementation(() => ({ data: ['p2'] }));
    render(<AddToPlaylistMenu track={track} actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByTestId('sheet-add-to-playlist'));
    expect(screen.getByRole('button', { name: /New playlist/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Road trip/ })).toBeDisabled();
    // The app's one back button (components/ui/back-button).
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('data-slot', 'back-button');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('button', { name: /Add to queue/ })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('sheet-add-to-playlist'));
    fireEvent.click(screen.getByRole('button', { name: /Mine/ }));
    await waitFor(() => expect(lib.addMutateAsync).toHaveBeenCalledWith({ id: 'p1', track }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('with no actions (the + button, the full-screen player) it opens straight on the list', () => {
    render(<AddToPlaylistMenu track={track} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add to playlist' }));
    expect(screen.getByRole('button', { name: /Mine/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  });

  it('opened from outside (hidden trigger) it shows the list too', () => {
    render(<AddToPlaylistMenu track={track} open onOpenChange={() => {}} hiddenTrigger />);
    expect(screen.getByRole('button', { name: /Mine/ })).toBeInTheDocument();
  });
});

describe('AddToPlaylistMenu New playlist', () => {
  it('a song that fails to go into the new playlist does not say the playlist was not created', async () => {
    lib.createMutateAsync.mockResolvedValue({ id: 'p9', name: 'Fresh' });
    lib.addMutateAsync.mockRejectedValue(Object.assign(new Error('offline'), { status: 0 }));
    render(<AddToPlaylistMenu track={track} open />);
    await dialog.onCreate!('Fresh', [track]);
    expect(toast.error).toHaveBeenCalledWith('Created "Fresh", but 1 track couldn\'t be added. Please try adding it again.');
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/Couldn't create/));
  });
});

describe('AddToPlaylistMenu New playlist that could not be made', () => {
  it('toasts and rejects, so the New playlist dialog stays open with what was typed', async () => {
    lib.createMutateAsync.mockRejectedValue(new Error('server down'));
    render(<AddToPlaylistMenu track={track} open />);
    await expect(dialog.onCreate!('Fresh', [track])).rejects.toThrow('server down');
    expect(toast.error).toHaveBeenCalledWith("Couldn't create the playlist, please try again.");
    expect(lib.addMutateAsync).not.toHaveBeenCalled();
  });
});
