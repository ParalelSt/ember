import type { ComponentProps } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SearchPage from './page';
import { markPopForTest, resetScrollMemory } from '@/hooks/useScrollMemory';
import { requestScrollRestore } from '@/lib/scrollRequest';
import { getTrailOrigin, notePathname, resetInAppHistory } from '@/lib/inAppHistory';
import type { Track } from '@/types/track';

// Dialogs render inline in tests (the Clear all question).
vi.mock('@/components/ui/dialog', () => import('@/test-utils/dialogMock'));

// next/link reads the app router context, which no test renders (see
// components/OnlineOnly.test.tsx).
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const searchParams = vi.hoisted(() => ({ value: new URLSearchParams() }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams.value,
  useRouter: () => router,
}));

vi.mock('@/lib/useOnline', () => ({ useOnline: () => true }));

const desktop = vi.hoisted(() => ({ value: false }));
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => desktop.value }));

vi.mock('@/hooks/useVoiceSearch', () => ({
  useVoiceSearch: () => ({ supported: false, listening: false, toggle: vi.fn() }),
}));

// The menu (add-to-playlist + share) fetches on its own and is covered by
// its own tests; a page test only needs to know the slot is wired.
vi.mock('@/components/track/menus/TrackMenu', () => ({
  renderTrackMenu: () => null,
  TrackMenu: ({ track, onRemove, removeLabel }: { track: Track; onRemove?: () => void; removeLabel?: string }) => (
    <span>
      <button type="button">{`More for ${track.title}`}</button>
      {onRemove && <button type="button" onClick={onRemove}>{removeLabel}</button>}
    </span>
  ),
}));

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

// The UI reads the streamed search; here it streams whatever the one-shot
// `api.search` mock answers, as one chunk (what an older server sends).
const api = vi.hoisted(() => {
  const search = vi.fn();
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

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SearchPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.chunks = null;
  desktop.value = false;
  recents.tracks = [];
  searchParams.value = new URLSearchParams();
  resetScrollMemory();
  api.search.mockResolvedValue({ tracks: [] });
});

