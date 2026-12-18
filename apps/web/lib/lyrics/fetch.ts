'use client';

import { sessionExpired } from '@/lib/sessionExpired';
import { GATEWAY_STATUSES, NO_ANSWER_MESSAGE } from '@/lib/connectionBlip';

export interface LyricsLine {
  /** Seconds from start of track. */
  time: number;
  text: string;
}

export interface LyricsResult {
  lyrics: string | null;
  source: 'genius' | 'lrclib' | 'none';
  url: string | null;
  /** Present when the source provides time-synced lyrics (LRCLib). */
  synced?: LyricsLine[];
}

/** The server's per-member limit, in words for the lyrics view. */
export const LYRICS_BUSY_MESSAGE = 'Lyrics unavailable for now';

/** Offline, for a song with no saved lyrics: a calm note, not an error. */
export const LYRICS_NOT_SAVED_MESSAGE = "Lyrics aren't saved for this song yet. They'll show when you're back online.";

/** Thrown with no connection and no saved copy. The lyrics view shows its
 *  message as a quiet note; the query fetches again when the connection
 *  comes back. */
export class LyricsNotSavedError extends Error {
  constructor() {
    super(LYRICS_NOT_SAVED_MESSAGE);
    this.name = 'LyricsNotSavedError';
  }
}

export const isLyricsNotSaved = (e: unknown): boolean => e instanceof Error && e.name === 'LyricsNotSavedError';

/** Whether an answer has anything to show. */
export const hasLyrics = (r: LyricsResult | null | undefined): boolean =>
  !!r && (!!r.lyrics || (Array.isArray(r.synced) && r.synced.length > 0));

/** One song's lyrics from the server (/api/lyrics). Shared by the lyrics
 *  view (hooks/useLyrics) and the copies saved with downloads
 *  (lib/offline/lyrics). Throws with a sentence the view can show. */
export async function fetchLyrics(title: string, artist: string, durationSec: number): Promise<LyricsResult> {
  const qs = new URLSearchParams({ title, artist });
  // Lets the server pick the synced lyrics of this version, not a live cut.
  if (durationSec > 0) qs.set('durationSec', String(Math.round(durationSec)));
  const res = await fetch(`/api/lyrics?${qs.toString()}`, { credentials: 'include' });
  // Not JSON is not Ember answering (a Wi-Fi sign-in page, the Funnel's
  // 502 while it restarts): the sheet says so, not "Unexpected token '<'".
  if (!res.ok) {
    if (res.status === 401) sessionExpired();
    // The server's per-member limit: say so plainly; no retry follows.
    if (res.status === 429) throw new Error(LYRICS_BUSY_MESSAGE);
    const err = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!err && GATEWAY_STATUSES.includes(res.status)) throw new Error(NO_ANSWER_MESSAGE);
    throw new Error(err?.error || res.statusText || `Request failed: ${res.status}`);
  }
  return res.json().catch(() => {
    throw new Error(NO_ANSWER_MESSAGE);
  });
}
