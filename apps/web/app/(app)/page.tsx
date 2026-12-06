'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { TrackShelf } from '@/components/track/TrackShelf';
import { TrackCard } from '@/components/track/TrackCard';
import {
  useQueryCharts,
  useQueryMixes,
  useQueryHistory,
  useQueryUploads,
  useQueryLikes,
  useQueryRecommended,
  useQueryTrending,
  useQueryNewReleases,
} from '@/hooks/useLibrary';
import { OnlineOnly } from '@/components/OnlineOnly';
import { usePlayer } from '@/components/player/PlayerProvider';
import { useUiStore } from '@/stores/useUiStore';
import { FriendsListening } from '@/components/FriendsListening';
import type { Track } from '@/types/track';
import { RowShelf } from '@/components/page/RowShelf';
import { CollectionCard } from '@/components/library/CollectionCard';
import { QuickGrid } from '@/components/home/QuickGrid';
import { HomeChips } from '@/components/home/HomeChips';
import { NewReleasesRow } from '@/components/home/NewReleasesRow';
import { BecauseYouPlayed } from '@/components/home/BecauseYouPlayed';
import { useAuth } from '@/components/providers/AuthProvider';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { useCollections } from '@/hooks/useCollections';
import { useQueryLiveCarlist } from '@/hooks/useSession';
import { usePlayCollection } from '@/hooks/usePlayCollection';
import { usePlayerStore } from '@/stores/usePlayerStore';
import {
  QUICK_MAX,
  QUICK_MAX_DESKTOP,
  homeChips,
  phoneHomeView,
  quickPicks,
  recentFirst,
  type HomeFilter,
  type HomeRowKey,
  type QuickPick,
} from '@/lib/home';
import { playlistCover } from '@/lib/collections';
import { publicName } from '@/lib/collab';
import { ChartTile } from '@/components/charts/ChartTile';
import { CHART_INK } from '@/lib/genres/taxonomy';
import { kindLook, mixKind, MAX_MIXES } from '@/lib/mixes/kinds';
import { MixCard } from '@/components/mixes/MixCard';
import { Skeleton } from '@/components/ui/skeleton';
import { POPULAR_COLOR, POPULAR_SLUG, tileCovers } from '@/lib/chartsView';
import { MusicIcon } from '@/components/icons';
import { RowNavProvider } from '@/components/page/RowNavContext';
import dynamic from 'next/dynamic';
import { uiSwitch } from '@/components/providers/uiSwitch';

/** A song with no cover art (an upload without one, a track whose source
 *  gave none) gets a music note in its box, not a bare black square that
 *  reads as a broken, empty card. */
const TILE_ART_FALLBACK = <MusicIcon className="size-10" data-testid="tile-art-fallback" />;

interface Section {
  key: string;
  title: string;
  tracks: Track[];
  loading?: boolean;
  hidden?: boolean;
}

