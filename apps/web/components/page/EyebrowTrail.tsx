'use client';

import { useEffect } from 'react';
import { Eyebrow } from '@/components/page/Eyebrow';
import { notePageTitle } from '@/lib/inAppHistory';
import type { TrailFacts } from '@/lib/nav';
import { publishSlotTrail } from '@/lib/slotTrail';

/** The small label above a hero title. The hero shows the plain word; the
 *  page's trail ("Home › Library › Liked Songs") is handed to the shell,
 *  which draws it in one fixed row under the top bar (components/nav/
 *  CrumbStrip). The title is the trail's last crumb, and the name a trip
 *  that starts on this page goes by (lib/inAppHistory). */
export function EyebrowTrail({ eyebrow, facts, title }: { eyebrow: string; facts?: TrailFacts; title?: string }) {
  const factsKey = JSON.stringify(facts ?? null);
  useEffect(() => {
    notePageTitle(window.location.pathname, title);
    return publishSlotTrail({ eyebrow, facts: JSON.parse(factsKey) ?? undefined, title });
  }, [eyebrow, factsKey, title]);
  return <Eyebrow>{eyebrow}</Eyebrow>;
}
