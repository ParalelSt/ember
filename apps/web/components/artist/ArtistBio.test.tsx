import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ArtistBio } from './ArtistBio';

function mockSize(scrollHeight: number, clientHeight: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ArtistBio', () => {
  it('shows a short bio as plain text: no scroll region, no fade', () => {
    mockSize(60, 60);
    render(<ArtistBio text="Short bio" />);
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getByText('Short bio').parentElement!.className).not.toContain('scroll-fade-bottom');
  });

  it('scrolls a long bio inside a box, with no More or Less button', () => {
    mockSize(320, 102);
    render(<ArtistBio text="A very long bio" />);
    const box = screen.getByRole('region', { name: 'About the artist' });
    expect(box).toHaveClass('max-h-artist-bio', 'overflow-y-auto', 'scroll-fade-bottom');
    expect(box.tabIndex).toBe(0);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('drops the fade at the end and brings it back when scrolled up', () => {
    mockSize(320, 102);
    render(<ArtistBio text="A very long bio" />);
    const box = screen.getByRole('region');
    box.scrollTop = 218;
    fireEvent.scroll(box);
    expect(box).not.toHaveClass('scroll-fade-bottom');
    box.scrollTop = 0;
    fireEvent.scroll(box);
    expect(box).toHaveClass('scroll-fade-bottom');
  });

  it('re-measures on resize', () => {
    let ro: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { ro = cb; } observe() {} disconnect() {} });
    mockSize(60, 60);
    render(<ArtistBio text="Bio" />);
    expect(screen.queryByRole('region')).toBeNull();
    mockSize(200, 60);
    act(() => ro!());
    expect(screen.getByRole('region')).toBeInTheDocument();
  });
});

describe('ArtistBio long web addresses', () => {
  it('breaks them instead of growing a sideways scrollbar', () => {
    render(<ArtistBio text="From https://creativecommons.org/licenses/by-sa/3.0" />);
    expect(screen.getByText(/creativecommons/).className).toContain('wrap-anywhere');
  });
});
