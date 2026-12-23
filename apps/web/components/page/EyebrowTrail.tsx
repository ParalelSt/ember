'use client';

import { Fragment, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Eyebrow } from '@/components/page/Eyebrow';
import { getTrailOrigin, subscribeTrailOrigin } from '@/lib/inAppHistory';
import { collapseTrail, trailFor, type Crumb, type TrailFacts } from '@/lib/nav';
import { getCrumbStyle, publishSlotTrail, subscribeCrumbStyle, type CrumbStyle } from '@/lib/crumbStyle';
import { cn } from '@/lib/utils';

const SEPARATOR = '›';

/** The origin is a browser-tab fact, so the server (and the first client
 *  render) has none: it joins in after hydration, like the player's
 *  saved state, instead of mismatching. */
function useTrailOrigin(): string | null {
  return useSyncExternalStore(subscribeTrailOrigin, getTrailOrigin, () => null);
}

/** TEMPORARY design preview (lib/crumbStyle): which placement this device
 *  shows. The server and the first client render say `default`. */
export function useCrumbStyle(): CrumbStyle {
  return useSyncExternalStore(subscribeCrumbStyle, getCrumbStyle, () => 'default');
}

/** The page's trail, or fewer than two crumbs where it has none. */
export function useTrailCrumbs(eyebrow: string, facts?: TrailFacts): Crumb[] {
  const pathname = usePathname();
  const origin = useTrailOrigin();
  return trailFor(pathname, eyebrow, facts, origin);
}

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

export function Trail({ crumbs, className }: { crumbs: Crumb[]; className?: string }) {
  return (
    <Eyebrow className={cn('flex min-w-0 items-center gap-cluster whitespace-nowrap', className)}>
      {crumbs.map((crumb, i) => (
        <Fragment key={i}>
          {i > 0 ? <span aria-hidden="true" className="shrink-0">{SEPARATOR}</span> : null}
          <CrumbItem crumb={crumb} last={i === crumbs.length - 1} />
        </Fragment>
      ))}
    </Eyebrow>
  );
}

/** The small label above a hero title, as tappable crumbs ("Library ›
 *  Playlist", "Search › Artist › Album"). A desktop shows the whole trail
 *  (more than three crumbs fold the middle into "…"); a phone shows one
 *  parent and the page's own label. Pages with no trail keep the plain
 *  eyebrow. Nothing here is a back button: it is a label that links. */
export function EyebrowTrail({ eyebrow, facts }: { eyebrow: string; facts?: TrailFacts }) {
  const style = useCrumbStyle();
  const crumbs = useTrailCrumbs(eyebrow, facts);
  const factsKey = JSON.stringify(facts ?? null);
  // Preview a, c and d draw the trail in a shell slot (components/nav/CrumbSlot).
  const inShell = style === 'a' || style === 'c' || style === 'd';
  useEffect(() => {
    if (!inShell) return;
    return publishSlotTrail({ eyebrow, facts: JSON.parse(factsKey) ?? undefined });
  }, [inShell, eyebrow, factsKey]);
  if (style !== 'default' || crumbs.length < 2) return <Eyebrow>{eyebrow}</Eyebrow>;
  return (
    <nav aria-label="Where you are" data-testid="eyebrow-trail">
      <Trail crumbs={collapseTrail(crumbs)} className="max-md:hidden" />
      <Trail crumbs={crumbs.slice(-2)} className="md:hidden" />
    </nav>
  );
}

/** The phone's one crumb in the preview styles: the parent, as "‹ Parent"
 *  (no "‹" beside a back button, which already points back). */
export function ParentCrumb({ crumbs, chevron = true, className }: { crumbs: Crumb[]; chevron?: boolean; className?: string }) {
  const parent = crumbs[crumbs.length - 2];
  if (!parent) return null;
  return (
    <span className={cn('flex min-w-0 items-center gap-inset whitespace-nowrap', className)}>
      {chevron ? <span aria-hidden="true" className="shrink-0">‹</span> : null}
      <CrumbItem crumb={parent} last={false} />
    </span>
  );
}

/** TEMPORARY design preview b: the trail as the hero's first line, above
 *  the cover, the same block gap on every page. Any other style returns the
 *  header untouched, so the shipped DOM does not change. */
export function HeroTrailFrame({ eyebrow, facts, children }: { eyebrow: string; facts?: TrailFacts; children: ReactNode }) {
  const style = useCrumbStyle();
  const crumbs = useTrailCrumbs(eyebrow, facts);
  if (style !== 'b' || crumbs.length < 2) return <>{children}</>;
  return (
    <div data-crumb-slot="hero">
      <nav aria-label="Where you are" data-testid="eyebrow-trail" className="mb-block">
        <Trail crumbs={collapseTrail(crumbs)} className="max-md:hidden" />
        <Eyebrow className="md:hidden">
          <ParentCrumb crumbs={crumbs} />
        </Eyebrow>
      </nav>
      {children}
    </div>
  );
}
