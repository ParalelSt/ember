'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { TrackList, type TrackActions } from '@/components/track/TrackList';
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, CopyIcon, SearchIcon, ShuffleIcon, SortIcon } from '@/components/icons';
import { ReorderList } from '@/components/track/ReorderList';
import { Checkbox } from '@/components/primitives/Checkbox';
import { SortMenu } from '@/components/track/SortMenu';
import { MoreMenu } from '@/components/library/MoreMenu';
import type { MenuAction } from '@/components/ui/action-sheet';
import type { SortState } from '@/lib/playlistCopy';
import { PlayButton } from '@/components/primitives/PlayButton';
import { CollectionHeader } from '@/components/page/CollectionHeader';
import { ACTION_CIRCLE, ACTION_CIRCLE_ON, ActionBar } from '@/components/page/ActionBar';
import { useTrackSelection } from '@/hooks/useTrackSelection';
import { Button } from '@/components/ui/button';
import { DownloadButton, DownloadConfirmation, type CollectionDownload } from '@/components/library/DownloadButton';
import type { CollectionCoverProps } from '@/components/primitives/CollectionCover';
import { cn } from '@/lib/utils';
import { filterTracks } from '@/lib/listSearch';
import { PLAYLIST_PAGE_SIZE } from '@/lib/playlistPaging';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { ListSearchBox } from '@/components/library/ListSearchBox';
import type { PlaybackContext, PlaylistPerson, Track } from '@/types/track';
import { EmptyState, type EmptyStateProps } from '@/components/page/EmptyState';

// Same shape as hooks/useCollectionPlayback's CollectionPlayback, restated
// here rather than imported: presentational components under components/
// must not depend on hooks/.
export interface CollectionPlaybackHandle {
  play: () => void;
  shuffle: () => void;
  shuffleOn: boolean;
  active: boolean;
}

// hooks/useTrackSelection's TrackSelection, restated for the same reason.
export interface CollectionSelectionHandle {
  selecting: boolean;
  enter: () => void;
  exit: () => void;
  isSelected: (id: string) => boolean;
  toggle: (id: string) => void;
  toggleAll: () => void;
  count: number;
  total: number;
  allState: boolean | 'mixed';
}

export interface CollectionPageProps {
  eyebrow: string;
  title: string;
  meta: string[];
  /** Under the title and meta: the "Shared by" badge, the people chip. */
  belowTitle?: ReactNode;
  cover: CollectionCoverProps;
  onCoverClick?: () => void;
  coverLabel?: string;
  coverBusy?: boolean;
  tracks: Track[];
  context: PlaybackContext;
  playback: CollectionPlaybackHandle;
  download: CollectionDownload | null;
  /** The page's own rows in the ⋯ menu, after Copy songs to… and Edit
   *  order (a playlist's Collaborate, Rename, Delete). */
  moreActions?: MenuAction[];
  /** The ⋯ button's accessible name, and the name atop its phone sheet. */
  moreLabel?: string;
  moreName?: string;
  onRemoveTrack?: (trackId: string) => void;
  /** Opens the page's find-replacement dialog for an unavailable track.
   *  Omitted where a replacement isn't actionable (Recently played). */
  onReplaceTrack?: (track: Track) => void;
  /** Player + likes wiring for the track list. Passed in (from the page's
   *  `useTrackActions()`) so this component stays presentational. */
  trackActions: TrackActions;
  /** Per-row menu; pages pass `renderTrackMenu`. */
  trailing?: (track: Track) => ReactNode;
  emptyMessage: string;
  /** Dresses `emptyMessage` as the sentence of a full empty state: an icon,
   *  a title and the next step. Left out, it stays a plain line. */
  empty?: Pick<EmptyStateProps, 'icon' | 'title' | 'action'>;
  /** Between the header and the list (an import's progress or summary). */
  banner?: ReactNode;
  /** Replaces the track list (an import's rows with its placeholders). */
  list?: ReactNode;
  children?: ReactNode;
  // When true (no tracks and offline), Play/Shuffle can't do anything useful, so hide them.
  hideActions?: boolean;
  /** Number the rows 1, 2, 3 (a ranked list, like a chart). */
  showRank?: boolean;
  /** The Sort button sits beside search. The page sorts
   *  `tracks` itself (hooks/useCollectionSort) and hands the sorted list
   *  in. */
  sort?: { value: SortState; onChange: (sort: SortState) => void };
  /** Select mode (hooks/useTrackSelection), entered from "Copy songs to…"
   *  in the ⋯ menu: a Done pill in the action bar, Select all above the
   *  list: customList, tick boxes in the play column. */
  selection?: CollectionSelectionHandle;
  /** The bar that sticks to the bottom while selecting (Copy to…). */
  selectionBar?: ReactNode;
  /** "12 Jun" for a row, in select mode on a wide list. */
  addedLabel?: (track: Track) => string | undefined;
  /** Who added each song, on a collaborative playlist. */
  addedBy?: (track: Track) => PlaylistPerson | null | undefined;
  /** Edit order, for someone who can change the playlist: "Edit order" in
   *  the ⋯ menu; while `editing`, `tracks` (the page's draft order) show
   *  with arrows and drag handles, and Done above the list saves. */
  /** A big playlist that is loaded one page at a time: `tracks` is just the
   *  page on screen (`page`, 1-based) of `total` songs. The pager asks the
   *  page for another; searching, selecting and the like need every song, so
   *  they ask for it with `onNeedAll` (and the page passes the whole list in,
   *  without `remote`, once it has it). `onPlayRow` plays a tapped song with
   *  the whole playlist queued behind it. */
  remote?: {
    page: number;
    total: number;
    onPage: (page: number) => void;
    onNeedAll: () => void;
    onPlayRow: (track: Track) => void;
  };
  reorder?: {
    editing: boolean;
    tracks: Track[];
    onStart: () => void;
    onDone: () => void;
    onMove: (from: number, to: number) => void;
    saving?: boolean;
  };
}

