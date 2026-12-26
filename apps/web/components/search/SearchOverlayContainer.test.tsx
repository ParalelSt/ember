import type { ComponentProps } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SearchOverlayContainer } from './SearchOverlayContainer';
import { useUiStore } from '@/stores/useUiStore';
import type { Track } from '@/types/track';

// next/link reads the app router context, which no test renders (see
// components/OnlineOnly.test.tsx).
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const pathname = vi.hoisted(() => ({ value: '/' }));
const desktop = vi.hoisted(() => ({ value: true }));
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  usePathname: () => pathname.value,
  useRouter: () => ({ push }),
}));
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => desktop.value }));

import { PhonePlayerBar } from '@/components/player/PhonePlayerBar';

// Dialogs render inline in tests (the Clear all question).
vi.mock('@/components/ui/dialog', () => import('@/test-utils/dialogMock'));

vi.mock('@/components/ui/slider', () => ({
  Slider: () => <input type="range" aria-label="progress" readOnly />,
}));
const playback = { toggle: vi.fn(), next: vi.fn(), open: vi.fn(), seek: vi.fn() };

const online = vi.hoisted(() => ({ value: true }));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => online.value }));

const voice = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock('@/hooks/useVoiceSearch', () => ({
  useVoiceSearch: () => ({ supported: false, listening: false, toggle: vi.fn(), cancel: voice.cancel }),
}));

vi.mock('@/components/track/menus/TrackMenu', () => ({
  renderTrackMenu: (t: Track) => <button type="button">{`More for ${t.title}`}</button>,
  TrackMenu: ({ track, onRemove, removeLabel }: { track: Track; onRemove?: () => void; removeLabel?: string }) => (
    <span>
      <button type="button">{`More for ${track.title}`}</button>
      {onRemove && <button type="button" onClick={onRemove}>{removeLabel}</button>}
    </span>
  ),
}));

// The real SearchResults behind a counting wrapper: the perf test below
// asserts the rows are NOT re-rendered per keystroke, so it has to see the
// renders React actually makes of that subtree.
const resultsRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/components/search/SearchResults', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/search/SearchResults')>();
  const Real = actual.SearchResults;
  const Counting = (props: import('@/components/search/SearchResults').SearchResultsProps) => {
    resultsRenders.count += 1;
    return <Real {...props} />;
  };
  return { ...actual, SearchResults: Counting };
});

const trackActions = vi.hoisted(() => ({
  currentId: null as string | null,
  isPlaying: false,
  likedIds: new Set<string>(),
  onPlay: vi.fn(),
  onToggle: vi.fn(),
  onLike: vi.fn(),
  artworkSrcFor: vi.fn(() => null),
}));
vi.mock('@/hooks/useTrackActions', () => ({ useTrackActions: () => trackActions }));

const recents = vi.hoisted(() => ({
  tracks: [] as Track[],
  removeMutate: vi.fn(),
  clearMutate: vi.fn(),
  addMutate: vi.fn(),
}));
vi.mock('@/hooks/useRecentSearches', () => ({
  useQueryRecentSearches: () => ({ data: recents.tracks }),
  useExecuteAddRecentSearch: () => ({ mutate: recents.addMutate }),
  useExecuteRemoveRecentSearch: () => ({ mutate: recents.removeMutate }),
  useExecuteClearRecentSearches: () => ({ mutate: recents.clearMutate }),
}));

// A fetch that never resolves by default: proves opening and typing never
// wait on the network. api.search is swapped per-test where a real response
// is needed.
// The UI reads the streamed search; here it streams whatever the one-shot
// `api.search` mock answers, as one chunk (what an older server sends).
const api = vi.hoisted(() => {
  const search = vi.fn<(q: string) => Promise<{ tracks: Track[] }>>();
  const mock = {
    search,
    /** Set to stream these chunks instead (a current server's answer). */
    chunks: null as import('@/lib/search/types').SearchChunk[] | null,
    searchStream: async function* (q: string): AsyncGenerator<import('@/lib/search/types').SearchChunk> {
      if (mock.chunks) {
        yield* mock.chunks;
        return;
      }
      yield { type: 'legacy' as const, tracks: (await search(q)).tracks };
    },
  };
  return mock;
});
vi.mock('@/lib/api', () => ({ api }));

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

