import type React from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

let pathname = '/album/b1';
let desktop = true;
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: React.ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a> }));

import { BackWithCrumbs, CrumbChipsRow, CrumbStrip } from './CrumbSlot';
import { CollectionHeader } from '@/components/page/CollectionHeader';
import { CRUMB_STYLE_KEY, getCrumbStyle, resetCrumbStyle, type CrumbStyle } from '@/lib/crumbStyle';
import { notePathname, resetInAppHistory } from '@/lib/inAppHistory';

/** The slots in the order app/(app)/layout.tsx mounts them. */
function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      {!desktop && <CrumbStrip desktop={false} />}
      {desktop && (
        <header data-region="topbar">
          <BackWithCrumbs placement="topbar" />
        </header>
      )}
      <main data-region="main">
        {!desktop && <BackWithCrumbs placement="page" />}
        {desktop && <CrumbStrip desktop />}
        {desktop && <CrumbChipsRow />}
        {children}
      </main>
    </>
  );
}

const artist = { id: 'a1', name: 'Radiohead' };

/** The album and playlist pages' headers, as those pages build them. */
const PAGES = {
  album: {
    path: '/album/b1',
    node: <CollectionHeader variant="album" eyebrow="Album" trail={{ artist }} title="Kid A" meta={[]} cover={{ src: null, icon: null }} />,
    parent: 'Radiohead',
  },
  playlist: {
    path: '/playlist/p1',
    node: <CollectionHeader eyebrow="Playlist" title="Road trip" meta={[]} cover={{ src: null, icon: null }} />,
    parent: 'Library',
  },
} as const;

function choose(style: CrumbStyle | null) {
  window.history.replaceState(null, '', style ? `/?crumbs=${style}` : '/');
  resetCrumbStyle();
}

function renderPage(page: keyof typeof PAGES) {
  pathname = PAGES[page].path;
  return render(<Shell>{PAGES[page].node}</Shell>);
}

/** The one trail on screen and the slot holding it. */
function trailSlot(): { nav: HTMLElement; slot: string | null } {
  const navs = screen.getAllByTestId('eyebrow-trail');
  expect(navs).toHaveLength(1);
  return { nav: navs[0], slot: navs[0].closest('[data-crumb-slot]')?.getAttribute('data-crumb-slot') ?? null };
}

beforeEach(() => {
  resetInAppHistory();
  localStorage.clear();
  notePathname('/search');
  desktop = true;
});
afterEach(() => {
  choose(null);
  localStorage.clear();
});

describe('crumbs preview switch', () => {
  it('defaults to the shipped look', () => {
    choose(null);
    expect(getCrumbStyle()).toBe('default');
  });

  it('takes ?crumbs=, remembers it, and ?crumbs=off forgets it', () => {
    choose('c');
    expect(getCrumbStyle()).toBe('c');
    choose(null);
    expect(getCrumbStyle()).toBe('c');
    window.history.replaceState(null, '', '/?crumbs=off');
    resetCrumbStyle();
    expect(getCrumbStyle()).toBe('default');
    expect(localStorage.getItem(CRUMB_STYLE_KEY)).toBeNull();
  });

  it('ignores an unknown value', () => {
    window.history.replaceState(null, '', '/?crumbs=zz');
    resetCrumbStyle();
    expect(getCrumbStyle()).toBe('default');
  });
});

describe('default (unchanged)', () => {
  it.each(['album', 'playlist'] as const)('%s: the trail stays in the hero text column, no slot, plain back button', (page) => {
    choose(null);
    renderPage(page);
    const { nav, slot } = trailSlot();
    expect(slot).toBeNull();
    const header = screen.getByTestId('collection-header');
    expect(header.contains(nav)).toBe(true);
    // No wrapper around the header, nothing beside the back button.
    expect(header.parentElement?.getAttribute('data-region')).toBe('main');
    expect(document.querySelector('[data-crumb-slot]')).toBeNull();
    const back = screen.getByRole('button', { name: 'Back' });
    expect(back.parentElement?.getAttribute('data-region')).toBe('topbar');
  });
});

const VARIANTS: { style: CrumbStyle; desktop: string; phone: string }[] = [
  { style: 'a', desktop: 'strip', phone: 'strip' },
  { style: 'b', desktop: 'hero', phone: 'hero' },
  { style: 'c', desktop: 'topbar', phone: 'back-row' },
  { style: 'd', desktop: 'content', phone: 'back-row' },
];

describe.each(VARIANTS)('variant $style', ({ style, desktop: deskSlot, phone: phoneSlot }) => {
  it.each(['album', 'playlist'] as const)(`desktop %s: the trail sits in the ${deskSlot} slot`, (page) => {
    choose(style);
    renderPage(page);
    const { nav, slot } = trailSlot();
    expect(slot).toBe(deskSlot);
    const header = screen.getByTestId('collection-header');
    // Out of the text column: the hero keeps only its plain eyebrow word.
    expect(header.contains(nav)).toBe(false);
    expect(within(header).getByText(page === 'album' ? 'Album' : 'Playlist')).toBeInTheDocument();
    // Desktop shows the whole trail, ending on the page's own label.
    expect(within(nav).getAllByText(page === 'album' ? 'Album' : 'Playlist', { exact: false }).length).toBeGreaterThan(0);
    expect(within(nav).getAllByText(PAGES[page].parent).length).toBeGreaterThan(0);
  });

  it.each(['album', 'playlist'] as const)(`phone %s: the trail sits in the ${phoneSlot} slot and shows only the parent link`, (page) => {
    desktop = false;
    choose(style);
    renderPage(page);
    const { nav, slot } = trailSlot();
    expect(slot).toBe(phoneSlot);
    const visible = style === 'b' ? (nav.querySelector('.md\\:hidden') as HTMLElement) : nav;
    const links = within(visible).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toContain(PAGES[page].parent);
    expect(visible.textContent).not.toContain(page === 'album' ? 'Album' : 'Playlist');
  });
});

describe('variant b geometry', () => {
  it('the trail is the hero frame first line, above the cover', () => {
    choose('b');
    renderPage('album');
    const frame = document.querySelector('[data-crumb-slot="hero"]') as HTMLElement;
    expect(frame.firstElementChild).toBe(screen.getByTestId('eyebrow-trail'));
    expect(frame.children[1]).toBe(screen.getByTestId('collection-header'));
  });
});

describe('pages without a trail', () => {
  it('leave every slot empty and keep the plain back button', () => {
    choose('c');
    pathname = '/settings/profile';
    render(
      <Shell>
        <CollectionHeader eyebrow="Profile" title="You" meta={[]} cover={{ src: null, icon: null }} />
      </Shell>,
    );
    expect(document.querySelector('[data-crumb-slot]')).toBeNull();
    expect(screen.queryByTestId('eyebrow-trail')).toBeNull();
  });
});
