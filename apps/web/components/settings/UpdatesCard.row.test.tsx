import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { INITIAL_UPDATE_STATE, useUpdateStore } from '@/stores/useUpdateStore';
import { UpdatesCard } from './UpdatesCard';

vi.mock('@/lib/versions/device', () => ({
  loadDeviceInfo: async () => ({ platform: 'macos', shellVersion: '0.4.32', webVersion: '0.7.63' }),
}));
const apply = vi.hoisted(() => ({ checkForUpdates: vi.fn(async () => {}), requestUpdate: vi.fn(async () => {}) }));
vi.mock('@/lib/update/apply', () => apply);

const offer = { kind: 'shell' as const, version: '0.4.33', canApply: true, via: 'desktop' as const };

beforeEach(() => {
  vi.clearAllMocks();
  useUpdateStore.setState({ ...INITIAL_UPDATE_STATE, status: 'available', offer, checkedAt: 1 });
});

async function show(row: boolean) {
  await act(async () => { render(<UpdatesCard row={row} />); });
}

describe('Updates in desktop Settings', () => {
  it('is a normal settings row: name and versions left, buttons right, no card', async () => {
    await show(true);
    const group = screen.getByTestId('updates-row');
    expect(screen.queryByTestId('updates-card')).toBeNull();
    const row = group.querySelector('[data-settings-row]') as HTMLElement;
    const [left, right] = Array.from(row.children) as HTMLElement[];
    expect(left).toHaveTextContent('macOS app 0.4.32, web 0.7.63. Ember 0.4.33 is ready');
    expect(within(right).getAllByRole('button').map((b) => b.textContent)).toEqual(['Update', 'Check for updates']);
  });

  it('its buttons still update and check', async () => {
    await show(true);
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(apply.requestUpdate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(apply.checkForUpdates).toHaveBeenCalledWith(undefined, { manual: true });
  });

  it('has no Update button when there is nothing new', async () => {
    useUpdateStore.setState({ status: 'up-to-date', offer: null });
    await show(true);
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
  });

  it('stays a card on phones', async () => {
    await show(false);
    expect(screen.getByTestId('updates-card')).toBeInTheDocument();
    expect(screen.queryByTestId('updates-row')).toBeNull();
  });
});
