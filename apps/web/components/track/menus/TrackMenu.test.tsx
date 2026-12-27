import type { PropsWithChildren, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Track } from '@/types/track';

const playTrack = vi.fn();
const startRadio = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

// The menu itself (dropdown or phone sheet) is AddToPlaylistMenu's; here it
// just renders the deferred actions TrackMenu hands it, in place of the
// real one. Plain wrappers stand in for the dropdown primitives, since the
// deferred actions render through them (the real menu would provide the
// Base UI context these tests do not set up).
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: PropsWithChildren) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children, ...rest }: PropsWithChildren<Record<string, unknown>>) => <button {...rest}>{children}</button>,
  DropdownMenuContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onClick,
    render,
    variant,
  }: PropsWithChildren<{ onClick?: () => void; render?: ReactNode; variant?: string }>) => {
    // The real item carries its variant as data-variant (destructive rows
    // read red), and `render` swaps the element (a link item).
    const rest = { 'data-variant': variant ?? 'default' };
    return render ? (
      <a role="menuitem" href={(render as { props: { href: string } }).props.href} onClick={onClick} {...rest}>
        {children}
      </a>
    ) : (
      <div role="menuitem" onClick={onClick} {...rest}>
        {children}
      </div>
    );
  },
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuGroup: ({ children }: PropsWithChildren) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href?: string; children?: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
// The menu itself (dropdown or phone sheet) is AddToPlaylistMenu's; here it
// just renders the deferred actions TrackMenu hands it, in place of the
// real one.
vi.mock('./AddToPlaylistMenu', () => ({
  // Outside the real menu the dropdown shape stands in (see FALLBACK_SLOT),
  // so the mock need not provide a slot context itself.
  useAddMenuSlot: () => ({ shape: 'dropdown', run: (fn: () => void) => fn }),
  AddToPlaylistMenu: ({
    rowActions,
    footer,
  }: {
    rowActions?: ReactNode;
    footer?: { label: string; icon: () => ReactNode; onSelect: () => void; destructive?: boolean };
  }) => (
    <div>
      <button type="button">More</button>
      <div role="menu">
        {rowActions}
        {footer && (
          <>
            <hr />
            {/* The real menu marks the footer's tone with data-variant. */}
            <div role="menuitem" data-variant={footer.destructive ? 'destructive' : 'default'} onClick={footer.onSelect}>
              {footer.label}
            </div>
          </>
        )}
      </div>
    </div>
  ),
}));
vi.mock('@/components/player/PlayerProvider', () => ({ usePlayer: () => ({ playTrack, startRadio }) }));
const toastPlain = vi.fn();
vi.mock('sonner', () => ({
  toast: Object.assign((m: string) => toastPlain(m), {
    success: (m: string, o?: unknown) => toastSuccess(m, o),
    error: (m: string) => toastError(m),
  }),
}));
// Where "Save song file" goes on this device (lib/saveFile); a plain
// browser by default, as in the real happy-dom page.
const saving = vi.hoisted(() => ({
  target: 'browser' as 'android' | 'desktop' | 'browser' | 'none',
  canSaveAs: false,
  save: vi.fn<(t: unknown) => Promise<{ kind: string; location?: string }>>(async () => ({ kind: 'downloading' })),
  saveAs: vi.fn<(t: unknown) => Promise<'saved' | 'cancelled'>>(async () => 'saved'),
}));
vi.mock('@/lib/saveFile', async (orig) => ({
  ...(await orig<typeof import('@/lib/saveFile')>()),
  saveSongFile: (t: unknown) => saving.save(t),
  saveSongFileAs: (t: unknown) => saving.saveAs(t),
}));
vi.mock('@/hooks/useSaveTarget', () => ({ useSaveTarget: () => saving.target, useCanSaveAs: () => saving.canSaveAs }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: auth.user }) }));
const blocking = vi.hoisted(() => ({ ids: new Set<string>(), block: vi.fn(async () => {}), unblock: vi.fn(async () => {}) }));
vi.mock('@/hooks/useBlockedTracks', () => ({
  useBlockedTracks: () => ({
    isBlocked: (t: { id: string }) => blocking.ids.has(t.id),
    block: blocking.block,
    unblock: blocking.unblock,
  }),
}));

