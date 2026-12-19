import type React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';

let pathname: string | null = '/album/b1';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: React.ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a> }));

import { EyebrowTrail } from './EyebrowTrail';
import { CollectionHeader } from './CollectionHeader';
import { notePathname, resetInAppHistory } from '@/lib/inAppHistory';

beforeEach(() => {
  resetInAppHistory();
  pathname = '/album/b1';
});
afterEach(() => vi.restoreAllMocks());

const artist = { id: 'a1', name: 'Radiohead' };

describe('EyebrowTrail', () => {
  it('falls back to the plain eyebrow where a page has no trail', () => {
    pathname = '/settings/profile';
    render(<EyebrowTrail eyebrow="Profile" />);
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
    expect(screen.getByText('Profile')).toBeInTheDocument();
  });

  it('a deep link to an album trails Home, artist, album with linked crumbs', () => {
    render(<EyebrowTrail eyebrow="Album" facts={{ artist }} />);
    const desktop = screen.getByTestId('eyebrow-trail').children[0] as HTMLElement;
    const links = within(desktop).getAllByRole('link', { hidden: true });
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Home', '/'],
      ['Radiohead', '/artist/a1'],
    ]);
    expect(links[1]).toHaveAttribute('aria-label', 'Radiohead');
    expect(links[1]).toHaveAttribute('data-nav', 'trail');
    expect(desktop.textContent).toBe('Home›Radiohead›Album');
  });

  it('the current page is a label, not a link', () => {
    render(<EyebrowTrail eyebrow="Album" facts={{ artist }} />);
    const current = screen.getAllByText('Album')[0];
    expect(current.tagName).toBe('SPAN');
    expect(current).toHaveAttribute('aria-current', 'page');
  });

  it('uses the tab the listener came from, once hydrated', () => {
    render(<EyebrowTrail eyebrow="Album" facts={{ artist }} />);
    act(() => notePathname('/search'));
    expect(screen.getAllByText('Search').length).toBeGreaterThan(0);
    expect(screen.queryByText('Home')).toBeNull();
  });

  it('phone variant shows one parent and the page label only', () => {
    notePathname('/search');
    render(<EyebrowTrail eyebrow="Album" facts={{ artist }} />);
    const [desktop, phone] = screen.getAllByTestId('eyebrow-trail').length
      ? Array.from(screen.getByTestId('eyebrow-trail').children)
      : [];
    expect(desktop.className).toContain('max-md:hidden');
    expect(phone.className).toContain('md:hidden');
    expect(phone.textContent).toBe('Radiohead›Album');
    expect(within(phone as HTMLElement).getAllByRole('link', { hidden: true })).toHaveLength(1);
  });

  it('folds a long song trail to three items on desktop and names what it hid', () => {
    pathname = '/track/t1';
    notePathname('/search');
    render(<EyebrowTrail eyebrow="Song" facts={{ artist, album: { id: 'b1', name: 'Kid A' } }} />);
    const desktop = screen.getByTestId('eyebrow-trail').children[0];
    expect(desktop.textContent).toBe('Search›…›Song');
    expect(screen.getByText('…')).toHaveAttribute('title', 'Radiohead › Kid A');
    // The phone keeps the album as its one parent.
    expect(screen.getByTestId('eyebrow-trail').children[1].textContent).toBe('Kid A›Song');
  });

  it('caps and truncates a long non-final crumb, with the full name in title', () => {
    const name = 'Very Long Artist Name '.repeat(8).trim();
    render(<EyebrowTrail eyebrow="Album" facts={{ artist: { id: 'a', name } }} />);
    const link = screen.getAllByRole('link', { name, hidden: true })[0];
    expect(link.className).toContain('max-w-[20ch]');
    expect(link.className).toContain('truncate');
    expect(link).toHaveAttribute('title', name);
  });

  it('an artist opened from Home keeps the plain eyebrow', () => {
    pathname = '/artist/a1';
    render(<EyebrowTrail eyebrow="Artist" />);
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
  });
});

describe('CollectionHeader wiring', () => {
  it('shows the trail for a playlist without the page passing anything', () => {
    pathname = '/playlist/p1';
    render(<CollectionHeader eyebrow="Playlist" title="Mix" meta={[]} cover={{ src: null, icon: null }} />);
    expect(screen.getByTestId('eyebrow-trail').children[0].textContent).toBe('Library›Playlist');
  });

  it('passes the trail facts through', () => {
    render(
      <CollectionHeader eyebrow="Album" trail={{ artist }} title="Kid A" meta={[]} cover={{ src: null, icon: null }} />,
    );
    expect(screen.getByTestId('eyebrow-trail').children[0].textContent).toBe('Home›Radiohead›Album');
  });
});
