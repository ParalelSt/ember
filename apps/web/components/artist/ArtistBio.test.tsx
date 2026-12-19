import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ArtistBio } from './ArtistBio';

function mockSize(scrollHeight: number, clientHeight: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight);
}

afterEach(() => vi.restoreAllMocks());

describe('ArtistBio', () => {
  it('shows no toggle when the text fits', () => {
    mockSize(60, 60);
    render(<ArtistBio text="Short bio" />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows More when clamped, and toggles to Less with aria-expanded', () => {
    mockSize(200, 60);
    render(<ArtistBio text="A very long bio" />);
    const btn = screen.getByRole('button', { name: 'More' });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('A very long bio').className).toContain('line-clamp-3');
    fireEvent.click(btn);
    const less = screen.getByRole('button', { name: 'Less' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('A very long bio').className).not.toContain('line-clamp-3');
    fireEvent.click(less);
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy();
  });

  it('re-measures on resize', () => {
    let ro: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { ro = cb; } observe() {} disconnect() {} });
    mockSize(60, 60);
    render(<ArtistBio text="Bio" />);
    expect(screen.queryByRole('button')).toBeNull();
    mockSize(200, 60);
    ro!();
    return screen.findByRole('button', { name: 'More' }).finally(() => vi.unstubAllGlobals());
  });
});
