import type { TrailFacts } from '@/lib/nav';

/** The trail the page on screen hands to the shell's crumb row
 *  (components/nav/CrumbStrip): its eyebrow word, facts and title. One page header
 *  at a time; the last one mounted wins. */
export interface SlotTrail {
  eyebrow: string;
  facts?: TrailFacts;
  /** The page's own name (the hero title): the trail's last crumb. */
  title?: string;
}

let slotTrail: { token: object; trail: SlotTrail } | null = null;
const listeners = new Set<() => void>();

/** Returns the release function (call it on unmount). */
export function publishSlotTrail(trail: SlotTrail): () => void {
  const token = {};
  slotTrail = { token, trail };
  listeners.forEach((fn) => fn());
  return () => {
    if (slotTrail?.token !== token) return;
    slotTrail = null;
    listeners.forEach((fn) => fn());
  };
}

export function getSlotTrail(): SlotTrail | null {
  return slotTrail?.trail ?? null;
}

export function subscribeSlotTrail(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
