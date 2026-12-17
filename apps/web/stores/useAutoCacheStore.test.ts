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

it('loads rows on going offline and keeps ordinary refreshes cheap', async () => {
  const { useAutoCacheStore } = await import('./useAutoCacheStore');
  const original = useAutoCacheStore.getState();
  let calls = 0;
  useAutoCacheStore.setState({ online: true, loadRows: async () => { calls++; } });
  try {
    original.refresh();
    expect(calls).toBe(0);
    original.setOnline(false);
    original.setOnline(false);
    original.refresh();
    expect(calls).toBe(1);
  } finally {
    useAutoCacheStore.setState(original);
  }
});
