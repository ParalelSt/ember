'use client';

import { useQuery } from '@/hooks/useHydrationSafeQuery';
import { api } from '@/lib/api';
import { usePlayer } from '@/components/player/PlayerProvider';
import { useAuth } from '@/components/providers/AuthProvider';
import { MusicIcon } from '@/components/icons';
import { TrackCard } from '@/components/track/TrackCard';
import { RowShelf } from '@/components/page/RowShelf';
import { formatSince } from '@/lib/format';

const POLL_MS = 30_000;

const MUSIC_ICON_FALLBACK = <MusicIcon className="h-8 w-8" data-testid="music-fallback" />;

const TITLE = 'Friends are listening to';

/** Home section: what other members played in the last ~30 minutes (newest
 *  per person). Hidden entirely when nobody's listening, no empty state.
 *  `layout="row"` is the phone Home's version: a RowShelf of bare tiles;
 *  `layout="desktop-row"` the desktop Home's, bigger tiles with arrows. */
export function FriendsListening({ layout = 'cards' }: { layout?: 'cards' | 'row' | 'desktop-row' } = {}) {
  const { user } = useAuth();
  const { playTrack } = usePlayer();
  const { data } = useQuery({
    queryKey: ['listening'],
    queryFn: () => api.listening().then((r) => r.items),
    enabled: !!user,
    refetchInterval: POLL_MS,
  });

  if (!data?.length) return null;

  if (layout === 'row' || layout === 'desktop-row') {
    const lg = layout === 'desktop-row';
    return (
      <RowShelf title={TITLE} variant={lg ? 'desktop' : 'phone'} rowKey="friends">
        {data.map((item, i) => {
          const ago = formatSince(item.playedAt);
          return (
            <TrackCard
              key={`${i}-${item.userName}-${item.track.id}`}
              variant={lg ? 'tile-lg' : 'tile'}
              track={item.track}
              // playTrack starts this track on its own; a friend card never
              // toggles (it has no active/playing state).
              onActivate={playTrack}
              subtitle={ago ? `${item.userName} · ${ago}` : item.userName}
              artworkFallback={MUSIC_ICON_FALLBACK}
            />
          );
        })}
      </RowShelf>
    );
  }

  return (
    <section className="mb-10">
      <h2 className="text-xl font-bold tracking-tight mb-4">{TITLE}</h2>
      <div className="flex gap-4 overflow-x-auto pb-2 -mx-1 px-1 scrollbar-thin">
        {data.map((item, i) => {
          const ago = formatSince(item.playedAt);
          // Fixed width + shrink-0 so the row scrolls horizontally instead
          // of wrapping; TrackCard itself is width-agnostic (it fills
          // whatever box it's given, same as it does in a shelf's grid
          // column). No active/playing state here, same as before this
          // step: these cards never tracked whether their track was the
          // one currently playing.
          return (
            // One card per person, and two people can share a name ("Unnamed
            // member") and a song: the position keeps the key unique.
            <div key={`${i}-${item.userName}-${item.track.id}`} className="w-40 shrink-0">
              <TrackCard
                track={item.track}
                // playTrack starts this track on its own; a friend card never
                // toggles (it has no active/playing state).
                onActivate={playTrack}
                subtitle={ago ? `${item.userName} · ${ago}` : item.userName}
                artworkFallback={MUSIC_ICON_FALLBACK}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}
