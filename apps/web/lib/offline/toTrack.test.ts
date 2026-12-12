import { describe, expect, it } from 'vitest';
import { entryToTrack, toTrack, toTracks } from './toTrack';

describe('toTrack', () => {
  it('keeps a pinned Track as it was handed to pin(), addedAt included', () => {
    const raw = {
      id: 'youtube:abc123def45', source: 'youtube', sourceId: 'abc123def45', title: 'Song', artist: 'Band',
      artistId: 'UC1', album: 'LP', albumId: 'MPRE1', durationSec: 201, artworkUrl: 'https://i/x.jpg',
      streamUrl: '/api/youtube/stream/abc123def45', addedAt: '2026-11-01 10:00:00.000Z', unavailableAt: null,
    };
    expect(toTrack(raw)).toEqual({ ...raw, unavailableAt: null });
  });

  it('fills what stored JSON lacks from the id: source, sourceId, a stream route', () => {
    expect(toTrack({ id: 'upload:rec1', title: 'Mine' })).toMatchObject({
      source: 'upload', sourceId: 'rec1', streamUrl: '/api/uploads/rec1/stream',
      artist: '', artistId: null, album: null, albumId: null, durationSec: 0, artworkUrl: null, addedAt: '',
    });
    expect(toTrack({ id: 'youtube:vid', title: 'T' })?.streamUrl).toBe('/api/youtube/stream/vid');
  });

  it('is null for anything that is not a song', () => {
    expect(toTrack(null)).toBeNull();
    expect(toTrack('x')).toBeNull();
    expect(toTrack({ id: 'youtube:a' })).toBeNull();
    expect(toTrack({ title: 'no id' })).toBeNull();
  });

  it('toTracks drops the unreadable ones and keeps the order', () => {
    expect(toTracks([{ id: 'a:1', title: 'A' }, 7, { id: 'b:2', title: 'B' }]).map((t) => t.id)).toEqual(['a:1', 'b:2']);
  });

  it('maps a browser-storage manifest entry, without a remote art URL', () => {
    const t = entryToTrack({
      id: 'youtube:v1', sourceId: 'v1', title: 'Web', artist: 'X', artistId: null, album: null, durationSec: 90,
      audioFile: 'audio/youtube:v1.m4a', artFile: 'art/youtube:v1.jpg', bytesAudio: 1, bytesArt: 1,
    });
    expect(t).toMatchObject({ id: 'youtube:v1', source: 'youtube', title: 'Web', durationSec: 90, artworkUrl: null });
  });
});
