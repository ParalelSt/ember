'use client';

import { useEffect } from 'react';
import { keepPreviousData, skipToken, useMutation, useQueryClient, type QueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useQueries, useQuery } from '@/hooks/useHydrationSafeQuery';
import { toast } from 'sonner';
import { api, type LikedPage } from '@/lib/api';
import { useAuth } from '@/components/providers/AuthProvider';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { logger } from '@/lib/logger/client';
import { LIKED_PIN, RECENT_PIN, pinLiked, pinList, playableFor } from '@/lib/offline';
import { nativeOfflinePresent } from '@/lib/offlineNative';
import { planMoves } from '@/lib/collab';
import { refFromPinId } from '@/lib/collections';
import { useOnline } from '@/lib/useOnline';
import { useOfflineCollections, useOfflineFallback, withOfflineData } from '@/hooks/useOfflineFallback';
import { PLAYLIST_PAGE_SIZE } from '@/lib/playlistPaging';
import type { CollectionTrack, Playlist, Track } from '@/types/track';

/** How often an open collaborative playlist asks for other people's
 *  changes, and how often the playlist list does (someone may have shared
 *  a playlist with you). Polling, like carlists (hooks/useSession), since
 *  PocketBase's realtime stream does not come through the /pb proxy under
 *  `next start` (tests/pranks-realtime.spike.mjs). Only while the page is
 *  visible. */
export const COLLAB_POLL_MS = 5_000;
export const PLAYLISTS_POLL_MS = 30_000;

export const QK = {
  /** Every liked song. Also the root of the keys below, so invalidating it
   *  refreshes the ids and the pages too. */
  likes: ['likes'] as const,
  /** The ids of every liked song (the hearts). */
  likeIds: ['likes', 'ids'] as const,
  /** One page of Liked songs (the Liked page until the whole list is in),
   *  and every page (`likedPages`). */
  likedPage: (page: number) => ['likes', 'page', page] as const,
  likedPages: ['likes', 'page'] as const,
  history: ['history'] as const,
  playlists: ['playlists'] as const,
  playlist: (id: string) => ['playlist', id] as const,
  // Under the playlist's key, so every edit that invalidates the playlist
  // refreshes its pages and its id index too.
  playlistPage: (id: string, page: number, perPage: number) => ['playlist', id, 'page', page, perPage] as const,
  playlistIds: (id: string) => ['playlist', id, 'ids'] as const,
  trending: ['trending'] as const,
  charts: ['charts'] as const,
  newReleases: ['new-releases'] as const,
  chart: (slug: string) => ['chart', slug] as const,
  mixes: ['mixes'] as const,
  mix: (key: string) => ['mix', key] as const,
  recommended: (seed: string | undefined) => ['recommended', seed ?? null] as const,
  artist: (id: string) => ['artist', id] as const,
  album: (id: string) => ['album', id] as const,
  track: (videoId: string) => ['track', videoId] as const,
  search: (q: string) => ['search', q] as const,
  uploads: ['uploads'] as const,
  /** Your own uploads (Settings > Uploads), with size and date. */
  myUploads: ['uploads', 'mine'] as const,
  /** Which playlists have a song (the Add to playlist menu's marks). */
  containing: (trackId: string) => ['playlists-containing', trackId] as const,
  containingAll: ['playlists-containing'] as const,
  /** Songs per playlist (the head unit's covers sidebar). */
  playlistCounts: ['playlist-counts'] as const,
};

/** Observe collection data already loaded by pages or player actions. The nav
 *  never fetches songs just to fill a cover or count. */
export function useCachedCollectionTracks() {
  const [liked, recent, uploads] = useQueries({
    queries: [QK.likes, QK.history, QK.uploads].map((queryKey) => ({
      queryKey,
      queryFn: skipToken,
    })),
  });
  return {
    heart: liked.data as Track[] | undefined,
    clock: recent.data as Track[] | undefined,
    upload: uploads.data as Track[] | undefined,
  };
}

/** Every song members have uploaded to this server, a shared library, not
 *  a per-user one. */
export function useQueryUploads() {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.uploads,
    queryFn: () => api.listUploads().then((r) => r.tracks),
    enabled: !!user,
  });
}

/** Songs per page on the Liked page: the pager's own page size. */
export const LIKED_PAGE_SIZE = PLAYLIST_PAGE_SIZE;

