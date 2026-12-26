import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** Home offline: the downloaded collections (lib/offline/source), with the
 *  Library's cards; the plain placeholder when nothing is downloaded. */

const device = vi.hoisted(() => ({ collections: undefined as { id: string; name: string }[] | undefined }));
vi.mock('@/hooks/useOfflineFallback', () => ({ useOfflineCollections: () => device.collections }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const { OfflineHome, OFFLINE_HOME_LINE } = await import('./OfflineHome');

beforeEach(() => {
  device.collections = undefined;
  useOfflineStore.setState({ pins: [], webFiles: {}, trackFiles: {}, saved: [] });
});

describe('OfflineHome', () => {
  it('shows the downloaded collections the device lists, and a short line', () => {
    device.collections = [{ id: 'liked', name: 'Liked songs' }, { id: 'pl1', name: 'Road trip' }];
    render(<OfflineHome />);
    expect(screen.getByText(OFFLINE_HOME_LINE)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Downloaded' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Road trip/ })).toHaveAttribute('href', '/playlist/pl1');
    expect(screen.getByRole('link', { name: /Liked songs/ })).toHaveAttribute('href', '/library/liked');
    expect(screen.queryByRole('heading', { name: "You're offline" })).toBeNull();
  });

  it('until the device answers, the offline store\'s pins stand in', () => {
    useOfflineStore.setState({ pins: [{ id: 'pl2', name: 'Gym', total: 2, done: 2, failed: 0, downloading: false, trackIds: ['a', 'b'] }] });
    render(<OfflineHome />);
    expect(screen.getByRole('link', { name: /Gym/ })).toHaveAttribute('href', '/playlist/pl2');
  });

  it('with nothing downloaded, the offline placeholder as before', () => {
    device.collections = [];
    render(<OfflineHome />);
    expect(screen.getByRole('heading', { name: "You're offline" })).toBeInTheDocument();
    expect(screen.queryByTestId('offline-home')).toBeNull();
  });
});

const playTrack = vi.hoisted(() => vi.fn());
vi.mock('@/components/player/PlayerProvider', () => ({ usePlayer: () => ({ playTrack, toggle: vi.fn(), current: null, isPlaying: false }) }));

it('plays the newest 50 local songs in order, including cached songs without a pin', async () => {
  const { makeTrack } = await import('@/test-utils/fakeBackend');
  const { useAutoCacheStore } = await import('@/stores/useAutoCacheStore');
  const recent = Array.from({ length: 53 }, (_, i) => makeTrack({ id: String(i), title: 'Song ' + i }));
  useOfflineStore.setState({ webFiles: { '1': 'blob:one' } });
  useAutoCacheStore.setState({
    cachedIds: new Set(recent.slice(2).map(t => t.id)),
    rows: { tracks: [], recent },
  });
  render(<OfflineHome />);
  expect(screen.getByText('Recently played')).toBeInTheDocument();
  expect(screen.queryByText('Song 0')).toBeNull();
  expect(screen.queryByText('Song 51')).toBeNull();
  (screen.getByText('Song 2').closest('.cursor-pointer') as HTMLElement).click();
  expect(playTrack).toHaveBeenCalledWith(recent[2], recent.slice(1, 51));
});

it('offers a prefetched song without counting it as played', async () => {
  const { makeTrack } = await import('@/test-utils/fakeBackend');
  const { useAutoCacheStore } = await import('@/stores/useAutoCacheStore');
  const song = makeTrack({ id: 'next', title: 'Up next' });
  useAutoCacheStore.setState({
    cachedIds: new Set([song.id]),
    rows: { tracks: [song], recent: [] },
  });
  render(<OfflineHome />);
  expect(screen.queryByText('Recently played')).toBeNull();
  (screen.getByText(song.title).closest('.cursor-pointer') as HTMLElement).click();
  expect(playTrack).toHaveBeenCalledWith(song, [song]);
});

it('caps cached songs after excluding recent plays', async () => {
  const { makeTrack } = await import('@/test-utils/fakeBackend');
  const { useAutoCacheStore } = await import('@/stores/useAutoCacheStore');
  const tracks = Array.from({ length: 52 }, (_, i) => makeTrack({ id: String(i), title: 'Cached ' + i }));
  useAutoCacheStore.setState({ cachedIds: new Set(tracks.map(t => t.id)), rows: { tracks, recent: [tracks[0]] } });
  render(<OfflineHome />);
  expect(screen.getAllByText('Cached 0')).toHaveLength(1);
  expect(screen.getByText('Cached 50')).toBeInTheDocument();
  expect(screen.queryByText('Cached 51')).toBeNull();
});

it('songs saved as files get a shelf of their own, and play from there', async () => {
  const { makeTrack } = await import('@/test-utils/fakeBackend');
  const { useAutoCacheStore } = await import('@/stores/useAutoCacheStore');
  useAutoCacheStore.setState({ cachedIds: new Set(), rows: { tracks: [], recent: [] } });
  const song = makeTrack({ id: 'youtube:s1', title: 'Kept Song' });
  const gone = makeTrack({ id: 'youtube:s2', title: 'File Gone' });
  const base = { artist: 'A', fileName: 'A - x.m4a', location: 'Music/Ember', bytes: 1, savedAt: 1 };
  useOfflineStore.setState({
    trackFiles: { [song.id]: '/data/offline/audio/s1.m4a' },
    saved: [
      { ...base, id: song.id, title: song.title, state: 'saved', track: song },
      // No file on the device (yet): not offered.
      { ...base, id: gone.id, title: gone.title, state: 'saved', track: gone },
      { ...base, id: 'youtube:s3', title: 'Still saving', state: 'saving', track: makeTrack({ id: 'youtube:s3', title: 'Still saving' }) },
    ],
  });
  render(<OfflineHome />);
  expect(screen.getByText('Saved songs')).toBeInTheDocument();
  expect(screen.queryByText('File Gone')).toBeNull();
  expect(screen.queryByText('Still saving')).toBeNull();
  (screen.getByText('Kept Song').closest('.cursor-pointer') as HTMLElement).click();
  expect(playTrack).toHaveBeenCalledWith(song, [song]);
});
