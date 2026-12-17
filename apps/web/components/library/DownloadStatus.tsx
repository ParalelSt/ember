'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { CloseIcon, DownloadIcon } from '@/components/icons';
import { ProgressRing } from '@/components/primitives/ProgressRing';
import { StatusPill } from '@/components/primitives/StatusPill';
import { cancelDownload } from '@/lib/offline';
import { useOfflineStore } from '@/stores/useOfflineStore';

const count = (n: number) => n.toLocaleString('en-GB');

export function DownloadStatus() {
  const overBar = usePathname()?.startsWith('/transfer');
  const inFlight = useOfflineStore((s) => s.inFlight);
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<{ title: string } | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let saved = 0;
    let failed = 0;
    let browser = false;
    const unsubscribe = useOfflineStore.subscribe((next, prev) => {
      if (next.inFlight === prev.inFlight) return;
      if (!Object.keys(prev.inFlight).length) {
        clearTimeout(timer);
        setResult(null);
        saved = failed = 0;
        browser = false;
        return;
      }
      for (const [id, progress] of Object.entries(prev.inFlight)) {
        if (next.inFlight[id] || progress.stopping) continue;
        const pin = next.pins.find((p) => p.id === id);
        if (pin && pin.done + pin.failed === pin.total) {
          saved += pin.done;
          failed += pin.failed;
        } else if (!pin && !prev.pins.some((p) => p.id === id)) {
          browser = true;
        }
      }
      if (Object.keys(next.inFlight).length) return;
      setExpanded(false);
      if (!browser && !saved && !failed) return;
      const title = browser ? 'Download finished'
        : failed ? `${count(saved)} saved, ${count(failed)} failed`
        : `Saved ${count(saved)} ${saved === 1 ? 'song' : 'songs'} for offline`;
      setResult({ title });
      timer = setTimeout(() => setResult(null), 6000);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, []);

  const entries = Object.entries(inFlight);
  const shared = { testId: 'download', overBar, className: 'download-status' };
  if (!entries.length) {
    return result && (
      <StatusPill {...shared} state="done" title={result.title} onClick={() => setResult(null)}
        icon={<DownloadIcon className="h-3.5 w-3.5" />}
        trailing={<CloseIcon className="h-3.5 w-3.5 text-muted-foreground" />} />
    );
  }

  let current = 0;
  let total = 0;
  for (const [, progress] of entries) {
    current += progress.current;
    total += progress.total;
  }
  const percent = total ? Math.round(current / total * 100) : 0;
  return (
    <StatusPill
      {...shared}
      state="running"
      leading={<ProgressRing done={current} total={total} size={28} label="Download progress" />}
      title={`Downloading · ${percent}%`}
      detail={`${count(current)} of ${count(total)}`}
      expanded={expanded}
      onToggle={() => setExpanded((open) => !open)}
      action={{
        label: 'Stop',
        onClick: () => {
          setExpanded(false);
          for (const [id] of entries) {
            useOfflineStore.getState().markStopping(id);
            cancelDownload(id);
          }
        },
      }}
    />
  );
}
