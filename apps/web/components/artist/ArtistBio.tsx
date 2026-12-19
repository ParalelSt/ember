'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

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
    <div className="max-w-2xl">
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
          onClick={() => setExpanded((v) => !v)}
          className="mt-inset text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
        >
          {expanded ? 'Less' : 'More'}
        </button>
      ) : null}
    </div>
  );
}