const PAGE_SIZE = PLAYLIST_PAGE_SIZE;

/** Page numbers to show: always first, last and the current one with a
 *  neighbour each side, gaps as null, so the pager fits a 390px phone. */
export function pageItems(page: number, count: number): (number | null)[] {
  if (count <= 7) return Array.from({ length: count }, (_, i) => i + 1);
  const keep = new Set([1, count, page - 1, page, page + 1]);
  const nums = [...keep].filter((n) => n >= 1 && n <= count).sort((a, b) => a - b);
  const out: (number | null)[] = [];
  nums.forEach((n, i) => {
    if (i > 0 && n - nums[i - 1] > 1) out.push(null);
    out.push(n);
  });
  return out;
}

/** Presentational only: the header, action bar and track list shared by
 *  every collection page: header, gutter-aligned actions, then the list. Play/shuffle/download logic lives in the hooks
 *  the caller passes in (`playback`, `download`); this component just
 *  wires their output to buttons. */
export function CollectionPage({
  eyebrow,
  title,
  meta,
  belowTitle,
  cover,
  onCoverClick,
  coverLabel,
  coverBusy,
  tracks,
  context,
  playback,
  download,
  moreActions,
  moreLabel,
  moreName,
  onRemoveTrack,
  onReplaceTrack,
  trackActions,
  trailing,
  emptyMessage,
  empty,
  banner,
  list: customList,
  children,
  hideActions,
  showRank,
  sort,
  selection: copySelection,
  selectionBar,
  addedLabel,
  addedBy,
  remote,
  reorder,
}: CollectionPageProps) {
  const eligible = new Set(download?.newest.filter(t => !download.files[t.id]).map(t => t.id));
  const picking = useTrackSelection(tracks.filter(t => eligible.has(t.id)));
  const [confirming, setConfirming] = useState(false);
  const choosing = download && picking.selecting;
  const list = choosing ? undefined : customList;
  const selection = choosing ? {
    ...picking,
    isSelected: (id: string) => !!download.files[id] || picking.isSelected(id),
    isDisabled: (id: string) => !eligible.has(id),
    toggle: (id: string) => { if (eligible.has(id)) picking.toggle(id); },
  } : copySelection;
  // No empty action bar (offline, nothing to play or download): the header
  // would still reserve its stack gap above it.
  // Select and Sort work on the plain list only: an import's own rows
  // (`list`) and an empty collection have nothing to pick.
  const editingOrder = !!reorder?.editing && !list;
  const canSelect = !!selection && !list && tracks.length > 0 && !editingOrder;
  const selecting = canSelect && selection.selecting;
  // Search in the list: plain list only (not an import's rows, not select or
  // edit-order mode, which work on the whole list).
  const isDesktop = useIsDesktop();
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const canSearch = !list && tracks.length > 0 && !editingOrder && !selecting;
  const q = canSearch ? query : '';
  const filtering = q.trim() !== '';
  const shown = useMemo(() => filterTracks(tracks, q), [tracks, q]);
  // Desktop: the box is always there. Phone: the icon reveals it.
  const boxVisible = canSearch && (isDesktop || searchOpen || filtering);
  // Desktop: soft box next to Sort. Phone: underline box above the songs.
  // Pages of 50 on the plain list only; edit order works on the whole list.
  const remoteList = !!remote && !list && !editingOrder;
  // Search reaches every song: the page holds one page of them, so it asks
  // for the rest and waits (below) rather than searching its slice.
  const needAll = remote?.onNeedAll;
  const waitingForAll = remoteList && filtering;
  useEffect(() => {
    if (waitingForAll) needAll?.();
  }, [waitingForAll, needAll]);
  const total = remoteList && remote ? remote.total : shown.length;
  const paginated = !list && !editingOrder && total > PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const sortKey = sort ? JSON.stringify(sort.value) : '';
  // Back to page 1 when the list's inputs change. Compared during render so
  // the old page never paints against the new list.
  const [pageState, setPageState] = useState({ page: 1, tracks, q, sortKey, remote: remoteList });
  // The server's pages give way to the whole list (Liked songs, once every
  // song is in): the same list in the same order, so stay on the page you
  // were on. A search or another sort still starts over at page 1.
  const handoff = !remoteList && pageState.remote;
  const keepPage = handoff && pageState.q === q && pageState.sortKey === sortKey;
  const stale = !remoteList && (handoff || pageState.tracks !== tracks || pageState.q !== q || pageState.sortKey !== sortKey);
  if (stale) setPageState({ page: keepPage ? pageState.page : 1, tracks, q, sortKey, remote: false });
  // On server pages: follow the page shown, and remember the search and
  // sort it started with (a change to either, made while the whole list
  // loads, is what sends the handoff back to page 1).
  if (remoteList && remote && !pageState.remote) setPageState({ page: remote.page, tracks, q, sortKey, remote: true });
  else if (remoteList && remote && pageState.page !== remote.page) setPageState({ ...pageState, page: remote.page });
  // Clamped: removing songs can leave the stored page past the new last one.
  const page = remoteList && remote
    ? Math.min(remote.page, pageCount)
    : stale
      ? (keepPage ? Math.min(pageState.page, pageCount) : 1)
      : Math.min(pageState.page, pageCount);
  const pageTracks = useMemo(
    () => (paginated && !remoteList ? shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) : shown),
    [paginated, remoteList, shown, page],
  );
  // Only the pager's own clicks scroll: a reset from searching must not.
  const listAnchor = useRef<HTMLDivElement>(null);
  const scrollPending = useRef(false);
  useEffect(() => {
    if (!scrollPending.current) return;
    scrollPending.current = false;
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    listAnchor.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }, [page]);
  const goTo = (n: number) => {
    if (n === page) return;
    scrollPending.current = true;
    if (remoteList && remote) remote.onPage(n);
    else setPageState({ page: n, tracks, q, sortKey, remote: false });
  };
  // Playing a filtered or paged row queues the whole list, starting at that
  // song. A paged list queues `shown` (what paging reaches), never the
  // 50-song slice; an unpaged search keeps queueing every track. A remote
  // page asks for the whole playlist to be queued from that song.
  const queue = paginated ? shown : tracks;
  const listActions = useMemo<TrackActions>(
    () =>
      remoteList && remote
        ? { ...trackActions, onPlay: (t) => remote.onPlayRow(t) }
        : filtering || paginated
          ? { ...trackActions, onPlay: (t, _l, c) => trackActions.onPlay(t, queue, c) }
          : trackActions,
    [remoteList, remote, filtering, paginated, trackActions, queue],
  );
  const canReorder = !!reorder && !list && tracks.length > 1 && !selecting && !filtering;
  const showSort = !!sort && !list && tracks.length > 0 && !editingOrder;
  // The ⋯ menu: the collection's own modes first, then the page's rows.
  // It steps aside while selecting, for the Done pill.
  const menu: MenuAction[] = selecting
    ? []
    : [
        ...(canSelect ? [{ key: 'copy-songs', label: 'Copy songs to…', icon: CopyIcon, onSelect: selection.enter }] : []),
        ...(canReorder && !editingOrder && reorder
          ? [{ key: 'edit-order', label: 'Edit order', icon: SortIcon, onSelect: reorder.onStart }]
          : []),
        ...(moreActions ?? []),
      ];
  const phoneSearch = canSearch && !isDesktop && (
    <button
      type="button"
      data-testid="list-search-toggle"
      aria-label="Search in this list"
      aria-pressed={searchOpen}
      onClick={() => {
        if (searchOpen) setQuery('');
        setSearchOpen(!searchOpen);
      }}
      className={cn(ACTION_CIRCLE, searchOpen && ACTION_CIRCLE_ON)}
    >
      <SearchIcon className="h-5 w-5" />
    </button>
  );
  const hasActions = !hideActions || canSearch || !!download || menu.length > 0 || selecting || showSort;
  return (
    <div>
      <div className="flex flex-col gap-stack">
        <CollectionHeader
          eyebrow={eyebrow}
          title={title}
          meta={meta}
          belowTitle={belowTitle}
          cover={cover}
          onCoverClick={onCoverClick}
          coverLabel={coverLabel}
          coverBusy={coverBusy}
        />
        {hasActions && (
          <ActionBar>
            {!hideActions && (
              <>
                <PlayButton onClick={playback.play} disabled={!tracks.length} />
                <button
                  type="button"
                  onClick={playback.shuffle}
                  disabled={!tracks.length}
                  aria-pressed={playback.active && playback.shuffleOn}
                  className={cn(ACTION_CIRCLE, playback.active && playback.shuffleOn && ACTION_CIRCLE_ON)}
                  aria-label={playback.active && playback.shuffleOn ? 'Shuffle off' : 'Shuffle'}
                  title={playback.active && playback.shuffleOn ? 'Shuffle off' : 'Shuffle play'}
                >
                  <ShuffleIcon className="h-5 w-5" />
                </button>
              </>
            )}
            {download && !selecting && !editingOrder && <DownloadButton {...download} name={title} onChoose={picking.enter} />}
            {selecting && (
              <button
                type="button"
                data-testid="select-toggle"
                aria-pressed
                onClick={selection.exit}
                className="inline-flex h-10 items-center gap-cluster rounded-full border border-foreground bg-foreground px-block text-sm font-medium text-background transition-colors"
              >
                <CheckIcon className="size-4" />
                Done
              </button>
            )}
            <MoreMenu actions={menu} label={moreLabel} name={moreName} />
            {!showSort && phoneSearch && <div className="ml-auto">{phoneSearch}</div>}
          </ActionBar>
        )}
        {(showSort || (canSearch && isDesktop)) && (
          <div data-testid="sort-line" className="flex items-center gap-cluster">
            {phoneSearch}
            {canSearch && isDesktop && (
              <ListSearchBox
                value={query}
                onChange={setQuery}
                variant="soft"
                className="ml-auto w-[260px]"
              />
            )}
            {showSort && (
              <div className={cn(!(canSearch && isDesktop) && 'ml-auto')}>
                <SortMenu sort={sort.value} onChange={sort.onChange} />
              </div>
            )}
          </div>
        )}
        {banner}
        {list ?? (tracks.length === 0 ? (
          <EmptyState {...empty}>{emptyMessage}</EmptyState>
        ) : (
          <div className="flex flex-col gap-cluster">
            {(selecting || editingOrder) && (
              <div
                data-testid="list-toolbar"
                className="flex min-h-12 items-center justify-between gap-row border-b border-border pb-cluster"
              >
                {selecting ? (
                  <div className="flex min-w-0 items-center gap-cluster">
                    <Checkbox
                      checked={selection.allState}
                      onChange={selection.toggleAll}
                      label={selection.allState === true ? 'Clear selection' : 'Select all'}
                      testId="select-all-box"
                    />
                    <button
                      type="button"
                      data-testid="select-all"
                      onClick={selection.toggleAll}
                      className="truncate text-sm font-medium hover:underline"
                    >
                      {selection.allState === true ? 'Clear all' : 'Select all'}
                    </button>
                    <span data-testid="select-count" className="truncate text-sm text-muted-foreground">
                      {selection.count} of {selection.total}
                    </span>
                  </div>
                ) : (
                  <>
                    <span className="truncate text-sm text-muted-foreground">Drag a song, or use the arrows</span>
                    {reorder && (
                      <button
                        type="button"
                        data-testid="edit-order"
                        disabled={reorder.saving}
                        onClick={reorder.onDone}
                        className="inline-flex h-8 shrink-0 items-center gap-inset rounded-full border border-ember bg-ember px-row text-sm font-medium text-ember-foreground transition-colors hover:bg-ember-soft disabled:opacity-50"
                      >
                        <CheckIcon className="size-4" />
                        Done
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {boxVisible && !isDesktop && (
              <ListSearchBox
                value={query}
                onChange={setQuery}
                onEscape={() => setSearchOpen(false)}
                autoFocus
              />
            )}
            {editingOrder && reorder ? (
              <ReorderList tracks={reorder.tracks} onMove={reorder.onMove} />
            ) : waitingForAll ? (
              <EmptyState>Searching all songs…</EmptyState>
            ) : filtering && shown.length === 0 ? (
              <EmptyState action={{ label: 'Clear', onClick: () => setQuery('') }}>
                No songs match &ldquo;{q.trim()}&rdquo;
              </EmptyState>
            ) : (
              // Scrolls to the first row, not the page top, so the cover
              // header stays off screen; clears the sticky desktop bar.
              <div ref={listAnchor} className="flex scroll-mt-[var(--ember-topbar-h,0px)] flex-col gap-stack">
                <TrackList
                  tracks={pageTracks}
                  indexOffset={paginated ? (page - 1) * PAGE_SIZE : 0}
                  showRank={showRank}
                  context={context}
                  onRemove={onRemoveTrack}
                  onReplace={onReplaceTrack}
                  trailing={trailing}
                  selection={canSelect ? selection : undefined}
                  addedLabel={addedLabel}
                  addedBy={addedBy}
                  {...listActions}
                />
                {paginated && (
                  <nav aria-label="Pages" data-testid="pager" className="flex flex-col items-center gap-cluster pt-cluster">
                    <p data-testid="pager-range" className="text-sm text-muted-foreground">
                      Songs {(page - 1) * PAGE_SIZE + 1} to {Math.min(page * PAGE_SIZE, total)} of {total}
                    </p>
                    <div className="flex items-center gap-inset">
                      <button
                        type="button"
                        aria-label="Previous page"
                        disabled={page === 1}
                        onClick={() => goTo(page - 1)}
                        className="inline-flex h-10 items-center gap-inset rounded-full px-row text-sm hover:bg-foreground/10 disabled:opacity-40"
                      >
                        <ChevronLeftIcon className="size-4" />
                        <span className="hidden sm:inline">Previous</span>
                      </button>
                      {pageItems(page, pageCount).map((n, i) =>
                        n === null ? (
                          <span key={`gap-${i}`} aria-hidden className="px-inset text-sm text-muted-foreground">&hellip;</span>
                        ) : (
                          <button
                            key={n}
                            type="button"
                            aria-label={`Page ${n}`}
                            aria-current={n === page ? 'page' : undefined}
                            onClick={() => goTo(n)}
                            className={cn(
                              'inline-flex h-10 min-w-10 items-center justify-center rounded-full px-inset text-sm tabular-nums hover:bg-foreground/10',
                              n === page && 'bg-foreground text-background hover:bg-foreground',
                            )}
                          >
                            {n}
                          </button>
                        ),
                      )}
                      <button
                        type="button"
                        aria-label="Next page"
                        disabled={page === pageCount}
                        onClick={() => goTo(page + 1)}
                        className="inline-flex h-10 items-center gap-inset rounded-full px-row text-sm hover:bg-foreground/10 disabled:opacity-40"
                      >
                        <span className="hidden sm:inline">Next</span>
                        <ChevronRightIcon className="size-4" />
                      </button>
                    </div>
                  </nav>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      {choosing ? (
        <div data-copy-bar className="sticky bottom-block z-20 mt-stack flex justify-center">
          <div className="flex w-full max-w-2xl gap-row rounded-xl border border-border bg-popover px-block py-row shadow-soft">
            <Button variant="ghost" className="flex-1" onClick={picking.exit}>Cancel</Button>
            <Button variant="ember" className="flex-1" disabled={!picking.count} onClick={() => setConfirming(true)}>
              Download {picking.count} {picking.count === 1 ? 'song' : 'songs'}
            </Button>
          </div>
          {confirming && (
            <DownloadConfirmation songs={picking.picked} files={download.files} onClose={() => setConfirming(false)}
              onConfirm={() => {
                setConfirming(false);
                download.onDownload(picking.picked);
                picking.exit();
              }} />
          )}
        </div>
      ) : canSelect && selectionBar}
      {children}
    </div>
  );
}