/** Every liked song, from the server. */
export const fetchAllLikes = (): Promise<CollectionTrack[]> => api.listLikes().then((r) => r.tracks);

/** Liked songs, every one of them: the device's saved copy, offline and
 *  the downloads go by it. Offline with none loaded or saved here: the
 *  downloaded Liked songs (the `liked` pin), straight from the device. */
export function useQueryLikes() {
  const { user } = useAuth();
  const query = useQuery({
    queryKey: QK.likes,
    queryFn: fetchAllLikes,
    enabled: !!user,
  });
  return useOfflineFallback(query, LIKED_PIN, (tracks) => tracks);
}

/** The ids of a whole liked list, worked out once per list. */
const idsOfList = new WeakMap<Track[], string[]>();
function likedIdsOf(list: Track[]): string[] {
  let ids = idsOfList.get(list);
  if (!ids) {
    ids = list.map((t) => t.id);
    idsOfList.set(list, ids);
  }
  return ids;
}

/** The ids of every liked song: all a heart needs, a small download. Until
 *  they are in, the whole list's ids when that is here (loaded first, or an
 *  older app's saved lists). Offline with neither: the downloaded Liked
 *  songs' ids. */
export function useQueryLikeIds() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: QK.likeIds,
    queryFn: () => api.listLikeIds().then((r) => r.ids),
    enabled: !!user,
    placeholderData: () => {
      const whole = qc.getQueryData<Track[]>(QK.likes);
      return whole ? likedIdsOf(whole) : undefined;
    },
  });
  return useOfflineFallback(query, LIKED_PIN, (tracks) => tracks.map((t) => t.id));
}

/** One page of Liked songs and the size of the whole list: what the Liked
 *  page shows until the whole list is here. The page on screen stays while
 *  the next one loads. Online only (the page asks only then). */
export function useQueryLikedPage(page: number, enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.likedPage(page),
    queryFn: () => api.listLikesPage(page, LIKED_PAGE_SIZE),
    placeholderData: keepPreviousData,
    enabled: enabled && !!user,
  });
}

export function useQueryHistory() {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.history,
    queryFn: () => api.getHistory().then((r) => r.tracks),
    enabled: !!user,
  });
}

/** The playlist list. `poll: false` for a reader that is mounted but not on
 *  screen (the phone's hidden sidebar, the closed drawer): it reads the
 *  shared list and fetches it once if there is none, but does not poll.
 *  Coming on screen, a list older than the poll is fetched again at once. */
export function useQueryPlaylists({ poll = true }: { poll?: boolean } = {}) {
  const { user } = useAuth();
  const query = useQuery({
    queryKey: QK.playlists,
    queryFn: () => api.listPlaylists().then((r) => r.playlists),
    enabled: !!user,
    refetchInterval: poll ? PLAYLISTS_POLL_MS : false,
  });
  const { refetch, dataUpdatedAt } = query;
  useEffect(() => {
    if (!poll || !user || !dataUpdatedAt) return;
    if (Date.now() - dataUpdatedAt >= PLAYLISTS_POLL_MS) void refetch();
    // Only on coming on screen: the poll itself does the rest.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poll]);
  // Offline with no list loaded or saved here: the downloaded playlists.
  const online = useOnline();
  const offlineNeeded = !online && !!user && query.data === undefined;
  const downloaded = useOfflineCollections(offlineNeeded);
  if (!offlineNeeded || !downloaded) return query;
  return withOfflineData<UseQueryResult<Playlist[]>>(query, downloaded
    .filter((c) => refFromPinId(c.id).kind === 'playlist')
    .map((c): Playlist => ({ id: c.id, name: c.name, created_at: '', artwork_url: null, track_count: c.total })));
}

/** How many songs each playlist holds, by id. Only the head unit's covers
 *  sidebar shows it, so only it asks (`enabled`); refreshed with the
 *  playlists' own poll. */
export function useQueryPlaylistCounts(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.playlistCounts,
    queryFn: () => api.playlistSongCounts().then((r) => r.counts),
    enabled: enabled && !!user,
    refetchInterval: PLAYLISTS_POLL_MS,
  });
}

/** Your own edits to a playlist's songs (a move, a removal) that the server
 *  has not answered yet, per playlist, and a counter that ticks whenever one
 *  starts or ends. A fetch that overlaps one read the songs from before it,
 *  so its answer would put the old order back over the row that just moved:
 *  it keeps what is on screen instead, and the refetch after the edit (or the
 *  next poll) brings the server's order. */
