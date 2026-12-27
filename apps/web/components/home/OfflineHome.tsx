'use client';

import { useEffect } from 'react';
import { usePlayer } from '@/components/player/PlayerProvider';
import { TrackCard } from '@/components/track/TrackCard';
import { TrackShelf } from '@/components/track/TrackShelf';
import { MusicIcon } from '@/components/icons';
import { useIsDesktop } from '@/hooks/useIsDesktop';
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
  const { current, isPlaying, playTrack, toggle } = usePlayer();
  const isDesktop = useIsDesktop();
  const cached = useAutoCacheStore(s => s.cachedIds);
  const rows = useAutoCacheStore(s => s.rows);
  const loadRows = useAutoCacheStore(s => s.loadRows);
  const history = useRecentSongs(s => s.songs);
  const files = useOfflineStore(s => s.trackFiles);
  const web = useOfflineStore(s => s.webFiles);
  // Songs saved as files (lib/saveFile): a shelf of their own, since their
  // pin is not a collection.
  const savedSongs = useOfflineStore(s => s.saved);
  const saved = savedSongs.filter(s => s.state === 'saved' && s.track && files[s.id]).map(s => s.track!);
  useEffect(() => { void loadRows(); }, [loadRows, cached, files, web]);
  const recent = (rows?.recent ?? history).filter(t => files[t.id] || web[t.id] || cached.has(t.id)).slice(0, 50);
  const shown = new Set(recent.map(t => t.id));
  const other = rows?.tracks.filter(t => cached.has(t.id) && !shown.has(t.id)).slice(0, 50) ?? [];
  if (!items.length && !saved.length && !recent.length && !other.length) return <OfflinePlaceholder />;
  return (
    <div data-testid="offline-home">
      <p className="mb-stack text-sm text-muted-foreground">{OFFLINE_HOME_LINE}</p>
      {items.length > 0 && <DownloadedShelf items={items} />}
      {/* The same song rows as the online Home: cover tiles, sideways. */}
      {Object.entries({ 'Saved songs': saved, 'Recently played': recent, 'Cached songs': other }).map(([title, songs]) => songs.length > 0 && (
        <div key={title} className="mt-stack">
          <TrackShelf
            layout={isDesktop ? 'desktop-row' : 'row'}
            title={title}
            tracks={songs}
            limit={Infinity}
            rowKey={title === 'Saved songs' ? 'offline-saved' : title === 'Recently played' ? 'offline-recent' : 'offline-cached'}
            renderCard={(t, list) => (
              <TrackCard
                track={t}
                variant={isDesktop ? 'tile-lg' : 'tile'}
                kind="Song"
                artworkFallback={<MusicIcon className="size-10" />}
                active={current?.id === t.id}
                playing={current?.id === t.id ? isPlaying : false}
                onActivate={(track) => playTrack(track, list)}
                onToggle={toggle}
              />
            )}
          />
        </div>
      ))}
    </div>
  );
}
