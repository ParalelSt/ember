import type React from 'react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';

let pathname = '/album/b1';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: React.ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a> }));

import { CrumbStrip } from './CrumbStrip';
import { CollectionHeader } from '@/components/page/CollectionHeader';
import { notePathname, resetInAppHistory } from '@/lib/inAppHistory';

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
  { page: 'album', path: '/album/b1', eyebrow: 'Album', facts: { artist }, full: 'Search›Radiohead›Album', parent: 'Radiohead' },
  { page: 'playlist', path: '/playlist/p1', eyebrow: 'Playlist', facts: undefined, full: 'Library›Playlist', parent: 'Library' },
  { page: 'artist', path: '/artist/a1', eyebrow: 'Artist', facts: undefined, full: 'Search›Artist', parent: 'Search' },
  { page: 'liked', path: '/library/liked', eyebrow: 'Playlist', facts: undefined, full: 'Library›Playlist', parent: 'Library' },
];

beforeEach(() => {
  resetInAppHistory();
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
      ['Search', '/search'],
      ['Radiohead', '/artist/a1'],
    ]);
    expect(links[1]).toHaveAttribute('data-nav', 'trail');
    expect(within(nav).getByText('Album')).toHaveAttribute('aria-current', 'page');
  });

  it('follows the tab the listener came from', () => {
    resetInAppHistory();
    renderAt('/album/b1', header('Album', 'Kid A', { artist }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Home›Radiohead›Album');
    act(() => notePathname('/search'));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Search›Radiohead›Album');
  });

  it('folds a long song trail on desktop and names what it hid', () => {
    renderAt('/track/t1', header('Song', 'T', { artist, album: { id: 'b1', name: 'Kid A' } }));
    expect(screen.getByTestId('eyebrow-trail').textContent).toBe('Search›…›Song');
    expect(screen.getByText('…')).toHaveAttribute('title', 'Radiohead › Kid A');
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

  it('draws no row for an artist opened from Home', () => {
    resetInAppHistory();
    renderAt('/artist/a1', header('Artist'));
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
  });

  it('empties the row when the page header goes away', () => {
    const view = renderAt('/playlist/p1', header('Playlist'));
    view.rerender(<Shell desktop>{null}</Shell>);
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
  });
});