describe('SearchPage', () => {
  it('prefills from ?q=, landed on from the overlay Enter key', async () => {
    searchParams.value = new URLSearchParams({ q: 'daft punk' });
    const track = makeTrack({ id: 'youtube:dp', sourceId: 'dp', title: 'One More Time' });
    api.search.mockResolvedValue({ tracks: [track] });
    renderPage();

    expect(screen.getByPlaceholderText('What do you want to listen to?')).toHaveValue('daft punk');
    expect((await screen.findAllByText('One More Time'))[0]).toBeInTheDocument();
  });

  it('follows a new ?q= while already on the page (phone sheet Enter)', async () => {
    searchParams.value = new URLSearchParams({ q: 'daft punk' });
    const { rerender } = renderPage();
    const box = screen.getByPlaceholderText('What do you want to listen to?');
    expect(box).toHaveValue('daft punk');
    searchParams.value = new URLSearchParams({ q: 'air' });
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <SearchPage />
      </QueryClientProvider>,
    );
    expect(screen.getByPlaceholderText('What do you want to listen to?')).toHaveValue('air');
  });

  it('[bughunt W07] shows real tracks under Trending instead of an empty state', async () => {
    const track = makeTrack({ id: 'youtube:trend', sourceId: 'trend', title: 'Chart Topper' });
    api.search.mockResolvedValue({ tracks: [track] });
    renderPage();

    expect(screen.getByText('Trending')).toBeInTheDocument();
    expect((await screen.findAllByText('Chart Topper'))[0]).toBeInTheDocument();
  });

  it('shows the recent searches as compact TrackRows and removes one on request', async () => {
    const track = makeTrack();
    recents.tracks = [track];
    renderPage();

    expect(screen.getAllByText('Midnight Drive')[0]).toBeInTheDocument();
    // No X of its own any more: Remove lives in the song's ... menu.
    expect(screen.queryByRole('button', { name: 'Remove "Midnight Drive" from recent searches' })).toBeNull();
    expect(screen.getByRole('button', { name: 'More for Midnight Drive' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove from recent searches' }));
    expect(recents.removeMutate).toHaveBeenCalledWith(track.id);
  });

  it('shows Clear all next to the recent searches heading and clears once confirmed', async () => {
    recents.tracks = [makeTrack()];
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(recents.clearMutate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(recents.clearMutate).toHaveBeenCalledTimes(1));
  });

  it('hides Clear all when there are no recent searches', () => {
    recents.tracks = [];
    renderPage();
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
  });

  it('scrolls a long recent-searches title instead of cutting it off', () => {
    recents.tracks = [makeTrack()];
    renderPage();
    const title = screen.getByTestId('track-row-title');
    expect(title.querySelector('[data-testid="marquee"]')).not.toBeNull();
  });

  // O9: the recents row only played on a click of the whole row, a
  // mouse-only handler on a div that Tab never reaches.
  it('gives the recent-searches row a keyboard-reachable play button', () => {
    const track = makeTrack();
    recents.tracks = [track];
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: `Play ${track.title}` }));
    expect(trackActions.onPlay).toHaveBeenCalledWith(track);
  });

  // The page's recents drifted from the overlay's: the song playing right
  // now still offered Play there, and pressing it started it over.
  it('the recent row of the song playing now pauses it instead of starting it over', () => {
    const track = makeTrack();
    recents.tracks = [track];
    trackActions.currentId = track.id;
    trackActions.isPlaying = true;
    try {
      renderPage();
      fireEvent.click(screen.getByRole('button', { name: `Pause ${track.title}` }));
      expect(trackActions.onToggle).toHaveBeenCalledTimes(1);
      expect(trackActions.onPlay).not.toHaveBeenCalled();
    } finally {
      trackActions.currentId = null;
      trackActions.isPlaying = false;
    }
  });

  it('shows the rate-limit message instead of results when the search hook reports a 429', async () => {
    api.search.mockRejectedValue({ status: 429 });
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'daft punk' },
    });

    expect(await screen.findByText('Searching too fast, one moment.')).toBeInTheDocument();
  });

  it('says the search failed when YouTube cannot be reached, instead of an empty list', async () => {
    api.search.mockImplementation((q: string) =>
      q ? Promise.reject(Object.assign(new Error('down'), { status: 502 })) : Promise.resolve({ tracks: [] }));
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'daft punk' },
    });

    expect(await screen.findByText("Search isn't working right now. Try again in a moment.")).toBeInTheDocument();
  });

  it('renders search results through TrackList once the query resolves', async () => {
    const track = makeTrack({ id: 'youtube:b2', sourceId: 'b2', title: 'Second Wind' });
    // Distinct from the empty-query (trending) fetch, so the assertion below
    // can only be satisfied once the real "second wind" search resolves.
    api.search.mockImplementation((q: string) => Promise.resolve({ tracks: q === 'second wind' ? [track] : [] }));
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'second wind' },
    });

    expect((await screen.findAllByText('Second Wind'))[0]).toBeInTheDocument();
  });

  it('playing a result also saves it to recent searches', async () => {
    const track = makeTrack({ id: 'youtube:b2', sourceId: 'b2', title: 'Second Wind' });
    api.search.mockImplementation((q: string) => Promise.resolve({ tracks: q === 'second wind' ? [track] : [] }));
    renderPage();

    fireEvent.change(screen.getByPlaceholderText('What do you want to listen to?'), {
      target: { value: 'second wind' },
    });

    // The row's play button: on a desktop window the title opens the
    // song's page instead (the owner's song-page access rule).
    await screen.findAllByText('Second Wind');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));

    await waitFor(() => expect(recents.addMutate).toHaveBeenCalledWith(track));
    expect(trackActions.onPlay).toHaveBeenCalledWith(track, [track], { type: 'search', query: 'second wind' });
  });
});

