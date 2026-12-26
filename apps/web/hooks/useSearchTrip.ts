'use client';

import { useEffect, useRef } from 'react';
import { startSearchTrip } from '@/lib/inAppHistory';
import { findSearchScroller, onSearchReturn, restoreSearchScroll } from '@/lib/searchReturn';

/** The search box's half of the trail's Search crumb (lib/searchReturn).
 *
 *  Leaving: the page changing while the dropdown (or the phone sheet) is
 *  open means a result was opened from it. That starts a trip at this
 *  search, noting the text and how far down the results were scrolled.
 *
 *  Coming back: the crumb puts the text back in the box (`restore`, no
 *  debounce, so the cached results show at once), opens the panel and
 *  scrolls the results to where they were. */
export function useSearchTrip({
  open,
  pathname,
  debouncedQ,
  restore,
  setOpen,
}: {
  open: boolean;
  pathname: string | null;
  debouncedQ: string;
  restore: (query: string) => void;
  setOpen: (open: boolean) => void;
}) {
  const seenAt = useRef(pathname);
  useEffect(() => {
    const moved = pathname !== seenAt.current;
    seenAt.current = pathname;
    // Runs in the same pass as the effect that closes the panel on a page
    // change, before React takes the panel off screen: its scroll is still
    // readable here.
    if (!moved || !open) return;
    startSearchTrip({ query: debouncedQ, from: 'overlay', scrollTop: findSearchScroller()?.scrollTop ?? 0 }, pathname);
  }, [pathname, open, debouncedQ]);

  const restoreRef = useRef(restore);
  const setOpenRef = useRef(setOpen);
  useEffect(() => {
    restoreRef.current = restore;
    setOpenRef.current = setOpen;
  });
  useEffect(() => {
    let cancel = () => {};
    const off = onSearchReturn((search) => {
      cancel();
      restoreRef.current(search.query);
      setOpenRef.current(true);
      cancel = restoreSearchScroll(search.scrollTop);
    });
    return () => {
      off();
      cancel();
    };
  }, []);
}
