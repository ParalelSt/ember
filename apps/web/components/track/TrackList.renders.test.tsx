/** The rows are memoized (React.memo, TrackRow's own comparator): a list
 *  hands every row the same handlers, with the row's track handed back as
 *  the argument, and tells only the active row whether it is playing. So
 *  a play/pause or a song change re-renders the rows that changed, at
 *  most the old and the new current one, and skips the rest. The counter
 *  below is wrapped in the same comparator, so it counts exactly the
 *  renders the rows would make. */
import type { ComponentProps } from 'react';
import { memo } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { TrackList, type TrackActions } from './TrackList';
import type { TrackRowProps } from './TrackRow';
import type { Track } from '@/types/track';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const rowRenders = vi.hoisted(() => ({ byTrack: new Map<string, number>() }));

vi.mock('./TrackRow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TrackRow')>();
  const Real = actual.TrackRow;
  const Counting = memo(function Counting(props: TrackRowProps) {
    rowRenders.byTrack.set(props.track.id, (rowRenders.byTrack.get(props.track.id) ?? 0) + 1);
    return <Real {...props} />;
  }, actual.trackRowPropsEqual);
  return { ...actual, TrackRow: Counting };
});

function makeTrack(n: number): Track {
  const id = `youtube:t${n}`;
  return {
    id,
    source: 'youtube',
    sourceId: `t${n}`,
    title: `Song number ${n}`,
    artist: 'The Nulls',
    artistId: null,
    album: 'Night Shift',
    albumId: 'alb1',
    durationSec: 191,
    artworkUrl: null,
    streamUrl: '',
  };
}

const ROWS = 50;
const tracks = Array.from({ length: ROWS }, (_, i) => makeTrack(i));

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

/** How many rows rendered since `before`, and which. */
function renderedSince(before: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [id, n] of rowRenders.byTrack) if (n - (before.get(id) ?? 0) > 0) out.push(id);
  return out;
}

const snapshot = () => new Map(rowRenders.byTrack);

beforeEach(() => {
  rowRenders.byTrack.clear();
});

describe('TrackList rows re-render only where playback changed', () => {
  it('fifty rows render once to mount', () => {
    render(<TrackList tracks={tracks} {...actions()} />);
    expect(rowRenders.byTrack.size).toBe(ROWS);
    for (const n of rowRenders.byTrack.values()) expect(n).toBe(1);
  });

  it('a play/pause re-renders only the current row', () => {
    const listActions = actions({ currentId: 'youtube:t7', isPlaying: true });
    const { rerender } = render(<TrackList tracks={tracks} {...listActions} />);
    const before = snapshot();
    rerender(<TrackList tracks={tracks} {...{ ...listActions, isPlaying: false }} />);
    expect(renderedSince(before)).toEqual(['youtube:t7']);
  });

  it('a song change re-renders only the old and the new current row', () => {
    const listActions = actions({ currentId: 'youtube:t7', isPlaying: true });
    const first = render(<TrackList tracks={tracks} {...listActions} />);
    const before = snapshot();
    first.rerender(<TrackList tracks={tracks} {...{ ...listActions, currentId: 'youtube:t40', isPlaying: false }} />);
    expect([...renderedSince(before)].sort()).toEqual(['youtube:t40', 'youtube:t7']);
  });

  it('a paused pause (the same state again) re-renders nothing', () => {
    const listActions = actions({ currentId: 'youtube:t7', isPlaying: true });
    const first = render(<TrackList tracks={tracks} {...listActions} />);
    const before = snapshot();
    first.rerender(<TrackList tracks={tracks} {...{ ...listActions, isPlaying: true }} />);
    expect(renderedSince(before)).toEqual([]);
  });
});
