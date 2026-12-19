'use client';

import { useEffect } from 'react';
import { logger } from '@/lib/logger/client';

/** Names an overlay can log under: a fixed word, never anything shown in it. */
export type OverlayName = 'now playing' | 'queue' | 'lyrics' | 'search' | 'carlist';

/** A breadcrumb when the overlay opens and when it closes, so a report shows
 *  what was over the page. Null: no crumb (an overlay that has no name). */
export function useOverlayCrumb(name: OverlayName | null, open: boolean): void {
  useEffect(() => {
    if (!name || !open) return;
    logger.breadcrumb('overlay', 'open', { name });
    return () => logger.breadcrumb('overlay', 'close', { name });
  }, [name, open]);
}
