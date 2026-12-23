import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { NowPlayingSummary } from './NowPlayingSummary';
import type { Track } from '@/types/track';

// next/link reads the app router context, which no test renders, and next
// itself is hoisted to the repo root where it resolves React 18.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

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
    artworkUrl: 'https://example.com/a.jpg',
    streamUrl: '',
    ...over,
  };
}

describe('NowPlayingSummary', () => {
  it('shows the title, the artwork and a link to the artist', () => {
    const { container } = render(<NowPlayingSummary track={makeTrack()} size="sm" />);
    expect(screen.getByText('Midnight Drive')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'The Nulls' })).toHaveAttribute('href', '/artist/art1');
    expect(container.querySelector('img')).toHaveAttribute('src', 'https://example.com/a.jpg');
  });

  it('renders the artist as plain text when asked not to link it', () => {
    render(<NowPlayingSummary track={makeTrack()} size="sm" artistLink={false} />);
    expect(screen.queryByRole('link', { name: 'The Nulls' })).toBeNull();
    expect(screen.getByText('The Nulls')).toBeInTheDocument();
  });

  it('renders the artist as plain text when the track has no artist page', () => {
    render(<NowPlayingSummary track={makeTrack({ artistId: null })} size="sm" />);
    expect(screen.queryByRole('link', { name: 'The Nulls' })).toBeNull();
    expect(screen.getByText('The Nulls')).toBeInTheDocument();
  });

  it('opens on a tap of the cluster, but not when the artist link is followed', () => {
    const onOpen = vi.fn();
    const { container } = render(<NowPlayingSummary track={makeTrack()} size="sm" onOpen={onOpen} />);

    fireEvent.click(container.firstChild!);
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('link', { name: 'Midnight Drive' }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('link', { name: 'The Nulls' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('hands the artist page to the caller instead of following the link, so a view can close itself first', () => {
    const onArtistOpen = vi.fn();
    render(<NowPlayingSummary track={makeTrack()} size="lg" onArtistOpen={onArtistOpen} />);
    const link = screen.getByRole('link', { name: 'The Nulls' });
    // Still a real link (long-press, open in new tab), but a plain tap is the caller's.
    expect(link).toHaveAttribute('href', '/artist/art1');
    const notCancelled = fireEvent.click(link);
    expect(notCancelled).toBe(false);
    expect(onArtistOpen).toHaveBeenCalledWith('/artist/art1');
  });

  it('leaves out the artwork at size lg, where the view draws its own', () => {
    const { container } = render(<NowPlayingSummary track={makeTrack()} size="lg" />);
    expect(container.querySelector('img')).toBeNull();
    // The marquee renders the title twice: once in the track you read, and
    // once in the aria-hidden ruler it measures the text against.
    const copies = screen.getAllByText('Midnight Drive');
    expect(copies).toHaveLength(2);
    expect(copies.filter((el) => el.getAttribute('aria-hidden') !== 'true')).toHaveLength(1);
  });

  it('falls back to a placeholder title with nothing playing', () => {
    const { container } = render(<NowPlayingSummary track={null} size="sm" />);
    expect(screen.getByText('Nothing playing')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('draws no artwork box for a track without art', () => {
    const { container } = render(<NowPlayingSummary track={makeTrack({ artworkUrl: null })} size="sm" />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('Midnight Drive')).toBeInTheDocument();
  });

  it('at size lg, onTitleOpen makes the scrolling title a button that calls it', () => {
    const onTitleOpen = vi.fn();
    render(<NowPlayingSummary track={makeTrack()} size="lg" onTitleOpen={onTitleOpen} />);
    const title = screen.getByTestId('now-playing-title');
    expect(title.tagName).toBe('BUTTON');
    expect(title.querySelector('[data-testid="marquee"]')).not.toBeNull();
    fireEvent.click(title);
    expect(onTitleOpen).toHaveBeenCalledTimes(1);
  });

  it('without onTitleOpen the title is plain text', () => {
    render(<NowPlayingSummary track={makeTrack()} size="lg" />);
    expect(screen.queryByTestId('now-playing-title')).toBeNull();
  });
});
