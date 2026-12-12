'use client';

import { CloudArrowDownIcon } from '@/components/icons';
import { useConnectivity } from '@/stores/useConnectivity';

export const OFFLINE_BANNER_TEXT = {
  offline: "You're offline. Downloaded music still plays.",
  'server-down': "Can't reach Ember right now. Downloaded music still plays.",
} as const;

/** One thin line at the top of the content while Ember cannot be reached
 *  (stores/useConnectivity), so a page with less on it than usual says why.
 *  Nothing at all while online. */
export function OfflineBanner() {
  const status = useConnectivity();
  if (status === 'online') return null;
  return (
    <div
      role="status"
      data-testid="offline-banner"
      data-status={status}
      className="flex shrink-0 items-center justify-center gap-cluster border-b border-border bg-card px-page py-cluster text-meta text-muted-foreground"
    >
      <CloudArrowDownIcon className="size-4 shrink-0" aria-hidden />
      <span className="truncate">{OFFLINE_BANNER_TEXT[status]}</span>
    </div>
  );
}
