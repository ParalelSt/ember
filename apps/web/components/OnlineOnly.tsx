'use client';

import type { ReactNode } from 'react';
import { useOnline } from '@/lib/useOnline';
import { OfflinePlaceholder } from '@/components/OfflinePlaceholder';

/** Wrap a route's body so it renders only while the network is reachable;
 *  offline it swaps in `offline` (Home's Downloaded shelf), or the
 *  placeholder. Server Components can still own the data fetch; this is the
 *  leaf client component that decides what to render, in place of the guard
 *  every page used to repeat. */
export function OnlineOnly({ children, offline }: { children: ReactNode; offline?: ReactNode }) {
  const isOnline = useOnline();
  if (!isOnline) return <>{offline ?? <OfflinePlaceholder />}</>;
  return <>{children}</>;
}
