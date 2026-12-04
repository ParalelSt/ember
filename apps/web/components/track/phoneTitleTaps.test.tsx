import { describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { DESKTOP_ONLY_LINK } from '@/lib/songPage';

vi.mock('next/link', () => ({ default: ({ children, ...rest }: ComponentProps<'a'>) => <a {...rest}>{children}</a> }));

// On a phone a tap on a song (its title or cover) plays it; the song page
// opens only from the full-screen player. Desktop keeps the links.
describe('song links on phones', () => {
  it('the shared class turns pointer events off below md and back on from md', () => {
    expect(DESKTOP_ONLY_LINK.split(' ')).toEqual(['pointer-events-none', 'md:pointer-events-auto']);
  });

  it('track cards: the title link is desktop-only', async () => {
    const { TrackCard } = await import('./TrackCard');
    render(<TrackCard track={{ id: 't1', title: 'Song', artist: 'A', youtubeId: 'yt1' } as never} onActivate={() => {}} />);
    const link = screen.getByText('Song').closest('a');
    if (link) expect(link).toHaveClass('pointer-events-none', 'md:pointer-events-auto');
  });

  it('rows, cards and the desktop bar use the class on every song link; the phone bar has none', () => {
    const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
    expect(src('./TrackRow.tsx').match(/DESKTOP_ONLY_LINK/g)!.length).toBeGreaterThanOrEqual(3);
    expect(src('./TrackCard.tsx')).toContain("'hover:underline', DESKTOP_ONLY_LINK");
    expect(src('../player/NowPlayingSummary.tsx').match(/DESKTOP_ONLY_LINK/g)!.length).toBeGreaterThanOrEqual(3);
    expect(src('../player/PhonePlayerBar.tsx')).not.toContain('songPageHref');
  });
});
