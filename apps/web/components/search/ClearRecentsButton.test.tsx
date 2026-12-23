import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ClearRecentsButton } from './ClearRecentsButton';

// Dialogs render inline in tests (the Clear all question).
vi.mock('@/components/ui/dialog', () => import('@/test-utils/dialogMock'));

describe('ClearRecentsButton', () => {
  it('asks before clearing, and clears only on Clear', async () => {
    const onClear = vi.fn();
    render(<ClearRecentsButton onClear={onClear} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(onClear).not.toHaveBeenCalled();
    expect(await screen.findByText('Clear recent searches?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1));
  });

  it('keeps the list when the question is cancelled', async () => {
    const onClear = vi.fn();
    render(<ClearRecentsButton onClear={onClear} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Clear recent searches?')).toBeNull());
    expect(onClear).not.toHaveBeenCalled();
  });
});
