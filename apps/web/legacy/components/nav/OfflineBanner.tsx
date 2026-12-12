'use client';

import { CloudDownloadIcon } from '@legacy/components/icons';
import { useConnectivity } from '@/stores/useConnectivity';

/** Same words as the new look's line (components/nav/OfflineBanner): the
 *  Classic look keeps its own copy, as it does of every component. */
export const OFFLINE_BANNER_TEXT = {
  offline: "You're offline. Downloaded music still plays.",
  'server-down': "Can't reach Ember right now. Downloaded music still plays.",
} as const;

/** The Classic look's offline line: one thin line under the top bar while
 *  Ember cannot be reached (stores/useConnectivity), and nothing at all
 *  while online. While it shows, the player's offline badge stays quiet. */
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
      <CloudDownloadIcon className="size-4 shrink-0" aria-hidden />
      <span className="truncate">{OFFLINE_BANNER_TEXT[status]}</span>
    </div>
  );
}