/** The overlay plus one ordinary button beside it, standing in for the rest
 *  of the app: on desktop the dropdown covers nothing, so that button has to
 *  stay clickable and is where focus goes back to on Escape. */
function renderOverlay(
  withPlayer = false,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={client}>
      <button type="button" data-testid="elsewhere">Play</button>
      <SearchOverlayContainer />
      {withPlayer && (
        <PhonePlayerBar track={makeTrack({ title: 'Currently playing' })} playing duration={191}
          onToggle={playback.toggle} onNext={playback.next} onPrev={vi.fn()} onOpen={playback.open} onSeek={playback.seek} />
      )}
    </QueryClientProvider>,
  );
}

function box() {
  return screen.getByPlaceholderText('What do you want to listen to?');
}

function panel() {
  return screen.queryByTestId('search-dropdown');
}

function neverResolves() {
  return new Promise<{ tracks: Track[] }>(() => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  api.chunks = null;
  api.search.mockImplementation(neverResolves);
  recents.tracks = [];
  trackActions.currentId = null;
  trackActions.isPlaying = false;
  online.value = true;
  pathname.value = '/';
  desktop.value = true;
  resultsRenders.count = 0;
  useUiStore.setState({ searchOpen: true });
});

describe('SearchOverlayContainer', () => {
  it('opens and focuses the input even with the network completely down', async () => {
    api.search.mockImplementation(neverResolves);
    renderOverlay();

    await waitFor(() => expect(box()).toHaveFocus());
  });

  it('keeps every keystroke while a request is in flight', async () => {
    renderOverlay();
    const input = screen.getByPlaceholderText('What do you want to listen to?');

    fireEvent.change(input, { target: { value: 'd' } });
    fireEvent.change(input, { target: { value: 'da' } });
    fireEvent.change(input, { target: { value: 'daf' } });
    fireEvent.change(input, { target: { value: 'daft' } });

    expect(input).toHaveValue('daft');
  });

  it('renders results through TrackList once the query resolves', async () => {
    const track = makeTrack({ id: 'youtube:b2', sourceId: 'b2', title: 'Second Wind' });
    api.search.mockResolvedValue({ tracks: [track] });
    renderOverlay();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'second wind' },
    });

    expect((await screen.findAllByText('Second Wind'))[0]).toBeInTheDocument();
  });

  it('dismisses on Escape', () => {
    renderOverlay();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('Enter opens the full results page for the query and closes the panel', () => {
    renderOverlay();
    const input = screen.getByPlaceholderText('What do you want to listen to?');
    fireEvent.change(input, { target: { value: 'daft punk & co' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(push).toHaveBeenCalledWith('/search?q=daft%20punk%20%26%20co');
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('Enter with an empty or blank query does nothing', () => {
    renderOverlay();
    const input = screen.getByPlaceholderText('What do you want to listen to?');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(push).not.toHaveBeenCalled();
    expect(useUiStore.getState().searchOpen).toBe(true);
  });

  it('clicking the box again reopens the suggestions after Escape closed them', () => {
    renderOverlay();
    const input = screen.getByPlaceholderText('What do you want to listen to?');
    fireEvent.change(input, { target: { value: 'daft' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel()).toBeNull();

    fireEvent.click(input);
    expect(panel()).toBeInTheDocument();
  });

  it('shows the offline line, and no error, when offline', () => {
    online.value = false;
    renderOverlay();

    expect(
      screen.getByText('No connection. This will run when you are back online.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Searching too fast, one moment.')).toBeNull();
  });

  it('shows recent searches when the box is empty', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();

    expect(screen.getAllByText('Midnight Drive')[0]).toBeInTheDocument();
    expect(screen.queryByText('Trending')).toBeNull();
  });

  it('scrolls a long recent-searches title instead of cutting it off', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();
    const title = screen.getByTestId('track-row-title');
    expect(title.querySelector('[data-testid="marquee"]')).not.toBeNull();
  });

  it('shows no Trending heading or list with an empty query', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();

    expect(screen.queryByText('Trending')).toBeNull();
    expect(screen.queryByText('No tracks')).toBeNull();
  });

  it('shows a calm line instead of an empty panel when there are no recents either', () => {
    recents.tracks = [];
    renderOverlay();

    expect(screen.getByText('Search for a song, artist or album')).toBeInTheDocument();
    expect(screen.queryByText('Trending')).toBeNull();
    expect(screen.queryByText('No tracks')).toBeNull();
  });

  it('a query with no results shows the icon and title, not a bare "No tracks"', async () => {
    api.search.mockResolvedValue({ tracks: [] });
    renderOverlay();
    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), { target: { value: 'zzqx' } });
    expect(await screen.findByRole('heading', { name: 'No results' }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(/Nothing matched "zzqx"/)).toBeInTheDocument();
    expect(screen.queryByText('No tracks')).toBeNull();
  });

  it('still renders results for an actual query, with no Trending heading', async () => {
    const track = makeTrack({ id: 'youtube:c3', sourceId: 'c3', title: 'Third Wheel' });
    api.search.mockResolvedValue({ tracks: [track] });
    renderOverlay();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'third wheel' },
    });

    expect((await screen.findAllByText('Third Wheel'))[0]).toBeInTheDocument();
    expect(screen.getByText('Results for "third wheel"')).toBeInTheDocument();
    expect(screen.queryByText('Trending')).toBeNull();
  });

  // The search-row controls: both row shapes the overlay shows get the
  // trailing play/pause button and the ember title, off one player.
  it('gives the recents a trailing play button that plays that track', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();

    const button = screen.getByRole('button', { name: 'Play Midnight Drive' });
    fireEvent.click(button);
    expect(trackActions.onPlay).toHaveBeenCalledTimes(1);
    expect(trackActions.onPlay.mock.calls[0][0]).toMatchObject({ id: 'youtube:a1' });
    expect(trackActions.onToggle).not.toHaveBeenCalled();
  });

  it('gives every recents row the song menu with Remove inside it, and no X of its own', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();
    expect(screen.getByRole('button', { name: 'More for Midnight Drive' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play Midnight Drive' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove "Midnight Drive" from recent searches' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove from recent searches' }));
    expect(recents.removeMutate).toHaveBeenCalledWith('youtube:a1');
  });

  it('pauses and resumes the recents row that is the current song', () => {
    recents.tracks = [makeTrack()];
    trackActions.currentId = 'youtube:a1';
    trackActions.isPlaying = true;
    const { rerender } = renderOverlay();

    fireEvent.click(screen.getByRole('button', { name: 'Pause Midnight Drive' }));
    expect(trackActions.onToggle).toHaveBeenCalledTimes(1);
    expect(trackActions.onPlay).not.toHaveBeenCalled();
    expect(screen.getByTestId('track-row-title').className).toContain('text-ember');

    trackActions.isPlaying = false;
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SearchOverlayContainer />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'Resume Midnight Drive' })).toBeInTheDocument();
    // Paused looks the same as playing apart from the icon: the title keeps
    // the accent and nothing else marks the row.
    expect(screen.getByTestId('track-row-title').className).toContain('text-ember');
  });

  it('gives the results a trailing play button and the ember title, no glyph', async () => {
    const track = makeTrack({ id: 'youtube:b2', sourceId: 'b2', title: 'Second Wind' });
    trackActions.currentId = 'youtube:b2';
    trackActions.isPlaying = true;
    api.search.mockResolvedValue({ tracks: [track] });
    renderOverlay();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'second wind' },
    });

    expect(await screen.findByRole('button', { name: 'Pause Second Wind' })).toBeInTheDocument();
    const title = screen.getByTestId('track-row-title');
    expect(title.className).toContain('text-ember');
    expect(title.querySelector('svg')).toBeNull();
    // No leading play cell any more: the control is the trailing one.
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
  });
});