describe('Search page, no results', () => {
  it('shows an icon, a title and the query, with no button and no bare "No tracks"', async () => {
    api.search.mockResolvedValue({ tracks: [] });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SearchPage />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'zzqx' } });
    expect(await screen.findByRole('heading', { name: 'No results' }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(/Nothing matched "zzqx"/)).toBeInTheDocument();
    expect(screen.getByTestId('empty-icon')).toBeInTheDocument();
    expect(screen.queryByText('No tracks')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('SearchPage keeps the query in the URL', () => {
  it('replaces (never pushes) as the debounced query changes, and drops q when cleared', async () => {
    renderPage();
    const box = screen.getByPlaceholderText('What do you want to listen to?');
    fireEvent.change(box, { target: { value: 'air' } });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/search?q=air', { scroll: false }));
    fireEvent.change(box, { target: { value: '' } });
    await waitFor(() => expect(router.replace).toHaveBeenLastCalledWith('/search', { scroll: false }));
    expect(router.push).not.toHaveBeenCalled();
  });

  it('does not rewrite the URL it was opened with, nor fight the typed text', async () => {
    searchParams.value = new URLSearchParams({ q: 'daft punk' });
    renderPage();
    await new Promise((r) => setTimeout(r, 350));
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('shows the results for ?q= on return', async () => {
    searchParams.value = new URLSearchParams({ q: 'air' });
    api.search.mockResolvedValue({ tracks: [makeTrack({ id: 'youtube:x', sourceId: 'x', title: 'Sexy Boy' })] });
    renderPage();
    expect((await screen.findAllByText('Sexy Boy'))[0]).toBeInTheDocument();
  });
});

describe('SearchPage scroll memory', () => {
  function withScroller() {
    const scroller = document.createElement('div');
    scroller.setAttribute('data-app-scroller', '');
    let top = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => top,
      set: (v: number) => { top = v; },
    });
    document.body.appendChild(scroller);
    return { scroller, setTop: (v: number) => { top = v; scroller.dispatchEvent(new Event('scroll')); } };
  }

  it('restores the position on Back to the same search, not on a fresh visit', async () => {
    searchParams.value = new URLSearchParams({ q: 'air' });
    const { scroller, setTop } = withScroller();
    const first = renderPage();
    setTop(640);
    first.unmount();
    scroller.scrollTop = 0; // the shell's reset on navigation

    markPopForTest();
    const back = renderPage();
    await waitFor(() => expect(scroller.scrollTop).toBe(640));
    back.unmount();

    scroller.scrollTop = 0; // fresh visit: no popstate
    renderPage();
    await new Promise((r) => setTimeout(r, 50));
    expect(scroller.scrollTop).toBe(0);
    scroller.remove();
  });

  it('leaving with a result starts a trip at this search; its crumb brings the page back at the same spot', async () => {
    resetInAppHistory();
    searchParams.value = new URLSearchParams({ q: 'toxic' });
    const { scroller, setTop } = withScroller();
    const first = renderPage();
    setTop(480);
    first.unmount();
    notePathname('/album/tox');
    expect(getTrailOrigin()).toEqual({ kind: 'search', query: 'toxic', from: 'page', scrollTop: 480 });

    // The crumb (components/nav/CrumbStrip) asks for this URL as it was.
    scroller.scrollTop = 0;
    requestScrollRestore('/search?q=toxic', 480);
    renderPage();
    await waitFor(() => expect(scroller.scrollTop).toBe(480));
    scroller.remove();
    resetInAppHistory();
  });
});

// Albums (owner's picks, 2026-12-24): their own section between Artists and
// Songs, a grid of square covers, 2 across on a phone and 4 on a desktop
// window, 4 then "Show all".
describe('SearchPage: albums', () => {
  const albums = Array.from({ length: 6 }, (_, i) => ({
    id: `MPREb_${i + 1}`,
    title: `Record ${i + 1}`,
    artist: 'The Nulls',
    artistId: 'art1',
    year: 2010 + i,
    artworkUrl: null,
  }));
  const stream = () => {
    api.chunks = [
      { type: 'uploads', tracks: [] },
      { type: 'albums', albums },
      { type: 'artists', artists: [{ id: 'art1', name: 'The Nulls', artworkUrl: null }] },
      { type: 'songs', tracks: [makeTrack()] },
      { type: 'videos', tracks: [] },
      { type: 'done' },
    ];
  };

  it.each([
    [false, 'grid-cols-2'],
    [true, 'grid-cols-4'],
  ])('desktop=%s: %s, 4 covers then Show all, each opening its album page', async (isDesktop, columns) => {
    desktop.value = isDesktop;
    stream();
    searchParams.value = new URLSearchParams('q=nulls');
    renderPage();
    const section = await screen.findByTestId('search-albums');
    expect(section.querySelector(`.${columns}`)).not.toBeNull();
    const cards = screen.getAllByTestId('search-album-card');
    expect(cards).toHaveLength(4);
    expect(cards[0]).toHaveAttribute('href', '/album/MPREb_1');
    expect(cards[0]).toHaveTextContent('The Nulls · 2010');
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(6);
    // Between the artists and the songs.
    const artists = screen.getByTestId('search-artists');
    const song = screen.getAllByText('Midnight Drive')[0];
    expect(artists.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section.compareDocumentPosition(song) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