const { TrackMenu } = await import('./TrackMenu');
const { usePlayerStore } = await import('@/stores/usePlayerStore');
const auth = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null }));

const make = (id: string): Track => ({
  id,
  source: 'youtube',
  sourceId: id,
  title: id === 'youtube:abcdefghijk' ? 'Song' : id,
  artist: 'A',
  artistId: null,
  album: null,
  albumId: null,
  durationSec: 1,
  artworkUrl: null,
  streamUrl: '',
});
const track = make('youtube:abcdefghijk');

beforeEach(() => {
  blocking.ids.clear();
  blocking.block.mockClear();
  blocking.unblock.mockClear();
  playTrack.mockReset();
  startRadio.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  toastPlain.mockReset();
  saving.target = 'browser';
  saving.canSaveAs = false;
  saving.save.mockReset().mockResolvedValue({ kind: 'downloading' });
  saving.saveAs.mockReset().mockResolvedValue('saved');
  auth.user = { id: 'u1' };
  usePlayerStore.setState({ queue: [], index: -1, baseCount: 0 });
});

describe('TrackMenu add to queue', () => {
  it('the row menu is a More menu that offers "Add to queue"', () => {
    render(<TrackMenu track={track} />);
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Add to queue/ })).toBeInTheDocument();
  });

  it('puts the song after the one playing and says so', () => {
    usePlayerStore.setState({ queue: [make('a'), make('b')], index: 0, baseCount: 2 });
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: /Add to queue/ }));
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(['a', track.id, 'b']);
    expect(usePlayerStore.getState().baseCount).toBe(3);
    expect(toastSuccess).toHaveBeenCalledWith('Added "Song" to the queue', undefined);
    expect(playTrack).not.toHaveBeenCalled();
  });

  it('with nothing loaded, the song plays instead', () => {
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: /Add to queue/ }));
    expect(playTrack).toHaveBeenCalledWith(track, [track]);
  });
});

describe('TrackMenu re-match', () => {
  it('an imported track offers "Wrong song? Re-match" in the same menu', () => {
    const onRematch = vi.fn();
    render(<TrackMenu track={track} onRematch={onRematch} />);
    expect(screen.getAllByRole('button', { name: 'More' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('menuitem', { name: /Wrong song\? Re-match/ }));
    expect(onRematch).toHaveBeenCalledTimes(1);
  });

  it('any other track has no re-match item', () => {
    render(<TrackMenu track={track} />);
    expect(screen.queryByText(/Re-match/)).toBeNull();
  });
});

describe('TrackMenu and reordering', () => {
  it('has no Move up / Move down: Edit order in the list toolbar replaces them', () => {
    render(<TrackMenu track={track} onRematch={vi.fn()} />);
    expect(screen.queryByRole('menuitem', { name: /Move (up|down)/ })).toBeNull();
  });
});

describe('TrackMenu on a song that is gone', () => {
  const gone: Track = { ...track, unavailableAt: '2026-10-01T10:00:00Z', unavailableReason: 'removed' };

  it('keeps Share in More without offering queue for an unavailable song', () => {
    render(<TrackMenu track={gone} />);
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Add to queue/ })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeInTheDocument();
  });

  it('a song that plays keeps Share everywhere', () => {
    render(<TrackMenu track={track} />);
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeInTheDocument();
  });
});

