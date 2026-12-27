import type { AlbumDetail } from '../types/track';

/** Reuses the thumbnail shape already declared on AlbumDetail (same shape as
 *  AlbumSummary and ArtistPayload's `thumbnails`) rather than redeclaring it. */
type Thumbnail = AlbumDetail['thumbnails'][number];

/** The art the album/artist pages show: today that's just the last
 *  thumbnail's url, null when there isn't one. */
export function pickThumbnail(thumbnails: readonly Thumbnail[] | null | undefined): string | null {
  if (!thumbnails || thumbnails.length === 0) return null;
  return thumbnails[thumbnails.length - 1]?.url ?? null;
}

/** Wide enough for a page-wide picture; a square one would show a slice. */
const WIDE_RATIO = 1.8;
const WIDE_MIN_PX = 800;
/** Sharp on a desktop page without fetching the 2880px original. */
const WIDE_ENOUGH_PX = 1900;

/** The photo for the artist page's wide header: the smallest wide one that is
 *  sharp there, else the largest wide one, else null (no wide photo). */
export function pickWideThumbnail(thumbnails: readonly Thumbnail[] | null | undefined): string | null {
  const wide = (thumbnails ?? [])
    .filter((t) => t.url && t.width && t.height && t.width >= WIDE_MIN_PX && t.width / t.height >= WIDE_RATIO)
    .sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return (wide.find((t) => (t.width ?? 0) >= WIDE_ENOUGH_PX) ?? wide[wide.length - 1])?.url ?? null;
}

// placeholderFor(kind) skipped: no per-kind placeholder art paths/classes
// exist in the codebase today (checked components/, app/, lib/ for
// "placeholder"); adding one would invent an asset the brief says not to.
