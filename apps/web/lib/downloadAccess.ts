import 'server-only';
import { verifiedUserId } from '@/lib/auth';
import { checkRateLimit, recordRateLimitHit, rateLimitResponse, type RateLimitConfig } from '@/lib/rateLimit';

/** Who may make the host fetch a song it does not have yet (security audit
 *  2026-09-25, M2). Every such fetch is a yt-dlp run with the host's YouTube
 *  cookies, bandwidth and disk, so it takes a signed-in member, and each
 *  member has a budget. Songs already on disk stay public: the shared /track
 *  page plays them for friends who are not signed in. */

/** New fetches per member. A listener, even skipping fast, starts one per
 *  song they have never played; an offline download of a playlist starts
 *  one per missing song, a few seconds apart. */
export const NEW_FETCH_LIMITS = {
  minute: { windowMs: 60_000, max: 60 },
  hour: { windowMs: 60 * 60_000, max: 600 },
} satisfies Record<string, RateLimitConfig>;

/** The verified member behind this request, or null (signed out, a token
 *  PocketBase refuses, or PocketBase unreachable). */
export function signedInMember(): Promise<string | null> {
  return verifiedUserId();
}

/** 401 for a caller who would start a new fetch without signing in. */
export function signInToFetchResponse(): Response {
  return Response.json(
    { error: 'Sign in to play songs that are not on this server yet.', cause: 'sign-in' },
    { status: 401 },
  );
}

/** 429 when this member is over either window, else null (and the fetch is
 *  counted in both). The hour is only charged once the minute allows it. */
export function newFetchLimitResponse(userId: string): Response | null {
  const hourKey = `new-fetch:h:${userId}`;
  if (!checkRateLimit(hourKey, NEW_FETCH_LIMITS.hour, { consume: false }).ok) {
    return rateLimitResponse(hourKey, NEW_FETCH_LIMITS.hour, { consume: false });
  }
  const minute = rateLimitResponse(`new-fetch:m:${userId}`, NEW_FETCH_LIMITS.minute);
  if (minute) return minute;
  recordRateLimitHit(hourKey, NEW_FETCH_LIMITS.hour);
  return null;
}

/** "Save song file" per member (lib/saveFile): each one is a file built
 *  with ffmpeg and a whole song sent, so a budget of its own beside the
 *  new-fetch one (which a save of a song not on the host spends too). */
export const SAVE_FILE_LIMITS = {
  hour: { windowMs: 60 * 60_000, max: 30 },
  day: { windowMs: 24 * 60 * 60_000, max: 200 },
} satisfies Record<string, RateLimitConfig>;

/** Songs a member was charged for, and when: asking for the same song
 *  again within the hour (a retry, the client polling a slow build) is not
 *  another save. */
const SAVE_CHARGES_KEY = Symbol.for('ember.saveFileCharges');
const saveCharges: Map<string, number> = ((globalThis as Record<symbol, unknown>)[SAVE_CHARGES_KEY] ??= new Map<string, number>()) as Map<string, number>;

/** 429 when this member is over either save window, else null (and the
 *  save is counted in both, once per song per hour). */
export function saveFileLimitResponse(userId: string, songId: string): Response | null {
  const now = Date.now();
  const chargeKey = `${userId}\u0000${songId}`;
  const charged = saveCharges.get(chargeKey);
  if (charged !== undefined && now - charged < SAVE_FILE_LIMITS.hour.windowMs) return null;
  const dayKey = `save-file:d:${userId}`;
  if (!checkRateLimit(dayKey, SAVE_FILE_LIMITS.day, { consume: false }).ok) {
    return rateLimitResponse(dayKey, SAVE_FILE_LIMITS.day, { consume: false });
  }
  const hour = rateLimitResponse(`save-file:h:${userId}`, SAVE_FILE_LIMITS.hour);
  if (hour) return hour;
  recordRateLimitHit(dayKey, SAVE_FILE_LIMITS.day);
  if (saveCharges.size > 10_000) {
    for (const [k, at] of saveCharges) if (now - at >= SAVE_FILE_LIMITS.hour.windowMs) saveCharges.delete(k);
  }
  saveCharges.set(chargeKey, now);
  return null;
}

/** Tests only. */
export function _resetSaveCharges(): void {
  saveCharges.clear();
}