const pendingEdits = new Map<string, number>();
let editTick = 0;
function editStarted(id: string) {
  pendingEdits.set(id, (pendingEdits.get(id) ?? 0) + 1);
  editTick += 1;
}
function editEnded(id: string) {
  const left = (pendingEdits.get(id) ?? 1) - 1;
  if (left > 0) pendingEdits.set(id, left);
  else pendingEdits.delete(id);
  editTick += 1;
}

type PlaylistData = Awaited<ReturnType<typeof api.getPlaylist>>;

function fetchPlaylist(qc: QueryClient, id: string) {
  return async (): Promise<PlaylistData> => {
    const tick = editTick;
    const quiet = !pendingEdits.has(id);
    const fresh = await api.getPlaylist(id);
    if (quiet && !pendingEdits.has(id) && tick === editTick) return fresh;
    return qc.getQueryData<PlaylistData>(QK.playlist(id)) ?? fresh;
  };
}

/** The playlist is gone for this person: deleted, or they were removed
 *  from it (the server answers both with a 404). Anything else (the host
 *  restarting, a dropped connection) is passing. */
export function isPlaylistGone(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status === 404 || status === 403;
}

/** How often an open playlist asks again: a collaborative one follows the
 *  other people's edits, and stops only once it is gone (the page says so
 *  instead). A poll that fails for a passing reason keeps the songs on
 *  screen and tries again. */
export function playlistPollMs(state: { status: string; data?: PlaylistData; error: unknown }): number | false {
  if (state.status === 'error' && isPlaylistGone(state.error)) return false;
  return state.data?.playlist.collaborative ? COLLAB_POLL_MS : false;
}

/** One playlist with its songs. Offline with none loaded or saved here: a
 *  downloaded playlist's songs from the device, under the name it was
 *  pinned with. Not downloaded, it stays without data (the page says so).
 *  `enabled: false` holds the whole-playlist fetch until something needs
 *  every song at once (sort, search, select, edit order, a download); the
 *  offline fallback applies either way. */
export function useQueryPlaylist(id: string, enabled = true) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: QK.playlist(id),
    queryFn: fetchPlaylist(qc, id),
    refetchInterval: (q) => playlistPollMs(q.state),
    enabled,
  });
  const pinName = useOfflineStore((s) => s.pins.find((p) => p.id === id)?.name ?? null);
  return useOfflineFallback(query, id, (tracks) => ({
    playlist: { id, name: pinName ?? 'Playlist', created_at: '', artwork_url: null, track_count: tracks.length },
    tracks,
  }));
}

/** One page of the playlist (the playlist page's own view of a big
 *  playlist): the previous page stays on screen while the next one loads.
 *  Online only: offline, or downloaded, the page uses useQueryPlaylist. */
export function useQueryPlaylistPage(id: string, page: number, enabled: boolean) {
  return useQuery({
    queryKey: QK.playlistPage(id, page, PLAYLIST_PAGE_SIZE),
    queryFn: () => api.getPlaylistPage(id, page, PLAYLIST_PAGE_SIZE),
    placeholderData: keepPreviousData,
    refetchInterval: (q) => playlistPollMs({ status: q.state.status, data: q.state.data, error: q.state.error }),
    enabled,
  });
}

/** The songs of several playlists at once (the Copy to… picker's "N already
 *  there"), sharing the cache with each playlist's own page. `enabled`
 *  holds the fetches until the picker opens. Missing ids are still
 *  loading. */
export function useQueryPlaylistTracks(ids: string[], enabled: boolean): Map<string, Track[]> {
  const qc = useQueryClient();
  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: QK.playlist(id),
      queryFn: fetchPlaylist(qc, id),
      enabled,
    })),
  });
  const out = new Map<string, Track[]>();
  results.forEach((r, i) => {
    if (r.data) out.set(ids[i], r.data.tracks);
  });
  return out;
}

/** The ids of your playlists that already have this song. `enabled` holds
 *  the fetch until the Add to playlist menu opens. */
export function useQueryPlaylistsContaining(trackId: string, enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.containing(trackId),
    queryFn: () => api.playlistsContaining(trackId).then((r) => r.playlistIds),
    enabled: enabled && !!user && !!trackId,
  });
}

