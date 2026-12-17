'use client';

import { useState } from 'react';
import { CheckIcon, DownloadIcon } from '@/components/icons';
import { DownloadPicker } from './DownloadPicker';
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
  collection?: { name: string; count: number };
  onDownload: (limit?: number) => void;
  onCancel: () => void;
  onRemove: () => void;
  onUpdate: () => void;
}

export function DownloadButton({ state, collection, progress, disabled, native, onDownload, onCancel, onRemove, onUpdate }: DownloadButtonProps) {
  const [confirming, setConfirming] = useState(false);
  const [picking, setPicking] = useState(false);
  const choose = () => {
    if (collection && collection.count > 200) setPicking(true);
    else onDownload();
  };
  const actions = {
    idle: ['Download for offline', choose],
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
        className={cn(
          'inline-flex h-10 items-center gap-cluster rounded-full px-block text-sm font-medium transition-colors disabled:opacity-50',
          state === 'downloaded' ? 'bg-ember/15 text-ember hover:bg-ember/20' : 'bg-secondary hover:bg-accent',
        )}
        aria-label={label}
        title={state === 'idle' ? idleTitle : label}
        disabled={state === 'idle' && disabled}
        onClick={action}
      >
        {state === 'downloading' ? (
          <ProgressRing done={progress?.current ?? 0} total={progress?.total ?? 0} size={18} label="Download progress" />
        ) : state === 'downloaded' ? (
          <CheckIcon size={18} />
        ) : (
          <span className="relative">
            <DownloadIcon size={18} />
            {state === 'stale' && <span className="absolute -right-1 -top-1 size-2 rounded-full bg-ember" />}
          </span>
        )}
        {state === 'downloading' ? `${progress?.current ?? 0} of ${progress?.total ?? 0}`
          : state === 'downloaded' ? 'Downloaded' : state === 'stale' ? 'Update' : 'Download'}
      </button>
      {picking && collection && (
        <DownloadPicker key={collection.count} {...collection} onClose={() => setPicking(false)} onDownload={onDownload} />
      )}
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
