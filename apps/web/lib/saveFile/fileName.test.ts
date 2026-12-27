import { describe, expect, it } from 'vitest';
import {
  attachmentHeader,
  canSaveSongFile,
  extForAudioType,
  FILE_STEM_MAX_BYTES,
  songFileName,
  songFileStem,
  songFileUrl,
} from './fileName';

describe('songFileName', () => {
  it('is "Artist - Title.m4a"', () => {
    expect(songFileName({ artist: 'Daft Punk', title: 'One More Time' })).toBe('Daft Punk - One More Time.m4a');
  });

  it('drops what a file system refuses', () => {
    expect(songFileName({ artist: 'AC/DC', title: 'What? "Now" <live>: 1|2*' })).toBe('AC DC - What Now live 1 2.m4a');
    expect(songFileName({ artist: 'A\u0000B', title: 'line\nbreak' })).toBe('A B - line break.m4a');
  });

  it('uses whichever part it has, else "Song"', () => {
    expect(songFileName({ artist: '', title: 'Only Title' })).toBe('Only Title.m4a');
    expect(songFileName({ artist: 'Only Artist', title: '  ' })).toBe('Only Artist.m4a');
    expect(songFileName({ artist: null, title: null })).toBe('Song.m4a');
    expect(songFileName({ title: '///' })).toBe('Song.m4a');
  });

  it('no hidden file, no trailing dots or spaces', () => {
    expect(songFileStem({ title: '...hidden' })).toBe('hidden');
    expect(songFileStem({ title: 'Trailing...' })).toBe('Trailing');
  });

  it('never a Windows device name', () => {
    expect(songFileStem({ title: 'CON' })).toBe('_CON');
    expect(songFileStem({ title: 'lpt1' })).toBe('_lpt1');
    expect(songFileStem({ title: 'Console' })).toBe('Console');
  });

  it('cuts long names to 200 UTF-8 bytes, keeping an emoji whole', () => {
    const bytes = (x: string) => new TextEncoder().encode(x).length;
    const emoji = songFileStem({ title: '\u{1F3B5}'.repeat(140) });
    expect(bytes(emoji)).toBe(FILE_STEM_MAX_BYTES);
    expect(Array.from(emoji).every((c) => c === '\u{1F3B5}')).toBe(true);
    // CJK is 3 bytes a character: 120 of them would be 360 bytes, over the
    // 255 bytes a file name may have.
    const cjk = songFileStem({ title: '\u6f22'.repeat(120) });
    expect(bytes(cjk)).toBeLessThanOrEqual(FILE_STEM_MAX_BYTES);
    expect(bytes(cjk)).toBeGreaterThan(FILE_STEM_MAX_BYTES - 3);
    expect(bytes(songFileName({ title: '\u6f22'.repeat(120) }) + ' (99)')).toBeLessThan(255);
    expect(songFileStem({ title: 'x'.repeat(300) })).toHaveLength(FILE_STEM_MAX_BYTES);
  });

  it('keeps non-Latin titles', () => {
    expect(songFileName({ artist: 'Кино', title: '群青' })).toBe('Кино - 群青.m4a');
  });

  it('takes another extension, cleaned', () => {
    expect(songFileName({ title: 'x' }, '.MP3')).toBe('x.mp3');
  });
});

describe('extForAudioType', () => {
  it.each([
    ['audio/mp4', 'm4a'],
    ['audio/mpeg', 'mp3'],
    ['audio/flac', 'flac'],
    ['audio/ogg; codecs=opus', 'ogg'],
    ['audio/wav', 'wav'],
    ['audio/webm', 'webm'],
    [null, 'm4a'],
  ])('%s -> %s', (type, ext) => expect(extForAudioType(type)).toBe(ext));
});

describe('canSaveSongFile', () => {
  it('YouTube songs and uploads that play', () => {
    expect(canSaveSongFile({ source: 'youtube', unavailableAt: null })).toBe(true);
    expect(canSaveSongFile({ source: 'upload' })).toBe(true);
    expect(canSaveSongFile({ source: 'youtube', unavailableAt: '2026-01-01' })).toBe(false);
    expect(canSaveSongFile({ source: 'station' })).toBe(false);
    expect(canSaveSongFile({ source: 'jamendo' })).toBe(false);
  });
});

describe('songFileUrl', () => {
  it('carries the tags and an https cover', () => {
    const url = songFileUrl({ id: 'youtube:abcdefghijk', title: 'T', artist: 'A', album: 'Al', artworkUrl: 'https://i.ytimg.com/vi/x/hq.jpg' });
    const u = new URL(url, 'http://h');
    expect(u.pathname).toBe('/api/tracks/youtube%3Aabcdefghijk/file');
    expect(u.searchParams.get('title')).toBe('T');
    expect(u.searchParams.get('artist')).toBe('A');
    expect(u.searchParams.get('album')).toBe('Al');
    expect(u.searchParams.get('art')).toBe('https://i.ytimg.com/vi/x/hq.jpg');
  });

  it('leaves out an empty album and a relative cover', () => {
    const u = new URL(songFileUrl({ id: 'upload:abc', title: 'T', artist: 'A', album: null, artworkUrl: '/api/uploads/abc/art' }), 'http://h');
    expect(u.searchParams.has('album')).toBe(false);
    expect(u.searchParams.has('art')).toBe(false);
  });
});

describe('attachmentHeader', () => {
  it('ASCII fallback plus the real UTF-8 name', () => {
    const h = attachmentHeader("Кино - It's (live).m4a");
    expect(h).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
    expect(h).toContain("%27s%20%28live%29.m4a");
    expect(decodeURIComponent(h.split("UTF-8''")[1])).toBe("Кино - It's (live).m4a");
    // Must survive Headers.set (Latin-1 only).
    expect(() => new Headers({ 'Content-Disposition': h })).not.toThrow();
  });
});
