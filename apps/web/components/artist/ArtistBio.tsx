'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Artist bio in a box about 4 and a half lines tall (owner, 2026-12-26). A
 * short bio looks like plain text; a long one scrolls inside the box, so the
 * page below never moves. While there is more to read the last lines fade out.
 */
export function ArtistBio({ text, onPhoto = false }: { text: string; /** Over the wide photo: brighter text. */ onPhoto?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [atEnd, setAtEnd] = useState(false);

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setOverflows(el.scrollHeight > el.clientHeight + 1);
    setAtEnd(el.scrollTop + el.clientHeight >= el.scrollHeight - 2);
  }, []);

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
    <div
      ref={ref}
      onScroll={measure}
      // Only a box that really scrolls is a keyboard stop.
      {...(overflows ? { tabIndex: 0, role: 'region', 'aria-label': 'About the artist' } : {})}
      className={`max-w-2xl max-h-artist-bio overflow-y-auto text-sm leading-relaxed ${
        onPhoto ? 'text-foreground/80' : 'text-muted-foreground'
      } ${
        overflows ? 'pr-4' : ''
      } ${overflows && !atEnd ? 'scroll-fade-bottom' : ''}`}
    >
      {/* The text ends in long web addresses: break them, no sideways bar. */}
      <p className="wrap-anywhere">{text}</p>
    </div>
  );
}
