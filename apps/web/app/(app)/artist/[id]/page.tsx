'use client';

import { use, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { TrackList } from '@/components/track/TrackList';
import { renderTrackMenu } from '@/components/track/menus/TrackMenu';
import { useTrackActions } from '@/hooks/useTrackActions';
import { ArtistBio } from '@/components/artist/ArtistBio';
import { ArtistBackdrop } from '@/components/artist/ArtistBackdrop';
import { AlbumShelf } from '@/components/artist/AlbumShelf';
import { PlayButton } from '@/components/primitives/PlayButton';
import { CollectionHeader } from '@/components/page/CollectionHeader';
import { ActionBar } from '@/components/page/ActionBar';
import { useQueryArtist } from '@/hooks/useLibrary';
import { OnlineOnly } from '@/components/OnlineOnly';
import { pickThumbnail, pickWideThumbnail } from '@/lib/artwork';
import { EmptyState } from '@/components/page/EmptyState';
import { BrowseError } from '@/components/page/BrowseError';
import { SectionHeader } from '@/components/page/SectionHeader';
import { RowNavProvider } from '@/components/page/RowNavContext';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { useScrollTopOnChange } from '@/hooks/useScrollTopOnChange';
import { rowHref } from '@/lib/homeRows';
import dynamic from 'next/dynamic';
import { uiSwitch } from '@/components/providers/uiSwitch';

function NewArtistPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <OnlineOnly>
      <ArtistView id={id} />
    </OnlineOnly>
  );
}

function ArtistView({ id }: { id: string }) {
  const trackActions = useTrackActions();
  // "Show all" on a row opens that row alone as a full grid (?row=<key>).
  const rowParam = useSearchParams().get('row');
  useScrollTopOnChange(rowParam);
  const { data, isLoading, error, refetch } = useQueryArtist(id);
  const isDesktop = useIsDesktop();
  // A wide photo that would not load: back to the round one.
  const [brokenArt, setBrokenArt] = useState<string | null>(null);

  if (error) return <BrowseError error={error} kind="Artist" onRetry={() => void refetch()} />;
  if (isLoading || !data) return <EmptyState>Loading…</EmptyState>;

  const { name, description, thumbnails = [], tracks = [], albums = [], singles = [] } = data;
  const heroArt = pickThumbnail(thumbnails);
  const wideArt = isDesktop ? pickWideThumbnail(thumbnails) : null;
  const backdrop = wideArt && wideArt !== brokenArt ? wideArt : null;
  const path = `/artist/${id}`;
  const artistContext = { type: 'artist' as const, artistName: name, artistId: id };

  if (rowParam === 'albums' || rowParam === 'singles') {
    const albumsRow = rowParam === 'albums';
    return (
      <RowNavProvider value={{ fit: true, fullRow: true, backHref: path }}>
        <AlbumShelf title={albumsRow ? 'Discography' : 'Singles & EPs'} albums={albumsRow ? albums : singles} />
      </RowNavProvider>
    );
  }

  return (
    <div className="flex flex-col gap-stack">
      <CollectionHeader
        variant="artist"
        eyebrow="Artist"
        title={name}
        meta={[]}
        cover={{ src: heroArt, icon: null }}
        backdrop={backdrop ? <ArtistBackdrop src={backdrop} onError={() => setBrokenArt(backdrop)} /> : undefined}
        description={
          description ? (
            <ArtistBio key={id} text={description} onPhoto={!!backdrop} />
          ) : null
        }
      >
        <ActionBar>
          <PlayButton
            onClick={() => tracks.length && trackActions.onPlay(tracks[0], tracks, artistContext)}
            disabled={!tracks.length}
            label="Play top tracks"
          />
        </ActionBar>
      </CollectionHeader>

      <div className="flex flex-col gap-section">
        <section>
          <SectionHeader title="Popular" className="mb-block" />
          {/* A vertical scroll box also scrolls sideways, and the list pulls
              -mx-row past its parent: the box takes that room itself. */}
          <div data-testid="popular-scroll" className="-mx-row max-h-80 overflow-y-auto rounded-md px-row">
            <TrackList
              tracks={tracks}
              context={artistContext}
              showRank
              trailing={renderTrackMenu}
              {...trackActions}
            />
          </div>
        </section>

        <RowNavProvider value={{ fit: true }}>
          <AlbumShelf title="Discography" albums={albums} showAllHref={rowHref(path, 'albums')} />
          <AlbumShelf title="Singles & EPs" albums={singles} showAllHref={rowHref(path, 'singles')} />
        </RowNavProvider>
      </div>
    </div>
  );
}

/** The Classic look's page (docs/classic-look.md), loaded only on a
 *  device that chose it. */
const LegacyArtistPage = dynamic(() => import('@legacy/app/artist/[id]/page'));

export default uiSwitch(NewArtistPage, LegacyArtistPage);
