'use client';

import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { CloudArrowDownIcon } from '@/components/icons';
import { EmptyState } from '@/components/page/EmptyState';

interface Props {
  href?: string;
  label?: string;
  /** Another heading and line, e.g. a playlist that is not downloaded. */
  title?: string;
  children?: ReactNode;
}

/** Try again. A reload with no network can land on the browser's own error
 *  page and lose the app (Settings > Downloads says as much), so it only
 *  reloads when the browser says the connection is there, for a missed
 *  `online` event. Otherwise it says so: this screen is what useOnline shows,
 *  and it lifts by itself when the connection comes back. */
function retry() {
  if (navigator.onLine) window.location.reload();
  else toast.message('Still offline. This page comes back by itself once you are connected.');
}

/** The one offline empty state: shown (through OnlineOnly) on search,
 *  artist, album, radio, chart, mix and Home when the user is offline, and
 *  as "Not downloaded" on a playlist that is not on the device. Library,
 *  Liked songs and a downloaded playlist show what is downloaded instead. */
export function OfflinePlaceholder({ href = '/library', label = 'Go to Downloaded', title = "You're offline", children }: Props) {
  return (
    <EmptyState
      icon={<CloudArrowDownIcon />}
      title={title}
      titleAs="h1"
      action={{ label, href }}
      secondaryAction={{ label: 'Try again', onClick: retry }}
    >
      {children ?? 'Only your downloaded playlists are available right now.'}
    </EmptyState>
  );
}
