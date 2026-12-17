'use client';

import { useState } from 'react';
import { CheckIcon, DownloadIcon } from '@/components/icons';
import { ACTION_CIRCLE, ACTION_CIRCLE_ON } from '@/components/page/ActionBar';
import { ProgressRing } from '@/components/primitives/ProgressRing';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { cn } from '@/lib/utils';

export interface DownloadButtonProps {
  state: 'idle' | 'downloading' | 'downloaded' | 'stale';
  progress?: { current: number; total: number };
  disabled?: boolean;
  /** The native plugin (Android) keeps its downloads in the OS's own
   *  storage, readable with the app fully closed. The browser/desktop path
   *  keeps them in the page's own storage, which only survives while Ember
   *  is open in that tab (no service worker fronts the app shell, so a
   *  reload or an offline launch can't even load the page to read them). */
  native?: boolean;
  onDownload: () => void;
  onCancel: () => void;
  onRemove: () => void;
  onUpdate: () => void;
}

export function DownloadButton({ state, progress, disabled, native, onDownload, onCancel, onRemove, onUpdate }: DownloadButtonProps) {
  const [confirming, setConfirming] = useState(false);
  const actions = {
    idle: ['Download for offline', onDownload],
    downloading: ['Cancel download', onCancel],
    downloaded: ['Downloaded, remove offline copy', () => setConfirming(true)],
    stale: ['Update offline copy', onUpdate],
  } as const;
  const [label, action] = actions[state];
  const idleTitle = native ? 'Save this collection for offline playback' : 'Plays offline while Ember stays open in this tab';
  return (
    <>
      <button
        type="button"
        className={cn(ACTION_CIRCLE, state === 'downloaded' && ACTION_CIRCLE_ON)}
        aria-label={label}
        title={state === 'idle' ? idleTitle : label}
        disabled={state === 'idle' && disabled}
        onClick={action}
      >
        {state === 'downloading' ? (
          <ProgressRing done={progress?.current ?? 0} total={progress?.total ?? 0} size={22} label="Download progress" />
        ) : state === 'downloaded' ? (
          <CheckIcon size={22} />
        ) : (
          <span className="relative">
            <DownloadIcon size={22} />
            {state === 'stale' && <span className="absolute -right-1 -top-1 size-2 rounded-full bg-ember" />}
          </span>
        )}
      </button>
      {state === 'downloaded' && (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title="Remove the offline copy?"
          confirmLabel="Remove"
          variant="destructive"
          onConfirm={onRemove}
        />
      )}
    </>
  );
}