export function useQueryTrending() {
  return useQuery({
    queryKey: QK.trending,
    queryFn: () => api.getTrending().then((r) => r.tracks),
    staleTime: 5 * 60_000,
  });
}

/** The chart tiles for Home: Popular now and the genre charts. */
export function useQueryCharts() {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.charts,
    queryFn: () => api.getCharts(),
    enabled: !!user,
    staleTime: 5 * 60_000,
  });
}

/** The Home "New releases" row. No polling: the server refreshes its ledger
 *  once a day and the row is picked from it per load. */
export function useQueryNewReleases() {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.newReleases,
    queryFn: () => api.getNewReleases(),
    enabled: !!user,
    staleTime: 5 * 60_000,
  });
}

/** One chart's songs (`popular` or a genre chart slug). */
export function useQueryChart(slug: string) {
  return useQuery({
    queryKey: QK.chart(slug),
    queryFn: () => api.getChart(slug),
    enabled: !!slug,
    staleTime: 5 * 60_000,
  });
}

/** How often Home asks again while the member's first mixes are building. */
export const MIXES_BUILDING_POLL_MS = 15_000;

/** The signed-in member's genre mixes (tiles). Polls while a build runs, so
 *  the shelf turns up without a reload. */
export function useQueryMixes() {
  const { user } = useAuth();
  return useQuery({
    queryKey: QK.mixes,
    queryFn: () => api.getMixes(),
    enabled: !!user,
    staleTime: 5 * 60_000,
    refetchInterval: (q) => (q.state.data?.building ? MIXES_BUILDING_POLL_MS : false),
  });
}

/** One mix with its songs. */
export function useQueryMix(key: string) {
  return useQuery({
    queryKey: QK.mix(key),
    queryFn: () => api.getMix(key),
    enabled: !!key,
    staleTime: 5 * 60_000,
  });
}

/** Home's "Because you played" radio. Only with a seed: without one the
 *  server answers today's chart, which the Trending shelf already shows, so
 *  the shelf stays hidden for someone with no history (as it always was). */
export function useQueryRecommended(seed: string | undefined) {
  return useQuery({
    queryKey: QK.recommended(seed),
    queryFn: () => api.getRecommended(seed).then((r) => r.tracks),
    enabled: !!seed,
  });
}

export function useQueryArtist(id: string) {
  return useQuery({
    queryKey: QK.artist(id),
    queryFn: () => api.getArtist(id),
    enabled: !!id,
  });
}

export function useQueryAlbum(id: string | null | undefined) {
  return useQuery({
    queryKey: QK.album(id ?? ''),
    queryFn: () => api.getAlbum(id!),
    enabled: !!id,
    staleTime: 60 * 60_000,
  });
}

export function useQueryTrack(videoId: string | null | undefined) {
  return useQuery({
    queryKey: QK.track(videoId ?? ''),
    queryFn: () => api.getTrack(videoId!).then((r) => r.track),
    enabled: !!videoId,
    staleTime: 60 * 60_000,
  });
}

/** Same tracks, order ignored: pins carry the list the native side stored, and
 *  the query cache reorders on every like. */
function sameTrackIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((id, i) => id === sb[i]);
}

/** Every like and unlike, wherever its heart is. */
const LIKE_MUTATION_KEY = ['like-toggle'] as const;

export function useExecuteToggleLike() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: LIKE_MUTATION_KEY,
    // One at a time, in the order they were tapped: a quick like then
    // unlike used to race, and the server could take the unlike first
    // (nothing to delete) and then the like, keeping a song the listener
    // had just unliked.
    scope: { id: 'like-toggle' },
    mutationFn: async ({ track, wasLiked }: { track: Track; wasLiked: boolean }) =>
      wasLiked ? api.unlike(track.id) : api.like(track),
    onMutate: async ({ track, wasLiked }) => {
      // Every key under the liked list: the whole list, the ids, the pages.
      await qc.cancelQueries({ queryKey: QK.likes });
      const snapshot = qc.getQueriesData({ queryKey: QK.likes });
      applyLikeToggle(qc, track, wasLiked);
      return { snapshot };
    },
    onError: (_e, { wasLiked }, ctx) => {
      // As it was. A key that had nothing stays without (setQueryData
      // ignores undefined), and the refetch in onSettled settles it.
      for (const [key, data] of ctx?.snapshot ?? []) qc.setQueryData(key, data);
      // The heart goes back: said, or a like lost to a dropped connection
      // went unnoticed.
      toast.error(wasLiked ? "Couldn't remove that like" : "Couldn't like that song");
    },
    onSettled: () => {
      // Another toggle still on its way: the server's list does not have it
      // yet, and refetching now would put back the heart it just changed.
      // The last one to finish refetches.
      if (qc.isMutating({ mutationKey: LIKE_MUTATION_KEY }) > 1) return;
      qc.invalidateQueries({ queryKey: QK.likes });
      void syncLikedPin(qc);
    },
  });
}

