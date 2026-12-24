'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Artwork } from '@/components/primitives/Artwork';
import { AlbumIcon, ChevronRightIcon } from '@/components/icons';
import { SectionHeader } from '@/components/page/SectionHeader';
import { cn } from '@/lib/utils';
import { ALBUMS_SHOWN, QUICK_ALBUMS } from '@/lib/search/view';
import type { SearchAlbum } from '@/lib/search/types';
import { ARTIST_ROW } from './rowStyles';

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
 *  sheet): up to QUICK_ALBUMS compact rows built like the artist rows
 *  there, a small square cover, the title and "Album · Artist", and an
 *  arrow. Each opens the album page. */
export function SearchAlbumRows({ albums }: { albums: SearchAlbum[] }) {
  return (
    <section aria-label="Albums" data-testid="search-albums" data-layout="rows" className="py-cluster">
      <h3 className="px-row pb-inset text-xs font-semibold uppercase tracking-wider text-muted-foreground">Albums</h3>
      <div className="flex flex-col">
        {albums.slice(0, QUICK_ALBUMS).map((a) => (
          <Link
            key={a.id}
            href={albumHref(a)}
            data-testid="search-album-row"
            className={cn(ARTIST_ROW, 'grid-cols-[minmax(0,1fr)_auto]')}
          >
            <span className="flex min-w-0 items-center gap-row">
              <Cover a={a} className="size-art-xs rounded-sm" iconClass="h-5 w-5" />
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-sm font-semibold">{a.title}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {a.artist ? `Album · ${a.artist}` : 'Album'}
                </span>
              </span>
            </span>
            <span aria-hidden className="grid size-8 place-items-center text-muted-foreground">
              <ChevronRightIcon className="h-4 w-4" />
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
