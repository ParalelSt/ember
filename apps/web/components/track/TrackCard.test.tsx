import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TrackCard } from './TrackCard';
import type { Track } from '@/types/track';

// next/link reads the app router context and resolves the repo root's
// React 18 through next's dist, so component tests render a plain anchor
// instead (see components/OnlineOnly.test.tsx).
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const track: Track = {
  id: 'youtube:a1',
  source: 'youtube',
  sourceId: 'a1',
  title: 'Midnight Drive',
  artist: 'The Nulls',
  artistId: 'art1',
  album: 'Night Shift',
  albumId: 'alb1',
  durationSec: 191,
  artworkUrl: 'https://example.test/a1.jpg',
  streamUrl: '',
};

describe('TrackCard', () => {
  it('renders the title and a link to the artist', () => {
    render(<TrackCard track={track} onActivate={() => {}} />);
    expect(screen.getByText('Midnight Drive')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'The Nulls' })).toHaveAttribute('href', '/artist/art1');
  });

  it('renders the artist as plain text when there is no artist id', () => {
    render(<TrackCard track={{ ...track, artistId: null }} onActivate={() => {}} />);
    expect(screen.queryByRole('link', { name: 'The Nulls' })).toBeNull();
    expect(screen.getByText('The Nulls')).toBeInTheDocument();
  });

  it('shows Play until the card is both active and playing', () => {
    const { rerender } = render(<TrackCard track={track} onActivate={() => {}} />);
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();

    rerender(<TrackCard track={track} active playing={false} onActivate={() => {}} />);
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();

    rerender(<TrackCard track={track} active playing onActivate={() => {}} />);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  it('opens the song from its title and activates from the card and button', () => {
    const onActivate = vi.fn();
    render(<TrackCard track={track} onActivate={onActivate} />);

    fireEvent.click(screen.getByText('Midnight Drive'));
    expect(screen.getByRole('link', { name: 'Midnight Drive' })).toHaveAttribute('href', '/track/a1');
    expect(onActivate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: 'The Nulls' }).parentElement!);
    expect(onActivate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    // The button stops propagation, so the card's own onClick must not
    // fire a second time for one press.
    expect(onActivate).toHaveBeenCalledTimes(2);
  });

  it('does not activate when the artist link is clicked', () => {
    const onActivate = vi.fn();
    render(<TrackCard track={track} onActivate={onActivate} />);
    fireEvent.click(screen.getByRole('link', { name: 'The Nulls' }));
    expect(onActivate).not.toHaveBeenCalled();
  });

  // O8: the play button was hidden with opacity alone (hover only), so a
  // keyboard user tabbing onto the card could not see it before pressing it.
  it('reveals the play button on keyboard focus, not just hover', () => {
    render(<TrackCard track={track} onActivate={() => {}} />);
    const button = screen.getByRole('button', { name: 'Play' });
    expect(button.className).toContain('group-focus-within:opacity-100');
    expect(button.className).toContain('focus-visible:opacity-100');
  });

  it('renders the fallback node when the track has no artwork', () => {
    const fallback = <span data-testid="artwork-fallback">No Artwork</span>;
    render(
      <TrackCard
        track={{ ...track, artworkUrl: null }}
        onActivate={() => {}}
        artworkFallback={fallback}
      />
    );
    expect(screen.getByTestId('artwork-fallback')).toBeInTheDocument();
  });
});

