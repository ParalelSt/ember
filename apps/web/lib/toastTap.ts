/** Toasts go when tapped on a touch screen. sonner pauses a toast's timer
 *  while the pointer is over it, and on a phone the tap's emulated mouse
 *  "enter" never gets its "leave": a toast someone touched stayed on
 *  screen for good. A tap (not a swipe, which sonner handles itself) on a
 *  toast now dismisses the toasts on screen (sonner does not say which toast
 *  an element is; on a phone they sit in one stack anyway). Buttons inside a toast (Undo, Retry) keep their
 *  own job, and a toast that says it is not dismissible, or is still
 *  loading, stays. A mouse is left alone: hovering to read is wanted there. */

/** Further than this between down and up is a swipe, not a tap. */
export const TAP_SLOP_PX = 10;

function toastOf(target: EventTarget | null): HTMLElement | null {
  const el = target as Element | null;
  if (!el || typeof el.closest !== 'function') return null;
  if (el.closest('button, a')) return null;
  return el.closest<HTMLElement>('[data-sonner-toast]');
}

/** Listens on `doc` and calls `dismiss` for each tap on a toast. Returns the
 *  way to stop listening. */
export function installTapToDismiss(doc: Document, dismiss: () => void): () => void {
  let down: { x: number; y: number; id: number } | null = null;
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' || !toastOf(e.target)) {
      down = null;
      return;
    }
    down = { x: e.clientX, y: e.clientY, id: e.pointerId };
  };
  const onUp = (e: PointerEvent) => {
    const start = down;
    down = null;
    if (!start || e.pointerId !== start.id) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP_PX) return;
    const toast = toastOf(e.target);
    if (!toast) return;
    if (toast.dataset.dismissible === 'false' || toast.dataset.type === 'loading') return;
    dismiss();
  };
  doc.addEventListener('pointerdown', onDown, true);
  doc.addEventListener('pointerup', onUp, true);
  return () => {
    doc.removeEventListener('pointerdown', onDown, true);
    doc.removeEventListener('pointerup', onUp, true);
  };
}