/** A like or an unlike, shown at once wherever the liked list is cached:
 *  the whole list, the ids (the hearts) and the Liked page's pages. Only
 *  what is cached changes: a list that is not here is not made up from one
 *  song. `track.id` is the id to add or, for an unlike, the liked row's own
 *  id (useLikeRule hands that in, however this copy spells it). */
export function applyLikeToggle(qc: QueryClient, track: Track, wasLiked: boolean): void {
  const id = track.id;
  const added: CollectionTrack = { ...track, addedAt: new Date().toISOString() };
  qc.setQueryData<Track[]>(QK.likes, (prev) => {
    if (prev === undefined) return prev;
    return wasLiked ? prev.filter((t) => t.id !== id) : [added, ...prev.filter((t) => t.id !== id)];
  });
  qc.setQueryData<string[]>(QK.likeIds, (prev) => {
    if (prev === undefined) return prev;
    return wasLiked ? prev.filter((x) => x !== id) : [id, ...prev.filter((x) => x !== id)];
  });
  // Newest first: a like lands at the top of page 1 (its last song moves
  // on to page 2), an unlike leaves whichever page held it. Every page's
  // count of the whole list follows.
  qc.setQueriesData<LikedPage>({ queryKey: QK.likedPages }, (page) => {
    if (!page) return page;
    const had = page.tracks.some((t) => t.id === id);
    const tracks = wasLiked
      ? page.tracks.filter((t) => t.id !== id)
      : page.page === 1
        ? [added, ...page.tracks.filter((t) => t.id !== id)].slice(0, page.perPage)
        : page.tracks;
    const totalItems = Math.max(0, page.totalItems + (wasLiked ? -1 : had ? 0 : 1));
    return { ...page, tracks, totalItems, totalPages: Math.ceil(totalItems / page.perPage) };
  });
}

/** Liked songs are pinned for offline: keep the native download synced with
 *  every like/unlike so it never drifts (re-pin only downloads what's
 *  missing and drops what's no longer liked). The pin is the whole list:
 *  when it is not here, it is loaded first, and without it nothing is
 *  re-pinned (a partial list would drop the downloads it leaves out). */
async function syncLikedPin(qc: QueryClient) {
  if (!nativeOfflinePresent()) return;
  const pin = useOfflineStore.getState().pins.find((p) => p.id === LIKED_PIN);
  if (!pin) return;
  if (useOfflineStore.getState().pinModes[LIKED_PIN] === 'some') return;
  const likes = qc.getQueryData<Track[]>(QK.likes)
    ?? (await qc.fetchQuery({ queryKey: QK.likes, queryFn: fetchAllLikes }).catch(() => undefined));
  if (!likes) return;
  // A re-pin restarts the download service, which flashes its "Preparing
  // downloads" notification even when there is nothing to do. onSettled
  // fires after the invalidated refetch too, so skip the call whenever the
  // pinned set already matches.
  // Compare against the playable set: pinList drops unavailable tracks,
  // so the raw likes would never match once one liked song is dead.
  if (sameTrackIds(pin.trackIds, playableFor(likes).map((t) => t.id))) return;
  // A refusal waits for the next like, which tries the sync again.
  void pinLiked(likes).catch(() => {});
}

