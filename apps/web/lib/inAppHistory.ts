import { isListPage, isTrailOrigin, isTripStep, trailOriginFor, type TrailOrigin } from '@/lib/nav';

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

const TRIP_KEY = 'ember.trail.trip';
const originListeners = new Set<() => void>();

/** The trip on screen: where it began (lib/nav's TrailOrigin), the second
 *  crumb of every trail after Home. Kept in memory (one object, so
 *  useSyncExternalStore sees a stable value) and per browser tab in
 *  sessionStorage, so a reload keeps it. `undefined` until first read. */
let trip: TrailOrigin | null | undefined;

function readTrip(): TrailOrigin | null {
  if (trip !== undefined) return trip;
  try {
    const raw = sessionStorage.getItem(TRIP_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    trip = isTrailOrigin(parsed) ? parsed : null;
  } catch {
    trip = null;
  }
  return trip;
}

function setTrip(next: TrailOrigin): void {
  if (JSON.stringify(readTrip()) === JSON.stringify(next)) return;
  trip = next;
  try {
    sessionStorage.setItem(TRIP_KEY, JSON.stringify(next));
  } catch {
    /* no storage: memory only */
  }
  originListeners.forEach((fn) => fn());
}

/** Where the trip on screen began, or null (a deep link, a fresh tab). */
export function getTrailOrigin(): TrailOrigin | null {
  return readTrip();
}

/** For useSyncExternalStore. */
export function subscribeTrailOrigin(fn: () => void): () => void {
  originListeners.add(fn);
  return () => void originListeners.delete(fn);
}

/** The page a search result was opened onto: the shell's own note of that
 *  same page must not replace the search with "came from a playlist". */
let searchLanding: string | null = null;

/** The listener left a search by opening one of its results: a new trip
 *  that starts at that search. `landing` is the page the result opened (the
 *  dropdown and the phone sheet know it), null from the full Search page. */
export function startSearchTrip(
  search: { query: string; from: 'overlay' | 'page'; scrollTop: number },
  landing: string | null = null,
): void {
  // A tab is never a search result: the panel was open while the listener
  // went to a tab some other way (the keyboard), which starts its own trip.
  if (landing && trailOriginFor(landing)) return;
  searchLanding = landing;
  setTrip({
    kind: 'search',
    query: search.query.trim(),
    from: search.from,
    scrollTop: Number.isFinite(search.scrollTop) ? Math.max(0, Math.round(search.scrollTop)) : 0,
  });
}

/** List pages' names, by path, so a trip that starts at one can say which. */
const PAGE_TITLES_MAX = 20;
const pageTitles = new Map<string, string>();

/** A page's header named it (components/page/EyebrowTrail). */
export function notePageTitle(pathname: string | null | undefined, title: string | null | undefined): void {
  const t = title?.trim();
  if (!pathname || !t || !isListPage(pathname)) return;
  pageTitles.delete(pathname);
  pageTitles.set(pathname, t);
  while (pageTitles.size > PAGE_TITLES_MAX) pageTitles.delete(pageTitles.keys().next().value as string);
}

/** A trip starts where the listener chose to go: a tab (the sidebar, the
 *  bottom bar) or a list page an album, artist or song was opened from.
 *  Every other step (an album from an artist, a crumb of the trail) keeps
 *  the trip it is part of. */
function noteTrip(pathname: string, previous: string | null): void {
  const landedFromSearch = searchLanding === pathname;
  searchLanding = null;
  const tab = trailOriginFor(pathname);
  if (tab) {
    setTrip({ kind: 'tab', href: tab });
    return;
  }
  if (landedFromSearch || !previous || previous === pathname) return;
  if (isTripStep(pathname) && isListPage(previous)) {
    const label = pageTitles.get(previous);
    if (label) setTrip({ kind: 'page', href: previous, label });
  }
}

let lastPath: string | null = null;
let movedInApp = false;

/** The app shell saw this page. Called on every pathname change. */
export function notePathname(pathname: string | null): void {
  if (!pathname) return;
  noteTrip(pathname, lastPath);
  if (lastPath !== null && pathname !== lastPath) movedInApp = true;
  lastPath = pathname;
}

/** For tests: forget the pages seen. */
export function resetInAppHistory(): void {
  lastPath = null;
  movedInApp = false;
  trip = undefined;
  searchLanding = null;
  pageTitles.clear();
  try {
    sessionStorage.removeItem(TRIP_KEY);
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
