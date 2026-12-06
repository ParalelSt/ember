'use client';

import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

interface Props {
  text: string;
  className?: string;
  /** Only animate while the view is actually on-screen. NowPlaying stays
   *  mounted (translated off-screen) when closed, so without this the CSS
   *  animation runs, and burns through its start delay, while hidden, and
   *  you'd open the view to find it already mid-scroll. Gating on `active`
   *  makes the animation (and its delay) start when the view opens. */
  active?: boolean;
}

// Empty space between the end of the title and where it loops back in, the
// "little break" between repeats.
const GAP_PX = 56;
// Scroll speed in px/s; duration is derived so speed is constant regardless
// of title length.
export const SPEED = 35;
// Pause before the scroll begins (first iteration only).
export const START_DELAY_MS = 1300;
// Hysteresis around the overflow threshold. A title has to overrun the box
// by START_PX before it starts scrolling, and has to come STOP_PX clear of
// the edge before it goes static again. Without the gap between the two, a
// title sitting within a pixel of the edge flips state on every measure and
// the whole thing strobes.
const START_PX = 4;
const STOP_PX = 12;

/** Whether the title should be scrolling, given the last answer. Sticky
 *  inside [avail - STOP_PX, avail + START_PX]: measurements that land in
 *  that band leave the state alone, so alternating measurements settle
 *  instead of oscillating. Exported for the unit tests. */
export function shouldScroll(prev: boolean, textWidth: number, available: number): boolean {
  // Nothing laid out yet (a hidden view, a first pass before layout):
  // nothing has been measured, so keep the answer we already had.
  if (textWidth <= 0 || available <= 0) return prev;
  return prev ? textWidth > available - STOP_PX : textWidth > available + START_PX;
}

// Every marquee on the page shares ONE ResizeObserver, ONE
// IntersectionObserver and ONE fonts-loaded callback, so a list of rows
// costs three subscriptions total instead of three per title. The registry
// below is keyed by each title's container element; measuring is batched
// into one requestAnimationFrame pass for everything pending, not one
// frame per row.
interface MarqueeEntry {
  /** Measure the title, unless it is off screen. */
  measure: () => void;
  /** What to do when the shared IntersectionObserver says this one is (or
   *  is not) on screen: the component mirrors it into its render state, so
   *  an off-screen title stands still. */
  onVisible: (visible: boolean) => void;
  /** Whether the shared IntersectionObserver last saw this one on screen. */
  visible: boolean;
}

const entries = new Map<Element, MarqueeEntry>();
const pending = new Set<MarqueeEntry>();
let sharedResize: ResizeObserver | null = null;
let sharedVisible: IntersectionObserver | null = null;
let frame: number | null = null;
let fontsHooked = false;

function schedule(entry: MarqueeEntry) {
  pending.add(entry);
  if (frame === null) frame = requestAnimationFrame(flush);
}

function flush() {
  frame = null;
  const batch = [...pending];
  pending.clear();
  for (const entry of batch) entry.measure();
}

function scheduleEverythingVisible() {
  for (const entry of entries.values()) if (entry.visible) schedule(entry);
}

function getSharedResize(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null;
  if (!sharedResize) {
    sharedResize = new ResizeObserver((changes) => {
      for (const change of changes) {
        const entry = entries.get(change.target);
        if (entry) schedule(entry);
      }
    });
  }
  return sharedResize;
}

function getSharedVisible(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (!sharedVisible) {
    sharedVisible = new IntersectionObserver((changes) => {
      for (const change of changes) {
        const entry = entries.get(change.target);
        if (!entry) continue;
        entry.visible = change.isIntersecting;
        entry.onVisible(change.isIntersecting);
        // A title that has come on screen owes itself a measure; one that
        // left keeps its last answer until it is back.
        if (change.isIntersecting) schedule(entry);
      }
    });
  }
  return sharedVisible;
}

