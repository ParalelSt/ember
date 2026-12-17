'use client';

import { usePlayer } from '@/components/player/PlayerProvider';
import { useRecentSongs } from '@/stores/useRecentSongs';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { DownloadedShelf } from '@/components/library/DownloadedShelf';
import { OfflinePlaceholder } from '@/components/OfflinePlaceholder';
import { useOfflineCollections } from '@/hooks/useOfflineFallback';
import { useOfflineStore } from '@/stores/useOfflineStore';

export const OFFLINE_HOME_LINE = 'These songs play without a connection.';

/** Home with no connection: the downloaded collections (lib/offline/source
 *  collections(), the same cards as the Library's Downloaded shelf), or the
 *  plain offline placeholder when nothing is downloaded. Until the device
 *  answers, the offline store's own pins stand in, so nothing flickers. */
export function OfflineHome() {
  const collections = useOfflineCollections(true);
  const pins = useOfflineStore((s) => s.pins);
  const items = collections ?? pins;
  const { playTrack } = usePlayer();
  const cached = useAutoCacheStore(s => s.cachedIds);
  const stats = useAutoCacheStore(s => s.stats);
  const history = useRecentSongs(s => s.songs);
  const files = useOfflineStore(s => s.trackFiles);
  const web = useOfflineStore(s => s.webFiles);
  const recent = (stats.recent ?? history).filter(t => files[t.id] || web[t.id] || cached.has(t.id)).slice(0, 50);
  const shown = new Set(recent.map(t => t.id));
  const other = stats.tracks?.filter(t => cached.has(t.id) && !shown.has(t.id)) ?? [];
  if (!items.length && !recent.length && !other.length) return <OfflinePlaceholder />;
  return (
    <div data-testid="offline-home">
      <p className="mb-stack text-sm text-muted-foreground">{OFFLINE_HOME_LINE}</p>
      {items.length > 0 && <DownloadedShelf items={items} />}
      {Object.entries({ 'Recently played': recent, 'Cached songs': other }).map(([title, songs]) => songs.length > 0 && (
        <section key={title} className="mt-stack">
          <h2 className="mb-row text-xl font-bold">{title}</h2>
          {songs.map(song => (
            <button key={song.id} className="block w-full rounded-lg px-block py-row text-left hover:bg-card"
              onClick={() => playTrack(song, songs)}>
              <span className="block truncate font-semibold">{song.title}</span>
              <span className="block truncate text-sm text-muted-foreground">{song.artist}</span>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}
