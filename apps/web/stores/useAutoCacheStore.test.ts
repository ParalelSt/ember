import { expect, it } from 'vitest';

it('keeps the same cachedIds object when a refresh finds the same songs', async () => {
  const { useAutoCacheStore } = await import('./useAutoCacheStore');
  const entries = new Map([['a', { bytes: 1, lastUsedAt: 0 }]]);
  const adapter = { ...useAutoCacheStore.getState().adapter, entries: () => entries, stats: () => ({ bytes: 1, count: 1, cap: 10 }) };
  useAutoCacheStore.setState({ adapter } as never);
  useAutoCacheStore.getState().refresh();
  const first = useAutoCacheStore.getState().cachedIds;
  useAutoCacheStore.getState().refresh();
  expect(useAutoCacheStore.getState().cachedIds).toBe(first);
  entries.set('b', { bytes: 1, lastUsedAt: 0 });
  useAutoCacheStore.getState().refresh();
  expect(useAutoCacheStore.getState().cachedIds).not.toBe(first);
});
