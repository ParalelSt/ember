import type { SearchTrailOrigin } from '@/lib/nav';

/** The trail's Search crumb bringing a search back as it was left: the
 *  text in the box, the dropdown (or the phone sheet) open, and its results
 *  scrolled to where they were. The crumb asks; the search box in the shell
 *  (components/search/SearchOverlayContainer) answers. */

type Listener = (search: SearchTrailOrigin) => void;
const listeners = new Set<Listener>();

/** The search box listens while it is mounted. */
export function onSearchReturn(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Bring this search back. False when no search box is there to do it, so
 *  the caller can go to the Search page instead. */
export function requestSearchReturn(search: SearchTrailOrigin): boolean {
  if (listeners.size === 0) return false;
  listeners.forEach((fn) => fn(search));
  return true;
}

/** The element the quick results scroll in. The dropdown's list scrolls in
 *  an inner element when it has one (search-dropdown-scroll), else the panel
 *  itself; the phone sheet's in its body. Only one of them is ever open. */
const SCROLLERS = [
  '[data-testid="search-dropdown-scroll"]',
  '[data-testid="search-dropdown"]',
  '[data-testid="search-sheet-scroll"]',
];

export function findSearchScroller(root: ParentNode = document): HTMLElement | null {
  for (const sel of SCROLLERS) {
    const el = root.querySelector<HTMLElement>(sel);
    if (el) return el;
  }
  return null;
}

/** How long (in frames) a restore keeps trying while the results arrive. */
const MAX_FRAMES = 60;

/** Scrolls the search results to `top` once they are there: the panel
 *  opens a frame later and its rows can land later still, so it retries
 *  until the position sticks, the listener scrolls or presses a key
 *  themselves, or it runs out of frames. Returns a cancel function. */
export function restoreSearchScroll(top: number, find: () => HTMLElement | null = findSearchScroller): () => void {
  if (!Number.isFinite(top) || top <= 0) return () => {};
  let raf = 0;
  let frames = 0;
  let done = false;
  const stop = () => {
    done = true;
    cancelAnimationFrame(raf);
    window.removeEventListener('wheel', stop, true);
    window.removeEventListener('touchstart', stop, true);
    window.removeEventListener('keydown', stop, true);
  };
  window.addEventListener('wheel', stop, { capture: true, passive: true });
  window.addEventListener('touchstart', stop, { capture: true, passive: true });
  window.addEventListener('keydown', stop, true);
  const attempt = () => {
    if (done) return;
    const el = find();
    frames += 1;
    if (el) {
      el.scrollTop = top;
      if (Math.abs(el.scrollTop - top) <= 1) return stop();
    }
    if (frames >= MAX_FRAMES) return stop();
    raf = requestAnimationFrame(attempt);
  };
  raf = requestAnimationFrame(attempt);
  return stop;
}
