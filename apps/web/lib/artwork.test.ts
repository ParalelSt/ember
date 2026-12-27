import { describe, expect, it } from 'vitest';
import { pickThumbnail, pickWideThumbnail } from './artwork';

describe('pickThumbnail', () => {
  it('returns the last thumbnail\'s url', () => {
    const thumbnails = [
      { url: 'https://example.com/small.jpg' },
      { url: 'https://example.com/large.jpg' },
    ];
    expect(pickThumbnail(thumbnails)).toBe('https://example.com/large.jpg');
  });

  it('returns null for an empty list', () => {
    expect(pickThumbnail([])).toBeNull();
  });

  it('returns null for null or undefined', () => {
    expect(pickThumbnail(null)).toBeNull();
    expect(pickThumbnail(undefined)).toBeNull();
  });
});

describe('pickWideThumbnail', () => {
  const t = (width: number, height: number) => ({ url: `u${width}`, width, height });

  it('takes the smallest photo that is sharp on a desktop', () => {
    expect(pickWideThumbnail([t(540, 225), t(1440, 600), t(1920, 800), t(2880, 1200)])).toBe('u1920');
  });
  it('takes the largest wide one when none reaches that size', () => {
    expect(pickWideThumbnail([t(540, 225), t(816, 340), t(843, 351)])).toBe('u843');
  });
  it('is null for square, tiny, unsized or missing photos', () => {
    expect(pickWideThumbnail([t(1000, 1000)])).toBeNull();
    expect(pickWideThumbnail([t(540, 225)])).toBeNull();
    expect(pickWideThumbnail([{ url: 'x' }])).toBeNull();
    expect(pickWideThumbnail([])).toBeNull();
    expect(pickWideThumbnail(null)).toBeNull();
  });
});