export function useExecuteRecordPlay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (track: Track) => api.recordPlay(track),
    onMutate: async (track) => {
      await qc.cancelQueries({ queryKey: QK.history });
      const prev = qc.getQueryData<Track[]>(QK.history) ?? [];
      const next = [track, ...prev.filter((t) => t.id !== track.id)].slice(0, 50);
      qc.setQueryData(QK.history, next);
      return { prev };
    },
    onError: (_e, _t, ctx) => {
      if (ctx?.prev) qc.setQueryData(QK.history, ctx.prev);
    },
    onSettled: () => {
      // Recently played is pinned for offline the same way Liked is: keep the
      // native download synced with every play for whole-list pins.
      if (!nativeOfflinePresent()) return;
      const pin = useOfflineStore.getState().pins.find((p) => p.id === RECENT_PIN);
      if (!pin || useOfflineStore.getState().pinModes[RECENT_PIN] === 'some') return;
      const history = qc.getQueryData<Track[]>(QK.history) ?? [];
      if (sameTrackIds(pin.trackIds, playableFor(history).map((t) => t.id))) return;
      // A refusal waits for the next play, which tries the sync again.
      void pinList(RECENT_PIN, 'Recently played', history).catch(() => {});
    },
  });
}

export function useExecuteCreatePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.createPlaylist(name).then((r) => r.playlist),
    onSuccess: (playlist) => {
      const prev = qc.getQueryData<Playlist[]>(QK.playlists) ?? [];
      qc.setQueryData(QK.playlists, [playlist, ...prev]);
      logger.breadcrumb('library', 'playlist.create', { id: playlist.id, name: playlist.name });
    },
  });
}

export function useExecuteDeletePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deletePlaylist(id),
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: QK.playlists });
      qc.invalidateQueries({ queryKey: QK.containingAll });
      logger.breadcrumb('library', 'playlist.delete', { id });
    },
  });
}

export function useExecuteAddToPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, track }: { id: string; track: Track }) => api.addToPlaylist(id, track),
    onSuccess: (_d, { id, track }) => {
      qc.invalidateQueries({ queryKey: QK.playlist(id) });
      // The list's song counts and cover mosaics.
      qc.invalidateQueries({ queryKey: QK.playlists });
      logger.breadcrumb('library', 'playlist.add', { playlistId: id, trackId: track.id });
    },
    // Added, or found already there (409): either way the menu's marks
    // for this song are out of date.
    onSettled: (_d, _e, { track }) => {
      qc.invalidateQueries({ queryKey: QK.containing(track.id) });
    },
  });
}

export function useExecuteUpdatePlaylistArtwork() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, file }: { id: string; file: File }) => api.updatePlaylistArtwork(id, file),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: QK.playlist(id) });
      qc.invalidateQueries({ queryKey: QK.playlists });
    },
  });
}

export function useExecuteRemoveFromPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, trackId }: { id: string; trackId: string }) => api.removeFromPlaylist(id, trackId),
    onMutate: async ({ id, trackId }) => {
      editStarted(id);
      await qc.cancelQueries({ queryKey: QK.playlist(id) });
      const prev = qc.getQueryData<{ tracks: Track[]; playlist: Playlist }>(QK.playlist(id));
      if (prev) {
        qc.setQueryData(QK.playlist(id), { ...prev, tracks: prev.tracks.filter((t) => t.id !== trackId) });
      }
      // If this playlist is what's CURRENTLY playing, drop the track from the
      // live player queue too, the queue is a snapshot, so without this the
      // removed song still plays when its turn comes (until a refresh).
      const s = usePlayerStore.getState();
      if (s.context?.type === 'playlist' && s.context.playlistId === id) {
        const removeIdx = s.queue.findIndex((t) => t.id === trackId);
        if (removeIdx >= 0) {
          const queue = s.queue.filter((_, i) => i !== removeIdx);
          let index = s.index;
          if (removeIdx < index) index -= 1;
          // Removing the playing track itself: index now points at the next
          // song and the player's id-effect advances to it automatically.
          if (index > queue.length - 1) index = queue.length - 1;
          // The playlist part of the queue (where loop-all wraps) is one
          // shorter when the song came from it, not from the radio tail.
          const baseCount = removeIdx < s.baseCount ? s.baseCount - 1 : s.baseCount;
          usePlayerStore.setState({ queue, index, baseCount });
        }
      }
      return { prev, id };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev && ctx?.id) qc.setQueryData(QK.playlist(ctx.id), ctx.prev);
    },
    onSettled: (_d, _e, { id, trackId }) => {
      editEnded(id);
      qc.invalidateQueries({ queryKey: QK.containing(trackId) });
      qc.invalidateQueries({ queryKey: QK.playlists });
    },
  });
}