describe('TrackCard tile (the phone Home row)', () => {
  const long = { ...track, title: 'An Extremely Long Song Title That Would Otherwise Push The Whole Row Wide Open' };

  it('is a bare tile: no card box, the title clamped to two lines, the artist to one', () => {
    const { container } = render(<TrackCard track={long} variant="tile" onActivate={() => {}} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root).not.toHaveClass('bg-card');
    expect(root).not.toHaveClass('p-4');
    const title = screen.getByText(long.title);
    expect(title).toHaveClass('line-clamp-2', 'break-words', 'font-bold');
    expect(title).not.toHaveClass('truncate');
    expect(screen.getByRole('link', { name: 'The Nulls' }).parentElement).toHaveClass('truncate', 'text-muted-foreground');
  });

  it('puts the kind word before the artist, Spotify Recents style ("Song · artist")', () => {
    const { rerender } = render(<TrackCard track={track} variant="tile" kind="Song" onActivate={() => {}} />);
    const line = screen.getByRole('link', { name: 'The Nulls' }).parentElement as HTMLElement;
    expect(line.textContent).toBe('Song · The Nulls');
    expect(line).toHaveClass('text-muted-foreground');
    rerender(<TrackCard track={track} variant="tile" onActivate={() => {}} />);
    expect((screen.getByRole('link', { name: 'The Nulls' }).parentElement as HTMLElement).textContent).toBe('The Nulls');
  });

  it('marks the current track: ember title and a visible button that shows Pause while it plays', () => {
    const { rerender } = render(<TrackCard track={track} variant="tile" onActivate={() => {}} />);
    expect(screen.getByText('Midnight Drive')).not.toHaveClass('text-ember');
    expect(screen.getByRole('button', { name: 'Play' })).toHaveClass('opacity-0');

    rerender(<TrackCard track={track} variant="tile" active playing onActivate={() => {}} />);
    expect(screen.getByText('Midnight Drive')).toHaveClass('text-ember');
    const pause = screen.getByRole('button', { name: 'Pause' });
    expect(pause).toHaveClass('opacity-100');

    rerender(<TrackCard track={track} variant="tile" active playing={false} onActivate={() => {}} />);
    expect(screen.getByRole('button', { name: 'Play' })).toHaveClass('opacity-100');
  });

  it('opens the song from its title and activates from the tile or button, not the artist link', () => {
    const onActivate = vi.fn();
    render(<TrackCard track={track} variant="tile" onActivate={onActivate} />);
    fireEvent.click(screen.getByText('Midnight Drive').parentElement!.parentElement!);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(onActivate).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('link', { name: 'The Nulls' }));
    expect(onActivate).toHaveBeenCalledTimes(2);
  });

  it('shows the optional third line (FriendsListening)', () => {
    render(<TrackCard track={track} variant="tile" subtitle="Robin · 5 min ago" onActivate={() => {}} />);
    expect(screen.getByText('Robin · 5 min ago')).toHaveClass('truncate');
  });
});

describe('TrackCard, desktop tile (tile-lg)', () => {
  it('has a 15px bold title over two lines and a 13px muted artist', () => {
    render(<TrackCard track={track} variant="tile-lg" onActivate={() => {}} />);
    expect(screen.getByText('Midnight Drive')).toHaveClass('text-[15px]', 'font-bold', 'line-clamp-2');
    expect(screen.getByRole('link', { name: 'The Nulls' }).parentElement).toHaveClass('text-[13px]', 'text-muted-foreground');
  });

  it('slides its play button up on hover, and the button plays', () => {
    const onActivate = vi.fn();
    render(<TrackCard track={track} variant="tile-lg" onActivate={onActivate} />);
    const play = screen.getByRole('button', { name: 'Play' });
    expect(play).toHaveClass('opacity-0', 'translate-y-2', 'group-hover:opacity-100', 'group-hover:translate-y-0');
    fireEvent.click(play);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('marks the current track in ember and keeps its button up, as on a phone', () => {
    render(<TrackCard track={track} variant="tile-lg" active playing onActivate={() => {}} />);
    expect(screen.getByText('Midnight Drive')).toHaveClass('text-ember');
    expect(screen.getByRole('button', { name: 'Pause' })).toHaveClass('opacity-100');
  });

  it('draws a tile\'s own cover in place of the art, with the play button still on it', () => {
    render(<TrackCard track={track} variant="tile-lg" onActivate={() => {}} cover={<div data-testid="own-cover" />} />);
    expect(screen.getByTestId('own-cover')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  });

  it('keeps a tile title to one line when asked, two by default', () => {
    const { unmount } = render(<TrackCard track={track} variant="tile" onActivate={() => {}} titleLines={1} />);
    expect(screen.getByText('Midnight Drive')).toHaveClass('truncate');
    expect(screen.getByText('Midnight Drive')).not.toHaveClass('line-clamp-2');
    unmount();
    render(<TrackCard track={track} variant="tile" onActivate={() => {}} />);
    expect(screen.getByText('Midnight Drive')).toHaveClass('line-clamp-2');
  });
});
