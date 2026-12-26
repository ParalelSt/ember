/** A link that brings a page back as it was left (the trail's Search
 *  crumb) asks for one scroll restore of that URL: the next visit to `key`
 *  scrolls the app's scroller to `top`, like a Back would
 *  (hooks/useScrollMemory reads it). It only counts for a short while, so a
 *  click that never reached the page cannot fire on a later visit. */
const WINDOW_MS = 3000;
let requested: { key: string; top: number; at: number } | null = null;

export function requestScrollRestore(key: string, top: number): void {
  requested = Number.isFinite(top) && top > 0 ? { key, top, at: Date.now() } : null;
}

/** The position asked for `key`, if any. Not cleared on read: a mount that
 *  is torn down and run again (Strict Mode) still restores. */
export function scrollRequestFor(key: string): number | undefined {
  return requested?.key === key && Date.now() - requested.at < WINDOW_MS ? requested.top : undefined;
}

/** The restore for `key` is done (or the listener took over). */
export function clearScrollRequest(key?: string): void {
  if (key === undefined || requested?.key === key) requested = null;
}
