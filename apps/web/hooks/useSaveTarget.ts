'use client';

import { useSyncExternalStore } from 'react';
import { canSaveAs, saveTarget, type SaveTarget } from '@/lib/saveFile';
import { useOfflineStore } from '@/stores/useOfflineStore';

const noopSubscribe = () => () => {};

/** saveTarget() for a render: 'none' on the server, the real one after
 *  hydration (window and the plugins only exist on the client). */
export function useSaveTarget(): SaveTarget {
  // savedReady flips once on desktop: subscribe to it so the menu updates.
  useOfflineStore((s) => s.savedReady);
  return useSyncExternalStore(noopSubscribe, saveTarget, () => 'none');
}

/** canSaveAs() for a render, the same way. */
export function useCanSaveAs(): boolean {
  useOfflineStore((s) => s.saveAsReady);
  return useSyncExternalStore(noopSubscribe, canSaveAs, () => false);
}
