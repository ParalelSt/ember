'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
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
import { DEFAULT_LIKED_SORT, sameSort, sortCollection } from '@/lib/playlistCopy';
import { formatAddedDate } from '@/lib/format';
import { useOfflinePin } from '@/hooks/useOfflinePin';
import { api } from '@/lib/api';
import { useHydrating } from '@/hooks/useHydrationSafeQuery';
import {
  fetchAllLikes,
  LIKED_PAGE_SIZE,
  useExecuteReplaceLike,
  useQueryLikedPage,
  useQueryLikes,
  QK,
} from '@/hooks/useLibrary';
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
  const qc = useQueryClient();
  // The whole list drives the page whenever it is here: saved on the device
  // (so offline too, every song that was known), or loaded in the background
  // (the player loads it anyway). Sort, search, select, Play, Shuffle and the
  // download all work from it.
  const full = useQueryLikes();
  const whole = full.data;
  // Sort is a view, remembered on this device: Play and Shuffle follow the
  // order on screen.
  const [sort, setSort] = useCollectionSort('liked', DEFAULT_LIKED_SORT);
  // Until the whole list is in, online and in the server's own order (newest
  // first), the server's pages of 50 paint at once, however long the list.
  // Another sort waits for the whole list: a page cannot be sorted alone.
  const [pageNo, setPageNo] = useState(1);
  // Not while hydrating: the saved whole list is held back for that one
  // render, and a page asked for then would be thrown away the next.
  const hydrating = useHydrating();
  const paging = !hydrating && isOnline && !whole && sameSort(sort, DEFAULT_LIKED_SORT);
  const pageQ = useQueryLikedPage(pageNo, paging);
  const pageInfo = paging ? pageQ.data : undefined;
  const rawTracks = whole ?? pageInfo?.tracks ?? NO_TRACKS;
  const isLoading = !whole && !pageInfo && (full.isLoading || (paging && pageQ.isLoading));
  const isError = !whole && !pageInfo && full.isError && !(paging && pageQ.isFetching);
  const context = contextFor(REF);
  const tracks = useMemo(
    () => (whole ? sortCollection(whole, sort, DEFAULT_LIKED_SORT) : rawTracks),
    [whole, rawTracks, sort],
  );
  const totalSongs = pageInfo ? pageInfo.totalItems : tracks.length;
  const selection = useTrackSelection(tracks);
  // On a page: every song, from the whole list (loaded now if need be).
  const loadAll = whole ? undefined : () => qc.ensureQueryData({ queryKey: QK.likes, queryFn: fetchAllLikes });
  const playback = useCollectionPlayback(tracks, context, loadAll);
  // The download is every liked song: it goes by the whole list only.
  const pin = useOfflinePin(REF, titleFor(REF), whole ?? NO_TRACKS);
  // Asked for on a page: it waits for the whole list, then runs.
  const pendingDownload = useRef(false);
  const download = pin && !whole && pageInfo
    ? {
        ...pin,
        disabled: pin.disabled && pageInfo.totalItems === 0,
        onDownload: () => {
          pendingDownload.current = true;
          void full.refetch().then((r) => {
            if (!r.data && pendingDownload.current) {
              pendingDownload.current = false;
              toast.error(`Couldn't download "${titleFor(REF)}", please try again.`);
            }
          });
        },
      }
    : pin;
  useEffect(() => {
    if (!pendingDownload.current || !whole || !pin) return;
    pendingDownload.current = false;
    void pin.onDownload();
  }, [whole, pin]);
  // Songs were unliked from the last page: step back to the new last one.
  const lastPage = Math.max(1, Math.ceil(totalSongs / LIKED_PAGE_SIZE));
  if (pageInfo && pageNo > lastPage) setPageNo(lastPage);
  // The next page, ready before it is asked for.
  const nextPageNo = pageNo + 1;
  const hasNext = !!pageInfo && nextPageNo <= lastPage;
  useEffect(() => {
    if (!hasNext) return;
    void qc.prefetchQuery({
      queryKey: QK.likedPage(nextPageNo),
      queryFn: () => api.listLikesPage(nextPageNo, LIKED_PAGE_SIZE),
      staleTime: 30_000,
    });
  }, [hasNext, qc, nextPageNo]);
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
  const progressKey = job ? `${job.status}:${job.cursor}:${job.accepted}` : '';
  useEffect(() => {
    if (progressKey) void qc.invalidateQueries({ queryKey: QK.likes });
  }, [progressKey, qc]);

  if (!user) return <EmptyState>Sign in to see your library</EmptyState>;
  if (isLoading && isOnline) return <EmptyState>Loading…</EmptyState>;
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
      meta={[countLabel(totalSongs)]}
      cover={{ src: null, icon: iconFor(REF) }}
      tracks={tracks}
      context={context}
      trackActions={trackActions}
      trailing={trailing}
      playback={playback}
      download={download}
      hideActions={offlineEmpty}
      onReplaceTrack={setPendingReplace}
      sort={{ value: sort, onChange: setSort }}
      moreActions={isOnline ? [{
        key: 'transfer',
        testId: 'liked-transfer-button',
        label: 'Transfer',
        icon: UploadIcon,
        href: LIKED_TRANSFER_HREF,
        onSelect: () => {},
      }] : undefined}
      // Select (Copy songs to…) works on every song: offered once the whole
      // list is in.
      selection={pageInfo ? undefined : selection}
      remote={
        pageInfo
          ? {
              page: pageInfo.page,
              total: pageInfo.totalItems,
              onPage: setPageNo,
              // Search waits for every song (CollectionPage says so); the
              // whole list is already on its way, or tried again here.
              onNeedAll: () => {
                if (!full.isFetching) void full.refetch();
              },
              // A tapped song plays with every liked song queued behind it.
              onPlayRow: (t: Track) => {
                void qc.ensureQueryData({ queryKey: QK.likes, queryFn: fetchAllLikes }).then(
                  (all) => {
                    const start = all.find((x) => x.id === t.id);
                    if (start) trackActions.onPlay(start, all, context);
                    else trackActions.onPlay(t, tracks, context);
                  },
                  () => toast.error("Couldn't load these songs right now"),
                );
              },
            }
          : undefined
      }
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
