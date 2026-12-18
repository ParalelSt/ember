export interface StorageBarInput {
  downloadsBytes: number;
  cacheBytes: number;
  appBytes?: number;
  disk?: { total: number; free: number } | null;
  quotaBytes?: number | null;
  usageBytes?: number | null;
}

/** Give tiny parts 1% each, taking the extra width from the largest part. */
function widths(parts: number[]) {
  const sum = parts.reduce((a, b) => a + b, 0);
  if (!sum) return parts;
  const pct = parts.map(n => n > 0 ? Math.max(1, n / sum * 100) : 0);
  const largest = parts.indexOf(Math.max(...parts));
  pct[largest] += 100 - pct.reduce((a, b) => a + b, 0);
  return pct;
}

export function storageBarModel(input: StorageBarInput) {
  const downloads = Math.max(0, input.downloadsBytes || 0);
  const cache = Math.max(0, input.cacheBytes || 0);
  const mediaBytes = downloads + cache;
  const totalBytes = Math.max(mediaBytes, input.appBytes ?? 0);
  const appDataBytes = totalBytes - mediaBytes;
  const capacity = input.disk?.total ?? input.quotaBytes ?? 0;
  const used = Math.max(totalBytes, input.usageBytes ?? 0);
  const freeBytes = capacity > 0 ? input.disk?.free ?? Math.max(0, capacity - used) : null;
  const otherBytes = freeBytes === null ? 0 : Math.max(0, capacity - freeBytes - totalBytes);
  const [downloadsPct, cachePct, appDataPct, otherPct, freePct] = widths([downloads, cache, appDataBytes, otherBytes, freeBytes ?? 0]);
  return { totalBytes, appDataBytes, capacity, freeBytes, otherBytes, downloadsPct, cachePct, appDataPct, otherPct, freePct };
}

export type StorageBarModel = ReturnType<typeof storageBarModel>;
