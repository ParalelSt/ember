import { afterEach, describe, expect, it, vi } from 'vitest';
import { isEmberUpdating, markEmberUpdating, resetEmberUpdatingForTests, subscribeEmberUpdating } from './emberUpdating';

describe('Ember updating state', () => {
  afterEach(() => resetEmberUpdatingForTests());

  it('notifies the app when the host identifies its update response', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeEmberUpdating(listener);
    markEmberUpdating();
    expect(isEmberUpdating()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
