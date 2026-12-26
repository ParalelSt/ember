/** The top nav's links, one place instead of copied into Sidebar and
 *  Drawer. Icons are referenced by name, not by component, so this file
 *  stays free of React and Next like the rest of lib/ (a plain Node test
 *  can import it); NavLinks maps names to icon components. */
export type NavIcon = 'home' | 'search' | 'library' | 'radio' | 'settings' | 'admin';

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
}

export const BASE_NAV: NavItem[] = [
  { href: '/', label: 'Home', icon: 'home' },
  { href: '/search', label: 'Search', icon: 'search' },
  { href: '/library', label: 'Library', icon: 'library' },
  { href: '/radio', label: 'Radio', icon: 'radio' },
  { href: '/settings', label: 'Settings', icon: 'settings' },
];

export const ADMIN_NAV_ITEM: NavItem = { href: '/admin', label: 'Admin', icon: 'admin' };

/** Exact-match Home and Library so a sub-route (e.g. /library/liked)
 *  doesn't also highlight the parent link; everything else matches by
 *  prefix (e.g. /settings/profile keeps Settings active). */
export function isNavActive(href: string, pathname: string): boolean {
  if (href === '/' || href === '/library') return pathname === href;
  return pathname.startsWith(href);
}

/** A sub page's back control: where it goes when the page before was not
 *  Ember's, and whether the page draws it itself on a phone. */
export interface BackRoute {
  fallbackHref: string;
  /** False where the page already has its own phone back (Settings'
   *  section header, the What's new entry bar). */
  phone: boolean;
}

/** The sub pages that get the shared back button: in the desktop top bar
 *  beside the search box, and at the top left of the page on a phone. The
 *  tabs (Home, Search, Library, Radio, Settings, What's new, Admin) never
 *  do, nor do pages that carry their own back in a different shape (the
 *  guitar tab stage, the transfer wizard's bar, Admin's section bar). */
const BACK_ROUTES: { match: RegExp; fallbackHref: string; phone?: false }[] = [
  { match: /^\/playlist\/[^/]+/, fallbackHref: '/library' },
  { match: /^\/library\/(liked|recent)\/?$/, fallbackHref: '/library' },
  { match: /^\/album\/[^/]+/, fallbackHref: '/' },
  { match: /^\/artist\/[^/]+/, fallbackHref: '/' },
  { match: /^\/track\/[^/]+/, fallbackHref: '/' },
  { match: /^\/chart\/[^/]+/, fallbackHref: '/' },
  { match: /^\/mix\/[^/]+/, fallbackHref: '/' },
  { match: /^\/settings\/[^/]+/, fallbackHref: '/settings', phone: false },
  { match: /^\/whats-new\/[^/]+/, fallbackHref: '/whats-new', phone: false },
];

/** The back button this page gets, or null for a top level page. */
export function backRouteFor(pathname: string | null): BackRoute | null {
  if (!pathname) return null;
  const rule = BACK_ROUTES.find((r) => r.match.test(pathname));
  return rule ? { fallbackHref: rule.fallbackHref, phone: rule.phone !== false } : null;
}

/** Where a trip began when it began at a search: the text, which box it
 *  was typed in (the top bar's dropdown or the phone sheet, both
 *  `overlay`, or the full Search page), and how far down its results were
 *  scrolled when the listener opened one. */
export interface SearchTrailOrigin {
  kind: 'search';
  query: string;
  from: 'overlay' | 'page';
  scrollTop: number;
}

/** Where the trip on screen began, the trail's second crumb (after Home):
 *  a tab, a search, or a page with a name (a playlist, a chart, a mix). A
 *  new search, a tab or a list page starts a new trip; pages opened from
 *  there (and the trail's own crumbs) keep it. */
export type TrailOrigin =
  | { kind: 'tab'; href: string }
  | SearchTrailOrigin
  | { kind: 'page'; href: string; label: string };

/** One step of an eyebrow trail. `href` is null for the page on screen and
 *  for a name we know but cannot link (no id). */
export interface Crumb {
  label: string;
  href: string | null;
  /** The full text for the tooltip: on the collapsed "…" the names it
   *  stands for, on a search crumb the whole query. */
  hint?: string;
  /** On the search crumb: the search to bring back. */
  search?: SearchTrailOrigin;
}

/** The tabs a trail can name as "where you came from". Settings is left out:
 *  nobody reaches an album "from Settings". */
export const TRAIL_ORIGINS: readonly NavItem[] = BASE_NAV.filter((n) => n.href !== '/settings');

/** The tab href if it can be a trail origin, else null. */
export function trailOriginFor(href: string | null | undefined): string | null {
  return TRAIL_ORIGINS.find((n) => n.href === href)?.href ?? null;
}

/** A long query is cut to this many characters on the crumb (the tooltip
 *  has it whole), so the closing quote stays on screen. */
export const SEARCH_CRUMB_MAX = 18;

/** `Search "toxic"`, or plain `Search` for an empty box. */
export function searchCrumbLabel(query: string): string {
  const q = query.trim();
  if (!q) return 'Search';
  const shown = q.length > SEARCH_CRUMB_MAX ? `${q.slice(0, SEARCH_CRUMB_MAX - 1).trimEnd()}…` : q;
  return `Search "${shown}"`;
}

/** The full Search page for a query; also the key its scroll position is
 *  kept under (hooks/useScrollMemory). */
