'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { LikedOfflineCard } from '@/components/library/LikedOfflineCard';
import { CollectionPage } from '@/components/library/CollectionPage';
import { ReplaceTrackDialog } from '@/components/track/menus/ReplaceTrackDialog';
import { renderTrackMenu, TrackMenu } from '@/components/track/menus/TrackMenu';
import { CopySongsBar } from '@/components/track/menus/CopySongsBar';
import { ReviewSheet } from '@/components/import/ReviewSheet';
import { useImportActions, useLikedImportJob } from '@/hooks/useImports';
import { useImportReview } from '@/hooks/useImportReview';
import { importItemFinder } from '@/lib/import/rows';
import { useTrackActions } from '@/hooks/useTrackActions';
import { useAuth } from '@/components/providers/AuthProvider';
import { contextFor, countLabel, iconFor, titleFor } from '@/lib/collections';
import { useOnline } from '@/lib/useOnline';
import { useCollectionPlayback } from '@/hooks/useCollectionPlayback';
import { useCollectionSort } from '@/hooks/useCollectionSort';
import { useTrackSelection } from '@/hooks/useTrackSelection';
import { DEFAULT_LIKED_SORT, sortCollection } from '@/lib/playlistCopy';
import { formatAddedDate } from '@/lib/format';
import { useOfflinePin } from '@/hooks/useOfflinePin';
import { useExecuteReplaceLike, useQueryLikes, QK } from '@/hooks/useLibrary';
import { EmptyState } from '@/components/page/EmptyState';
import { HeartIcon, UploadIcon } from '@/components/icons';
import type { ImportItem } from '@/lib/import/types';
import type { CollectionTrack, Track } from '@/types/track';
import dynamic from 'next/dynamic';
import { uiSwitch } from '@/components/providers/uiSwitch';

const REF = { kind: 'liked' } as const;
const NO_TRACKS: CollectionTrack[] = [];
/** The Transfer page, opened from here and returning here. */
const LIKED_TRANSFER_HREF = `/transfer?from=${encodeURIComponent('/library/liked')}`;
const addedLabel = (t: Track) => formatAddedDate((t as Partial<CollectionTrack>).addedAt);

function NewLikedPage() {
  const { user } = useAuth();
  const isOnline = useOnline();
  const { data: rawTracks = NO_TRACKS, isLoading, isError } = useQueryLikes();
  const context = contextFor(REF);
  // Sort is a view, remembered on this device: Play and Shuffle follow the
  // order on screen.
  const [sort, setSort] = useCollectionSort('liked', DEFAULT_LIKED_SORT);
  const tracks = useMemo(() => sortCollection(rawTracks, sort, DEFAULT_LIKED_SORT), [rawTracks, sort]);
  const selection = useTrackSelection(tracks);
  const playback = useCollectionPlayback(tracks, context);
  const download = useOfflinePin(REF, titleFor(REF), tracks);
  const trackActions = useTrackActions();
  const replaceLike = useExecuteReplaceLike();
  const [pendingReplace, setPendingReplace] = useState<Track | null>(null);

  // A transfer from another app: its songs become likes. Its progress and
  // its songs to check live in the shell's chip and on /transfer/review;
  // here a song it brought over can still be matched again.
  const { job, items } = useLikedImportJob();
  const importActions = useImportActions(job?.id, null);
  const review = useImportReview(items);
  const itemFor = useMemo(() => importItemFinder(items), [items]);
  const qc = useQueryClient();
  const progressKey = job ? `${job.status}:${job.cursor}:${job.accepted}` : '';
  useEffect(() => {
    if (progressKey) void qc.invalidateQueries({ queryKey: QK.likes });
  }, [progressKey, qc]);

  if (!user) return <EmptyState>Sign in to see your library</EmptyState>;
  if (isLoading && !tracks.length && isOnline) return <EmptyState>Loading…</EmptyState>;
  if (isError && !tracks.length) return <EmptyState>Couldn&apos;t load this collection. Please try again.</EmptyState>;

  const offlineEmpty = !isOnline && tracks.length === 0;
  const showTransfer = !!job && !job.dismissed;
  const handlePick = (item: ImportItem, track: Track) => {
    importActions.pick.mutate(
      { itemId: item.id, track },
      {
        onSuccess: () => {
          toast.success(`Swapped in "${track.title}"`);
          review.close();
        },
        onError: (e) => toast.error(`Couldn't like that song: ${(e as Error).message}`),
      },
    );
  };

  // While a transfer is on the page, a liked song it brought over can be
  // matched again from its row menu, the way an imported playlist's can.
  const trailing = showTransfer
    ? (t: Track) => {
        const item = itemFor(t);
        return <TrackMenu track={t} onRematch={item ? () => review.openRematch(item) : undefined} />;
      }
    : renderTrackMenu;

  return (
    <CollectionPage
      eyebrow="Playlist"
      title={titleFor(REF)}
      meta={[countLabel(tracks.length)]}
      cover={{ src: null, icon: iconFor(REF) }}
      tracks={tracks}
      context={context}
      trackActions={trackActions}
      trailing={trailing}
      playback={playback}
      download={download}
      banner={<LikedOfflineCard download={download} count={tracks.length} />}
      hideActions={offlineEmpty}
      onReplaceTrack={setPendingReplace}
      sort={{ value: sort, onChange: setSort }}
      actions={
        isOnline ? (
          <Link
            href={LIKED_TRANSFER_HREF}
            data-testid="liked-transfer-button"
            className="inline-flex h-10 items-center gap-cluster rounded-full border border-border px-block text-sm font-medium transition-colors hover:bg-card"
          >
            <UploadIcon className="size-4" />
            Transfer
          </Link>
        ) : undefined
      }
      selection={selection}
      addedLabel={addedLabel}
      selectionBar={
        <CopySongsBar
          source={REF}
          selecting={selection.selecting}
          picked={selection.picked}
          onClear={selection.clear}
          onDone={selection.exit}
        />
      }
      emptyMessage={
        offlineEmpty
          ? 'Offline. Open this once while online to see its songs.'
          : 'Tap the heart on any song and it lands here.'
      }
      empty={
        offlineEmpty
          ? undefined
          : { icon: <HeartIcon />, title: 'Nothing liked yet', action: { label: 'Find songs', href: '/search' } }
      }
    >
      {job && (
        <ReviewSheet
          open={review.open}
          onClose={review.close}
          mode={review.mode}
          playlistName={job.name}
          source={job.source}
          queue={review.queue}
          index={review.index}
          busy={importActions.busy}
          previewId={review.previewId}
          previewPlaying={review.previewPlaying}
          onPreview={review.onPreview}
          onPick={handlePick}
          onSkip={review.close}
          onRemove={() => review.close()}
          searchResults={review.searchResults}
          searching={review.searching}
          onSearch={review.onSearch}
        />
      )}
      <ReplaceTrackDialog
        track={pendingReplace}
        open={!!pendingReplace}
        onOpenChange={(o) => { if (!o) setPendingReplace(null); }}
        onConfirm={async (r) => {
          await replaceLike.mutateAsync({ oldId: pendingReplace!.id, track: r });
          toast.success(`Replaced with "${r.title}"`);
        }}
      />
    </CollectionPage>
  );
}

/** The Classic look's page (docs/classic-look.md), loaded only on a
 *  device that chose it. */
const LegacyLikedPage = dynamic(() => import('@legacy/app/library/liked/page'));

export default uiSwitch(NewLikedPage, LegacyLikedPage);