// Web fonts change a title's width: after they land, everything on screen
// measures again. One listener for the whole page, not one per title.
if (typeof document !== 'undefined' && 'fonts' in document && !fontsHooked) {
  fontsHooked = true;
  document.fonts.ready.then(scheduleEverythingVisible, scheduleEverythingVisible);
}

/** Single-line text that, when it overflows its container, scrolls
 *  continuously in one direction and loops seamlessly (the title slides off
 *  the left, a gap passes, then it re-enters from the right). Titles that fit
 *  stay static. Used for long song titles in the full-screen NowPlaying view. */
export function MarqueeText({ text, className, active = true }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  // One state object, so a measure that changes nothing (a re-measure of a
  // title that still fits, the same width twice) causes no second render.
  // The mirror ref decides before setState runs: handing useState the same
  // values still makes React render the component once before it bails out.
  const [state, setState] = useState({ width: 0, overflowing: false });
  const lastMeasure = useRef(state);
  // Whether the shared IntersectionObserver last saw this one on screen.
  // Titles only measure and animate while they are.
  const [onScreen, setOnScreen] = useState(true);

  useEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!container || !measure) return;

    const entry: MarqueeEntry = {
      visible: true,
      onVisible: setOnScreen,
      measure: () => {
        if (!entry.visible) return;
        // The ruler is absolutely positioned at max-content width and never
        // changes with the animation, so measuring it cannot change the box
        // the shared ResizeObserver is watching: no measure/render loop.
        const w = Math.ceil(measure.getBoundingClientRect().width);
        const avail = container.clientWidth;
        if (!w || !avail) return; // not laid out yet, wait for a later trigger
        const prev = lastMeasure.current;
        const overflowing = shouldScroll(prev.overflowing, w, avail);
        if (prev.width === w && prev.overflowing === overflowing) return;
        lastMeasure.current = { width: w, overflowing };
        setState({ width: w, overflowing });
      },
    };
    entries.set(container, entry);
    const resize = getSharedResize();
    resize?.observe(container);
    getSharedVisible()?.observe(container);
    schedule(entry);
    return () => {
      entries.delete(container);
      pending.delete(entry);
      resize?.unobserve(container);
      sharedVisible?.unobserve(container);
      if (!entries.size) {
        // Last title out shuts the shared batch down with the observers, so
        // an empty page carries none of them and the next one starts clean.
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        pending.clear();
        sharedResize?.disconnect();
        sharedResize = null;
        sharedVisible?.disconnect();
        sharedVisible = null;
      }
    };
  }, [text]);

  const shift = state.width + GAP_PX;
  const duration = Math.max(6, Math.round(shift / SPEED));
  // Animate only when overflowing AND on-screen AND the view is open.
  // Toggling this when the view opens applies the animation fresh, so the
  // start delay counts from open.
  const animate = state.overflowing && active && onScreen;

  return (
    <div
      ref={containerRef}
      data-testid="marquee"
      className={cn('relative overflow-hidden whitespace-nowrap', className)}
    >
      {/* The ruler: one copy of the title at its natural width, out of flow
          and invisible, in the container's own font. It is the only thing
          ever measured, so what the marquee does next can never change what
          the next measurement says. */}
      <span
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 w-max"
      >
        {text}
      </span>
      {/* The track. One copy, sitting still, until the title overflows AND
          the view is open; then a second copy follows it across. shrink-0
          keeps both copies at their natural width: they are flex items, so
          without it a narrow track would squeeze them and the two copies
          would paint over each other. */}
      <div
        data-testid="marquee-track"
        className={animate ? 'ember-marquee-anim flex w-max' : 'block w-max'}
        style={
          animate
            ? {
                ['--marquee-shift' as string]: `-${shift}px`,
                animation: `ember-marquee-loop ${duration}s linear ${START_DELAY_MS}ms infinite`,
              }
            : undefined
        }
      >
        <span className="shrink-0" style={animate ? { marginRight: GAP_PX } : undefined}>
          {text}
        </span>
        {animate && (
          <span className="shrink-0" aria-hidden="true">
            {text}
          </span>
        )}
      </div>
    </div>
  );
}
