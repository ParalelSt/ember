import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { StatusPill } from './StatusPill';

it('renders progress with a detail line', () => {
  render(<StatusPill testId="sample" state="running" leading="Icon" title="Saving" detail="1 of 2" expanded={false} onToggle={vi.fn()} />);
  expect(screen.getByRole('button')).toHaveTextContent('Saving');
  expect(screen.getByText('1 of 2')).toBeVisible();
});

it('renders a completed action', () => {
  render(<StatusPill testId="sample" state="done" title="Saved" onClick={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Saved' })).toHaveAttribute('data-state', 'done');
});