it('shares the song URL through the same clipboard action as ShareButton', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(<TrackMenu track={track} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Share' }));
  expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/track/${track.sourceId}`);
  vi.unstubAllGlobals();
});

it('does not offer sharing for sources without a stable share URL', () => {
  render(<TrackMenu track={{ ...track, source: 'jamendo' }} />);
  expect(screen.queryByRole('menuitem', { name: 'Share' })).toBeNull();
});

describe('TrackMenu block (owner request 2026-10-22)', () => {
  it('Block song blocks it and offers Undo', async () => {
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Block song' }));
    expect(blocking.block).toHaveBeenCalledWith(track);
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    const [message, options] = toastSuccess.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
    expect(message).toMatch(/won't come up in radio, mixes or suggestions/);
    options.action.onClick();
    expect(blocking.unblock).toHaveBeenCalledWith(track);
  });

  it('a blocked song offers Unblock song instead', () => {
    blocking.ids.add(track.id);
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unblock song' }));
    expect(blocking.unblock).toHaveBeenCalledWith(track);
    expect(blocking.block).not.toHaveBeenCalled();
  });

  it('a block or unblock that failed says so instead of failing silently', async () => {
    blocking.block.mockRejectedValueOnce(new Error('offline'));
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Block song' }));
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith(`Couldn't block "Song", please try again.`));
    expect(toastSuccess).not.toHaveBeenCalled();

    blocking.ids.add(track.id);
    blocking.unblock.mockRejectedValueOnce(new Error('offline'));
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unblock song' }));
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith(`Couldn't unblock "Song", please try again.`));
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe('TrackMenu Remove (recent searches, /dizajn R1-R4)', () => {
  const names = () => screen.getAllByRole('menuitem').map((m) => m.textContent?.trim() ?? '');
  const removeItem = () => screen.getByRole('menuitem', { name: 'Remove from recent searches' });

  for (const [style, place, red] of [
    ['R1', 'last', false],
    ['R2', 'last', true],
    ['R3', 'first', false],
    ['R4', 'footer', true],
  ] as const) {
    it(`${style}: Remove is ${place}${red ? ', in red' : ''}, and runs onRemove`, () => {
      const onRemove = vi.fn();
      render(<TrackMenu track={track} onRemove={onRemove} removeLabel="Remove from recent searches" removeStyle={style} />);
      const n = names();
      if (place === 'first') expect(n[0]).toBe('Remove from recent searches');
      if (place === 'last') expect(n[n.length - 1]).toBe('Remove from recent searches');
      // R4 sits apart at the very end, after a divider; the others sit in
      // the actions list itself (R3 as its first entry).
      if (place === 'first') expect(removeItem().previousElementSibling).toBeNull();
      else expect(removeItem().previousElementSibling?.tagName).toBe(place === 'footer' ? 'HR' : 'DIV');
      expect(removeItem()).toHaveAttribute('data-variant', red ? 'destructive' : 'default');
      fireEvent.click(removeItem());
      expect(onRemove).toHaveBeenCalledTimes(1);
    });
  }

  it('offers no Remove when the row has nothing to remove', () => {
    render(<TrackMenu track={track} />);
    expect(screen.queryByRole('menuitem', { name: /Remove/ })).toBeNull();
  });
});

it("owner's pick: without a style, Remove is the last item, plain, with an X (R1)", () => {
  render(<TrackMenu track={track} onRemove={vi.fn()} removeLabel="Remove from recent searches" />);
  const items = screen.getAllByRole('menuitem');
  expect(items[items.length - 1].textContent?.trim()).toBe('Remove from recent searches');
  expect(items[items.length - 1]).toHaveAttribute('data-variant', 'default');
});

describe('TrackMenu: Go to song / Go to artist', () => {
  it('a YouTube song offers Go to song, linking its page', () => {
    render(<TrackMenu track={{ ...track, sourceId: 'abcdefghijk' }} />);
    expect(screen.getByRole('menuitem', { name: /Go to song/ })).toHaveAttribute('href', '/track/abcdefghijk');
  });

  it('Go to artist only when the artist id is known', () => {
    render(<TrackMenu track={{ ...track, artistId: 'UCband' }} />);
    expect(screen.getByRole('menuitem', { name: /Go to artist/ })).toHaveAttribute('href', '/artist/UCband');
  });

  it('no artist id, no Go to artist', () => {
    render(<TrackMenu track={track} />);
    expect(screen.queryByRole('menuitem', { name: /Go to artist/ })).toBeNull();
  });

  it('an upload has no song page, so no Go to song', () => {
    render(<TrackMenu track={{ ...track, id: 'upload:u1', source: 'upload', sourceId: 'u1' }} />);
    expect(screen.queryByRole('menuitem', { name: /Go to song/ })).toBeNull();
  });
});

describe('TrackMenu start radio', () => {
  it('offers "Start radio" and starts it from this song', () => {
    render(<TrackMenu track={track} />);
    fireEvent.click(screen.getByRole('menuitem', { name: /Start radio/ }));
    expect(startRadio).toHaveBeenCalledWith(track);
  });
  it('is not offered for a song known to be unavailable', () => {
    render(<TrackMenu track={{ ...track, unavailableAt: '2026-01-01' } as Track} />);
    expect(screen.queryByRole('menuitem', { name: /Start radio/ })).toBeNull();
  });
});

describe('TrackMenu: Save song file (lib/saveFile)', () => {
  const item = () => screen.queryByRole('menuitem', { name: /Save song file|Download file/ });

  it('in the Android or desktop app: "Save song file", saved where the app keeps them', async () => {
    for (const target of ['android', 'desktop'] as const) {
      saving.target = target;
      saving.save.mockResolvedValueOnce(target === 'android' ? { kind: 'saving' } : { kind: 'saved', location: '/Users/me/Music/Ember' });
      const { unmount } = render(<TrackMenu track={track} />);
      expect(item()).toHaveTextContent('Save song file');
      fireEvent.click(item()!);
      expect(saving.save).toHaveBeenLastCalledWith(track);
      unmount();
    }
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(2));
    expect(toastSuccess.mock.calls[0][0]).toBe('Saving "Song" to Music/Ember');
    expect(toastSuccess.mock.calls[1][0]).toBe('Saved "Song" to /Users/me/Music/Ember');
  });

  it('in a browser: "Download file", honestly a plain download', async () => {
    render(<TrackMenu track={track} />);
    expect(item()).toHaveTextContent('Download file');
    fireEvent.click(item()!);
    // The host may take a while to build the file: said at once.
    expect(toastPlain).toHaveBeenCalledWith('Preparing "Song" for download');
    await vi.waitFor(() => expect(toastPlain).toHaveBeenCalledWith('Downloading "Song" as a file'));
  });

  it('an app with a Save window: "Download file" directly before "Save song file"', async () => {
    saving.target = 'android';
    saving.canSaveAs = true;
    render(<TrackMenu track={track} />);
    const names = screen.getAllByRole('menuitem').map((el) => el.textContent?.trim());
    const at = names.indexOf('Download file');
    expect(at).toBeGreaterThan(-1);
    expect(names.slice(at, at + 2)).toEqual(['Download file', 'Save song file']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download file' }));
    expect(toastPlain).toHaveBeenCalledWith('Preparing "Song" for download');
    await vi.waitFor(() => expect(toastSuccess.mock.calls[0]?.[0]).toBe('Saved "Song"'));
    expect(saving.saveAs).toHaveBeenCalledExactlyOnceWith(track);
    expect(saving.save).not.toHaveBeenCalled();
  });

  it('a song already saved says where it is', async () => {
    saving.target = 'android';
    saving.save.mockResolvedValueOnce({ kind: 'already', location: 'Music/Ember' });
    render(<TrackMenu track={track} />);
    fireEvent.click(item()!);
    await vi.waitFor(() => expect(toastPlain).toHaveBeenCalledWith('"Song" is already saved in Music/Ember'));
  });

  it('a save that failed says why', async () => {
    saving.target = 'desktop';
    saving.save.mockRejectedValueOnce(new Error('Not enough space to save the song.'));
    render(<TrackMenu track={track} />);
    fireEvent.click(item()!);
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('Not enough space to save the song.'));
  });

  it('not offered where nothing can be saved, signed out, or for songs without a file', () => {
    saving.target = 'none';
    const a = render(<TrackMenu track={track} />);
    expect(item()).toBeNull();
    a.unmount();

    saving.target = 'browser';
    auth.user = null;
    const b = render(<TrackMenu track={track} />);
    expect(item()).toBeNull();
    b.unmount();

    auth.user = { id: 'u1' };
    for (const t of [
      { ...track, source: 'station' as const },
      { ...track, source: 'jamendo' as const },
      { ...track, unavailableAt: '2026-01-01' },
    ]) {
      const r = render(<TrackMenu track={t} />);
      expect(item()).toBeNull();
      r.unmount();
    }
  });

  it('an upload can be saved too', () => {
    render(<TrackMenu track={{ ...track, id: 'upload:u1', source: 'upload', sourceId: 'u1' }} />);
    expect(item()).toHaveTextContent('Download file');
  });
});
