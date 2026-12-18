let updating = false;
const listeners = new Set<() => void>();

export function isEmberUpdating(): boolean {
  return updating;
}

export function markEmberUpdating(): void {
  if (updating) return;
  updating = true;
  for (const listener of listeners) listener();
}

export function subscribeEmberUpdating(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function resetEmberUpdatingForTests(): void {
  updating = false;
  listeners.clear();
}
