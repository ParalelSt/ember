'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { ChevronLeftIcon, CloseIcon, MicIcon, SearchIcon } from '@/components/icons';
import { EmptyState } from '@/components/page/EmptyState';
import { SectionHeader } from '@/components/page/SectionHeader';
import { SearchDropdown } from '@/components/search/SearchDropdown';
import { QUICK_PAD } from '@/components/search/rowStyles';
import { cn } from '@/lib/utils';

/** Which chrome the same search UI wears.
 *
 *  - `dropdown`: a desktop window. A real search box in the page, at the
 *    top of the content column, with the results hanging under it.
 *    Non-modal: nothing else on screen is covered, dimmed or disabled, so
 *    the player bar, the sidebar and the page stay usable while it is open.
 *    Starting a song does NOT close it, which is the whole point.
 *  - `sheet`: a phone. A non-modal sheet above the player, with the existing
 *    close arrow left of the box. Playback stays reachable while searching. */
export type SearchOverlayVariant = 'dropdown' | 'sheet';

export interface SearchOverlayProps {
  /** The results panel is showing. On `dropdown` the box itself is always
   *  in the page, open or not. */
  open: boolean;
  onClose: () => void;
  /** Focusing or typing in the in-page box opens the panel. Unused by the
   *  sheet, whose box only exists while it is already open. */
  onOpen: () => void;
  /** Enter in the box with a non-blank query: go to the full results page. */
  onSubmit?: (query: string) => void;
  variant: SearchOverlayVariant;
  q: string;
  onQChange: (value: string) => void;
  debouncedQ: string;
  /** Omit for a box with no voice search (the Radio page's station search). */
  onMicClick?: () => void;
  micListening: boolean;
  isOnline: boolean;
  isFetching: boolean;
  rateLimited: boolean;
  /** The search itself failed (not a rate limit): said as such, rather than
   *  an empty list that reads as "nothing matched". */
  searchFailed?: boolean;
  /** True once the current query has any results, so the "Searching…" line
   *  only shows before the first batch arrives, same as the page. */
  hasResults: boolean;
  /** Recent-searches block, already built by the data-aware wrapper (a list
   *  of TrackRow, presentational itself); null when there is nothing to
   *  show. */
  recentsNode: ReactNode;
  /** The TrackList for the current results, built by the wrapper. */
  resultsNode: ReactNode;
  /** What the box says while empty, and its accessible name; the song
   *  search's by default. */
  placeholder?: string;
  label?: string;
  /** The dropdown only: something left of the box, in the top bar (a sub
   *  page's back button, components/nav/RouteBackButton). */
  leading?: ReactNode;
}

/** Presentational: props in, callbacks out. No hooks/, stores/ or
 *  react-query imports: everything it renders comes from props built by
 *  SearchOverlayContainer, `variant` included. Lives in the app shell
 *  (app/(app)/layout.tsx) so opening it needs no route change and no
 *  network: this component itself never fetches anything. */
