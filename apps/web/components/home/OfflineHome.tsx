'use client';

import { DownloadedShelf } from '@/components/library/DownloadedShelf';
import { OfflinePlaceholder } from '@/components/OfflinePlaceholder';
import { useOfflineCollections } from '@/hooks/useOfflineFallback';
import { useOfflineStore } from '@/stores/useOfflineStore';

export const OFFLINE_HOME_LINE = 'Your downloads play without a connection.';

/** Home with no connection: the downloaded collections (lib/offline/source
 *  collections(), the same cards as the Library's Downloaded shelf), or the
 *  plain offline placeholder when nothing is downloaded. Until the device
 *  answers, the offline store's own pins stand in, so nothing flickers. */
export function OfflineHome() {
  const collections = useOfflineCollections(true);
  const pins = useOfflineStore((s) => s.pins);
  const items = collections ?? pins;
  if (items.length === 0) return <OfflinePlaceholder />;
  return (
    <div data-testid="offline-home">
      <p className="mb-stack text-sm text-muted-foreground">{OFFLINE_HOME_LINE}</p>
      <DownloadedShelf items={items} />
    </div>
  );
}
