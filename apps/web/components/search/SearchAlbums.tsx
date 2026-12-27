'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Artwork } from '@/components/primitives/Artwork';
import { AlbumIcon } from '@/components/icons';
import { SectionHeader } from '@/components/page/SectionHeader';
import { cn } from '@/lib/utils';
import { ALBUMS_SHOWN, QUICK_ALBUMS } from '@/lib/search/view';
import type { SearchAlbum } from '@/lib/search/types';

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** Where an album opens: the album page, by its YouTube Music browse id. */
export const albumHref = (a: SearchAlbum) => `/album/${encodeURIComponent(a.id)}`;

/** "Artist · Year", leaving out whichever is missing. */
export function albumByline(a: SearchAlbum): string {
  return [a.artist, a.year ? String(a.year) : null].filter(Boolean).join(' · ');
}

function Cover({ a, className, iconClass }: { a: SearchAlbum; className: string; iconClass: string }) {
  return (
    <Artwork src={a.artworkUrl} alt="" loading="lazy" className={cn('grid shrink-0 place-items-center bg-art text-foreground/30', className)}>
      <AlbumIcon className={iconClass} />
    </Artwork>
  );
}

/** The search page's Albums (owner's pick, 2026-12-24): a grid of square
 *  covers, the title and "Artist · Year" under each, 2 across on a phone
 *  and 4 on a desktop window. The first ALBUMS_SHOWN show; "Show all"
 *  opens the rest in place (and "Show less" folds them back).
 *
 *  `heading`: `section` is the desktop page's section title (as Artists and
 *  Songs there have), `label` the small caps label of the phone list (as
 *  its Artists have). */
export function SearchAlbumGrid({
  albums,
  columns,
  heading = 'label',
}: {
  albums: SearchAlbum[];
  columns: 2 | 4;
  heading?: 'section' | 'label';
}) {
  const [expanded, setExpanded] = useState(false);
  const more = albums.length > ALBUMS_SHOWN;
  const shown = expanded ? albums : albums.slice(0, ALBUMS_SHOWN);
  const toggle = more ? (
    <button
      type="button"
      onClick={() => setExpanded((v) => !v)}
      aria-expanded={expanded}
      data-testid="search-albums-toggle"
      className={cn(
        'shrink-0 whitespace-nowrap rounded-sm text-sm font-bold text-muted-foreground transition-colors hover:text-foreground hover:underline',
        FOCUS,
      )}
    >
      {expanded ? 'Show less' : 'Show all'}
    </button>
  ) : undefined;

  return (
    <section aria-label="Albums" data-testid="search-albums" data-layout="grid" className="py-cluster">
      {heading === 'section' ? (
        <SectionHeader title="Albums" action={toggle} className="px-row pb-inset" />
      ) : (
        <div className="flex items-baseline justify-between gap-row px-row pb-inset">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Albums</h3>
          {toggle}
        </div>
      )}
      <div className={cn('grid gap-inset', columns === 4 ? 'grid-cols-4' : 'grid-cols-2')}>
        {shown.map((a) => (
          <Link
            key={a.id}
            href={albumHref(a)}
            data-testid="search-album-card"
            className={cn('flex min-w-0 flex-col gap-cluster rounded-md p-cluster transition-colors hover:bg-card', FOCUS)}
          >
            <Cover a={a} className="aspect-square w-full rounded-md" iconClass="h-10 w-10" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-semibold">{a.title}</span>
              <span className="truncate text-xs text-muted-foreground">{albumByline(a)}</span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

/** The quick results' Albums (the desktop dropdown and the phone search
 *  sheet, owner's pick "Row of big covers", 2026-12-26): one sideways row of
 *  up to QUICK_ALBUMS square covers, the title and "Artist · Year" under
 *  each, so albums never read as song rows. It scrolls when it does not fit
 *  (snapping on a phone) and never wraps. Each tile opens the album page.
 *  The padding around the tiles keeps the focus ring from being clipped by
 *  the scroller. */
export function SearchAlbumStrip({ albums, snap = false }: { albums: SearchAlbum[]; snap?: boolean }) {
  return (
    <section aria-label="Albums" data-testid="search-albums" data-layout="strip" className="py-cluster">
      <h3 className="px-row pb-inset text-xs font-semibold uppercase tracking-wider text-muted-foreground">Albums</h3>
      <div
        data-testid="search-album-strip"
        className={cn(
          'flex gap-row overflow-x-auto overscroll-x-contain px-row py-inset scrollbar-none',
          snap && 'snap-x snap-mandatory scroll-px-row',
        )}
      >
        {albums.slice(0, QUICK_ALBUMS).map((a) => (
          <Link
            key={a.id}
            href={albumHref(a)}
            data-testid="search-album-tile"
            className={cn('group flex w-[112px] shrink-0 flex-col gap-cluster rounded-md', snap && 'snap-start', FOCUS)}
          >
            <Cover a={a} className="size-[112px] rounded-md" iconClass="h-8 w-8" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-semibold group-hover:underline">{a.title}</span>
              <span className="truncate text-xs text-muted-foreground">{albumByline(a)}</span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
