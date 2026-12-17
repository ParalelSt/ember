'use client';

import { useState } from 'react';
import { ActionSheet } from '@/components/ui/action-sheet';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { useOfflineStore } from '@/stores/useOfflineStore';

function estimate(bytes: number) {
  return bytes < 1e9 ? `~${(bytes / 1e6).toFixed(1)} MB` : `~${(bytes / 1e9).toFixed(1)} GB`;
}

export function DownloadPicker({ name, count, onClose, onDownload }: {
  name: string;
  count: number;
  onClose: () => void;
  onDownload: (limit?: number) => void;
}) {
  const desktop = useIsDesktop();
  const [selected, setSelected] = useState(count > 500 ? 500 : 100);
  const average = useOfflineStore(({ totalBytes, trackFiles, webFiles }) => {
    const files = Object.keys(trackFiles).length || Object.keys(webFiles).length;
    return files && totalBytes ? totalBytes / files : 4.8e6;
  });
  const title = `Download ${name}`;
  const options = [...[100, 500, 1000].filter(n => n < count), count];
  const body = (
    <form className="flex flex-col gap-row max-md:px-cluster" onSubmit={(event) => {
      event.preventDefault();
      onClose();
      onDownload(selected === count ? undefined : selected);
    }}>
      <fieldset>
        <legend className="mb-cluster text-sm text-muted-foreground">{count.toLocaleString('en-US')} songs. How many?</legend>
        {options.map(n => (
          <label key={n} className="flex min-h-12 cursor-pointer items-center gap-row">
            <input type="radio" name="download-count" checked={selected === n}
              className="size-4 accent-ember" onChange={() => setSelected(n)} />
            {n === count ? 'All' : 'Newest'} {n.toLocaleString('en-US')}
            <span className="ml-auto text-sm tabular-nums text-muted-foreground">{estimate(n * average)}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex justify-end gap-cluster">
        <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="ember">Download</Button>
      </div>
    </form>
  );
  return desktop ? (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogTitle>{title}</DialogTitle>
        {body}
      </DialogContent>
    </Dialog>
  ) : (
    <ActionSheet open onOpenChange={onClose} title={title}>{body}</ActionSheet>
  );
}
