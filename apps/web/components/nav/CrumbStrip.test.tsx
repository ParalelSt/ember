import type React from 'react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

let pathname = '/album/b1';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: React.ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a> }));

import { CrumbStrip } from './CrumbStrip';
import { CollectionHeader } from '@/components/page/CollectionHeader';
import { notePathname, resetInAppHistory, startSearchTrip } from '@/lib/inAppHistory';
import { onSearchReturn } from '@/lib/searchReturn';
import { clearScrollRequest, scrollRequestFor } from '@/lib/scrollRequest';

/** The row and the page in the order app/(app)/layout.tsx mounts them. */
function Shell({ desktop, children }: { desktop: boolean; children: ReactNode }) {
  return (
    <>
      <header data-region="topbar" />
      <CrumbStrip desktop={desktop} />
      <main>{children}</main>
    </>
  );
}

const artist = { id: 'a1', name: 'Radiohead' };
const cover = { src: null, icon: null };

function header(eyebrow: string, title = 'T', facts?: React.ComponentProps<typeof CollectionHeader>['trail']) {
  return <CollectionHeader eyebrow={eyebrow} title={title} trail={facts} meta={[]} cover={cover} />;
}

function renderAt(path: string, node: ReactNode, desktop = true) {
  pathname = path;
  return render(<Shell desktop={desktop}>{node}</Shell>);
}

const PAGES = [
  { page: 'album', path: '/album/b1', eyebrow: 'Album', facts: { artist }, full: 'Home›Search›Radiohead›T', parent: 'Radiohead' },
  { page: 'playlist', path: '/playlist/p1', eyebrow: 'Playlist', facts: undefined, full: 'Home›Library›T', parent: 'Library' },
  { page: 'artist', path: '/artist/a1', eyebrow: 'Artist', facts: undefined, full: 'Home›Search›T', parent: 'Search' },
  { page: 'liked', path: '/library/liked', eyebrow: 'Playlist', facts: undefined, full: 'Home›Library›T', parent: 'Library' },
];

beforeEach(() => {
  resetInAppHistory();
  clearScrollRequest();
  notePathname('/search');
});

describe.each(PAGES)('$page page', ({ path, eyebrow, facts, full, parent }) => {
  it.each([true, false])('desktop=%s: one plain row under the top bar, the hero keeps the type word', (desktop) => {
    renderAt(path, header(eyebrow, 'T', facts), desktop);
    const nav = screen.getByTestId('eyebrow-trail');
    expect(nav.previousElementSibling?.getAttribute('data-region')).toBe('topbar');
    const hero = screen.getByTestId('collection-header');
    expect(hero.contains(nav)).toBe(false);
    expect(within(hero).getByText(eyebrow)).toBeInTheDocument();
    for (const el of [nav, ...Array.from(nav.querySelectorAll('*'))]) {
      expect(el.getAttribute('class') ?? '').not.toMatch(/(^|[\s:])(bg-|border)/);
    }
  });

  it('desktop shows the full trail', () => {
    renderAt(path, header(eyebrow, 'T', facts));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe(full);
  });

  it('phone shows only the parent link', () => {
    renderAt(path, header(eyebrow, 'T', facts), false);
    const nav = screen.getByTestId('eyebrow-trail');
    expect(nav.textContent).toBe(`‹${parent}`);
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual([parent]);
  });
});

