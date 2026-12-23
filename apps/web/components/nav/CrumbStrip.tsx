'use client';

import { Fragment, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Eyebrow } from '@/components/page/Eyebrow';
import { getTrailOrigin, subscribeTrailOrigin } from '@/lib/inAppHistory';
import { collapseTrail, trailFor, type Crumb } from '@/lib/nav';
import { getSlotTrail, subscribeSlotTrail } from '@/lib/slotTrail';
import { cn } from '@/lib/utils';

const SEPARATOR = '›';

function CrumbItem({ crumb, last }: { crumb: Crumb; last: boolean }) {
  const cap = last ? 'min-w-0 truncate' : 'min-w-0 max-w-[20ch] shrink truncate';
  if (crumb.href && !last) {
    return (
      <Link
        href={crumb.href}
        data-nav="trail"
        title={crumb.label}
        aria-label={crumb.label}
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
 *  the page's own background. A desktop shows the whole trail (more than
 *  three crumbs fold the middle into "…"); a phone shows only "‹ Parent".
 *  Draws nothing on a page with no trail. `desktop` comes from the shell,
 *  which mounts one row per form factor. Nothing here is a back button: it
 *  is a label that links. */
export function CrumbStrip({ desktop }: { desktop: boolean }) {
  const pathname = usePathname();
  const trail = useSyncExternalStore(subscribeSlotTrail, getSlotTrail, () => null);
  // A browser-tab fact, so the server (and the first client render) has
  // none: it joins in after hydration instead of mismatching.
  const origin = useSyncExternalStore(subscribeTrailOrigin, getTrailOrigin, () => null);
  const crumbs = trail ? trailFor(pathname, trail.eyebrow, trail.facts, origin) : [];
  if (crumbs.length < 2) return null;
  const shown = desktop ? collapseTrail(crumbs) : [crumbs[crumbs.length - 2]];
  return (
    <nav
      aria-label="Where you are"
      data-testid="eyebrow-trail"
      // The phone row sits outside <main>: its padding matches main's, so
      // the text starts on the page content's left edge.
      className={desktop ? 'mb-stack' : 'px-page pt-cluster'}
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
