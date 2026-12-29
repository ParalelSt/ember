'use client';

import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { SearchNoResults } from '@/components/search/SearchNoResults';
import { TrackRow } from '@/components/track/TrackRow';
import { TrackMenu, renderTrackMenu } from '@/components/track/menus/TrackMenu';
import { MusicIcon } from '@/components/icons';
import { SearchOverlay } from '@/components/search/SearchOverlay';
import { SearchResults } from '@/components/search/SearchResults';
import { ClearRecentsButton } from '@/components/search/ClearRecentsButton';
import { SectionHeader } from '@/components/page/SectionHeader';
import { QUICK_PAD } from '@/components/search/rowStyles';
import { cn } from '@/lib/utils';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { useSearchQuery } from '@/hooks/useSearchQuery';
import { useSearchShortcut } from '@/hooks/useSearchShortcut';
import { useSearchTrip } from '@/hooks/useSearchTrip';
import { useBackDismiss } from '@/lib/useBackDismiss';
import { useUiStore } from '@/stores/useUiStore';

const RECENTS_FALLBACK = <MusicIcon className="h-4 w-4" />;
const STATION_SEARCH = 'Search stations';
const NOOP = () => {};

/** The data-aware half of the search overlay: owns the open flag (shell
 *  state, not the URL: opening it is instant, even with no network) and
 *  composes the shared search hook into the props SearchOverlay renders.
 *  Mounted once at the top of the content column in app/(app)/layout.tsx:
 *  on a desktop window that is where its search box lives, in the page,
 *  above everything the page itself draws. It is also what decides which
 *  chrome the overlay wears, so SearchOverlay itself stays presentational. */
