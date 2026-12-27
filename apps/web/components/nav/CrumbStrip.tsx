'use client';

import { Fragment, useSyncExternalStore, type MouseEvent } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Eyebrow } from '@/components/page/Eyebrow';
import { getTrailOrigin, subscribeTrailOrigin } from '@/lib/inAppHistory';
import { collapseTrail, trailFor, type Crumb } from '@/lib/nav';
import { getSlotTrail, subscribeSlotTrail } from '@/lib/slotTrail';
import { requestSearchReturn } from '@/lib/searchReturn';
import { requestScrollRestore } from '@/lib/scrollRequest';
import { cn } from '@/lib/utils';

const SEPARATOR = '›';

/** The Search crumb brings the search back as it was left: from the
 *  dropdown or the phone sheet, the box with the text and the panel open,
 *  scrolled where it was (lib/searchReturn); from the Search page, that
 *  page at the same spot. Still a link to the Search page, which is where
 *  it goes when no search box is there to answer. */
function onSearchCrumb(crumb: Crumb, e: MouseEvent<HTMLAnchorElement>) {
  const search = crumb.search;
  if (!search || !crumb.href) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  if (search.from === 'overlay' && requestSearchReturn(search)) {
    e.preventDefault();
    return;
  }
  requestScrollRestore(crumb.href, search.scrollTop);
}

function CrumbItem({ crumb, last }: { crumb: Crumb; last: boolean }) {
  // A search crumb gets a little more room, so its closing quote shows.
  const width = crumb.search ? 'max-w-[30ch]' : 'max-w-[20ch]';
  const cap = last ? 'min-w-0 truncate' : cn('min-w-0 shrink truncate', width);
  if (crumb.href && !last) {
    return (
      <Link
        href={crumb.href}
        data-nav="trail"
        title={crumb.hint ?? crumb.label}
        aria-label={crumb.hint ?? crumb.label}
        onClick={crumb.search ? (e) => onSearchCrumb(crumb, e) : undefined}
        className={cn(cap, 'hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50')}
      >
        {crumb.label}
      </Link>
    );
  }
  return (
    <span
      className={cn(cap, last && 'shrink-0')}
      title={crumb.hint ?? (last ? undefined : crumb.label)}
      aria-current={last ? 'page' : undefined}
    >
      {crumb.label}
    </span>
  );
}

/** The page's trail in one fixed row under the top bar, plain small caps on
 *  the page's own background. It starts at Home, then where the trip began
 *  (a tab, a search, a list page; lib/inAppHistory), then the page's place
 *  under its artist and album. A desktop shows the whole trail (more than
 *  five crumbs fold the middle into "…"); a phone shows only "‹ Parent".
 *  Draws nothing on a page with no trail. `desktop` comes from the shell,
 *  which mounts one row per form factor. Nothing here is a back button: it
 *  is a label that links. */
export function CrumbStrip({ desktop }: { desktop: boolean }) {
  const pathname = usePathname();
  const trail = useSyncExternalStore(subscribeSlotTrail, getSlotTrail, () => null);
  // A browser-tab fact, so the server (and the first client render) has
  // none: it joins in after hydration instead of mismatching.
  const origin = useSyncExternalStore(subscribeTrailOrigin, getTrailOrigin, () => null);
  // The last crumb is the page's own name, its type word until that is known.
  const current = trail ? trail.title?.trim() || trail.eyebrow : '';
  const crumbs = trail ? trailFor(pathname, current, trail.facts, origin) : [];
  if (crumbs.length < 2) return null;
  const shown = desktop ? collapseTrail(crumbs) : [crumbs[crumbs.length - 2]];
  return (
    <nav
      aria-label="Where you are"
      data-testid="eyebrow-trail"
      // The phone row sits outside <main>: its padding matches main's, so
      // the text starts on the page content's left edge.
      className={desktop ? 'relative z-10 mb-stack' : 'px-page pt-cluster'}
    >
      <Eyebrow className="flex min-w-0 items-center gap-cluster whitespace-nowrap">
        {!desktop && <span aria-hidden="true" className="shrink-0">‹</span>}
        {shown.map((crumb, i) => (
          <Fragment key={i}>
            {i > 0 ? <span aria-hidden="true" className="shrink-0">{SEPARATOR}</span> : null}
            <CrumbItem crumb={crumb} last={desktop && i === shown.length - 1} />
          </Fragment>
        ))}
      </Eyebrow>
    </nav>
  );
}
