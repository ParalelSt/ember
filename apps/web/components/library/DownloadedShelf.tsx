import type { ReactNode } from 'react';
import { CollectionShelf } from '@/components/library/CollectionShelf';
import { hrefFor, iconFor, refFromPinId } from '@/lib/collections';

/** One downloaded collection: its pin id (a playlist id, or `liked`,
 *  `recent`, `uploads`) and its name. Both the offline store's pins and
 *  lib/offline/source collections() have this shape. */
export interface DownloadedItem {
  id: string;
  name: string;
}

/** Presentational only: the "Downloaded" shelf, one card per downloaded
 *  collection, each opening its page. The Library shows it offline, and so
 *  does Home. */
export function DownloadedShelf({ items, empty }: { items: readonly DownloadedItem[]; empty?: ReactNode }) {
  return (
    <CollectionShelf
      title="Downloaded"
      items={items.map((p) => {
        const ref = refFromPinId(p.id);
        return {
          title: p.name,
          subtitle: 'Available offline',
          href: hrefFor(ref),
          cover: { src: null, icon: iconFor(ref) },
          badge: 'downloaded' as const,
        };
      })}
      empty={empty}
    />
  );
}
