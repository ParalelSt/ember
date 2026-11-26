import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmberUpdatingScreen } from './EmberUpdatingScreen';
import { resetEmberUpdatingForTests } from '@/lib/emberUpdating';

const reload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/update/apply', () => ({ reloadForUpdate: reload }));

describe('EmberUpdatingScreen', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ updating: true }, { status: 503 })));
  });
  afterEach(() => {
    resetEmberUpdatingForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    reload.mockReset();
  });

  it('shows the full screen while updating and reloads when ready without requiring a version', async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const { container } = render(<EmberUpdatingScreen />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('heading', { name: 'Ember is updating' })).toBeInTheDocument();
    expect(container.querySelector('[data-ember-updating-overlay]')).toHaveClass('fixed');
    fetchMock.mockResolvedValue(Response.json({ version: null }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reload).toHaveBeenCalledOnce();
  });
});