export function SearchOverlay({
  open,
  onClose,
  onOpen,
  onSubmit,
  variant,
  q,
  onQChange,
  debouncedQ,
  onMicClick,
  micListening,
  isOnline,
  isFetching,
  rateLimited,
  searchFailed = false,
  hasResults,
  recentsNode,
  resultsNode,
  placeholder = 'What do you want to listen to?',
  label = 'Search',
  leading,
}: SearchOverlayProps) {
  const showOffline = !isOnline;
  const showRateLimited = !showOffline && rateLimited;
  const showSearching = !showOffline && !showRateLimited && isFetching && !hasResults;
  const showFailed = !showOffline && !showRateLimited && !showSearching && searchFailed;
  const showResults = !showOffline && !showRateLimited && !showSearching && !showFailed;
  const isSheet = variant === 'sheet';

  // The sheet owns its Escape rather than relying only on the dialog
  // primitive's default: it keeps the behavior explicit and testable, and
  // matches the back-gesture and close-button paths, which are also ours.
  // The dropdown has its own Escape (SearchDropdown), because it also has
  // to hand focus back to wherever it came from.
  useEffect(() => {
    if (!open || !isSheet) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, isSheet, onClose]);

  const hasText = q.length > 0;
  // Wraps the box so clearing can put the caret back in it: ui/input is a
  // plain function component, so the input itself is found by DOM.
  const fieldRef = useRef<HTMLDivElement>(null);
  // Clearing only empties the text. It never closes anything: the panel
  // (or the sheet) stays up with the caret back in the box, ready to type.
  const clear = () => {
    onQChange('');
    fieldRef.current?.querySelector('input')?.focus();
  };
  // Only with text: an empty box has nothing to clear. mousedown is
  // prevented so pressing it never moves focus out of the box.
  const clearButton = hasText ? (
    <Button
      variant="ghost"
      size="icon"
      onMouseDown={(e) => e.preventDefault()}
      onClick={clear}
      aria-label="Clear search"
      className={cn(
        // The shared Button's press feedback (active:…:translate-y-px)
        // sets the same `translate` CSS property this uses for vertical
        // centering, so pressing it was clobbering the centering and
        // shoving the icon down. `!` pins the centering translate so it
        // wins over the press state; the ghost variant's hover/active
        // color change is still the press feedback, just no movement.
        'absolute top-1/2 -translate-y-1/2 active:!-translate-y-1/2 active:text-foreground h-9 w-9 rounded-full text-muted-foreground hover:text-foreground',
        isSheet || !onMicClick ? 'right-1' : 'right-10',
      )}
    >
      <CloseIcon className="h-4 w-4" />
    </Button>
  ) : null;
  // Always visible on the desktop box: unsupported browsers get a pointer
  // to Chrome instead of a hidden button. On the phone sheet it shares the
  // one slot with the clear X, so it shows while the box is empty.
  const showMic = !!onMicClick && (!isSheet || !hasText);

  const field = (
    <div ref={fieldRef} className="relative shrink-0">
      <SearchIcon className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
      <Input
        // The sheet's box is born with the sheet, so it takes focus on
        // mount. The dropdown's box is always in the page, so autoFocus
        // there would grab the caret on every page load; SearchDropdown
        // focuses it when the panel opens instead.
        autoFocus={isSheet}
        value={q}
        onChange={(e) => {
          onOpen();
          onQChange(e.target.value);
        }}
        onFocus={isSheet ? undefined : onOpen}
        // Escape closes the panel but leaves the caret in the box, so no
        // focus event fires when it is clicked again: reopen on the click.
        onClick={isSheet ? undefined : onOpen}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          const query = q.trim();
          if (!query) return;
          e.preventDefault();
          onSubmit?.(query);
        }}
        placeholder={placeholder}
        aria-label={label}
        className={cn(
          'pl-11 rounded-full bg-card border-0',
          // The sheet's box is the only thing on screen to type in: the
          // caret is focus enough, no ring (as in the picked design).
          isSheet ? 'h-11 pr-11 text-base focus-visible:ring-0' : cn('h-12', hasText && onMicClick ? 'pr-20' : 'pr-12'),
        )}
      />
      {clearButton}
      {showMic && (
        <Button
          variant="ghost"
          size="icon"
          onClick={onMicClick}
          aria-label={micListening ? 'Stop voice search' : 'Search by voice'}
          aria-pressed={micListening}
          title="Search by voice"
          className={cn(
            'absolute right-1 top-1/2 -translate-y-1/2 h-9 w-9 rounded-full',
            micListening
              ? 'text-ember hover:text-ember animate-pulse'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <MicIcon className="h-4 w-4" />
        </Button>
      )}
    </div>
  );

  // With no query typed yet, the panel is just recents: no "Trending"
  // heading and no chart to fetch (the overlay never asked for one; the
  // Home shelf's useQueryTrending is a separate call). Offline still gets
  // its own line here, since recents are local and searching is not what
  // is blocked; a calm one-liner replaces the old empty "No tracks" list
  // when there is nothing to show at all.
  const body = !debouncedQ ? (
    recentsNode ?? (
      showOffline ? (
        <EmptyState className="text-sm">
          No connection. This will run when you are back online.
        </EmptyState>
      ) : (
        <EmptyState className="text-sm">Search for a song, artist or album</EmptyState>
      )
    )
  ) : (
    <>
      <SectionHeader title={`Results for "${debouncedQ}"`} className={cn('mt-6 mb-4', QUICK_PAD)} />
      {showOffline && (
        <EmptyState className="text-sm">
          No connection. This will run when you are back online.
        </EmptyState>
      )}
      {showRateLimited && (
        <EmptyState className="text-sm">Searching too fast, one moment.</EmptyState>
      )}
      {showSearching && <EmptyState className="text-sm">Searching…</EmptyState>}
      {showFailed && (
        <EmptyState className="text-sm">{"Search isn't working right now. Try again in a moment."}</EmptyState>
      )}
      {showResults && resultsNode}
    </>
  );

  if (!isSheet) {
    return <SearchDropdown open={open} onClose={onClose} field={field} body={body} leading={leading} />;
  }

  if (!open) return null;

  // The phone sheet fills the shell above the player, without a modal
  // backdrop or focus trap disabling playback. The keyboard cap only
  // shortens search when the native keyboard actually covers this area. The
  // back arrow left of the box closes it, exactly like the Back gesture
  // (useBackDismiss in the container) and Escape; the X inside the box only
  // ever clears. The text survives closing, same as every other close.
  return (
    <section
        role="search"
        aria-label="Search"
        className="absolute inset-0 z-40 h-full max-h-[calc(100dvh-var(--keyboard-inset,0px)-var(--safe-bottom,0px))] flex flex-col gap-0 overflow-hidden bg-background pt-(--safe-top)"
      >
        <div className="flex shrink-0 items-center gap-inset pb-cluster pl-inset pr-block pt-block">
          <Button
            variant="ghost"
            size="icon"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
            aria-label="Close search"
            className="size-10 shrink-0 rounded-full text-foreground"
          >
            <ChevronLeftIcon className="h-6 w-6" />
          </Button>
          <div className="min-w-0 flex-1">{field}</div>
        </div>
        <div data-testid="search-sheet-scroll" className="min-h-0 flex-1 overflow-y-auto px-cluster pb-block">{body}</div>
    </section>
  );
}
