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

/** One step of an eyebrow trail. `href` is null for the page on screen and
 *  for a name we know but cannot link (no id). */
export interface Crumb {
  label: string;
  href: string | null;
  /** On the collapsed "…": the names it stands for. */
  hint?: string;
}

/** The tabs a trail can name as "where you came from". Settings is left out:
 *  nobody reaches an album "from Settings". */
export const TRAIL_ORIGINS: readonly NavItem[] = BASE_NAV.filter((n) => n.href !== '/settings');

/** The tab href if it can be a trail origin, else null. */
export function trailOriginFor(href: string | null | undefined): string | null {
  return TRAIL_ORIGINS.find((n) => n.href === href)?.href ?? null;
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

function tabCrumb(href: string): Crumb {
  const tab = BASE_NAV.find((n) => n.href === href) ?? BASE_NAV[0];
  return { label: tab.label, href: tab.href };
}

function namedCrumb(kind: 'artist' | 'album', fact: { id?: string | null; name: string } | null | undefined): Crumb[] {
  const label = fact?.name?.trim();
  if (!label) return [];
  return [{ label, href: fact?.id ? `/${kind}/${fact.id}` : null }];
}

/** The eyebrow trail for a page: a fixed hierarchy (Album under its Artist,
 *  Playlist under Library) whose first crumb is the tab the listener came
 *  from (`origin`, an href from `trailOriginFor`), or the hierarchy's natural
 *  root when there is none (a deep link, a reload in a fresh tab). `current`
 *  is the page's own eyebrow word and always ends the trail. Empty for pages
 *  with no trail (tabs, Settings, Admin, What's new), so the caller falls
 *  back to the plain eyebrow. Lives beside BACK_ROUTES so the two agree. */
export function trailFor(
  pathname: string | null,
  current: string,
  facts: TrailFacts = {},
  origin: string | null = null,
): Crumb[] {
  const kind = pathname ? TRAIL_KINDS.find((r) => r.match.test(pathname))?.kind : undefined;
  if (!kind) return [];
  const end: Crumb = { label: current, href: null };
  const from = tabCrumb(trailOriginFor(origin) ?? '/');
  switch (kind) {
    case 'library':
      return [tabCrumb('/library'), end];
    case 'generated':
      return [from, end];
    case 'artist':
      // From Home it adds nothing: the plain eyebrow already says "Artist".
      return from.href === '/' ? [end] : [from, end];
    case 'album':
      return [from, ...namedCrumb('artist', facts.artist), end];
    case 'track':
      return [from, ...namedCrumb('artist', facts.artist), ...namedCrumb('album', facts.album), end];
  }
}

/** More than `max` crumbs: keep the first and the last, fold the middle
 *  into one "…" (its names in `hint`). */
export function collapseTrail(crumbs: Crumb[], max = 3): Crumb[] {
  if (crumbs.length <= max) return crumbs;
  const middle = crumbs.slice(1, -1);
  return [crumbs[0], { label: '…', href: null, hint: middle.map((c) => c.label).join(' › ') }, crumbs[crumbs.length - 1]];
}
