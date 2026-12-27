import { Suspense, type ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ArtistPage from './page';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => null,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));
vi.mock('@/lib/useOnline', () => ({ useOnline: () => true }));
const state = vi.hoisted(() => ({ desktop: true, thumbnails: [] as { url: string; width?: number; height?: number }[] }));
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => state.desktop }));
vi.mock('@/components/track/menus/TrackMenu', () => ({ renderTrackMenu: () => null }));
vi.mock('@/hooks/useTrackActions', () => ({
  useTrackActions: () => ({
    currentId: null, isPlaying: false, likedIds: new Set<string>(),
    onPlay: vi.fn(), onToggle: vi.fn(), onLike: vi.fn(), artworkSrcFor: () => null,
  }),
}));
vi.mock('@/hooks/useLibrary', () => ({
  useQueryArtist: () => ({
    data: { name: 'Queen', description: 'A band.', thumbnails: state.thumbnails, tracks: [], albums: [], singles: [] },
    isLoading: false, error: null, refetch: vi.fn(),
  }),
}));

const WIDE = [
  { url: 'https://img/540', width: 540, height: 225 },
  { url: 'https://img/1920', width: 1920, height: 800 },
  { url: 'https://img/2880', width: 2880, height: 1200 },
];

async function show() {
  await act(async () => {
    render(<Suspense fallback={null}><ArtistPage params={Promise.resolve({ id: 'UC1' })} /></Suspense>);
  });
}
const roundCover = () => screen.getByTestId('collection-header').querySelector(':scope > .rounded-full.shrink-0');

beforeEach(() => { state.desktop = true; state.thumbnails = WIDE; });

describe('artist page header photo', () => {
  it('desktop: the wide photo sits behind the header, with no round cover', async () => {
    await show();
    expect(screen.getByTestId('artist-backdrop').querySelector('img')).toHaveAttribute('src', 'https://img/1920');
    // Google refuses some of these requests when they name the page.
    expect(screen.getByTestId('artist-backdrop').querySelector('img')).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(roundCover()).toBeNull();
    // The class that starts the photo under the search bar and keeps it tall.
    expect(screen.getByTestId('collection-header').className).toContain('hero-header');
    expect(screen.getByRole('heading', { level: 1, name: 'Queen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play top tracks' })).toBeInTheDocument();
  });

  it('the photo takes no clicks and is hidden from screen readers', async () => {
    await show();
    const backdrop = screen.getByTestId('artist-backdrop');
    expect(backdrop).toHaveAttribute('aria-hidden', 'true');
    expect(backdrop.className).toContain('pointer-events-none');
  });

  it('phone: the round photo, as before', async () => {
    state.desktop = false;
    await show();
    expect(screen.queryByTestId('artist-backdrop')).toBeNull();
    expect(roundCover()).not.toBeNull();
  });

  it.each([
    ['only a square photo', [{ url: 'https://img/sq', width: 1000, height: 1000 }]],
    ['no photo', []],
  ])('desktop with %s: the round cover', async (_, thumbnails) => {
    state.thumbnails = thumbnails;
    await show();
    expect(screen.queryByTestId('artist-backdrop')).toBeNull();
    expect(roundCover()).not.toBeNull();
  });

  it('goes back to the round photo when the wide one does not load', async () => {
    await show();
    fireEvent.error(screen.getByTestId('artist-backdrop').querySelector('img')!);
    expect(screen.queryByTestId('artist-backdrop')).toBeNull();
    expect(roundCover()).not.toBeNull();
  });
});
