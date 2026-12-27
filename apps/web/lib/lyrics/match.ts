/** Does a lyrics candidate (an LRCLib or Genius hit) belong to the song
 *  that is playing? Scores title, artist and length so the lookup can take
 *  the best hit above a threshold, or show "No lyrics" instead of another
 *  song's words. Pure and free of I/O; shared by the server lookup. */

export interface SongRef {
  title?: string | null;
  artist?: string | null;
  /** Seconds. */
  durationSec?: number | null;
}

/** A candidate scoring below this is not the same song. */
export const LYRICS_MATCH_THRESHOLD = 0.75;

const NOISE_WORDS =
  'official|lyric|lyrics|music|audio|video|hd|hq|4k|live|remaster(?:ed)?|visualizer|mv|m\\/v|version|edit|mono|stereo|deluxe|explicit|clean';

/** Lowercase words of a title or artist, with the usual extras removed:
 *  brackets with video or remaster words, "feat. X", "- Remastered 2011",
 *  "- Topic", VEVO, accents and punctuation. */
export function normalizeForMatch(input: string | null | undefined): string[] {
  let s = (input ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  s = s.replace(new RegExp(`\\s*[\\[(][^\\])]*\\b(?:${NOISE_WORDS}|\\d{4})\\b[^\\])]*[\\])]`, 'gi'), ' ');
  s = s.replace(new RegExp(`\\s+[-\\u2013\\u2014]\\s*(?:\\d{4}\\s+)?(?:${NOISE_WORDS})\\b.*$`, 'i'), ' ');
  s = s.replace(/\s*[\[(]?\b(?:feat(?:uring)?|ft|with)\b\.?[^)\]]*[\])]?/g, ' ');
  s = s.replace(/\s+-\s+topic\b/g, ' ').replace(/\bvevo\b/g, ' ');
  s = s.replace(/&/g, ' and ');
  s = s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const words = s.split(/\s+/).filter(Boolean);
  return words;
}

function dice(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const bag = new Map<string, number>();
  for (const w of b) bag.set(w, (bag.get(w) ?? 0) + 1);
  let shared = 0;
  for (const w of a) {
    const n = bag.get(w) ?? 0;
    if (n > 0) {
      shared += 1;
      bag.set(w, n - 1);
    }
  }
  return (2 * shared) / (a.length + b.length);
}

/** 0..1: how alike two song titles are. */
export function titleSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const x = normalizeForMatch(a);
  const y = normalizeForMatch(b);
  if (!x.length || !y.length) return 0;
  if (x.join(' ') === y.join(' ')) return 1;
  // Word overlap: "My Destiny" is not "You Are My Destiny", while a
  // trailing "Remix" costs little.
  return dice(x, y);
}

function artistWords(s: string | null | undefined): string[][] {
  return (s ?? '')
    .split(/\s*(?:,|;|\/|&|\band\b|\bx\b|\bfeat(?:uring)?\b\.?|\bft\b\.?|\bwith\b)\s*/i)
    .map((part) => normalizeForMatch(part))
    .filter((w) => w.length > 0);
}

/** 0..1: how alike two artist credits are. Credits may list several
 *  artists in any order, so the best matching pair of names counts. */
export function artistSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const x = artistWords(a);
  const y = artistWords(b);
  if (!x.length || !y.length) return 0;
  let best = 0;
  for (const p of x) {
    for (const q of y) {
      const shared = p.filter((w) => q.includes(w)).length;
      // Overlap on the shorter name, so "Anka" in "Paul Anka" still counts.
      const overlap = shared / Math.min(p.length, q.length);
      const full = (2 * shared) / (p.length + q.length);
      best = Math.max(best, shared === Math.min(p.length, q.length) && p.length === q.length ? 1 : Math.max(full, overlap * 0.8));
    }
  }
  return Math.min(1, best);
}

/** 1 when the lengths agree, falling to 0 around half a minute apart. */
export function durationSimilarity(a: number, b: number): number {
  const diff = Math.abs(a - b);
  if (diff <= 3) return 1;
  if (diff <= 8) return 0.8;
  if (diff <= 15) return 0.5;
  if (diff <= 30) return 0.2;
  return 0;
}

const known = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const hasText = (s: string | null | undefined): boolean => normalizeForMatch(s).length > 0;

/** 0..1 score of a candidate against the song asked for. A side that is
 *  missing on either end is left out (and the weights renormalized), so a
 *  hit that carries no artist is judged on title and length alone. A
 *  clearly different title or artist scores 0 whatever the rest says. */
export function scoreLyricsCandidate(want: SongRef, got: SongRef): number {
  const parts: { w: number; v: number }[] = [];
  if (hasText(want.title) && hasText(got.title)) {
    const t = titleSimilarity(want.title, got.title);
    if (t < 0.75) return 0;
    parts.push({ w: 0.5, v: t });
  }
  if (hasText(want.artist) && hasText(got.artist)) {
    const a = artistSimilarity(want.artist, got.artist);
    if (a < 0.4) return 0;
    parts.push({ w: 0.3, v: a });
  }
  if (known(want.durationSec) && known(got.durationSec)) {
    parts.push({ w: 0.2, v: durationSimilarity(want.durationSec, got.durationSec) });
  }
  // No name to compare: length alone never throws a hit away (another
  // version of the song keeps its words).
  if (!parts.length || (parts.length === 1 && parts[0].w === 0.2)) return 1;
  const total = parts.reduce((n, p) => n + p.w, 0);
  return parts.reduce((n, p) => n + p.w * p.v, 0) / total;
}

/** The best candidate at or above the threshold, or null. Ties keep the
 *  earlier one (the source's own ranking). */
export function pickBestLyricsCandidate<T>(
  want: SongRef,
  candidates: readonly T[],
  ref: (c: T) => SongRef,
  threshold = LYRICS_MATCH_THRESHOLD,
): T | null {
  let best: T | null = null;
  let bestScore = -1;
  for (const c of candidates) {
    const score = scoreLyricsCandidate(want, ref(c));
    if (score >= threshold && score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}
