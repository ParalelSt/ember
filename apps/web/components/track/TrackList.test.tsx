import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TrackList, type TrackActions } from './TrackList';
import type { Track } from '@/types/track';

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
    artworkUrl: null,
    streamUrl: '',
    ...over,
  };
}

const tracks = [
  makeTrack(),
  makeTrack({ id: 'youtube:a2', sourceId: 'a2', title: 'Second Wind' }),
  makeTrack({ id: 'youtube:a3', sourceId: 'a3', title: 'Third Rail' }),
];

function actions(over: Partial<TrackActions> = {}): TrackActions {
  return {
    currentId: null,
    isPlaying: false,
    likedIds: new Set<string>(),
    onPlay: vi.fn(),
    onToggle: vi.fn(),
    ...over,
  };
}

describe('TrackList', () => {
  it('renders the empty state instead of rows', () => {
    render(<TrackList tracks={[]} {...actions()} />);
    expect(screen.getByText('No tracks')).toBeInTheDocument();
  });

  it('renders one row per track', () => {
    render(<TrackList tracks={tracks} {...actions()} />);
    expect(screen.getAllByRole('button', { name: 'Play' })).toHaveLength(3);
    expect(screen.getAllByText('Third Rail')[0]).toBeInTheDocument();
  });

  it('links each song title to its track page without turning it into a play action', () => {
    const onPlay = vi.fn();
    render(<TrackList tracks={tracks} {...actions({ onPlay })} />);
    const title = screen.getByRole('link', { name: 'Midnight Drive' });
    expect(title).toHaveAttribute('href', '/track/a1');
    fireEvent.click(title);
    expect(onPlay).not.toHaveBeenCalled();
  });

  // Playlists, liked songs, recents and the artist page all render this.
  it('scrolls every row title when it overflows', () => {
    render(<TrackList tracks={tracks} {...actions()} />);
    const titles = screen.getAllByTestId('track-row-title');
    expect(titles).toHaveLength(3);
    for (const t of titles) expect(t.querySelector('[data-testid="marquee"]')).not.toBeNull();
  });

  it('marks only the current track as active', () => {
    render(<TrackList tracks={tracks} {...actions({ currentId: 'youtube:a2', isPlaying: true })} />);
    expect(screen.getAllByRole('button', { name: 'Play' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Pause' })).toHaveLength(1);
  });

  it('passes the track, the whole list and the context to onPlay', () => {
    const onPlay = vi.fn();
    const context = { type: 'liked' } as const;
    render(<TrackList tracks={tracks} context={context} {...actions({ onPlay })} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Play' })[1]);
    expect(onPlay).toHaveBeenCalledWith(tracks[1], tracks, context);
  });

  it('calls onToggle rather than onPlay for the current row', () => {
    const onPlay = vi.fn();
    const onToggle = vi.fn();
    render(<TrackList tracks={tracks} {...actions({ currentId: 'youtube:a1', onPlay, onToggle })} />);
    // Paused, so the active row's cell still reads "Play"; it is the first.
    fireEvent.click(screen.getAllByRole('button', { name: 'Play' })[0]);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it('hides every heart when no onLike is given', () => {
    render(<TrackList tracks={tracks} {...actions()} />);
    expect(screen.queryByRole('button', { name: /like/i })).toBeNull();
  });

  it('fills the heart only for liked ids, not for a look-alike with the same title', () => {
    const onLike = vi.fn();
    const twin = makeTrack({ id: 'youtube:z9', sourceId: 'z9', title: 'Midnight Drive (Super Slowed)' });
    const list = [tracks[0], twin, tracks[2]];
    const likedIds = new Set(['youtube:a1', 'youtube:a2']);
    render(<TrackList tracks={list} {...actions({ likedIds, onLike })} />);
    expect(screen.getAllByRole('button', { name: 'Unlike' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Like' })).toHaveLength(2);
  });

  it('fills the heart for a doubled-prefix id whose canonical form is liked', () => {
    const doubled = makeTrack({ id: 'youtube:youtube:a1' });
    render(<TrackList tracks={[doubled]} {...actions({ likedIds: new Set(['youtube:a1']), onLike: vi.fn() })} />);
    expect(screen.getAllByRole('button', { name: 'Unlike' })).toHaveLength(1);
  });

  it('passes the row id to onRemove and renders the trailing slot', () => {
    const onRemove = vi.fn();
    render(
      <TrackList
        tracks={tracks}
        onRemove={onRemove}
        trailing={(t) => <button type="button">Menu for {t.title}</button>}
        {...actions()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[2]);
    expect(onRemove).toHaveBeenCalledWith('youtube:a3');
    expect(screen.getByRole('button', { name: 'Menu for Second Wind' })).toBeInTheDocument();
  });

  it('applies artworkSrcFor per row, falling back to the remote url when it returns null', () => {
    const withArt = { ...tracks[0], artworkUrl: 'https://example.test/remote.jpg' };
    const list = [withArt, tracks[1]];
    const artworkSrcFor = (t: Track) => (t.id === withArt.id ? 'capfile:///data/art/a1.jpg' : null);
    const { container } = render(<TrackList tracks={list} {...actions()} artworkSrcFor={artworkSrcFor} />);
    const imgs = container.querySelectorAll('img');
    // tracks[1] has no artworkUrl and artworkSrcFor returns null for it, so
    // it renders no artwork box at all: only the first row has an <img>.
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toHaveAttribute('src', 'capfile:///data/art/a1.jpg');
  });

  // Regression: TrackRow's album/duration columns switch on @3xl (the
  // row's own container width), not the viewport, precisely because this
  // wrapper marks itself as the container query root. Without it, the
  // search overlay's ~544px-wide results (well under 768px) would still
  // inherit the desktop 5-column shape from the surrounding wide window.
  it('marks its wrapper as a container so TrackRow can key its columns off it, not the viewport', () => {
    const { container } = render(<TrackList tracks={tracks} {...actions()} />);
    expect(container.firstElementChild?.className).toContain('@container');
  });

  it('shows ranks by default and allows callers to hide them', () => {
    const { rerender } = render(<TrackList tracks={tracks} {...actions()} />);
    expect(screen.getByText('1')).toBeInTheDocument();

    rerender(<TrackList tracks={tracks} showRank {...actions()} />);
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });
});

describe('TrackList (unavailable rows)', () => {
  const list = [
    makeTrack({ id: 'youtube:dead', sourceId: 'dead', title: 'Gone Forever', unavailableAt: '2026-09-09T00:00:00.000Z' }),
    ...tracks,
  ];
  const isUnavailable = (t: Track) => !!t.unavailableAt;

  it('badges only the rows the predicate flags', () => {
    render(<TrackList tracks={list} {...actions()} isUnavailable={isUnavailable} />);
    expect(screen.getAllByTestId('unavailable-badge')).toHaveLength(1);
  });

  it('leaves every row normal without the predicate', () => {
    render(<TrackList tracks={list} {...actions()} />);
    expect(screen.queryByTestId('unavailable-badge')).toBeNull();
  });

  it('offers Find replacement only on the flagged row, with that row track', () => {
    const onReplace = vi.fn();
    render(
      <TrackList tracks={list} {...actions()} isUnavailable={isUnavailable} onReplace={onReplace} />,
    );
    const buttons = screen.getAllByRole('button', { name: 'Find replacement' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onReplace).toHaveBeenCalledWith(list[0]);
  });

  it('shows no replace button when the page passes no onReplace', () => {
    render(<TrackList tracks={list} {...actions()} isUnavailable={isUnavailable} />);
    expect(screen.queryByRole('button', { name: 'Find replacement' })).toBeNull();
  });

  // The search overlay's row shape, off unless asked for: every other
  // caller (collection pages, album, artist, the search page) renders
  // exactly as before.
  it('renders no trailing play control by default', () => {
    render(<TrackList tracks={tracks} {...actions({ currentId: 'youtube:a2', isPlaying: true })} />);
    expect(screen.queryAllByTestId('track-row-play')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Play' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getAllByTestId('track-row-title').every((t) => !t.className.includes('text-ember'))).toBe(true);
  });

  it('hands trailingPlayControl to every row when asked', () => {
    render(
      <TrackList
        tracks={tracks}
        trailingPlayControl
        {...actions({ currentId: 'youtube:a2', isPlaying: true })}
      />,
    );
    expect(screen.getAllByTestId('track-row-play')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Pause Second Wind' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play Midnight Drive' })).toBeInTheDocument();
    const ember = screen.getAllByTestId('track-row-title').filter((t) => t.className.includes('text-ember'));
    expect(ember.map((t) => t.querySelector('[data-testid="marquee-track"]')?.textContent ?? t.textContent)).toEqual(['Second Wind']);
  });

  it('plays the right track from a trailing control, and toggles the current one', () => {
    const onPlay = vi.fn();
    const onToggle = vi.fn();
    const { rerender } = render(
      <TrackList tracks={tracks} trailingPlayControl {...actions({ onPlay, onToggle })} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Play Third Rail' }));
    expect(onPlay).toHaveBeenCalledWith(tracks[2], tracks, undefined);

    rerender(
      <TrackList
        tracks={tracks}
        trailingPlayControl
        {...actions({ onPlay, onToggle, currentId: 'youtube:a3', isPlaying: true })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Pause Third Rail' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

});


it('labels the columns actually shown, including selection dates', () => {
  const { rerender } = render(<TrackList tracks={tracks} {...actions()} />);
  expect(screen.getByTestId('track-list-heading')).toHaveTextContent('#TitleAlbum');
  expect(screen.getByLabelText('Duration')).toBeInTheDocument();
  rerender(<TrackList tracks={tracks} showAlbum={false} selection={{ selecting: true, isSelected: () => false, toggle: vi.fn() }} {...actions()} />);
  expect(screen.getByTestId('track-list-heading')).not.toHaveTextContent('Album');
  expect(screen.getByTestId('track-list-heading')).toHaveTextContent('Added');
});

it('pads the heading and every row the same, and centers the clock over the times', () => {
  render(<TrackList tracks={tracks} {...actions()} />);
  const heading = screen.getByTestId('track-list-heading');
  expect(heading).toHaveClass('px-row');
  // The list pulls out by the same amount, so text stays on the page gutter.
  expect(heading.parentElement).toHaveClass('-mx-row');
  for (const row of screen.getAllByTestId('track-row')) expect(row).toHaveClass('px-row');
  expect(screen.getByLabelText('Duration')).toHaveClass('justify-self-center');
});

describe('TrackList (offline links)', () => {
  it('offline, every row\'s artist name stays put', async () => {
    const { toast } = await import('sonner');
    const spy = vi.spyOn(toast, 'message').mockImplementation(() => 'id');
    render(<TrackList tracks={tracks} {...actions({})} offline />);
    const link = screen.getAllByRole('link').find((a) => a.getAttribute('href')?.startsWith('/artist/'))!;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('TrackList (offline, not downloaded)', () => {
  it('dims only the rows out of reach, and a tap explains instead of playing', async () => {
    const { toast } = await import('sonner');
    const spy = vi.spyOn(toast, 'message').mockImplementation(() => 'id');
    const onPlay = vi.fn();
    const isOutOfReach = (t: Track) => t.id !== 'youtube:a1';
    render(<TrackList tracks={tracks} {...actions({ onPlay })} isOutOfReach={isOutOfReach} />);
    const rows = screen.getAllByTestId('track-row');
    expect(rows.map((r) => r.getAttribute('data-not-downloaded'))).toEqual([null, 'true', 'true']);
    expect(rows[1].className).toContain('opacity-60');
    // Nothing is wrong with the song: no badge, no replacement.
    expect(screen.queryByTestId('unavailable-badge')).toBeNull();
    fireEvent.click(rows[1]);
    expect(onPlay).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledWith(`"Second Wind" isn't downloaded. It plays once you're back online.`);
    fireEvent.click(rows[0]);
    expect(onPlay).toHaveBeenCalled();
    spy.mockRestore();
  });
});
