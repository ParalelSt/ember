'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { isEmberUpdating, markEmberUpdating, subscribeEmberUpdating } from '@/lib/emberUpdating';
import { reloadForUpdate } from '@/lib/update/apply';
import { apiUrl } from '@/lib/api';

export function EmberUpdatingScreen() {
  const updating = useSyncExternalStore(subscribeEmberUpdating, isEmberUpdating, () => false);

  useEffect(() => {
    let timer: number | undefined;
    let active = true;
    const poll = async () => {
      try {
        const response = await fetch(apiUrl('/api/version'), { cache: 'no-store' });
        const data = await response.json() as { updating?: unknown };
        if (data.updating === true) {
          markEmberUpdating();
          if (active && timer === undefined) timer = window.setInterval(() => void poll(), 3000);
        } else if (isEmberUpdating() && response.ok) {
          if (timer !== undefined) window.clearInterval(timer);
          reloadForUpdate();
        }
      } catch { /* Stand-in may still be starting or host rebuilding. */ }
    };
    void poll();
    return () => { active = false; if (timer !== undefined) window.clearInterval(timer); };
  }, []);

  if (!updating) return null;
  return (
    <div data-ember-updating-overlay className="fixed inset-0 z-[10000] grid place-items-center bg-background/95 px-page text-foreground backdrop-blur-sm" role="status" aria-live="polite">
      <div className="w-full max-w-md rounded-3xl border border-border bg-card p-block text-center shadow-2xl sm:p-page-lg">
        <div className="mb-cluster text-3xl font-extrabold tracking-tight text-ember">Ember</div>
        <div className="mx-auto mb-cluster h-9 w-9 animate-spin rounded-full border-[3px] border-muted border-t-ember" aria-hidden="true" />
        <h1 className="text-2xl font-bold">Ember is updating</h1>
        <p className="mt-inset text-muted-foreground">This takes about two minutes. You can keep listening to songs that are already downloaded.</p>
      </div>
    </div>
  );
}