// The desktop shape: a real search box in the page with the results hanging
// under it, and nothing else on screen covered, dimmed or disabled.
describe('SearchOverlayContainer, desktop dropdown', () => {
  it('keeps the search box in the page with the panel closed', () => {
    useUiStore.setState({ searchOpen: false });
    renderOverlay();

    expect(box()).toBeInTheDocument();
    expect(panel()).toBeNull();
  });

  it('is not a modal: no backdrop, no aria-modal, no dialog chrome', () => {
    const { container } = renderOverlay();

    expect(panel()).toBeInTheDocument();
    expect(container.querySelector('[aria-modal]')).toBeNull();
    expect(container.querySelector('[data-slot="dialog-overlay"]')).toBeNull();
    expect(screen.queryByTestId('search-sheet')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    // And no X: clicking away is the close, which is only honest because
    // there is something behind it to click.
    expect(screen.queryByRole('button', { name: 'Close search' })).toBeNull();
  });

  // The Trending block used to fill this panel to its cap even with an
  // empty query; dropping it (bc7844b) let the panel shrink to a couple of
  // lines. SearchDropdown pins min-height to the same clamp as the
  // existing max-height cap so the panel comes back to that size instead
  // of collapsing around a short recents list.
  it('scrolls an inner element, so the bar stays off the rounded corners', () => {
    renderOverlay();

    expect(panel()).toHaveClass('rounded-xl', 'overflow-hidden', 'py-block');
    expect(panel()).not.toHaveClass('overflow-y-auto');
    expect(screen.getByTestId('search-dropdown-scroll')).toHaveClass('overflow-y-auto', 'min-h-0', 'scrollbar-no-arrows');
  });

  // One gutter both sides: 8px on the box, 12px on every heading and row.
  // The right side's 8px is the scrollbar (2px + 6px) where it is ours.
  it('pads the box evenly and keeps the scrollbar inside that gutter', () => {
    renderOverlay();

    expect(screen.getByTestId('search-dropdown-scroll')).toHaveClass(
      'px-cluster',
      'supports-[selector(::-webkit-scrollbar)]:mr-[2px]',
      'supports-[selector(::-webkit-scrollbar)]:pr-0',
      'supports-[selector(::-webkit-scrollbar)]:[scrollbar-gutter:stable]',
    );
  });

  it('starts the Recent searches heading on the rows\' left line', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();

    // The heading sits in a row with Clear all; the row carries the inset.
    expect(screen.getByRole('heading', { name: 'Recent searches' }).parentElement).toHaveClass('px-row');
    // Compact rows carry the same 12px themselves.
    expect(screen.getByTestId('track-row-title').closest('.group')).toHaveClass('px-3');
  });

  it('pins the panel to a minimum height, not just a maximum', () => {
    renderOverlay();

    const style = panel()!.getAttribute('style') ?? '';
    expect(style).toMatch(/min-height:\s*min\(28rem/);
    expect(style).toMatch(/max-height:\s*min\(28rem/);
  });

  // The box sits in the desktop top bar, sticky INSIDE the page scroller
  // (components/nav/DesktopTopBar), so `--ember-scroller-h` includes the
  // bar. The panel starts at the bar's bottom: without taking the bar's
  // height off, the list would run under the player bar.
  it('takes the top bar off the room the panel may fill', () => {
    renderOverlay();

    const style = panel()!.getAttribute('style') ?? '';
    for (const prop of ['min-height', 'max-height']) {
      expect(style).toMatch(
        new RegExp(`${prop}:\\s*min\\(28rem, calc\\(var\\(--ember-scroller-h, 60vh\\) - var\\(--ember-topbar-h, 0px\\) - 2rem\\)\\)`),
      );
    }
  });

  it('opens and focuses the box on the "/" shortcut, then hands focus back on Escape', async () => {
    useUiStore.setState({ searchOpen: false });
    renderOverlay();
    const elsewhere = screen.getByTestId('elsewhere');
    elsewhere.focus();

    fireEvent.keyDown(elsewhere, { key: '/' });
    expect(useUiStore.getState().searchOpen).toBe(true);
    await waitFor(() => expect(box()).toHaveFocus());

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUiStore.getState().searchOpen).toBe(false);
    expect(elsewhere).toHaveFocus();
  });

  it('opens when the box is focused', () => {
    useUiStore.setState({ searchOpen: false });
    renderOverlay();

    fireEvent.focus(box());
    expect(useUiStore.getState().searchOpen).toBe(true);
  });

  it('closes on a press outside it', () => {
    renderOverlay();

    fireEvent.pointerDown(screen.getByTestId('elsewhere'));
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('stays open on a press inside it', () => {
    renderOverlay();

    fireEvent.pointerDown(box());
    expect(useUiStore.getState().searchOpen).toBe(true);
  });

  // The point of the whole change: start a song and keep searching.
  it('does NOT close when a row is played', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();

    const play = screen.getByRole('button', { name: 'Play Midnight Drive' });
    fireEvent.pointerDown(play);
    fireEvent.click(play);

    expect(trackActions.onPlay).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().searchOpen).toBe(true);
    expect(panel()).toBeInTheDocument();
  });

  it('closes when the page navigates', () => {
    const { rerender } = renderOverlay();
    expect(useUiStore.getState().searchOpen).toBe(true);

    pathname.value = '/library';
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <button type="button" data-testid="elsewhere">Play</button>
        <SearchOverlayContainer />
      </QueryClientProvider>,
    );

    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('shows no clear X with an empty box, just the mic', () => {
    renderOverlay();

    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Search by voice' })).toBeInTheDocument();
  });

  it('shows a clear X before the mic once there is text, and keeps the mic', () => {
    renderOverlay();
    fireEvent.change(box(), { target: { value: 'daft' } });

    const clear = screen.getByRole('button', { name: 'Clear search' });
    const mic = screen.getByRole('button', { name: 'Search by voice' });
    // Inside the box, left of the mic.
    expect(screen.getByRole('search')).toContainElement(clear);
    expect(clear.compareDocumentPosition(mic) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(clear.className).toMatch(/right-10/);
    expect(mic.className).toMatch(/right-1(\s|$)/);
  });

  it('clears the box on the X, keeping focus in it and the panel open', async () => {
    renderOverlay();
    await waitFor(() => expect(box()).toHaveFocus());
    fireEvent.change(box(), { target: { value: 'daft' } });

    const clear = screen.getByRole('button', { name: 'Clear search' });
    // Pressing it must not pull focus out of the box.
    expect(fireEvent.mouseDown(clear)).toBe(false);
    fireEvent.pointerDown(clear);
    fireEvent.click(clear);

    expect(box()).toHaveValue('');
    expect(box()).toHaveFocus();
    expect(useUiStore.getState().searchOpen).toBe(true);
    expect(panel()).toBeInTheDocument();
    // Gone with the text, mic still there; typing again just works.
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Search by voice' })).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'd' } });
    expect(box()).toHaveValue('d');
    expect(panel()).toBeInTheDocument();
  });

  it('still closes on Escape with text in the box, text kept', () => {
    renderOverlay();
    fireEvent.change(box(), { target: { value: 'daft' } });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUiStore.getState().searchOpen).toBe(false);
    expect(box()).toHaveValue('daft');
  });

  it('stands down on /search, which is the search UI already', () => {
    pathname.value = '/search';
    renderOverlay();

    expect(screen.queryByPlaceholderText('What do you want to listen to?')).toBeNull();
    expect(panel()).toBeNull();
  });

  // "/" and the sidebar's Search did nothing there: they opened a panel
  // that stands down on /search, and left the flag up behind it.
  it('on /search, "/" and the sidebar Search put the caret in the page\'s own box', () => {
    pathname.value = '/search';
    useUiStore.setState({ searchOpen: false });
    const page = document.createElement('input');
    page.setAttribute('data-search-page-box', '');
    document.body.appendChild(page);
    try {
      renderOverlay();
      fireEvent.keyDown(window, { key: '/' });
      expect(page).toHaveFocus();
      expect(useUiStore.getState().searchOpen).toBe(false);

      page.blur();
      act(() => useUiStore.getState().setSearchOpen(true));
      expect(page).toHaveFocus();
      expect(useUiStore.getState().searchOpen).toBe(false);
    } finally {
      page.remove();
    }
  });
});

// The phone shape: a bounded, non-modal sheet with a back arrow left of the
// box (closes) and an X inside it that only ever clears.
describe('SearchOverlayContainer, on /radio', () => {
  beforeEach(() => {
    desktop.value = true;
    pathname.value = '/radio';
    useUiStore.setState({ searchOpen: false, radioQuery: '' });
  });

  it('turns the top box into the station search: its placeholder, no song panel, no mic', () => {
    renderOverlay();
    const stations = screen.getByPlaceholderText('Search stations');
    expect(stations).toHaveAccessibleName('Search stations');
    expect(screen.queryByPlaceholderText('What do you want to listen to?')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Search by voice' })).toBeNull();
    fireEvent.focus(stations);
    fireEvent.change(stations, { target: { value: 'antena' } });
    expect(useUiStore.getState().radioQuery).toBe('antena');
    expect(useUiStore.getState().searchOpen).toBe(false);
    expect(panel()).toBeNull();
    expect(api.search).not.toHaveBeenCalledWith('antena');
  });

  it('clears the station search on the X', () => {
    useUiStore.setState({ radioQuery: 'antena' });
    renderOverlay();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(useUiStore.getState().radioQuery).toBe('');
  });

  it('puts the caret in the station box on "/" or the sidebar Search, with no panel', () => {
    renderOverlay();
    act(() => useUiStore.getState().setSearchOpen(true));
    expect(useUiStore.getState().searchOpen).toBe(false);
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Search stations'));
    expect(panel()).toBeNull();
  });

  it('is the song search again everywhere else', () => {
    const { rerender } = renderOverlay();
    pathname.value = '/';
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <SearchOverlayContainer />
      </QueryClientProvider>,
    );
    expect(box()).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Search stations')).toBeNull();
  });

  it('leaves the phone sheet the song search, since phones keep the page\'s own box', () => {
    desktop.value = false;
    useUiStore.setState({ searchOpen: true });
    renderOverlay();
    expect(box()).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Search stations')).toBeNull();
  });
});

describe('SearchOverlayContainer, phone sheet', () => {
  beforeEach(() => {
    desktop.value = false;
  });

  it('keeps phone search non-modal so the player remains accessible', () => {
    renderOverlay();

    expect(screen.getByRole('search')).not.toHaveAttribute('aria-modal', 'true');
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toBeNull();
    const player = screen.getByTestId('elsewhere');
    player.focus();
    expect(player).toHaveFocus();
    expect(useUiStore.getState().searchOpen).toBe(true);
    expect(panel()).toBeNull();
  });

  it('keeps playback usable while empty, typing and showing results', async () => {
    api.search.mockResolvedValue({ tracks: [makeTrack({ title: 'Search result' })] });
    renderOverlay(true);
    const pause = screen.getByRole('button', { name: 'Pause' });
    expect(pause).toBeVisible();
    fireEvent.click(pause);
    fireEvent.change(box(), { target: { value: 'result' } });
    fireEvent.click(pause);
    // The phone row's title is a MarqueeText (with a hidden measuring copy).
    const title = await screen.findByTestId('track-row-title');
    expect(title).toHaveTextContent('Search result');
    expect(title).toBeVisible();
    fireEvent.click(pause);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(playback.toggle).toHaveBeenCalledTimes(3);
    expect(playback.next).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().searchOpen).toBe(true);
  });

  it('closes on the back arrow, and its box takes focus on open', async () => {
    renderOverlay();

    await waitFor(() => expect(box()).toHaveFocus());
    const back = screen.getByRole('button', { name: 'Close search' });
    // A back arrow left of the box, not an X inside it.
    expect(back.querySelector('.phosphor-caret-left')).not.toBeNull();
    expect(back.querySelector('.phosphor-x')).toBeNull();
    expect(back.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(back);
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('closing the sheet stops voice search, so the mic is not left listening behind it', () => {
    renderOverlay();
    expect(voice.cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));
    expect(voice.cancel).toHaveBeenCalled();
  });

  it('keeps the typed text when the back arrow closes it, same as before', () => {
    renderOverlay();
    fireEvent.change(box(), { target: { value: 'daft' } });

    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));
    expect(useUiStore.getState().searchOpen).toBe(false);
    expect(screen.queryByPlaceholderText('What do you want to listen to?')).toBeNull();
    act(() => useUiStore.getState().setSearchOpen(true));
    expect(box()).toHaveValue('daft');
  });

  it('still closes on the Android back gesture', () => {
    renderOverlay();

    // Back lands on the page's entry under the sheet, then says so.
    window.history.replaceState(null, '');
    fireEvent(window, new PopStateEvent('popstate'));
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('shows the mic and no X while empty, then only the clear X with text', () => {
    renderOverlay();
    const sheet = screen.getByRole('search');

    expect(screen.getByRole('button', { name: 'Search by voice' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    expect(sheet.querySelectorAll('.phosphor-x')).toHaveLength(0);

    fireEvent.change(box(), { target: { value: 'daft' } });
    expect(screen.getByRole('button', { name: 'Clear search' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Search by voice' })).toBeNull();
    // Never two X icons: the only X is the one that clears.
    expect(sheet.querySelectorAll('.phosphor-x')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Clear search' }).querySelector('.phosphor-x')).not.toBeNull();
  });

  it('clears on the X without closing, focus kept in the box', async () => {
    renderOverlay();
    await waitFor(() => expect(box()).toHaveFocus());
    fireEvent.change(box(), { target: { value: 'daft' } });

    const clear = screen.getByRole('button', { name: 'Clear search' });
    expect(fireEvent.mouseDown(clear)).toBe(false);
    fireEvent.click(clear);

    expect(box()).toHaveValue('');
    expect(box()).toHaveFocus();
    expect(useUiStore.getState().searchOpen).toBe(true);
    expect(screen.getByRole('button', { name: 'Search by voice' })).toBeInTheDocument();
  });

  it('shows recents and no Trending heading with an empty query', () => {
    recents.tracks = [makeTrack()];
    renderOverlay();

    expect(screen.getAllByText('Midnight Drive')[0]).toBeInTheDocument();
    expect(screen.queryByText('Trending')).toBeNull();
    expect(screen.queryByText('No tracks')).toBeNull();
  });

  it('shows the calm empty line with no recents', () => {
    recents.tracks = [];
    renderOverlay();

    expect(screen.getByText('Search for a song, artist or album')).toBeInTheDocument();
  });

  it('dismisses on Escape', () => {
    renderOverlay();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUiStore.getState().searchOpen).toBe(false);
  });
});

// Song pages from search (the owner's rule): on a desktop window the cover
// and the title open the song page; in the phone sheet only the cover does,
// the title keeps playing and scrolls when long.
describe('SearchOverlayContainer, song page access', () => {
  const song = () => makeTrack({ id: 'youtube:b2', sourceId: 'b2', title: 'Second Wind', artworkUrl: 'https://example.test/b2.jpg' });

  async function search() {
    api.search.mockResolvedValue({ tracks: [song()] });
    renderOverlay();
    fireEvent.change(box(), { target: { value: 'second wind' } });
    return screen.findByTestId('track-row-cover-link');
  }

  it('desktop: cover and title both link to /track/<id>', async () => {
    desktop.value = true;
    expect(await search()).toHaveAttribute('href', '/track/b2');
    expect(screen.getByTestId('track-row-title-link')).toHaveAttribute('href', '/track/b2');
  });

  it('phone: the cover and the title both link to the song page; the title does not play', async () => {
    desktop.value = false;
    expect(await search()).toHaveAttribute('href', '/track/b2');
    const title = screen.getByTestId('track-row-title-link');
    expect(title).toHaveAttribute('href', '/track/b2');
    expect(title.querySelector('[data-testid="marquee"]')).not.toBeNull();
    fireEvent.click(title);
    expect(trackActions.onPlay).not.toHaveBeenCalled();
  });
});

// Own matches come first and need no network: liked songs the app already
// holds show the moment the query settles, before the server answers.
describe('SearchOverlayContainer, own matches first', () => {
  it('a liked song that matches waits for the artist lookup, so Artists can lead the results', async () => {
    desktop.value = true;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['likes'], [makeTrack({ id: 'youtube:l1', sourceId: 'l1', title: 'Necro Fantasia', artist: 'Demetori' })]);
    api.search.mockImplementation(neverResolves);
    renderOverlay(false, client);
    fireEvent.change(box(), { target: { value: 'demetori' } });
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.queryByText('Necro Fantasia')).toBeNull();
  });
});

// The typing cost: the results (up to ~60 rows, each with a marquee, a menu
// and links) hang off memoized nodes that do not depend on the typed text,
// so a keystroke re-renders the box and the overlay around them, never the
// rows themselves.
describe('SearchOverlayContainer, typing is cheap', () => {
  it('keystrokes inside the debounce window do not re-render the results on screen', async () => {
    api.search.mockResolvedValue({ tracks: [makeTrack()] });
    renderOverlay();

    fireEvent.change(box(), { target: { value: 'd' } });
    await screen.findAllByText('Midnight Drive');
    // Let the settle that follows the first answer (pinning own matches)
    // flush before the baseline, so only keystroke renders can move it.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    const renders = resultsRenders.count;
    expect(renders).toBeGreaterThan(0);

    // Three more keystrokes: the box keeps every one, and the rows on
    // screen are handed over as the same elements React rendered before.
    fireEvent.change(box(), { target: { value: 'da' } });
    fireEvent.change(box(), { target: { value: 'daf' } });
    fireEvent.change(box(), { target: { value: 'daft' } });
    expect(box()).toHaveValue('daft');
    expect(resultsRenders.count).toBe(renders);

    // The counter does count real renders: once the debounce settles on the
    // new query, the new answer renders.
    await waitFor(() => expect(resultsRenders.count).toBeGreaterThan(renders), { timeout: 3000 });
    expect((await screen.findAllByText('Midnight Drive'))[0]).toBeInTheDocument();
  });
});

// Albums in the quick results while typing (owner's pick, 2026-12-24): the
// desktop dropdown and the phone sheet both get an Albums row of up to 4
// big covers (the title and "Artist · Year" under each), between the
// artists and the songs, each opening its album page.
describe('SearchOverlayContainer, albums', () => {
  const albums = Array.from({ length: 5 }, (_, i) => ({
    id: `MPREb_${i + 1}`,
    title: `Record ${i + 1}`,
    artist: 'The Nulls',
    artistId: 'art1',
    year: 2010 + i,
    artworkUrl: null,
  }));

  it.each([true, false])('desktop=%s: up to 4 album covers between artists and songs', async (isDesktop) => {
    desktop.value = isDesktop;
    api.chunks = [
      { type: 'uploads', tracks: [] },
      { type: 'albums', albums },
      { type: 'artists', artists: [{ id: 'art1', name: 'The Nulls', artworkUrl: null }] },
      { type: 'songs', tracks: [makeTrack()] },
      { type: 'videos', tracks: [] },
      { type: 'done' },
    ];
    renderOverlay();
    fireEvent.change(box(), { target: { value: 'nulls' } });
    const section = await screen.findByTestId('search-albums');
    expect(section).toHaveAttribute('data-layout', 'strip');
    const rows = screen.getAllByTestId('search-album-tile');
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.getAttribute('href'))).toEqual(['/album/MPREb_1', '/album/MPREb_2', '/album/MPREb_3', '/album/MPREb_4']);
    expect(rows[0]).toHaveTextContent('Record 1');
    expect(rows[0]).toHaveTextContent('The Nulls · 2010');
    expect(screen.queryByTestId('search-album-card')).toBeNull();
    expect(screen.queryByText('Show all')).toBeNull();
    const artists = screen.getByTestId('search-artists');
    // One left edge: heading, labels, artist, cover strip and song row all
    // pad the same 12px inside the box.
    expect(screen.getByRole('heading', { name: 'Results for "nulls"' })).toHaveClass('px-row');
    for (const name of ['Artists', 'Albums', 'Songs']) {
      expect(screen.getByRole('heading', { name })).toHaveClass('px-row');
    }
    expect(screen.getByTestId('search-album-strip')).toHaveClass('px-row');
    expect(artists.querySelector('a')).toHaveClass('px-row');
    expect(screen.getByTestId('track-row')).toHaveClass('px-row');
    const song = screen.getAllByText('Midnight Drive')[0];
    expect(artists.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(song) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('an album-only answer still counts as results, not "no results"', async () => {
    api.chunks = [
      { type: 'uploads', tracks: [] },
      { type: 'albums', albums: albums.slice(0, 1) },
      { type: 'artists', artists: [] },
      { type: 'songs', tracks: [] },
      { type: 'videos', tracks: [] },
      { type: 'done' },
    ];
    renderOverlay();
    fireEvent.change(box(), { target: { value: 'record' } });
    expect(await screen.findByTestId('search-album-tile')).toHaveAttribute('href', '/album/MPREb_1');
  });
});
