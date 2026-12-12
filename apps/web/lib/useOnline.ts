'use client';

import { useEffect } from 'react';
import { SETTLE_MS, settleConnectivity, useConnectivity } from '@/stores/useConnectivity';

/** Tracks online state: true only while Ember is reachable (see
 *  stores/useConnectivity: `offline` and `server-down` both read false).
 *  Starts optimistic (`true`) so a page refresh doesn't flash "You're
 *  offline": `navigator.onLine` reads false during the first ~100-1500ms of
 *  page load even on a fine network, until the browser has confirmed
 *  connectivity. It only turns false on evidence:
 *    (a) the `offline` event fires (real disconnect at runtime),
 *    (b) `navigator.onLine` is still false SETTLE_MS after mount,
 *    (c) the Android app opened the page with no network (its hint), or an
 *        api call and a ping both got no answer.
 *  A page opened after any of these knows at once. */
export function useOnline(): boolean {
  const status = useConnectivity();

  useEffect(() => {
    const settle = setTimeout(settleConnectivity, SETTLE_MS);
    return () => clearTimeout(settle);
  }, []);

  return status === 'online';
}
