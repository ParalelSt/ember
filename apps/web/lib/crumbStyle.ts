import type { TrailFacts } from '@/lib/nav';

/** TEMPORARY design preview (picker breadcrumbs-2026-12-23): where the
 *  eyebrow trail sits. `default` is the shipped look (the trail inside the
 *  hero's text column). The others put it in ONE fixed slot on every page:
 *  a: a slim strip right under the top bar,
 *  b: the hero's first line, above the cover,
 *  c: beside the back button (desktop top bar, phone back row),
 *  d: a row of chips at the top of the content (phone: the back row).
 *  Chosen with `?crumbs=a|b|c|d` (`?crumbs=off` goes back), remembered in
 *  localStorage. Delete this file once the owner has picked. */
export type CrumbStyle = 'default' | 'a' | 'b' | 'c' | 'd';

/** The shell places a trail can be drawn in. `hero` is CollectionHeader's
 *  own top line; the rest live in app/(app)/layout.tsx. */
export type CrumbSlotName = 'column' | 'hero' | 'strip' | 'topbar' | 'back-row' | 'content';

export const CRUMB_STYLE_KEY = 'ember.design.crumbs';
const STYLES: readonly CrumbStyle[] = ['a', 'b', 'c', 'd'];

export function parseCrumbStyle(value: string | null | undefined): CrumbStyle | null {
  const v = value?.trim().toLowerCase();
  if (v === 'off' || v === 'default') return 'default';
  return STYLES.find((s) => s === v) ?? null;
}

/** The one slot a style draws the trail in, per form factor. */
export function crumbSlotFor(style: CrumbStyle, desktop: boolean): CrumbSlotName {
  switch (style) {
    case 'a':
      return 'strip';
    case 'b':
      return 'hero';
    case 'c':
      return desktop ? 'topbar' : 'back-row';
    case 'd':
      return desktop ? 'content' : 'back-row';
    default:
      return 'column';
  }
}

let current: CrumbStyle | null = null;
const listeners = new Set<() => void>();

function boot(): CrumbStyle {
  let style: CrumbStyle = 'default';
  try {
    const fromUrl = parseCrumbStyle(new URLSearchParams(window.location.search).get('crumbs'));
    if (fromUrl) {
      if (fromUrl === 'default') localStorage.removeItem(CRUMB_STYLE_KEY);
      else localStorage.setItem(CRUMB_STYLE_KEY, fromUrl);
      style = fromUrl;
    } else {
      style = parseCrumbStyle(localStorage.getItem(CRUMB_STYLE_KEY)) ?? 'default';
    }
  } catch {
    style = 'default';
  }
  return style;
}

export function getCrumbStyle(): CrumbStyle {
  if (current === null) current = typeof window === 'undefined' ? 'default' : boot();
  return current;
}

export function subscribeCrumbStyle(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Tests: forget the cached choice so the next read boots again. */
export function resetCrumbStyle(): void {
  current = null;
  listeners.forEach((fn) => fn());
}

/** The trail the page on screen hands to the shell's slot: its eyebrow word
 *  and facts. One page header at a time; the last one mounted wins. */
export interface SlotTrail {
  eyebrow: string;
  facts?: TrailFacts;
}

let slotTrail: { token: object; trail: SlotTrail } | null = null;
const slotListeners = new Set<() => void>();

/** Returns the release function (call it on unmount). */
export function publishSlotTrail(trail: SlotTrail): () => void {
  const token = {};
  slotTrail = { token, trail };
  slotListeners.forEach((fn) => fn());
  return () => {
    if (slotTrail?.token !== token) return;
    slotTrail = null;
    slotListeners.forEach((fn) => fn());
  };
}

export function getSlotTrail(): SlotTrail | null {
  return slotTrail?.trail ?? null;
}

export function subscribeSlotTrail(fn: () => void): () => void {
  slotListeners.add(fn);
  return () => void slotListeners.delete(fn);
}
