'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

/** Records where the header's photo and text column sit while the bio is
 *  closed, so CollectionHeader can hold them there once it is expanded. */
function pinHeader(from: HTMLElement) {
  const header = from.closest<HTMLElement>('[data-collection-header]');
  if (!header) return;
  // Stacked (phone) layout has nothing to hold in place.
  const stacked = getComputedStyle(header).flexDirection === 'column';
  for (const [slot, name] of [['cover', '--pin-cover-top'], ['text', '--pin-text-top']] as const) {
    const el = header.querySelector<HTMLElement>(`[data-header-${slot}]`);
    header.style.setProperty(name, `${stacked || !el ? 0 : el.offsetTop}px`);
  }
}

/**
 * Artist bio, clamped to 3 lines. A More/Less toggle shows only when the text
 * really overflows the clamp (measured, and re-measured on resize).
 */
export function ArtistBio({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    // Only meaningful while clamped; expanded keeps the last known answer.
    if (!expanded) setOverflows(el.scrollHeight > el.clientHeight + 1);
  }, [expanded]);

  useLayoutEffect(measure, [measure, text]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div className="max-w-2xl" data-bio-expanded={expanded ? '' : undefined}>
      <p
        id={id}
        ref={ref}
        className={`text-sm text-muted-foreground leading-relaxed ${expanded ? '' : 'line-clamp-3'}`}
      >
        {text}
      </p>
      {overflows || expanded ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={(e) => {
            // Measured before the state change, while the layout is still closed.
            if (!expanded) pinHeader(e.currentTarget);
            setExpanded(!expanded);
          }}
          className="mt-inset text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
        >
          {expanded ? 'Less' : 'More'}
        </button>
      ) : null}
    </div>
  );
}
