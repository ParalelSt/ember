'use client';

import { useEffect, useState } from 'react';
import { formatBytes } from '@/lib/format';
import { storageBarModel } from '@/lib/storageBar';

/** A browser can only report space for this origin. */
export function useStorageEstimate(enabled: boolean): { quota: number; usage: number } | null {
  const [est, setEst] = useState<{ quota: number; usage: number } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (!storage?.estimate) return;
    let live = true;
    storage.estimate().then(
      (e) => {
        if (live && e.quota && e.quota > 0) setEst({ quota: e.quota, usage: e.usage ?? 0 });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [enabled]);
  return est;
}

export function StorageBar({
  downloadsBytes,
  cacheBytes,
  appBytes,
  disk,
  canEstimate,
  bare,
}: {
  downloadsBytes: number;
  cacheBytes: number;
  appBytes?: number;
  disk?: { total: number; free: number } | null;
  /** False in the native shells, where the estimate is not about the device. */
  canEstimate: boolean;
  /** Without its card, for the desktop rows (no cards there). */
  bare?: boolean;
}) {
  const est = useStorageEstimate(canEstimate && !disk);
  const m = storageBarModel({
    downloadsBytes,
    cacheBytes,
    appBytes,
    disk,
    quotaBytes: est?.quota ?? null,
    usageBytes: est?.usage ?? null,
  });
  const parts = [
    { id: 'downloads', label: 'Downloads', bytes: downloadsBytes, pct: m.downloadsPct, color: 'bg-ember' },
    { id: 'cache', label: 'Automatic cache', bytes: cacheBytes, pct: m.cachePct, color: 'bg-ember/50' },
  ];
  if (m.appDataBytes > 0) {
    parts.push({ id: 'app', label: 'App and its data', bytes: m.appDataBytes, pct: m.appDataPct, color: 'bg-ember/25' });
  }
  if (m.freeBytes !== null) {
    parts.push(
      { id: 'other', label: disk ? 'Other apps and system' : 'Other site data', bytes: m.otherBytes, pct: m.otherPct, color: 'bg-muted-foreground/60' },
      { id: 'free', label: disk ? 'Free' : 'Available to Ember', bytes: m.freeBytes, pct: m.freePct, color: 'bg-muted' },
    );
  }
  return (
    <div className={bare ? 'py-block' : 'rounded-md bg-card px-block py-row'} data-testid="storage-bar">
      <div className="flex flex-wrap items-baseline justify-between gap-row">
        <div className="text-2xl font-bold tabular-nums" data-testid="storage-total">
          Ember uses {formatBytes(m.totalBytes)}
        </div>
        {m.freeBytes !== null && (
          <div className="text-meta tabular-nums" data-testid="storage-free">
            {formatBytes(m.freeBytes)} free of {formatBytes(m.capacity)}
          </div>
        )}
      </div>
      <div
        className="mt-row flex h-2 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={parts.map(p => `${p.label} ${formatBytes(p.bytes)}`).join(', ')}
      >
        {parts.map(p => (
          <div key={p.id} className={`h-full ${p.color}`} style={{ width: `${p.pct}%` }} data-testid={`storage-seg-${p.id}`} />
        ))}
      </div>
      <div className="mt-row flex flex-wrap gap-x-block gap-y-inset text-xs text-muted-foreground tabular-nums">
        {parts.map(p => (
          <span key={p.id} className="inline-flex items-center gap-inset">
            <span className={`h-2 w-2 rounded-full ${p.color} ${p.id === 'free' ? 'ring-1 ring-inset ring-muted-foreground/50' : ''}`} aria-hidden="true" />
            {p.label} {formatBytes(p.bytes)}
          </span>
        ))}
      </div>
    </div>
  );
}