export function searchPageHref(query: string): string {
  return `/search?q=${encodeURIComponent(query.trim())}`;
}

/** A value read back from storage is a well formed origin. */
export function isTrailOrigin(value: unknown): value is TrailOrigin {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  switch (v.kind) {
    case 'tab':
      return trailOriginFor(v.href as string) !== null;
    case 'search':
      return (
        typeof v.query === 'string' &&
        (v.from === 'overlay' || v.from === 'page') &&
        typeof v.scrollTop === 'number' &&
        Number.isFinite(v.scrollTop)
      );
    case 'page':
      return typeof v.href === 'string' && isListPage(v.href) && typeof v.label === 'string' && !!v.label.trim();
    default:
      return false;
  }
}

export interface TrailFacts {
  artist?: { id?: string | null; name: string } | null;
  album?: { id?: string | null; name: string } | null;
}

type TrailKind = 'library' | 'generated' | 'album' | 'artist' | 'track';

const TRAIL_KINDS: { match: RegExp; kind: TrailKind }[] = [
  { match: /^\/playlist\/[^/]+/, kind: 'library' },
  { match: /^\/library\/(liked|recent)\/?$/, kind: 'library' },
  { match: /^\/(chart|mix)\/[^/]+/, kind: 'generated' },
  { match: /^\/album\/[^/]+/, kind: 'album' },
  { match: /^\/artist\/[^/]+/, kind: 'artist' },
  { match: /^\/track\/[^/]+/, kind: 'track' },
];

function kindOf(pathname: string | null | undefined): TrailKind | undefined {
  return pathname ? TRAIL_KINDS.find((r) => r.match.test(pathname))?.kind : undefined;
}

/** A list page (a playlist, Liked, Recent, a chart, a mix): what a trip
 *  can start from besides a tab or a search. */
export function isListPage(pathname: string | null | undefined): boolean {
  const kind = kindOf(pathname);
  return kind === 'library' || kind === 'generated';
}

/** An album, artist or song page: a step inside a trip. */
export function isTripStep(pathname: string | null | undefined): boolean {
  const kind = kindOf(pathname);
  return kind === 'album' || kind === 'artist' || kind === 'track';
}

function tabCrumb(href: string): Crumb {
  const tab = BASE_NAV.find((n) => n.href === href) ?? BASE_NAV[0];
  return { label: tab.label, href: tab.href };
}

function namedCrumb(kind: 'artist' | 'album', fact: { id?: string | null; name: string } | null | undefined): Crumb[] {
  const label = fact?.name?.trim();
  if (!label) return [];
  return [{ label, href: fact?.id ? `/${kind}/${fact.id}` : null }];
}

/** The crumb the trip's origin adds after Home: none for Home itself or no
 *  origin (a deep link, a fresh tab). `origin` may also be a bare tab href. */
function originCrumbs(origin: TrailOrigin | string | null, pathname: string): Crumb[] {
  const o: TrailOrigin | null = typeof origin === 'string' ? { kind: 'tab', href: origin } : origin;
  if (!o || !isTrailOrigin(o)) return [];
  switch (o.kind) {
    case 'tab':
      return o.href === '/' ? [] : [tabCrumb(o.href)];
    case 'search': {
      const q = o.query.trim();
      return [{ label: searchCrumbLabel(q), href: searchPageHref(q), hint: q ? `Search "${q}"` : undefined, search: o }];
    }
    case 'page':
      // Never the page itself: a chart opened again from a song of its own.
      return o.href === pathname ? [] : [{ label: o.label.trim(), href: o.href }];
  }
}

/** The eyebrow trail for a page. Always starts at Home; then where the trip
 *  began (`origin`: a tab, a search, a playlist or chart page; nothing more
 *  for Home or none); then the fixed hierarchy (an album under its artist, a
 *  song under its artist and album). Library pages always hang under
 *  Library. `current` is the page's own name (or its type word while that is
 *  not known) and ends the trail. Empty for pages with no trail (tabs,
 *  Settings, Admin, What's new), so the caller draws nothing. Lives beside
 *  BACK_ROUTES so the two agree. */
export function trailFor(
  pathname: string | null,
  current: string,
  facts: TrailFacts = {},
  origin: TrailOrigin | string | null = null,
): Crumb[] {
  const kind = kindOf(pathname);
  if (!kind || !pathname) return [];
  const home = tabCrumb('/');
  const end: Crumb = { label: current, href: null };
  if (kind === 'library') return [home, tabCrumb('/library'), end];
  const from = originCrumbs(origin, pathname);
  switch (kind) {
    case 'generated':
    case 'artist':
      return [home, ...from, end];
    case 'album':
      return [home, ...from, ...namedCrumb('artist', facts.artist), end];
    case 'track':
      return [home, ...from, ...namedCrumb('artist', facts.artist), ...namedCrumb('album', facts.album), end];
  }
}

/** More than `max` crumbs: keep where the trip began (the first two) and
 *  the last two, fold the middle into one "…" (its names in `hint`). */
export function collapseTrail(crumbs: Crumb[], max = 5): Crumb[] {
  if (crumbs.length <= max) return crumbs;
  const middle = crumbs.slice(2, -2);
  return [
    crumbs[0],
    crumbs[1],
    { label: '…', href: null, hint: middle.map((c) => c.label).join(' › ') },
    ...crumbs.slice(-2),
  ];
}