function NewHomePage() {
  const search = useSearchParams();
  const focus = search.get('focus');
  // "Show all" on a row opens that row alone as a full grid (?row=<key>).
  const rowParam = search.get('row');
  const { current, isPlaying, playTrack, toggle } = usePlayer();
  // The shelves are presentational, so the page reads the lyrics flag and
  // renders the cards (with their playback state) itself.
  const lyricsOpen = useUiStore((s) => s.lyricsOpen);
  // A phone and a desktop window get the same Home (chips, quick grid, the
  // owner's order B of sideways rows), each with its own sizes: 140px tiles
  // that snap by touch on a phone, 180px tiles with header arrows, a
  // four-column grid and a same 180px tiles for every row (recommendations too) on md and up. A media query, not
  // md: classes, so only one of the two is ever in the page.
  const isDesktop = useIsDesktop();
  const collection = usePlayCollection();

  // The player rebuilds its toggle whenever the song changes and the
  // current id moves with it; the cards read both through a ref, so each
  // shelf keeps one activate handler while it is on screen and the
  // memoized cards skip every play/pause or song change that is not
  // theirs. One handler per shelf: it queues that shelf's list.
  const playState = useRef({ currentId: null as string | null, toggle: () => {} });
  useEffect(() => {
    playState.current = { currentId: current?.id ?? null, toggle };
  });
  const { user } = useAuth();
  const [filter, setFilter] = useState<HomeFilter>('all');
  // Switching chips (All, Playlists, Mixes, Charts) starts the new view at the
  // top, not wherever the last one was scrolled to.
  const pickFilter = (next: HomeFilter) => {
    setFilter(next);
    const scroller = document.querySelector<HTMLElement>('[data-app-scroller]');
    if (scroller) scroller.scrollTop = 0;
  };

  // Reset the scroll position whenever the focus changes, going INTO a
  // focused song box (so you start at its top) and coming back OUT (so the
  // home page restarts from the top, not wherever you were when you clicked
  // Show all from a lower row). We reset immediately AND across two
  // animation frames because the new content can shift the layout after
  // first paint (data resolving, image dimensions arriving, etc.), a
  // one-shot scroll lands "close to the top" but not all the way.
  useEffect(() => {
    // The page scrolls in the shell's scroller around <main>, not in <main>
    // itself (app/(app)/layout.tsx), so reset that one.
    const scroller = document.querySelector<HTMLElement>('[data-app-scroller]');
    if (!scroller) return;
    const reset = () => { scroller.scrollTop = 0; };
    reset();
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      reset();
      raf2 = requestAnimationFrame(reset);
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [focus, rowParam]);

  const { data: history = [] } = useQueryHistory();
  const { data: liked = [] } = useQueryLikes();
  const { data: uploads = [] } = useQueryUploads();
  const { data: trending = [], isLoading: trendingLoading } = useQueryTrending();
  const { data: charts } = useQueryCharts();
  const genreCharts = charts?.genres ?? [];
  const { data: releasesData } = useQueryNewReleases();
  const releases = releasesData?.releases ?? [];
  const { data: mixesData } = useQueryMixes();
  const mixes = (mixesData?.mixes ?? []).filter((m) => m.count > 0);
  // Radio grows from a YouTube video: an upload's (or Jamendo's) id is no
  // seed, and the server answers it with today's chart instead.
  const seedTrack = history.find((t) => t.source === 'youtube');
  const { data: recommended = [], isLoading: recommendedLoading } = useQueryRecommended(seedTrack?.sourceId);

  // One activate handler per shelf, so its cards can keep the same prop
  // while they are on screen: it starts the song with that shelf as the
  // queue, or toggles when the card is the song already playing (the rule
  // the card used to own). The current id and the player's toggle come
  // from the ref above, so the handler keeps its identity while songs
  // change.
  const activateRecommended = useCallback(
    (track: Track) => {
      if (playState.current.currentId === track.id) { playState.current.toggle(); return; }
      playTrack(track, recommended);
    },
    [playTrack, recommended],
  );
  const activateTrending = useCallback(
    (track: Track) => {
      if (playState.current.currentId === track.id) { playState.current.toggle(); return; }
      playTrack(track, trending);
    },
    [playTrack, trending],
  );
  const activateLiked = useCallback(
    (track: Track) => {
      if (playState.current.currentId === track.id) { playState.current.toggle(); return; }
      playTrack(track, liked);
    },
    [playTrack, liked],
  );
  const activateHistory = useCallback(
    (track: Track) => {
      if (playState.current.currentId === track.id) { playState.current.toggle(); return; }
      playTrack(track, history);
    },
    [playTrack, history],
  );
  // The cards a shelf renders: same card shape everywhere, the shelf's own
  // handler for activation. renderTile is rebuilt when the playback state
  // moves, but the props inside it are stable, so the memoized cards skip
  // everything the change does not touch.
  const renderTile = (t: Track, list: Track[], activate: (track: Track) => void) => (
    <TrackCard
      track={t}
      variant={isDesktop ? 'tile-lg' : 'tile'}
      // Rows of songs read "Song · <artist>", Spotify's Recents tiles.
      kind="Song"
      artworkFallback={TILE_ART_FALLBACK}
      active={current?.id === t.id}
      // Only the current card is told it is playing, so the rest are
      // skipped by React.memo on a play/pause.
      playing={current?.id === t.id ? isPlaying : false}
      onActivate={activate}
    />
  );
  const shelfRenderers: Record<string, (t: Track, list: Track[]) => ReactNode> = {
    recommended: (t: Track, list: Track[]) => renderTile(t, list, activateRecommended),
    trending: (t: Track, list: Track[]) => renderTile(t, list, activateTrending),
    liked: (t: Track, list: Track[]) => renderTile(t, list, activateLiked),
    history: (t: Track, list: Track[]) => renderTile(t, list, activateHistory),
  };

  const { system, playlists } = useCollections();
  const { data: carlist } = useQueryLiveCarlist();
  const playbackContext = usePlayerStore((s) => s.context);
  const playingPlaylistId = playbackContext?.type === 'playlist' ? playbackContext.playlistId : null;

  const recsTitle = seedTrack ? `Because you played "${seedTrack.title}"` : 'Recommended for you';

  const sections: Section[] = [
    { key: 'recommended', title: recsTitle, tracks: recommended, loading: recommendedLoading },
    { key: 'trending', title: 'Popular now', tracks: trending, loading: trendingLoading },
    { key: 'liked', title: 'From your liked songs', tracks: liked, hidden: liked.length === 0 },
    { key: 'history', title: 'Recently played', tracks: history, hidden: history.length === 0 },
  ];

  // The rows (the owner's order B, lib/home.ts PHONE_ORDER, on a desktop
  // too) and which of them have something to show, which also decides the
  // chips. "From your liked songs" is not one of them: Liked songs is in
  // the grid. Its focus view stays for old links.
  const available = new Set<HomeRowKey>(['friends']);
  if (history.length > 0) available.add('history');
  if (recommended.length > 0 || recommendedLoading) available.add('recommended');
  if (playlists.length > 0) available.add('playlists');
  if (trending.length > 0 || trendingLoading || genreCharts.length > 0) available.add('charts');
  if (mixes.length > 0) available.add('mixes');
  if (releases.length > 0) available.add('releases');
  const chips = homeChips(available);
  const view = phoneHomeView(filter, available);
  const myName = publicName(user);

  const focused = focus ? sections.find((s) => s.key === focus && !s.hidden) : null;
  // The focused view's cards share the same stable handler shape: one for
  // the row the view shows, playing that row's list.
  const focusedTracks = focused?.tracks;
  const activateFocused = useCallback(
    (track: Track) => {
      if (playState.current.currentId === track.id) { playState.current.toggle(); return; }
      playTrack(track, focusedTracks ?? []);
    },
    [playTrack, focusedTracks],
  );
  // The full grid of one row, only for a row Home has on screen.
  const fullRow =
    rowParam && view.rows.includes(rowParam as HomeRowKey) && (isDesktop || rowParam !== 'recommended')
      ? (rowParam as HomeRowKey)
      : null;

  const quick = quickPicks({
    liked: system.find((c) => c.ref.kind === 'liked'),
    // Phone only (desktop styles are not chosen): each shows once it has songs.
    recent: !isDesktop && history.length > 0 ? system.find((c) => c.ref.kind === 'recent') : undefined,
    uploads: !isDesktop && uploads.length > 0 ? system.find((c) => c.ref.kind === 'uploads') : undefined,
    playlists,
    carlist,
    playingPlaylistId,
    mixes,
    max: isDesktop ? QUICK_MAX_DESKTOP : QUICK_MAX,
  });
  const playQuick = (item: QuickPick) => {
    if (item.ref) void collection.play(item.ref, item.title);
  };
  const quickPlaying = (item: QuickPick) => !!item.ref && collection.isPlaying(item.ref);

  // A phone filter chip other than All turns a tile row into a grid that
  // scrolls down the page. All keeps the sideways rows. On desktop only the
  // Charts chip wraps (auto-fill grid); Playlists and Mixes stay sideways.
  const gridLayout = isDesktop ? (view.filter === 'charts' ? 'grid' : 'row') : view.filter !== 'all' ? 'grid' : 'row';
  const renderRow = (key: HomeRowKey) => {
    if (key === 'playlists') {
      return (
        // Every playlist gets a tile: Home's rows have no Show all (the
        // owner's pick), so the row is the way to them all.
        <RowShelf key={key} title="Your playlists" variant={isDesktop ? 'desktop' : 'phone'} limit={Infinity} layout={gridLayout} rowKey={key}>
          {recentFirst(playlists, playingPlaylistId).map((p) => (
            <CollectionCard
              key={p.href}
              variant={isDesktop ? 'tile-lg' : 'tile'}
              title={p.title}
              subtitle={`Playlist · ${p.sharedBy?.name ?? myName}`}
              href={p.href}
              cover={{ icon: null, ...playlistCover(p.artworkUrl, p.trackArtworks) }}
              badge={p.downloaded ? 'downloaded' : undefined}
              shared={!!p.sharing}
              sharedBy={p.sharedBy}
              {...(isDesktop
                ? { onPlay: () => void collection.play(p.ref, p.title), playing: collection.isPlaying(p.ref) }
                : null)}
            />
          ))}
        </RowShelf>
      );
    }
    if (key === 'mixes') {
      return (
        <RowShelf key={key} title="Your mixes" variant={isDesktop ? 'desktop' : 'phone'} phoneTileClassName="w-[172px]" layout={gridLayout} limit={MAX_MIXES} rowKey={key}>
          {mixes.map((m) => {
            const kind = m.kind ?? mixKind(m.key);
            const look = kindLook(m.key, m.cover.color);
            return (
              <MixCard
                key={m.key}
                kind={kind}
                title={m.title}
                subtitle={m.subtitle}
                href={`/mix/${encodeURIComponent(m.key)}`}
                artworkUrls={m.cover.artworkUrls}
                color={look.color}
                ink={look.ink}
                variant={isDesktop ? 'desktop' : 'phone'}
              />
            );
          })}
        </RowShelf>
      );
    }
    if (key === 'charts') {
      const wide = isDesktop ? 'desktop' : 'phone';
      return (
        // Every chart gets a tile: no ROW_MAX cut and no Show all.
        <RowShelf key={key} title="Popular now" variant={wide} limit={Infinity} layout={gridLayout} rowKey={key}>
          {trending.length > 0 ? (
            <ChartTile
              title="Top songs"
              href={`/chart/${POPULAR_SLUG}`}
              color={POPULAR_COLOR}
              ink={CHART_INK}
              artworkUrls={tileCovers(trending)}
              count={trending.length}
              variant={wide}
            />
          ) : trendingLoading ? (
            <Skeleton data-chart-loading className="aspect-square w-full rounded-[8px]" />
          ) : null}
          {genreCharts.map((c) => (
            <ChartTile
              key={c.slug}
              title={c.title}
              href={`/chart/${encodeURIComponent(c.slug)}`}
              color={c.color}
              ink={CHART_INK}
              artworkUrls={c.artworkUrls}
              count={c.count}
              variant={wide}
            />
          ))}
        </RowShelf>
      );
    }
    if (key === 'releases') return <NewReleasesRow key={key} releases={releases} isDesktop={isDesktop} />;
    if (key === 'friends') return <FriendsListening key={key} layout={isDesktop ? 'desktop-row' : 'row'} />;
    if (key === 'recommended' && !isDesktop) {
      return (
        <BecauseYouPlayed
          key={key}
          title={recsTitle}
          seedArtist={seedTrack?.artist}
          tracks={recommended}
          loading={recommendedLoading}
          currentId={current?.id}
          isPlaying={isPlaying}
          onPlay={playTrack}
          onToggle={toggle}
        />
      );
    }
    const s = sections.find((x) => x.key === key);
    if (!s || s.hidden) return null;
    return (
      <TrackShelf
        key={s.key}
        layout={isDesktop ? 'desktop-row' : 'row'}
        title={s.title}
        tracks={s.tracks}
        loading={s.loading}
        // No Show all on Home's rows (the owner's pick): each holds all
        // its songs. The ?focus= views stay for old links.
        limit={Infinity}
        renderCard={shelfRenderers[s.key] ?? ((t, list) => renderTile(t, list, (track) => playTrack(track, list)))}
        rowKey={s.key}
      />
    );
  };

  return (
    <OnlineOnly>
      {focused ? (
        <TrackShelf
          title={focused.title}
          tracks={focused.tracks}
          loading={focused.loading}
          renderCard={(t) => renderTile(t, focusedTracks ?? [], activateFocused)}
          lyricsOpen={lyricsOpen}
          fullscreen
        />
      ) : !isDesktop ? (
        fullRow ? (
          // "Show all" on a phone: one row as a two-column grid.
          <RowNavProvider value={{ fit: true, fullRow: true }}>{renderRow(fullRow)}</RowNavProvider>
        ) : (
          <div>
            {chips.length > 1 && <HomeChips chips={chips} active={view.filter} onChange={pickFilter} />}
            {view.quickGrid && <QuickGrid items={quick} />}
            <RowNavProvider value={{ fit: true }}>{view.rows.map(renderRow)}</RowNavProvider>
          </div>
        )
      ) : fullRow ? (
        // "Show all": one row as a full grid, nothing else.
        <div data-home-wide>
          <RowNavProvider value={{ fit: true, fullRow: true }}>{renderRow(fullRow)}</RowNavProvider>
        </div>
      ) : (
        // data-home-wide lifts the shell's content width cap (the owner's
        // "full" pick): the desktop Home uses the whole main area.
        <div data-home-wide>
          {chips.length > 1 && <HomeChips variant="desktop" chips={chips} active={view.filter} onChange={pickFilter} />}
          {view.quickGrid && <QuickGrid variant="desktop" items={quick} onPlay={playQuick} isPlaying={quickPlaying} />}
          <RowNavProvider value={{ fit: true }}>{view.rows.map(renderRow)}</RowNavProvider>
        </div>
      )}
    </OnlineOnly>
  );
}

/** The Classic look's page (docs/classic-look.md), loaded only on a
 *  device that chose it. */
const LegacyHomePage = dynamic(() => import('@legacy/app/page'));

export default uiSwitch(NewHomePage, LegacyHomePage);