export function useExecuteReplaceInPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, trackId, track }: { id: string; trackId: string; track: Track }) =>
      api.replaceInPlaylist(id, trackId, track),
    onSuccess: (_d, { id, trackId, track }) => {
      qc.invalidateQueries({ queryKey: QK.playlist(id) });
      qc.invalidateQueries({ queryKey: QK.playlists });
      qc.invalidateQueries({ queryKey: QK.containingAll });
      logger.breadcrumb('library', 'playlist.replace', { playlistId: id, from: trackId, to: track.id });
    },
  });
}

export function useExecuteRenamePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => api.renamePlaylist(id, name),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: QK.playlist(id) });
      qc.invalidateQueries({ queryKey: QK.playlists });
    },
  });
}

/** Edit order's Done: `order` is the songs' ids as the list shows them.
 *  The cache takes the new order at once; the server gets the fewest
 *  single moves that make it (lib/collab's planMoves), one after the other
 *  because each reads the order the last one left. A song someone else
 *  added meanwhile stays, after the rest; one they removed is skipped. A
 *  refusal puts the old order back (the refetch brings whatever did land). */
export function useExecuteReorderPlaylist() {
  const qc = useQueryClient();
  type Data = { playlist: Playlist; tracks: CollectionTrack[] };
  return useMutation({
    onMutate: async ({ id }) => {
      editStarted(id);
      await qc.cancelQueries({ queryKey: QK.playlist(id) });
      return { prev: qc.getQueryData<Data>(QK.playlist(id)) };
    },
    mutationFn: async ({ id, order }: { id: string; order: string[] }) => {
      // Planned from the order before this change, then shown at once.
      const prev = qc.getQueryData<Data>(QK.playlist(id));
      const current = (prev?.tracks ?? []).map((t) => t.id);
      const ids = lineUp(current, order);
      if (prev) {
        const byId = new Map(prev.tracks.map((t) => [t.id, t]));
        qc.setQueryData<Data>(QK.playlist(id), { ...prev, tracks: ids.map((x) => byId.get(x)!) });
      }
      for (const m of planMoves(current, ids)) {
        await api.movePlaylistTrack(id, m.trackId, m.to);
      }
      return { ok: true as const };
    },
    onError: (_e, { id }, ctx) => {
      if (ctx?.prev) qc.setQueryData(QK.playlist(id), ctx.prev);
    },
    onSettled: (_d, _e, { id }) => {
      editEnded(id);
      // The first songs' covers (the list's mosaics) may have moved.
      void qc.invalidateQueries({ queryKey: QK.playlists });
      return qc.invalidateQueries({ queryKey: QK.playlist(id) });
    },
  });
}

/** `order` with the songs no longer in `current` left out and the ones it
 *  does not know (added meanwhile) after the rest. */
function lineUp(current: string[], order: string[]): string[] {
  const here = new Set(current);
  const known = new Set(order);
  return [...order.filter((x) => here.has(x)), ...current.filter((x) => !known.has(x))];
}

/** Copy songs into a playlist (the Copy to… bar). The server skips the ones
 *  already there and answers `{ added, skipped }`. */
export function useExecuteBulkAddToPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tracks }: { id: string; tracks: Track[] }) => api.bulkAddToPlaylist(id, tracks),
    onSuccess: (outcome, { id }) => {
      qc.invalidateQueries({ queryKey: QK.playlist(id) });
      qc.invalidateQueries({ queryKey: QK.playlists });
      // Which playlists hold these songs changed: the Add to playlist
      // menu's marks are out of date.
      qc.invalidateQueries({ queryKey: QK.containingAll });
      logger.breadcrumb('library', 'playlist.bulkAdd', { playlistId: id, added: outcome.added, skipped: outcome.skipped.length });
    },
  });
}

/** Copy songs into Liked songs, which likes every one of them. Only call it
 *  after the member said yes to that (the route refuses otherwise). */
export function useExecuteBulkLike() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tracks: Track[]) => api.bulkLike(tracks),
    onSuccess: async (outcome) => {
      logger.breadcrumb('library', 'likes.bulk', { added: outcome.added, skipped: outcome.skipped.length });
      await qc.invalidateQueries({ queryKey: QK.likes });
      void syncLikedPin(qc);
    },
  });
}

/** Swap a dead track for a live one in Likes: like the replacement first
 *  (so it's never briefly missing), then unlike the old one. */
export function useExecuteReplaceLike() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ oldId, track }: { oldId: string; track: Track }) => {
      await api.like(track);
      await api.unlike(oldId);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: QK.likes }),
  });
}
