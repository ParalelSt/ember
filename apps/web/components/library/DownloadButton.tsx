'use client';

import { useState } from 'react';
import { CheckIcon, DownloadIcon } from '@/components/icons';
import { ActionSheet, ActionSheetItem } from '@/components/ui/action-sheet';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { Track } from '@/types/track';
import { ProgressRing } from '@/components/primitives/ProgressRing';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { cn } from '@/lib/utils';

import type { DownloadResult } from '@/lib/offline';

export type CollectionDownload = DownloadButtonProps & { summary?: DownloadResult };

export interface DownloadButtonProps {
  state: 'idle' | 'downloading' | 'downloaded';
  progress?: { current: number; total: number };
  disabled?: boolean;
  /** The native plugin (Android) keeps its downloads in the OS's own
   *  storage, readable with the app fully closed. The browser/desktop path
   *  keeps them in the page's own storage, which only survives while Ember
   *  is open in that tab (no service worker fronts the app shell, so a
   *  reload or an offline launch can't even load the page to read them). */
  native?: boolean;
  newest: Track[];
  saved: ReadonlySet<string>;
  files: Record<string, string>;
  onDownload: (choice?: Track[]) => void;
  onCancel: () => void;
  onRemove: () => void;
}

/** Downloads are ~128 kbps audio, about 16 KB per second of song. The
 *  store's byte total can't be used for an average: it and the file map
 *  are updated at different times, so their ratio swings wildly. */
const BYTES_PER_SECOND = 16_000;
const FALLBACK_SONG_BYTES = 4.8e6;
const songBytes = (t: Track) => (t.durationSec > 0 ? t.durationSec * BYTES_PER_SECOND : FALLBACK_SONG_BYTES);

function useEstimate(songs: Track[], files: Record<string, string>) {
  const toFetch = songs.filter(t => !files[t.id]);
  const skipped = songs.length - toFetch.length;
  const bytes = toFetch.reduce((sum, t) => sum + songBytes(t), 0);
  const size = bytes < 1e9 ? (bytes / 1e6).toFixed(1) + ' MB' : (bytes / 1e9).toFixed(1) + ' GB';
  return { size, skipped };
}

export function DownloadConfirmation({ songs, files, onClose, onConfirm }: {
  songs: Track[];
  files: Record<string, string>;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { size, skipped } = useEstimate(songs, files);
  return (
    <ConfirmDialog open onOpenChange={onClose} title={skipped ? `Download ${songs.length - skipped} more ${songs.length - skipped === 1 ? 'song' : 'songs'}?` : `Download ${songs.length} ${songs.length === 1 ? 'song' : 'songs'}?`}
      description={`About ${size}.` + (skipped ? ` ${skipped} already downloaded.` : '')}
      confirmLabel="Download" onConfirm={onConfirm} />
  );
}

export function DownloadButton({ state, name, newest, saved, files, progress, disabled, native,
  onChoose, onDownload, onCancel, onRemove }: DownloadButtonProps & { name: string; onChoose: () => void }) {
  const desktop = useIsDesktop();
  const [step, setStep] = useState<'menu' | 'amount' | 'remove' | 'all' | 'some'>();
  const [amount, setAmount] = useState(1);
  const close = () => setStep(undefined);
  const count = newest.length;
  const chosen = newest.slice(0, amount);
  const { size } = useEstimate(chosen, files);
  const title = `Download ${name}`;
  const actions = {
    idle: ['Download for offline', () => setStep('menu')],
    downloading: ['Cancel download', onCancel],
    downloaded: ['Downloaded, remove offline copy', () => setStep('remove')],
  } as const;
  const [label, action] = actions[state];
  const body = step === 'menu' ? (
    <div className="flex flex-col">
      <ActionSheetItem disabled={!count} onSelect={() => { close(); onChoose(); }}>Choose songs</ActionSheetItem>
      <ActionSheetItem disabled={!count} onSelect={() => {
        setAmount(Math.min(50, count));
        setStep('amount');
      }}>Pick an amount</ActionSheetItem>
      <ActionSheetItem disabled={!count} description={`${count} songs`} onSelect={() => setStep('all')}>
        Download all
      </ActionSheetItem>
      {saved.size > 0 && (
        <ActionSheetItem tone="destructive" onSelect={() => setStep('remove')}>Remove downloaded songs</ActionSheetItem>
      )}
    </div>
  ) : (
    <div className="flex flex-col gap-row px-cluster">
      <label className="flex flex-col">
        <span>Newest {chosen.length} songs</span>
        <input type="range" min={1} max={count} value={chosen.length} className="h-11 w-full accent-ember"
          onChange={event => setAmount(event.target.valueAsNumber)} />
      </label>
      <span className="text-sm text-muted-foreground">About {size}</span>
      <Button variant="ember" disabled={!chosen.length} onClick={() => setStep('some')}>Continue</Button>
    </div>
  );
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
          <DownloadIcon size={18} />
        )}
        {state === 'downloading' ? `${progress?.current ?? 0} of ${progress?.total ?? 0}`
          : state === 'downloaded' ? 'Downloaded' : 'Download'}
      </button>
      {(step === 'menu' || step === 'amount') && (desktop ? (
        <Dialog open onOpenChange={close}>
          <DialogContent><DialogTitle>{title}</DialogTitle>{body}</DialogContent>
        </Dialog>
      ) : (
        <ActionSheet open onOpenChange={close} title={title}>{body}</ActionSheet>
      ))}
      {(step === 'all' || step === 'some') && (
        <DownloadConfirmation songs={step === 'all' ? newest : chosen} files={files} onClose={close}
          onConfirm={() => { close(); onDownload(step === 'all' ? undefined : chosen); }} />
      )}
      {step === 'remove' && (
        <ConfirmDialog open onOpenChange={close}
          title={state === 'downloaded' ? 'Remove the offline copy?' : `Remove ${saved.size} downloaded songs from this device?`}
          confirmLabel="Remove" variant="destructive" onConfirm={onRemove} />
      )}
    </>
  );
}
