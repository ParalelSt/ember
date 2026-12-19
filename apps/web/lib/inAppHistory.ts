import { trailOriginFor } from '@/lib/nav';

/** Leaving a page the way the listener came in: Back to the page before
 *  when that page was Ember's, else home. A plain `history.length > 1`
 *  cannot tell: a tab page opened from a link or a bookmark has the site
 *  the listener came from behind it, and Back would leave Ember.
 *
 *  Where the browser has the Navigation API it answers directly
 *  (`navigation.canGoBack` only counts this site's own entries). Elsewhere
 *  the app shell notes every page it shows (`notePathname`, from the
 *  player bar), and a page reached after another one was seen here was
 *  reached from inside Ember. */

const ORIGIN_KEY = 'ember.trail.origin';
const originListeners = new Set<() => void>();

/** Opening a tab (Home, Search, Library, Radio) is "where I am coming from"
 *  for the pages opened from it, so the eyebrow trail can start there. Kept
 *  per browser tab (sessionStorage) so a reload keeps it; opening a tab
 *  again replaces it, so it cannot go stale. Pages below a tab leave it. */
function noteOrigin(pathname: string): void {
  const tab = trailOriginFor(pathname);
  if (!tab) return;
  try {
    if (sessionStorage.getItem(ORIGIN_KEY) === tab) return;
    sessionStorage.setItem(ORIGIN_KEY, tab);
  } catch {
    return;
  }
  originListeners.forEach((fn) => fn());
}

/** The tab the listener last opened, or null (deep link, fresh tab). */
export function getTrailOrigin(): string | null {
  try {
    return trailOriginFor(sessionStorage.getItem(ORIGIN_KEY));
  } catch {
    return null;
  }
}

/** For useSyncExternalStore. */
export function subscribeTrailOrigin(fn: () => void): () => void {
  originListeners.add(fn);
  return () => void originListeners.delete(fn);
}

let lastPath: string | null = null;
let movedInApp = false;

/** The app shell saw this page. Called on every pathname change. */
export function notePathname(pathname: string | null): void {
  if (!pathname) return;
  noteOrigin(pathname);
  if (lastPath !== null && pathname !== lastPath) movedInApp = true;
  lastPath = pathname;
}

/** For tests: forget the pages seen. */
export function resetInAppHistory(): void {
  lastPath = null;
  movedInApp = false;
  try {
    sessionStorage.removeItem(ORIGIN_KEY);
  } catch {
    /* no storage */
  }
  originListeners.forEach((fn) => fn());
}

/** Is the entry before this one an Ember page? */
export function canGoBackInApp(): boolean {
  if (typeof window !== 'undefined') {
    const nav = (window as unknown as { navigation?: { canGoBack?: unknown } }).navigation;
    if (typeof nav?.canGoBack === 'boolean') return nav.canGoBack;
  }
  return movedInApp;
}

/** Close the page on screen: Back when the listener came from inside
 *  Ember, else `fallbackHref` (home unless the page names a parent). */
export function leavePage(router: { back(): void; push(href: string): void }, fallbackHref = '/'): void {
  if (canGoBackInApp()) router.back();
  else router.push(fallbackHref);
}
