import { Button } from '@/components/ui/button';
import { countLabel } from '@/lib/collections';
import type { DownloadButtonProps } from './DownloadButton';

export function LikedOfflineCard({ download, count }: { download: DownloadButtonProps | null; count: number }) {
  if (download?.state !== 'idle' || !count) return null;
  return (
    <div data-testid="liked-offline-card" className="flex items-center gap-row rounded-lg border border-border bg-card px-block py-row max-md:flex-col max-md:items-stretch">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">Take your liked songs offline</div>
        <div className="mt-inset text-sm text-muted-foreground">{countLabel(count)}</div>
      </div>
      <Button variant="ember" onClick={download.onDownload}>Download</Button>
    </div>
  );
}
