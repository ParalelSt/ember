'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { MAX_CACHE_GB, useSettingsStore } from '@/stores/useSettingsStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { formatBytes, formatCount } from '@/lib/format';
import { ToggleRow } from '@/components/ui/switch';
import { useStorageEstimate } from '@/components/settings/StorageBar';

export const AUTO_CACHE_UNAVAILABLE_TEXT = 'Automatic caching is not available in this browser or app version.';
export const AUTO_CACHE_DESCRIPTION =
  'Saves music on Wi-Fi and mobile data so you can listen offline. Saves up to five songs ahead on unmetered Wi-Fi and two on mobile data.';
export const AUTO_CACHE_UPDATE_APP_TEXT = 'Automatic caching needs a newer version of the Ember app. Update the app to turn it on.';

/** One switch row, the same shape as the other settings switches. */
export function SwitchRow({
  name,
  description,
  on,
  disabled,
  onToggle,
}: {
  name: string;
  description: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <ToggleRow
      rowClassName="flex items-start justify-between gap-block rounded-2xl bg-card p-block shadow-soft"
      checked={on}
      onCheckedChange={() => onToggle()}
      disabled={disabled}
      aria-label={on ? `Turn off ${name}` : `Turn on ${name}`}
    >
      <div className="min-w-0">
        <div className="font-semibold">{name}</div>
        <p className="mt-inset text-sm text-muted-foreground">{description}</p>
      </div>
    </ToggleRow>
  );
}

/** The automatic cache's switch, totals and Clear, shared by the phone
 *  rows below and the desktop rows (components/settings/desktop). */
export function useAutoCacheControls() {
  const enabled = useSettingsStore((s) => s.autoCacheEnabled);
  const setEnabled = useSettingsStore((s) => s.setAutoCacheEnabled);
  const supported = useAutoCacheStore((s) => s.supported);
  const needsAppUpdate = useAutoCacheStore((s) => s.needsAppUpdate);
  const adapter = useAutoCacheStore((s) => s.adapter);
  const stats = useAutoCacheStore((s) => s.stats);
  const clear = useAutoCacheStore((s) => s.clear);
  const [clearing, setClearing] = useState(false);

  // The desktop and Android caches change outside this page (the engine
  // evicts, native prefetches with the screen off): re-read the totals on open.
  useEffect(() => {
    if (!supported || !adapter.reload) return;
    void adapter.reload().then(() => useAutoCacheStore.getState().refresh(), () => {});
  }, [adapter, supported]);

  const onClear = async () => {
    setClearing(true);
    try {
      await clear();
      toast.success('Cached songs cleared');
    } catch (e) {
      toast.error(`Couldn't clear: ${(e as Error).message}`);
    } finally {
      setClearing(false);
    }
  };

  return { enabled, setEnabled, supported, needsAppUpdate, stats, clearing, onClear };
}

/** Shared by the phone and desktop Downloads settings. */
export function CacheSize() {
  const gb = useSettingsStore(s => s.autoCacheGb);
  const setGb = useSettingsStore(s => s.setAutoCacheGb);
  const { disk, bytes } = useAutoCacheStore(s => s.stats);
  const kind = useAutoCacheStore(s => s.adapter.kind);
  // A browser tab cannot see the disk, only what the browser lets Ember keep.
  const est = useStorageEstimate(kind === 'opfs' && !disk);
  const room = disk ? disk.free + bytes : est ? Math.max(0, est.quota - est.usage) + bytes : null;
  const max = room === null
    ? MAX_CACHE_GB
    : Math.max(1, gb, Math.min(MAX_CACHE_GB, Math.floor(room / 1024 ** 3)));
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? String(gb);
  const clamp = (n: number) => Math.min(max, Math.max(1, Math.round(n)));
  const sliderGb = (v: number | readonly number[]) => typeof v === 'number' ? v : v[0];
  const toGb = (v: string) => (v.trim() === '' ? NaN : Number(v));
  const commit = (n: number) => {
    if (Number.isFinite(n) && clamp(n) !== gb) setGb(clamp(n));
    setDraft(null);
  };

  // Android app builds before 0.7.58 take only 1, 2 or 5 GB and report no
  // disk space; the newer ones report it. Keep the old choice for those.
  if (kind === 'android-native' && !disk) {
    return (
      <label className="flex items-center justify-between px-block py-row font-semibold">
        Cache size
        <select className="rounded-lg bg-card p-inset" value={gb} onChange={e => setGb(Number(e.target.value))}>
          {[1, 2, 5].map(size => <option key={size} value={size}>{size} GB</option>)}
        </select>
      </label>
    );
  }

  return (
    <div className="flex items-center gap-row px-block py-row font-semibold">
      <span className="shrink-0">Cache size</span>
      <Slider
        className="min-w-0 flex-1 rounded-full focus-within:ring-2 focus-within:ring-ring"
        thumbLabel="Cache size"
        min={1}
        max={max}
        step={1}
        disabled={max === 1}
        value={[value ? clamp(Number(value)) : gb]}
        onValueChange={v => setDraft(String(sliderGb(v)))}
        onValueCommitted={(v, details) => {
          // Base UI commits on each repeated keydown. Wait for keyup instead.
          if (details.event.type !== 'keydown') commit(sliderGb(v));
        }}
        onKeyUp={() => { if (draft !== null) commit(Number(draft)); }}
        onPointerCancel={() => setDraft(null)}
      />
      <label className="flex items-center gap-inset">
        {/* A text box, not type=number: browsers draw their own up and
            down arrows on number boxes, and the slider already steps. */}
        <input
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={3}
          aria-label="Cache size in GB"
          className="w-12 rounded-lg bg-secondary py-inset text-center tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={value}
          onChange={e => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
          onFocus={e => e.currentTarget.select()}
          onBlur={e => commit(toGb(e.currentTarget.value))}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit(toGb(e.currentTarget.value));
            }
          }}
        />
        GB
      </label>
    </div>
  );
}

export function CacheUsage() {
  const stats = useAutoCacheStore(s => s.stats);
  const gb = useSettingsStore(s => s.autoCacheGb);
  return <>Using {formatBytes(stats.bytes)} of {gb} GB, {formatCount(stats.count, 'song')}</>;
}

export function AutoCacheSettings() {
  const { enabled, setEnabled, supported, needsAppUpdate, stats, clearing, onClear } = useAutoCacheControls();
  return (
    <div className="flex flex-col gap-row" data-testid="auto-cache-settings">
      <SwitchRow
        name="Cache upcoming songs"
        description={AUTO_CACHE_DESCRIPTION}
        on={enabled}
        disabled={!supported}
        onToggle={() => setEnabled(!enabled)}
      />
      {supported && <CacheSize />}
      {supported ? (
        <div className="flex items-center justify-between gap-block rounded-2xl bg-card px-block py-row shadow-soft">
          <span className="text-sm text-muted-foreground tabular-nums" data-testid="auto-cache-stats">
            <CacheUsage />
          </span>
          <Button variant="outline" size="sm" onClick={onClear} disabled={clearing || stats.count === 0}>
            Clear cached songs
          </Button>
        </div>
      ) : (
        <p className="text-meta" data-testid="auto-cache-unavailable">
          {needsAppUpdate ? AUTO_CACHE_UPDATE_APP_TEXT : AUTO_CACHE_UNAVAILABLE_TEXT}
        </p>
      )}
    </div>
  );
}
