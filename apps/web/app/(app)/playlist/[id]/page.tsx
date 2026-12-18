'use client';

import { use, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { TrackSearchPicker } from '@/components/track/menus/TrackSearchPicker';
import { CollectionPage } from '@/components/library/CollectionPage';
import { playlistMenuActions } from '@/components/library/PlaylistMenu';
import { RenamePlaylistDialog } from '@/components/library/RenamePlaylistDialog';
import { CollaborateSheet } from '@/components/library/CollaborateSheet';
import { SharedByBadge } from '@/components/library/SharedByBadge';
import { PeopleChip } from '@/components/library/PeopleChip';
import { useQueryPlaylistCollab } from '@/hooks/usePlaylistCollab';
import { chipPeople, moveItem } from '@/lib/collab';
import { useAuth } from '@/components/providers/AuthProvider';
import { useCollaborateSheet } from '@/hooks/useCollaborateSheet';
import { api } from '@/lib/api';
import { ReplaceTrackDialog } from '@/components/track/menus/ReplaceTrackDialog';
import { TrackMenu } from '@/components/track/menus/TrackMenu';
import { CopySongsBar } from '@/components/track/menus/CopySongsBar';
import { ImportBanner } from '@/components/import/ImportBanner';
import { ImportTrackList } from '@/components/import/ImportTrackList';
import { ReviewSheet } from '@/components/import/ReviewSheet';
import { SOURCE_NAME } from '@/components/import/parts';
import { useImportActions, useImportJob } from '@/hooks/useImports';
import { useImportReview } from '@/hooks/useImportReview';
import { isActive } from '@/lib/import/jobState';
import { importItemFinder, importRows } from '@/lib/import/rows';
import type { ImportItem } from '@/lib/import/types';
import { useTrackActions } from '@/hooks/useTrackActions';
import { isAlreadyInPlaylist } from '@/lib/playlistAdd';
import { countLabel, pinIdFor } from '@/lib/collections';
import { useCollectionPlayback } from '@/hooks/useCollectionPlayback';
import { usePlaylistPlayback } from '@/hooks/usePlaylistPlayback';
import { PLAYLIST_PAGE_SIZE } from '@/lib/playlistPaging';
import { useCollectionSort } from '@/hooks/useCollectionSort';
import { useTrackSelection } from '@/hooks/useTrackSelection';
import { DEFAULT_PLAYLIST_SORT, sameSort, sortCollection } from '@/lib/playlistCopy';
import { formatAddedDate } from '@/lib/format';
import { useOfflinePin } from '@/hooks/useOfflinePin';
import { localArtFor } from '@/lib/offlineNative';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { useOnline } from '@/lib/useOnline';
import { usePinned } from '@/hooks/useOfflineFallback';
import { OfflinePlaceholder } from '@/components/OfflinePlaceholder';
import {
  useExecuteAddToPlaylist,
  useExecuteDeletePlaylist,
  useExecuteRemoveFromPlaylist,
  useExecuteReorderPlaylist,
  useExecuteRenamePlaylist,
  useExecuteReplaceInPlaylist,
  useExecuteUpdatePlaylistArtwork,
  isPlaylistGone,
  useQueryPlaylist,
  useQueryPlaylistPage,
  QK,
} from '@/hooks/useLibrary';
import type { CollectionTrack, Track } from '@/types/track';
import { EmptyState } from '@/components/page/EmptyState';
import { SectionHeader } from '@/components/page/SectionHeader';
import dynamic from 'next/dynamic';
import { uiSwitch } from '@/components/providers/uiSwitch';

const NO_TRACKS: CollectionTrack[] = [];
const NO_ITEMS: ImportItem[] = [];
const addedLabel = (t: Track) => formatAddedDate((t as CollectionTrack).addedAt);
const addedBy = (t: Track) => (t as CollectionTrack).addedBy;

function NewPlaylistPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  // A big playlist opens on its first page only. Anything that needs every
  // song at once (another sort, search, select, edit order, an import, a
  // download, offline) flips `needAll`, and the whole playlist loads then.
  const [needAll, setNeedAll] = useState(false);
  const [pageNo, setPageNo] = useState(1);
  const [sort, setSort] = useCollectionSort(`playlist:${id}`, DEFAULT_PLAYLIST_SORT);
  const isOnline = useOnline();
  const ref = { kind: 'playlist', id } as const;
  const isPinned = useOfflineStore((s) => s.downloaded.includes(pinIdFor(ref)));
  // Downloaded or downloading here: offline, its songs come from the device.
  const onDevice = usePinned(pinIdFor(ref));
  // Pages are for online only. Offline, or downloaded here, the page works
  // from the whole list, which offline is the device's copy (or the one
  // saved from the last visit), exactly as before paging.
  const forceFull = !isOnline || onDevice;
  const wantAll = needAll || !sameSort(sort, DEFAULT_PLAYLIST_SORT) || forceFull;
  const fullQ = useQueryPlaylist(id, wantAll);
  const pageQ = useQueryPlaylistPage(id, pageNo, !wantAll);
  // The whole playlist once it is in; until then (and when it was never
  // asked for) the page. A full copy cached from elsewhere is not used
  // while pages are in charge: an edit would leave it stale.
  const useFull = forceFull || (wantAll && (!!fullQ.data || !pageQ.data));
  // Offline, not downloaded, and no whole copy saved: the page saved from
  // the last visit, shown as a plain list of its songs.
  const savedPage = !isOnline && !onDevice && !fullQ.data ? pageQ.data : undefined;
  const { data, isLoading, error, refetch } = useFull && !savedPage ? fullQ : pageQ;
  const pageInfo = !useFull ? pageQ.data : undefined;
  const totalSongs = pageInfo ? pageInfo.totalItems : (data?.tracks.length ?? 0);
  const deletePlaylist = useExecuteDeletePlaylist();
  const removeFromPlaylist = useExecuteRemoveFromPlaylist();
  const addToPlaylist = useExecuteAddToPlaylist();
  const updateArtwork = useExecuteUpdatePlaylistArtwork();
  const replaceInPlaylist = useExecuteReplaceInPlaylist();
  const renamePlaylist = useExecuteRenamePlaylist();
  const reorderPlaylist = useExecuteReorderPlaylist();
  // Edit order's working copy of the list, or null outside Edit order.
  const [draftOrder, setDraftOrder] = useState<Track[] | null>(null);
  const { user } = useAuth();
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);
  const collabSheet = useCollaborateSheet(id, collabOpen);
  // The owner's people chip: who is on it, once it is shared (the same
  // query the share sheet reads, so opening the sheet costs nothing).
  const ownsShared = (data?.playlist.role ?? 'owner') === 'owner' && data?.playlist.collaborative === true;
  const collabState = useQueryPlaylistCollab(id, ownsShared).data;
  const [pendingRemove, setPendingRemove] = useState<Track | null>(null);
  const [pendingReplace, setPendingReplace] = useState<Track | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  // Hooks must run before the early returns below. `data` may be undefined
  // here on first render.
  const rawTracks = data?.tracks ?? NO_TRACKS;
  const name = data?.playlist.name ?? '';
  const context = { type: 'playlist' as const, playlistId: id, playlistName: name };
  // Sort is a view, remembered on this device per playlist: Play and
  // Shuffle follow the order on screen.
  const sortedTracks = useMemo(() => sortCollection(rawTracks, sort, DEFAULT_PLAYLIST_SORT), [rawTracks, sort]);
  const tracks = useFull ? sortedTracks : rawTracks;
  const selection = useTrackSelection(tracks);
  const fullPlayback = useCollectionPlayback(tracks, context);
  const pagedPlayback = usePlaylistPlayback(id, tracks, context);
  const playback = useFull ? fullPlayback : pagedPlayback;
  // The playlist's own order, every song (the pin is the whole list).
  const pinButton = useOfflinePin(ref, name, rawTracks);
  // Download and update save every song: on a page, load them first.
  const pendingSave = useRef<'onDownload' | 'onUpdate' | null>(null);
  const askSave = (which: 'onDownload' | 'onUpdate') => {
    pendingSave.current = which;
    setNeedAll(true);
  };
  const download = pinButton && !useFull
    ? { ...pinButton, onDownload: () => askSave('onDownload'), onUpdate: () => askSave('onUpdate') }
    : pinButton;
  useEffect(() => {
    if (!pendingSave.current || !useFull || !pinButton) return;
    const which = pendingSave.current;
    pendingSave.current = null;
    pinButton[which]();
  }, [useFull, pinButton]);
  // Edit order starts from the whole list, so it waits for it.
  const [pendingEdit, setPendingEdit] = useState(false);
  if (pendingEdit && useFull) {
    setPendingEdit(false);
    setDraftOrder(rawTracks);
  }
  const trackActions = useTrackActions();

  // An imported playlist: follow its job, and refetch the tracks whenever
  // the job moves so rows land as they are matched.
  const importJob = useImportJob(data?.playlist.import_job);
  const job = importJob.data?.job ?? null;
  const items = importJob.data?.items ?? NO_ITEMS;
  const importActions = useImportActions(job?.id, id);
  const review = useImportReview(items);
  const itemFor = useMemo(() => importItemFinder(items), [items]);
  const progressKey = job ? `${job.status}:${job.cursor}:${job.accepted}` : '';
  useEffect(() => {
    if (progressKey) void qc.invalidateQueries({ queryKey: QK.playlist(id) });
  }, [progressKey, qc, id]);

  // An imported playlist shows its own rows, which need every song.
  const importing0 = !!data?.playlist.import_job;
  if (importing0 && !needAll) setNeedAll(true);
  // Songs were removed from the last page: step back to the new last one.
  const lastPage = Math.max(1, Math.ceil(totalSongs / PLAYLIST_PAGE_SIZE));
  if (!useFull && pageInfo && pageNo > lastPage) setPageNo(lastPage);
  // The next page, ready before it is asked for.
  const nextPageNo = pageNo + 1;
  const hasNext = !useFull && !!pageInfo && nextPageNo <= lastPage;
  useEffect(() => {
    if (!hasNext) return;
    void qc.prefetchQuery({
      queryKey: QK.playlistPage(id, nextPageNo, PLAYLIST_PAGE_SIZE),
      queryFn: () => api.getPlaylistPage(id, nextPageNo, PLAYLIST_PAGE_SIZE),
      staleTime: 30_000,
    });
  }, [hasNext, qc, id, nextPageNo]);

  // Offline, the remote cover URL can't load. When this playlist is pinned,
  // fall back to whichever downloaded track has local art, so the header
  // isn't blank instead of the actual cover.
  const artFiles = useOfflineStore((s) => s.artFiles);
  const localCoverSrc = !isOnline && isPinned
    ? (tracks.map((t) => localArtFor(t, artFiles)).find((src) => src) ?? null)
    : null;

  const handleArtworkPick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';   // allow re-selecting the same file
    if (!file) return;
    updateArtwork.mutate(
      { id, file },
      {
        onSuccess: () => toast.success('Cover updated'),
        onError: (err) => toast.error(`Couldn't update cover: ${(err as Error).message}`),
      },
    );
  };

  const handleAdd = async (track: Track) => {
    try {
      await addToPlaylist.mutateAsync({ id, track });
      toast.success(`Added "${track.title}"`);
    } catch (e) {
      if (isAlreadyInPlaylist(e)) toast.message(`Already in ${name || 'this playlist'}`);
      else toast.error(`Couldn't add "${track.title}", please try again.`);
    }
  };

  // A refetch that failed for a passing reason keeps the songs it had on
  // screen (React Query holds on to them); only a playlist that is gone, or
  // one that never loaded, swaps them for the message.
  if (error && (!data || isPlaylistGone(error))) {
    const gone = isPlaylistGone(error);
    return (
      <EmptyState>
        {gone ? 'Playlist not found.' : "Couldn't load this playlist right now."}
        <br />
        {!gone && (
          <>
            <Button variant="ghost" className="mt-cluster text-ember" onClick={() => void refetch()}>Try again</Button>
            <br />
          </>
        )}
        <Link href="/library" className="text-ember hover:underline">Back to library</Link>
      </EmptyState>
    );
  }
  // Offline, a playlist that is neither downloaded nor saved on the device
  // has nothing to show until the connection is back.
  if (!data && !isOnline && !onDevice) {
    return (
      <OfflinePlaceholder title="Not downloaded">
        This playlist isn&apos;t on this device. It opens once you&apos;re back online.
      </OfflinePlaceholder>
    );
  }
  if (isLoading || !data) return <EmptyState>Loading…</EmptyState>;

  const { playlist } = data;
  // An older server says nothing about roles: it only ever served owners.
  const isOwner = (playlist.role ?? 'owner') === 'owner';
  const collaborative = playlist.collaborative === true;
  const showImport = !!job && !job.dismissed;
  const toReview = items.filter((i) => i.status === 'review' || i.status === 'missing').length;
  const importing = !!job && isActive(job.status);
  const meta = job
    ? [`From ${SOURCE_NAME[job.source]}`, importing ? `${job.cursor} of ${job.total} songs` : countLabel(totalSongs)]
    : [countLabel(totalSongs)];
  // Yours: the people chip opens the share sheet. Shared with you: the
  // "Shared by" badge under the title says whose it is.
  const me = { name: user?.name || 'You', avatarUrl: user?.avatarUrl ?? null };
  const people = chipPeople(collaborative, collabState, me);
  const sharedBy = isOwner
    ? undefined
    : { name: playlist.owner_name || 'someone', avatarUrl: playlist.owner_avatar_url ?? null };
  // Offline, everything that changes the playlist on the server is hidden
  // (it would only be refused): the cover, the people on it, Rename, Delete
  // and Leave, Edit order, and the Add songs search with its recommendations.
  const canEdit = isOnline;

  // Edit order: everyone who can open the playlist can reorder it. It
  // edits the playlist's own order, so it starts by showing that order.
  const startEditOrder = () => {
    if (!useFull) {
      setNeedAll(true);
      setPendingEdit(true);
      return;
    }
    if (!sameSort(sort, DEFAULT_PLAYLIST_SORT)) setSort(DEFAULT_PLAYLIST_SORT);
    setDraftOrder(rawTracks);
  };
  const finishEditOrder = () => {
    const draft = draftOrder ?? [];
    setDraftOrder(null);
    const order = draft.map((t) => t.id);
    if (order.join('\n') === rawTracks.map((t) => t.id).join('\n')) return;
    reorderPlaylist.mutate(
      { id, order },
      {
        onSuccess: () => toast.success('Order saved'),
        onError: (e) => toast.error(`Couldn't save the order: ${(e as Error).message}`),
      },
    );
  };

  const trailing = (t: Track) => {
    const item = job ? itemFor(t) : null;
    return <TrackMenu track={t} onRematch={item ? () => review.openRematch(item) : undefined} />;
  };

  const act = (action: 'cancel' | 'retry' | 'dismiss') =>
    importActions.update.mutate(action, {
      onError: (e) => toast.error((e as Error).message),
    });

  const handlePick = (item: ImportItem, track: Track) => {
    const rematch = review.mode === 'rematch';
    importActions.pick.mutate(
      { itemId: item.id, track },
      {
        onSuccess: () => {
          toast.success(`${rematch ? 'Swapped in' : 'Added'} "${track.title}"`);
          if (rematch) review.close();
          else review.advance();
        },
        onError: (e) => toast.error(`Couldn't add that song: ${(e as Error).message}`),
      },
    );
  };
  const handleRemoveItem = (item: ImportItem) =>
    importActions.skip.mutate(item.id, {
      onSuccess: () => review.advance(),
      onError: (e) => toast.error((e as Error).message),
    });

  const handleDelete = async () => {
    try {
      await deletePlaylist.mutateAsync(id);
      toast.success(`Deleted "${playlist.name}"`);
      router.push('/library');
    } catch (e) {
      toast.error(`Couldn't delete the playlist, please try again.`);
      throw e; // keep the dialog open on failure
    }
  };

  const handleLeave = async () => {
    if (!user) return;
    try {
      await api.removePlaylistMember(id, user.id);
      toast.success(`You left "${playlist.name}"`);
      await qc.invalidateQueries({ queryKey: QK.playlists });
      router.push('/library');
    } catch (e) {
      toast.error(`Couldn't leave the playlist: ${(e as Error).message}`);
      throw e; // keep the dialog open on failure
    }
  };

  const handleConfirmRemove = async () => {
    const track = pendingRemove;
    if (!track) return;
    try {
      await removeFromPlaylist.mutateAsync({ id, trackId: track.id });
      toast.success(`Removed "${track.title}"`);
      setPendingRemove(null);
    } catch (e) {
      toast.error(`Couldn't remove that, please try again.`);
      throw e;
    }
  };

  return (
    <CollectionPage
      eyebrow={collaborative && isOwner ? 'Collaborative playlist' : 'Playlist'}
      title={playlist.name}
      meta={meta}
      belowTitle={
        sharedBy ? (
          <SharedByBadge owner={sharedBy} />
        ) : canEdit ? (
          <PeopleChip people={people} onOpen={() => setCollabOpen(true)} />
        ) : undefined
      }
      cover={{ src: localCoverSrc ?? playlist.artwork_url, icon: null }}
      // The cover is the owner's to change.
      onCoverClick={isOwner && canEdit ? () => fileInputRef.current?.click() : undefined}
      coverLabel={isOwner && canEdit ? 'Change playlist cover' : undefined}
      coverBusy={updateArtwork.isPending}
      tracks={tracks}
      context={context}
      trackActions={trackActions}
      trailing={trailing}
      playback={playback}
      download={download}
      banner={
        showImport ? (
          <ImportBanner
            job={job}
            toReview={toReview}
            busy={importActions.busy}
            onStop={() => act('cancel')}
            onRetry={() => act('retry')}
            onReview={() => review.openReview()}
            onDismiss={() => act('dismiss')}
          />
        ) : undefined
      }
      list={
        showImport ? (
          <ImportTrackList
            rows={importRows(items, tracks, job.status)}
            context={context}
            trailing={trailing}
            onRemove={(trackId) => {
              const track = tracks.find((t) => t.id === trackId);
              if (track) setPendingRemove(track);
            }}
            onReplace={setPendingReplace}
            onOpenItem={(item) => review.openReview(item)}
            {...trackActions}
          />
        ) : undefined
      }
      moreActions={
        canEdit
          ? playlistMenuActions(isOwner ? 'owner' : 'member', {
              onCollaborate: () => setCollabOpen(true),
              onRename: () => setRenameOpen(true),
              onDelete: () => setConfirmDeleteOpen(true),
              onLeave: () => setConfirmLeaveOpen(true),
            })
          : undefined
      }
      moreLabel="Playlist options"
      moreName={playlist.name}
      onRemoveTrack={(trackId) => {
        const track = tracks.find((t) => t.id === trackId);
        if (track) setPendingRemove(track);
      }}
      onReplaceTrack={setPendingReplace}
      emptyMessage="No tracks yet."
      sort={{ value: sort, onChange: setSort }}
      selection={useFull ? selection : { ...selection, enter: () => { setNeedAll(true); selection.enter(); } }}
      remote={
        pageInfo
          ? {
              page: pageInfo.page,
              total: pageInfo.totalItems,
              onPage: setPageNo,
              onNeedAll: () => setNeedAll(true),
              onPlayRow: pagedPlayback.playFrom,
            }
          : undefined
      }
      addedLabel={addedLabel}
      addedBy={collaborative ? addedBy : undefined}
      reorder={
        showImport || !canEdit
          ? undefined
          : {
              editing: draftOrder !== null,
              tracks: draftOrder ?? tracks,
              onStart: startEditOrder,
              onDone: finishEditOrder,
              onMove: (from, to) => setDraftOrder((d) => (d ? moveItem(d, from, to) : d)),
              saving: reorderPlaylist.isPending,
            }
      }
      selectionBar={
        <CopySongsBar
          source={{ kind: 'playlist', id }}
          selecting={selection.selecting}
          picked={selection.picked}
          onClear={selection.clear}
          onDone={selection.exit}
        />
      }
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif"
        className="hidden"
        onChange={handleArtworkPick}
      />

      {canEdit && (
        <section className="mt-10 max-w-3xl">
          <SectionHeader title="Add songs" className="mb-3" />
          <TrackSearchPicker added={tracks} seeds={tracks} onAdd={handleAdd} />
        </section>
      )}

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={`Delete "${playlist.name}"?`}
        description="This can't be undone. The tracks themselves stay in your library."
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={handleDelete}
      />

      <ConfirmDialog
        open={confirmLeaveOpen}
        onOpenChange={setConfirmLeaveOpen}
        title={`Leave "${playlist.name}"?`}
        description={`It leaves your library. The songs you added stay in it. ${playlist.owner_name || 'The owner'} can add you again.`}
        confirmLabel="Leave"
        variant="destructive"
        onConfirm={handleLeave}
      />

      <RenamePlaylistDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        name={playlist.name}
        onRename={(next) =>
          renamePlaylist.mutateAsync({ id, name: next }).then(
            () => toast.success('Renamed'),
            (e: unknown) => {
              toast.error(`Couldn't rename it: ${(e as Error).message}`);
              throw e;
            },
          )
        }
      />

      <CollaborateSheet open={collabOpen} onOpenChange={setCollabOpen} playlistName={playlist.name} {...collabSheet} />

      <ConfirmDialog
        open={!!pendingRemove}
        onOpenChange={(o) => { if (!o) setPendingRemove(null); }}
        title="Remove from playlist?"
        description={pendingRemove ? `"${pendingRemove.title}" by ${pendingRemove.artist || 'Unknown'} will be removed from this playlist. The track itself stays in your library.` : ''}
        confirmLabel="Remove"
        variant="destructive"
        onConfirm={handleConfirmRemove}
      />

      {job && (
        <ReviewSheet
          open={review.open}
          onClose={review.close}
          mode={review.mode}
          playlistName={playlist.name}
          source={job.source}
          queue={review.queue}
          index={review.index}
          busy={importActions.busy}
          previewId={review.previewId}
          previewPlaying={review.previewPlaying}
          onPreview={review.onPreview}
          onPick={handlePick}
          onSkip={review.advance}
          onRemove={handleRemoveItem}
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
          await replaceInPlaylist.mutateAsync({ id, trackId: pendingReplace!.id, track: r });
          toast.success(`Replaced with "${r.title}"`);
        }}
      />
    </CollectionPage>
  );
}

/** The Classic look's page (docs/classic-look.md), loaded only on a
 *  device that chose it. */
const LegacyPlaylistPage = dynamic(() => import('@legacy/app/playlist/[id]/page'));

export default uiSwitch(NewPlaylistPage, LegacyPlaylistPage);
