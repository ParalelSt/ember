'use client';

import { useSyncExternalStore } from 'react';
import Link from 'next/link';
import { Eyebrow } from '@/components/page/Eyebrow';
import { ParentCrumb, Trail, useCrumbStyle, useTrailCrumbs } from '@/components/page/EyebrowTrail';
import { RouteBackButton } from '@/components/nav/RouteBackButton';
import { collapseTrail, type Crumb } from '@/lib/nav';
import { crumbSlotFor, getSlotTrail, subscribeSlotTrail, type CrumbSlotName, type SlotTrail } from '@/lib/crumbStyle';
import { cn } from '@/lib/utils';

/** TEMPORARY design preview (lib/crumbStyle): the shell places the eyebrow
 *  trail can move to, so it sits in the same spot on every page. Each slot
 *  draws only when the chosen style uses it and the page on screen has a
 *  trail (its CollectionHeader publishes one); otherwise nothing. */

function useSlotTrail(): SlotTrail | null {
  return useSyncExternalStore(subscribeSlotTrail, getSlotTrail, () => null);
}

/** The crumbs for `at`, or null when this slot is not the chosen one. */
function useSlotCrumbs(at: CrumbSlotName, desktop: boolean): Crumb[] | null {
  const style = useCrumbStyle();
  const trail = useSlotTrail();
  const crumbs = useTrailCrumbs(trail?.eyebrow ?? '', trail?.facts);
  if (!trail || crumbSlotFor(style, desktop) !== at || crumbs.length < 2) return null;
  return crumbs;
}

/** `endsAtPage`: the last chip is the page on screen (a label, not a link).
 *  The phone's lone parent chip is a link, with a "‹" in front. */
function Chips({ crumbs, endsAtPage }: { crumbs: Crumb[]; endsAtPage: boolean }) {
  return (
    <ol className="flex min-w-0 items-center gap-cluster">
      {crumbs.map((c, i) => {
        const last = endsAtPage && i === crumbs.length - 1;
        const chip = 'min-w-0 max-w-[20ch] truncate rounded-full px-row py-inset text-xs font-medium';
        return (
          <li key={i} className="min-w-0 shrink">
            {c.href && !last ? (
              <Link href={c.href} data-nav="trail" title={c.label} className={cn(chip, 'block bg-secondary text-foreground hover:bg-accent')}>
                {endsAtPage ? c.label : `‹ ${c.label}`}
              </Link>
            ) : (
              <span aria-current={last ? 'page' : undefined} title={c.hint ?? c.label} className={cn(chip, 'block border border-border text-muted-foreground')}>
                {c.label}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function SlotBody({ crumbs, desktop, chips }: { crumbs: Crumb[]; desktop: boolean; chips?: boolean }) {
  if (chips) return <Chips crumbs={desktop ? collapseTrail(crumbs) : crumbs.slice(-2, -1)} endsAtPage={desktop} />;
  if (desktop) return <Trail crumbs={collapseTrail(crumbs)} />;
  return (
    <Eyebrow>
      <ParentCrumb crumbs={crumbs} />
    </Eyebrow>
  );
}

/** `desktop` comes from the shell (it mounts one strip per form factor).
 *  a: a slim strip under the top bar. Phone: full width on the bar's own
 *  fill, right under it. Desktop: the first line of the content column. */
export function CrumbStrip({ desktop }: { desktop: boolean }) {
  const crumbs = useSlotCrumbs('strip', desktop);
  if (!crumbs) return null;
  return (
    <nav
      aria-label="Where you are"
      data-crumb-slot="strip"
      data-testid="eyebrow-trail"
      className={cn(desktop ? 'mb-stack border-b border-border pb-cluster' : 'border-b border-sidebar-border bg-sidebar px-page py-cluster')}
    >
      <SlotBody crumbs={crumbs} desktop={desktop} />
    </nav>
  );
}

/** d (desktop): a row of chips, the first line of the content column. */
export function CrumbChipsRow() {
  const crumbs = useSlotCrumbs('content', true);
  if (!crumbs) return null;
  return (
    <nav aria-label="Where you are" data-crumb-slot="content" data-testid="eyebrow-trail" className="mb-stack">
      <SlotBody crumbs={crumbs} desktop chips />
    </nav>
  );
}

/** `placement` is the shell's: `topbar` is the desktop bar, `page` the
 *  phone's back row. The back button, with the trail beside it where the style says so:
 *  c on both (desktop top bar, phone back row), d on a phone (one chip).
 *  Anywhere else it is the plain RouteBackButton, unchanged. */
export function BackWithCrumbs({ placement }: { placement: 'topbar' | 'page' }) {
  const style = useCrumbStyle();
  const at: CrumbSlotName = placement === 'topbar' ? 'topbar' : 'back-row';
  const crumbs = useSlotCrumbs(at, placement === 'topbar');
  if (!crumbs) return <RouteBackButton placement={placement} />;
  return (
    <div className={cn('flex min-w-0 shrink items-center gap-row', placement === 'page' && 'mb-block')}>
      <RouteBackButton placement="topbar" />
      <nav aria-label="Where you are" data-crumb-slot={at} data-testid="eyebrow-trail" className="min-w-0">
        {style === 'd' ? (
          // d on a phone (d's desktop slot is CrumbChipsRow).
          <SlotBody crumbs={crumbs} desktop={false} chips />
        ) : placement === 'topbar' ? (
          <Trail crumbs={collapseTrail(crumbs)} className="text-sm normal-case tracking-normal" />
        ) : (
          <Eyebrow className="text-sm normal-case tracking-normal">
            <ParentCrumb crumbs={crumbs} chevron={false} />
          </Eyebrow>
        )}
      </nav>
    </div>
  );
}