export function SearchOverlayContainer({ leading }: { leading?: ReactNode } = {}) {
  const open = useUiStore((s) => s.searchOpen);
  const setOpen = useUiStore((s) => s.setSearchOpen);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const openNow = useCallback(() => setOpen(true), [setOpen]);
  const pathname = usePathname();
  const router = useRouter();
  const submit = useCallback(
    (query: string) => {
      setOpen(false);
      router.push(`/search?q=${encodeURIComponent(query)}`);
    },
    [setOpen, router],
  );
  const isDesktop = useIsDesktop();
  // /search is the search UI in its own right, with its own box: a second
  // identical box above it would be nonsense. The route stays for deep
  // links, for phones and for landing on it directly.
  const hidden = isDesktop && pathname === '/search';
  // On /radio the same box searches stations (the owner's ask: one search
  // box, not a second one under the page title). It types the Radio page's
  // query and opens no song panel; leaving the page brings songs back.
  const stations = isDesktop && pathname === '/radio';
  const radioQuery = useUiStore((s) => s.radioQuery);
  const setRadioQuery = useUiStore((s) => s.setRadioQuery);

  // "/" keeps its isTypingTarget guard (hooks/useSearchShortcut); what
  // changed is what it does. On a desktop window it opens the panel, which
  // puts the caret in the in-page box; on a phone it opens the sheet.
  useSearchShortcut(openNow);
  // The phone sheet covers the screen, so Back closing it is the only sane
  // gesture. The desktop panel covers nothing and is not a place you
  // navigated to, so it leaves history alone.
  useBackDismiss(open && !isDesktop, close, 'search');

  // Going somewhere else closes the panel: it hangs over one page, it is
  // not a mode you stay in.
  const openedAt = useRef(pathname);
  useEffect(() => {
    if (!open) {
      openedAt.current = pathname;
      return;
    }
    if (pathname !== openedAt.current) close();
  }, [pathname, open, close]);

  // On /search the page's own box is the search: "/" and the sidebar's
  // Search link (which only raise the flag) put the caret there instead of
  // opening a panel that stands down here.
  useEffect(() => {
    if (!hidden || !open) return;
    close();
    document.querySelector<HTMLInputElement>('input[data-search-page-box]')?.focus();
  }, [hidden, open, close]);

  // On /radio, "/" and the sidebar's Search link put the caret in the
  // station box, with no song panel under it.
  useEffect(() => {
    if (!stations || !open) return;
    close();
    document.querySelector<HTMLInputElement>(`input[aria-label="${STATION_SEARCH}"]`)?.focus();
  }, [stations, open, close]);

  const {
    q,
    setQ,
    restore,
    debouncedQ,
    isOnline,
    trackActions,
    recentTracks,
    removeRecentTrack,
    clearRecentTracks,
    voice,
    onMicClick,
    view,
    hasResults,
    isFetching,
    rateLimited,
    searchFailed,
    onPlay,
  } = useSearchQuery();
  // Opening a result starts a trip at this search; the trail's Search
  // crumb brings it back as it was left (hooks/useSearchTrip).
  useSearchTrip({ open, pathname, debouncedQ, restore, setOpen });
  // The mutation function, not the mutation result: the result object is
  // rebuilt every render, the mutate function is not, and the recents list
  // below only rebuilds when its rows do.
  const removeRecent = removeRecentTrack.mutate;
  const clearRecents = clearRecentTracks.mutate;
  // Per-row remove handlers, built once per recents list: the rows' menu
  // node carries one, and the memoized rows must not see a new closure
  // every time the player state around them changed.
  const removeHandlers = useMemo(
    () => new Map(recentTracks.map((t) => [t.id, () => removeRecent(t.id)])),
    [recentTracks, removeRecent],
  );
  // The player rebuilds its toggle whenever the song changes; the recents
  // rows read it through a ref, so their prop keeps one identity and the
  // memoized rows skip every change that does not touch them.
  const onToggleRef = useRef(trackActions.onToggle);
  useEffect(() => {
    onToggleRef.current = trackActions.onToggle;
  }, [trackActions]);
  const handleToggle = useCallback(() => onToggleRef.current(), []);

  // The phone sheet is the voice UI there: closing it (Back, the arrow, a
  // navigation) ends any listening. Otherwise the mic stays on behind the
  // closed sheet, still typing into the box and firing searches; and once
  // text arrives the sheet swaps the mic for the clear button, so there is
  // no stop control left. The desktop box stays on the page, so the panel
  // closing leaves its mic alone.
  const cancelVoice = voice.cancel;
  useEffect(() => {
    if (!open && !isDesktop) cancelVoice();
  }, [open, isDesktop, cancelVoice]);

  // Built with useMemo, and never on the typed text: `q` is not among the
  // dependencies, so while the listener types, the rows on screen (up to
  // sixty of them, each with a marquee, a menu and links) are handed to
  // SearchOverlay as the very same elements React rendered last time, and
  // nothing inside them re-renders per keystroke. Everything a node depends
  // on is referentially stable across keystrokes: trackActions and onPlay
  // come memoized out of their hooks, view out of useSearchQuery.
  const recentsNode = useMemo(
    () =>
      recentTracks.length > 0 ? (
        <div className="mb-2">
          <SectionHeader
            title="Recent searches"
            className={cn('mb-3', QUICK_PAD)}
            action={<ClearRecentsButton onClear={() => clearRecents()} />}
          />
          <div className="flex flex-col">
            {recentTracks.map((t) => (
              <TrackRow
                key={t.id}
                track={t}
                density="compact"
                marqueeTitle
                trailingPlayControl
                // Same player as the results below: one source of truth for
                // which row is current and whether it is paused. Only the
                // current row is told it is playing, so the memoized rows
                // skip a play/pause or song change that is not theirs.
                active={trackActions.currentId === t.id}
                playing={trackActions.currentId === t.id ? trackActions.isPlaying : false}
                artworkFallback={RECENTS_FALLBACK}
                artworkSrc={trackActions.artworkSrcFor(t)}
                onPlay={trackActions.onPlay}
                onToggle={handleToggle}
                trailing={
                  <TrackMenu
                    track={t}
                    onRemove={removeHandlers.get(t.id)}
                    removeLabel="Remove from recent searches"
                  />
                }
              />
            ))}
          </div>
        </div>
      ) : null,
    [recentTracks, trackActions, handleToggle, removeHandlers, clearRecents],
  );

  const resultsNode = useMemo(
    () =>
      !hasResults ? (
        <SearchNoResults query={debouncedQ} />
      ) : (
        // No key on the query: remounting the list threw away every row's
        // DOM (marquee, menu, links, art) on each settled keystroke. The
        // arrival fade restarts inside SearchResults instead, off the
        // context's query, and rows the old and new results share keep
        // their DOM nodes.
        <SearchResults
          view={view}
          platform={isDesktop ? 'desktop' : 'phone'}
          context={{ type: 'search', query: debouncedQ }}
          trailing={renderTrackMenu}
          trailingPlayControl
          albumLayout="quick"
          {...trackActions}
          onPlay={onPlay}
        />
      ),
    [hasResults, debouncedQ, view, isDesktop, trackActions, onPlay],
  );

  if (hidden) return null;

  if (stations) {
    return (
      <SearchOverlay
        open={false}
        onClose={close}
        onOpen={NOOP}
        variant="dropdown"
        q={radioQuery}
        onQChange={setRadioQuery}
        debouncedQ=""
        micListening={false}
        isOnline={isOnline}
        isFetching={false}
        rateLimited={false}
        hasResults={false}
        recentsNode={null}
        resultsNode={null}
        placeholder={STATION_SEARCH}
        label={STATION_SEARCH}
        leading={leading}
      />
    );
  }

  return (
    <SearchOverlay
      open={open}
      onClose={close}
      onOpen={openNow}
      onSubmit={submit}
      variant={isDesktop ? 'dropdown' : 'sheet'}
      q={q}
      onQChange={setQ}
      debouncedQ={debouncedQ}
      onMicClick={onMicClick}
      micListening={voice.listening}
      isOnline={isOnline}
      isFetching={isFetching}
      rateLimited={rateLimited}
      searchFailed={searchFailed}
      hasResults={hasResults}
      recentsNode={recentsNode}
      resultsNode={resultsNode}
      leading={leading}
    />
  );
}