describe('the trail', () => {
  it('links every crumb but the current page', () => {
    renderAt('/album/b1', header('Album', 'Kid A', { artist }));
    const nav = screen.getByTestId('eyebrow-trail');
    const links = within(nav).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Home', '/'],
      ['Search', '/search'],
      ['Radiohead', '/artist/a1'],
    ]);
    expect(links[2]).toHaveAttribute('data-nav', 'trail');
    expect(within(nav).getByText('Kid A')).toHaveAttribute('aria-current', 'page');
  });

  it('follows the tab the listener came from', () => {
    resetInAppHistory();
    renderAt('/album/b1', header('Album', 'Kid A', { artist }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Radiohead›Kid A');
    act(() => notePathname('/radio'));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Radio›Radiohead›Kid A');
  });

  it('shows a whole song trail on desktop: Home, origin, artist, album, song', () => {
    renderAt('/track/t1', header('Song', 'Idioteque', { artist, album: { id: 'b1', name: 'Kid A' } }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Search›Radiohead›Kid A›Idioteque');
    expect(screen.queryByText('…')).toBeNull();
  });

  it('ends with the type word while the page has no name yet', () => {
    renderAt('/album/b1', header('Album', '  ', { artist }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Search›Radiohead›Album');
  });

  it('caps a long non-final crumb, with the full name in title', () => {
    const name = 'Very Long Artist Name '.repeat(8).trim();
    renderAt('/album/b1', header('Album', 'T', { artist: { id: 'a', name } }));
    const link = screen.getByRole('link', { name });
    expect(link.className).toContain('max-w-[20ch]');
    expect(link).toHaveAttribute('title', name);
  });

  it('draws no row on a page without a trail', () => {
    renderAt('/settings/profile', header('Profile'));
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
    expect(screen.getByText('Profile')).toBeInTheDocument();
  });

  it('an artist opened from Home: Home, then the artist; the phone says ‹ Home', () => {
    resetInAppHistory();
    renderAt('/artist/a1', header('Artist', 'Radiohead'));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Radiohead');
  });

  it('the phone parent of an artist opened from Home is Home', () => {
    resetInAppHistory();
    renderAt('/artist/a1', header('Artist', 'Radiohead'), false);
    const nav = screen.getByTestId('eyebrow-trail');
    expect(nav.textContent).toBe('‹Home');
    expect(within(nav).getByRole('link')).toHaveAttribute('href', '/');
  });

  it('empties the row when the page header goes away', () => {
    const view = renderAt('/playlist/p1', header('Playlist'));
    view.rerender(<Shell desktop>{null}</Shell>);
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
  });
});

describe('a trip that began at a search', () => {
  const soad = { id: 'a1', name: 'System Of A Down' };

  function fromDropdown(query = 'toxic', scrollTop = 340) {
    act(() => {
      startSearchTrip({ query, from: 'overlay', scrollTop }, '/album/b1');
      notePathname('/album/b1');
    });
  }

  it('keeps Search "toxic" second on the album, and on the artist its crumb opens', () => {
    fromDropdown();
    const view = renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Search "toxic"›System Of A Down›Toxicity');
    view.unmount();
    // The owner clicks the artist crumb: same trip on the artist page.
    act(() => notePathname('/artist/a1'));
    renderAt('/artist/a1', header('Artist', 'System Of A Down'));
    const nav = screen.getByTestId('eyebrow-trail');
    expect(nav.textContent).toBe('Home›Search "toxic"›System Of A Down');
    expect(within(nav).getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['/', '/search?q=toxic']);
  });

  it('the phone parent follows the same trail', () => {
    fromDropdown();
    act(() => notePathname('/artist/a1'));
    renderAt('/artist/a1', header('Artist', 'System Of A Down'), false);
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('‹Search "toxic"');
  });

  it('a long query is cut on the crumb, whole in its tooltip, with room for the quote', () => {
    const q = 'system of a down toxicity full album';
    fromDropdown(q);
    renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    const link = screen.getByRole('link', { name: `Search "${q}"` });
    expect(link.textContent?.endsWith('…"')).toBe(true);
    expect(link).toHaveAttribute('title', `Search "${q}"`);
    expect(link.className).toContain('max-w-[30ch]');
  });

  it('clicking it asks the search box to bring the search back, and stays on the page', () => {
    fromDropdown('toxic', 340);
    const asked = vi.fn();
    const off = onSearchReturn(asked);
    renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    const link = screen.getByRole('link', { name: 'Search "toxic"' });
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(asked).toHaveBeenCalledWith({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 340 });
    expect(click.defaultPrevented).toBe(true);
    off();
  });

  it('with no search box to answer, it is a plain link to the Search page', () => {
    fromDropdown();
    renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    const link = screen.getByRole('link', { name: 'Search "toxic"' });
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(link).toHaveAttribute('href', '/search?q=toxic');
  });

  it('a modified click (new tab) is left to the browser', () => {
    fromDropdown();
    const asked = vi.fn();
    const off = onSearchReturn(asked);
    renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    fireEvent.click(screen.getByRole('link', { name: 'Search "toxic"' }), { metaKey: true });
    expect(asked).not.toHaveBeenCalled();
    off();
  });

  it('from the full Search page: a link back to it that asks for its scroll back', () => {
    act(() => {
      notePathname('/search');
      startSearchTrip({ query: 'toxic', from: 'page', scrollTop: 480 });
      notePathname('/album/b1');
    });
    const asked = vi.fn();
    const off = onSearchReturn(asked);
    renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    const link = screen.getByRole('link', { name: 'Search "toxic"' });
    expect(link).toHaveAttribute('href', '/search?q=toxic');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(asked).not.toHaveBeenCalled();
    off();
    // The Search page, mounting under that key, lands at 480 (its own test
    // in app/(app)/search/page.test.tsx).
    expect(scrollRequestFor('/search?q=toxic')).toBe(480);
  });

  it('a sidebar tab starts a new trip: the search crumb goes', () => {
    fromDropdown();
    act(() => notePathname('/library'));
    act(() => notePathname('/album/b1'));
    renderAt('/album/b1', header('Album', 'Toxicity', { artist: soad }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Library›System Of A Down›Toxicity');
  });
});

describe('a trip that began on a list page', () => {
  it('names the playlist it began on, by the title its header showed', () => {
    act(() => notePathname('/library'));
    window.history.pushState({}, '', '/playlist/p1');
    act(() => notePathname('/playlist/p1'));
    const list = renderAt('/playlist/p1', header('Playlist', 'Road trip'));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Library›Road trip');
    list.unmount();
    window.history.pushState({}, '', '/artist/a1');
    act(() => notePathname('/artist/a1'));
    renderAt('/artist/a1', header('Artist', 'Radiohead'));
    const nav = screen.getByTestId('eyebrow-trail');
    expect(nav.textContent).toBe('Home›Road trip›Radiohead');
    expect(within(nav).getByRole('link', { name: 'Road trip' })).toHaveAttribute('href', '/playlist/p1');
    window.history.pushState({}, '', '/');
  });
});
