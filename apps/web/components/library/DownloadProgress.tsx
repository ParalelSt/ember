import { useState } from 'react';
import { ProgressCounts, ProgressStrip, ProgressSummary } from '@/components/primitives/ProgressStrip';
import type { DownloadButtonProps } from './DownloadButton';
import type { DownloadResult } from '@/lib/offline';

export type CollectionDownload = DownloadButtonProps & { summary?: DownloadResult };

export function DownloadProgress({ state, progress, onCancel, summary }: Pick<CollectionDownload, 'state' | 'progress' | 'onCancel' | 'summary'>) {
  const [dismissed, setDismissed] = useState<DownloadResult>();
  if (state === 'downloading' && progress) {
    const { current, total } = progress;
    return (
      <ProgressStrip testId="download-progress" label="Download progress" current={current} total={total} onStop={onCancel}>
        Downloading for offline, {current} of {total}
      </ProgressStrip>
    );
  }
  if (!summary || summary === dismissed) return null;
  const stats = [{ n: summary.saved, label: 'saved', tone: 'text-foreground' }];
  if (summary.failed) stats.push({ n: summary.failed, label: 'failed', tone: 'text-ember' });
  return (
    <ProgressSummary testId="download-summary" title="Download finished" onDismiss={() => setDismissed(summary)}>
      <ProgressCounts stats={stats} />
    </ProgressSummary>
  );
}
