'use client';

import { useEffect } from 'react';
import { Eyebrow } from '@/components/page/Eyebrow';
import type { TrailFacts } from '@/lib/nav';
import { publishSlotTrail } from '@/lib/slotTrail';

/** The small label above a hero title. The hero shows the plain word; the
 *  page's trail ("Library › Playlist") is handed to the shell, which draws
 *  it in one fixed row under the top bar (components/nav/CrumbStrip). */
export function EyebrowTrail({ eyebrow, facts }: { eyebrow: string; facts?: TrailFacts }) {
  const factsKey = JSON.stringify(facts ?? null);
  useEffect(
    () => publishSlotTrail({ eyebrow, facts: JSON.parse(factsKey) ?? undefined }),
    [eyebrow, factsKey],
  );
  return <Eyebrow>{eyebrow}</Eyebrow>;
}
