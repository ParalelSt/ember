/**
 * The artist's wide photo behind the top of the page, on a desktop (owner's
 * pick, 2026-12-27). Decorative: it takes no clicks and has no alt text. The
 * geometry and the darkening live in globals.css (.hero-bleed, .hero-scrim).
 */
export function ArtistBackdrop({ src, onError }: { src: string; onError: () => void }) {
  return (
    <div aria-hidden data-hero-bleed data-testid="artist-backdrop" className="hero-bleed pointer-events-none overflow-hidden">
      {/* no-referrer, like Artwork: Google refuses some requests with one. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" referrerPolicy="no-referrer" onError={onError} className="h-full w-full object-cover object-[50%_25%]" />
      <div className="hero-scrim absolute inset-0" />
    </div>
  );
}
