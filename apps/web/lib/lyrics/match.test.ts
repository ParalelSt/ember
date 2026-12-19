import { describe, expect, it } from 'vitest';
import {
  LYRICS_MATCH_THRESHOLD as T,
  normalizeForMatch,
  pickBestLyricsCandidate,
  scoreLyricsCandidate,
} from './match';

const want = { title: 'You Are My Destiny', artist: 'Paul Anka', durationSec: 140 };

describe('normalizeForMatch', () => {
  it('drops case, punctuation, feat, brackets and remaster tails', () => {
    expect(normalizeForMatch('Song (Official Video)')).toEqual(['song']);
    expect(normalizeForMatch('Song - Remastered 2011')).toEqual(['song']);
    expect(normalizeForMatch('Song (feat. Someone Else)')).toEqual(['song']);
    expect(normalizeForMatch('Song [Live]')).toEqual(['song']);
    expect(normalizeForMatch("Don't Stop!")).toEqual(['don', 't', 'stop']);
    expect(normalizeForMatch('Beyoncé - Topic')).toEqual(['beyonce']);
  });
});

describe('scoreLyricsCandidate', () => {
  it('accepts the right song', () => {
    expect(scoreLyricsCandidate(want, { title: 'You Are My Destiny', artist: 'Paul Anka', durationSec: 141 })).toBeGreaterThanOrEqual(T);
  });
  it('rejects the Paul Anka case: another song by the same artist', () => {
    expect(scoreLyricsCandidate(want, { title: 'Diana', artist: 'Paul Anka', durationSec: 140 })).toBeLessThan(T);
    expect(scoreLyricsCandidate(want, { title: 'My Destiny', artist: 'Paul Anka' })).toBeLessThan(T);
  });
  it('rejects the right title by another artist', () => {
    expect(scoreLyricsCandidate(want, { title: 'You Are My Destiny', artist: 'Some Cover Band', durationSec: 140 })).toBeLessThan(T);
  });
  it('rejects a wrong title by the right artist', () => {
    expect(scoreLyricsCandidate(want, { title: 'Put Your Head On My Shoulder', artist: 'Paul Anka' })).toBeLessThan(T);
  });
  it('lowers the score when the length is far off', () => {
    const near = scoreLyricsCandidate(want, { title: 'You Are My Destiny', artist: 'Paul Anka', durationSec: 142 });
    const far = scoreLyricsCandidate(want, { title: 'You Are My Destiny', artist: 'Paul Anka', durationSec: 260 });
    expect(far).toBeLessThan(near);
    // A partial title match on top of a wrong length is not enough.
    expect(scoreLyricsCandidate(want, { title: 'You Are My Destiny Remix', artist: 'Paul Anka', durationSec: 260 })).toBeLessThan(T);
  });
  it('accepts remaster and feat variants', () => {
    const base = { artist: 'Paul Anka', durationSec: 140 };
    expect(scoreLyricsCandidate(want, { ...base, title: 'You Are My Destiny - Remastered 2007' })).toBeGreaterThanOrEqual(T);
    expect(scoreLyricsCandidate({ ...want, title: 'You Are My Destiny (Official Video)' }, { ...base, title: 'You Are My Destiny' })).toBeGreaterThanOrEqual(T);
    expect(scoreLyricsCandidate({ title: 'Hello', artist: 'Adele' }, { title: 'Hello', artist: 'Adele feat. Someone' })).toBeGreaterThanOrEqual(T);
    expect(scoreLyricsCandidate({ title: 'Hello', artist: 'Adele - Topic' }, { title: 'HELLO!', artist: 'adele' })).toBeGreaterThanOrEqual(T);
  });
  it('judges on what is present', () => {
    expect(scoreLyricsCandidate({ title: 'Hello' }, { title: 'Hello', artist: 'Adele' })).toBeGreaterThanOrEqual(T);
    expect(scoreLyricsCandidate({ title: 'Hello' }, {})).toBe(1);
  });
});

describe('pickBestLyricsCandidate', () => {
  const hits = [
    { id: 1, title: 'Diana', artist: 'Paul Anka' },
    { id: 2, title: 'You Are My Destiny', artist: 'Paul Anka' },
    { id: 3, title: 'You Are My Destiny', artist: 'Karaoke Kings' },
  ];
  it('takes the right one', () => {
    expect(pickBestLyricsCandidate(want, hits, (h) => h)?.id).toBe(2);
  });
  it('returns null when nothing passes', () => {
    expect(pickBestLyricsCandidate(want, [hits[0], hits[2]], (h) => h)).toBeNull();
  });
});
