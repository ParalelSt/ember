/** A toast touched on a phone stayed on screen for good. sonner expands the
 *  stack and pauses every toast's timer on mouse "enter" over the list, and
 *  a tap is followed by emulated mouse events (an "enter") whose "leave"
 *  never comes on a touch screen. Cancelling the tap's touchend stops the
 *  browser from emulating those mouse events, so a tap on a toast pins
 *  nothing and the toasts time out as usual. Swipes are pointer events,
 *  which sonner still gets. Buttons and links inside a toast (Undo, Retry)
 *  are left alone: cancelling would also cancel their click. A mouse is not
 *  touched: hovering to read is wanted there. */

function inToasts(target: EventTarget | null): boolean {
  const el = target as Element | null;
  if (!el || typeof el.closest !== 'function') return false;
  if (el.closest('button, a')) return false;
  return !!el.closest('[data-sonner-toaster]');
}

/** Listens on `doc`. Returns the way to stop listening. */
export function keepTapsFromPinningToasts(doc: Document): () => void {
  const onEnd = (e: Event) => {
    if (e.cancelable && inToasts(e.target)) e.preventDefault();
  };
  // Not passive: a passive listener cannot cancel.
  doc.addEventListener('touchend', onEnd, { capture: true, passive: false });
  return () => doc.removeEventListener('touchend', onEnd, { capture: true });
}
