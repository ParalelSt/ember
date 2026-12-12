import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DownloadedShelf } from './DownloadedShelf';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

describe('DownloadedShelf', () => {
  it('one card per downloaded collection, each opening its page', () => {
    render(<DownloadedShelf items={[{ id: 'liked', name: 'Liked songs' }, { id: 'pl1', name: 'Road trip' }]} />);
    expect(screen.getByRole('heading', { name: 'Downloaded' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Liked songs/ })).toHaveAttribute('href', '/library/liked');
    expect(screen.getByRole('link', { name: /Road trip/ })).toHaveAttribute('href', '/playlist/pl1');
  });

  it('shows what it is given when there is nothing', () => {
    render(<DownloadedShelf items={[]} empty={<p>Nothing here</p>} />);
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
  });
});
