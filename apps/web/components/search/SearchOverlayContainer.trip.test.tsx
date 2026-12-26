import type { ComponentProps } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SearchOverlayContainer } from './SearchOverlayContainer';
import { useUiStore } from '@/stores/useUiStore';
import { getTrailOrigin, notePathname, resetInAppHistory } from '@/lib/inAppHistory';
import { requestSearchReturn } from '@/lib/searchReturn';
import { addSearchChunk, EMPTY_SEARCH_PARTS } from '@/lib/search/types';
import { QK } from '@/hooks/useLibrary';
import type { Track } from '@/types/track';

// The trail's Search crumb and the search box (hooks/useSearchTrip): the
// box notes the search a result was opened from, and brings it back as it
// was left when the crumb asks.

vi.mock('@/components/ui/dialog', () => import('@/test-utils/dialogMock'));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const pathname = vi.hoisted(() => ({ value: '/' }));
const desktop = vi.hoisted(() => ({ value: true }));
vi.mock('next/navigation', () => ({
  usePathname: () => pathname.value,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => desktop.value }));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => true }));
vi.mock('@/hooks/useVoiceSearch', () => ({
  useVoiceSearch: () => ({ supported: false, listening: false, toggle: vi.fn(), cancel: vi.fn() }),
}));
vi.mock('@/components/track/menus/TrackMenu', () => ({
  renderTrackMenu: () => null,
  TrackMenu: () => null,
}));
vi.mock('@/hooks/useTrackActions', () => ({
  useTrackActions: () => ({
    currentId: null,
    isPlaying: false,
    likedIds: new Set<string>(),
    onPlay: vi.fn(),
    onToggle: vi.fn(),
    onLike: vi.fn(),
    artworkSrcFor: () => null,
  }),
}));
vi.mock('@/hooks/useRecentSearches', () => ({
  useExecuteClearRecentSearches: () => vi.fn(),
  useQueryRecentSearches: () => ({ data: [] }),
  useExecuteAddRecentSearch: () => ({ mutate: vi.fn() }),
  useExecuteRemoveRecentSearch: () => ({ mutate: vi.fn() }),
}));
const api = vi.hoisted(() => {
  const search = vi.fn<(q: string) => Promise<{ tracks: Track[] }>>();
  return {
    search,
    searchStream: async function* (q: string) {
      yield { type: 'legacy' as const, tracks: (await search(q)).tracks };
    },
  };
});
vi.mock('@/lib/api', () => ({ api }));

function track(id: string, title: string): Track {
  return {
    id: `youtube:${id}`,
    source: 'youtube',
    sourceId: id,
    title,
    artist: 'System Of A Down',
    artistId: 'soad',
    album: 'Toxicity',
    albumId: 'tox',
    durationSec: 200,
    artworkUrl: null,
    streamUrl: '',
  };
}

// jsdom keeps no scroll position: give every element one, so the panel's
// scroll can be read on the way out and checked on the way back.
const scrollTops = new WeakMap<Element, number>();
const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: Element, v: number) {
      scrollTops.set(this, v);
    },
  });
});
afterAll(() => {
  if (original) Object.defineProperty(Element.prototype, 'scrollTop', original);
});

function renderBox(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const view = render(
    <QueryClientProvider client={client}>
      <SearchOverlayContainer />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

const box = () => screen.getByRole('textbox', { name: 'Search' });
const scroller = () =>
  screen.queryByTestId('search-dropdown-scroll') ?? screen.queryByTestId('search-dropdown') ?? screen.queryByTestId('search-sheet-scroll');

/** Lets the restore's animation frames run. */
async function frames(n = 3) {
  for (let i = 0; i < n; i++) {
    await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInAppHistory();
  api.search.mockImplementation(() => new Promise(() => {}));
  pathname.value = '/';
  desktop.value = true;
  useUiStore.setState({ searchOpen: false });
});

describe.each([
  { form: 'desktop dropdown', isDesktop: true },
  { form: 'phone sheet', isDesktop: false },
])('the search trip, $form', ({ isDesktop }) => {
  beforeEach(() => {
    desktop.value = isDesktop;
  });

  it('opening a result notes the query and how far down the results were', async () => {
    api.search.mockResolvedValue({ tracks: [track('a', 'Chop Suey!'), track('b', 'Aerials')] });
    const view = renderBox();
    act(() => useUiStore.setState({ searchOpen: true }));
    fireEvent.change(box(), { target: { value: 'toxic' } });
    await screen.findAllByText('Aerials', undefined, { timeout: 2000 });
    const el = scroller() as HTMLElement;
    el.scrollTop = 340;

    // A result's link takes the app to the album.
    pathname.value = '/album/tox';
    view.rerender(
      <QueryClientProvider client={view.client}>
        <SearchOverlayContainer />
      </QueryClientProvider>,
    );
    act(() => notePathname('/album/tox'));

    expect(getTrailOrigin()).toEqual({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 340 });
    // The panel still closes on the way out, as before.
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('a page change with the search closed starts no search trip', () => {
    const view = renderBox();
    act(() => useUiStore.setState({ searchOpen: true }));
    fireEvent.change(box(), { target: { value: 'toxic' } });
    act(() => useUiStore.setState({ searchOpen: false }));
    pathname.value = '/album/tox';
    view.rerender(
      <QueryClientProvider client={view.client}>
        <SearchOverlayContainer />
      </QueryClientProvider>,
    );
    expect(getTrailOrigin()).toBeNull();
  });

  it('the crumb brings it back: the text, the panel open, cached results at once, the scroll where it was', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The results are still in the cache from when the listener left.
    client.setQueryData(
      QK.search('toxic'),
      addSearchChunk(EMPTY_SEARCH_PARTS, { type: 'legacy', tracks: [track('a', 'Chop Suey!'), track('b', 'Aerials')] }),
    );
    pathname.value = '/artist/soad';
    renderBox(client);
    expect(screen.queryByText('Aerials')).toBeNull();

    let handled = false;
    act(() => {
      handled = requestSearchReturn({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 340 });
    });

    expect(handled).toBe(true);
    expect(useUiStore.getState().searchOpen).toBe(true);
    expect(box()).toHaveValue('toxic');
    // No debounce and no refetch: the cached rows are there right away.
    expect(screen.getAllByText('Aerials').length).toBeGreaterThan(0);
    expect(api.search).not.toHaveBeenCalledWith('toxic');

    await frames();
    expect(scroller()?.scrollTop).toBe(340);
    // Still nothing asked of the network once everything has settled.
    expect(api.search).not.toHaveBeenCalledWith('toxic');
  });

  it('a search no longer cached is asked for again, with the text back in the box', async () => {
    api.search.mockResolvedValue({ tracks: [track('c', 'Toxicity')] });
    renderBox();
    act(() => {
      requestSearchReturn({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 0 });
    });
    expect(box()).toHaveValue('toxic');
    expect(await screen.findByText('Results for "toxic"')).toBeInTheDocument();
    expect(api.search).toHaveBeenCalledWith('toxic');
  });
});

describe('no search box mounted', () => {
  it('the crumb is told nobody answered, so it stays a link to the Search page', () => {
    expect(requestSearchReturn({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 0 })).toBe(false);
  });
});
