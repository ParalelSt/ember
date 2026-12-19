'use client';

import { useEffect, useRef, type RefObject } from 'react';
import { backfillCachedTracks } from '@/lib/autoCache/native';
import { useRecentSongs } from '@/stores/useRecentSongs';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useRemoteStore } from '@/stores/useRemoteStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { dataSaverActive } from '@/lib/dataSaver';
import { logger } from '@/lib/logger/client';
import type { CacheAdapter } from '@/lib/autoCache/adapter';
import { watchConditions, type Conditions } from '@/lib/autoCache/conditions';
import { createAutoCacheDriver, type AutoCacheDriver, type TestOverrides } from '@/lib/autoCache/driver';
import { createCacheAdapter, type BackendKind } from '@/lib/autoCache/select';
import { isAndroidCacheAdapter, type AndroidCacheAdapter } from '@/lib/autoCache/androidAdapter';
import type { AudioBackend } from '@/lib/playback/types';
import { waitingForServer } from '@/lib/playback/serverReach';

/** How often the policy looks again while a song plays: the 15 s and
 *  "fully buffered" gates are crossed by the clock, not by an event. */
export const TICK_MS = 5_000;

const TEST_KEY = 'ember.autoCache.test';

/** `localStorage['ember.autoCache.test']` = `{ minPlayedSec, bufferFallbackSec }`
 *  lowers the policy's play-time gates so a browser test can see a prefetch
 *  within seconds. Harmless in production: nobody sets it. */
export function readTestOverrides(): TestOverrides | null {
  try {
    const raw = window.localStorage.getItem(TEST_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as Partial<TestOverrides>;
    if (typeof o.minPlayedSec !== 'number' || typeof o.bufferFallbackSec !== 'number') return null;
    return { minPlayedSec: o.minPlayedSec, bufferFallbackSec: o.bufferFallbackSec };
  } catch {
    return null;
  }
}

interface Options {
  backendRef: RefObject<AudioBackend | null>;
  /** The engine in use, null until PlayerProvider has built one. */
  backendKind: BackendKind | null;
  /** Tests inject an adapter; production picks one per engine. */
  createAdapter?: (kind: BackendKind) => CacheAdapter;
  /** The host answered a prefetch 410: the song is gone. Read at call time,
   *  so a new function never rebuilds the cache. */
  onGone?: (id: string) => void;
}

/** A downloaded copy of the song is on this device that this engine plays
 *  (browser storage or the Android app's files): the auto cache never keeps a
 *  second one. The desktop engine cannot read a browser-storage copy while
 *  online (it streams instead), so there the cache copy is kept: it is what
 *  lets a downloaded song play from the device. */
export function downloadedHere(id: string, kind?: BackendKind | null): boolean {
  const { webFiles, trackFiles } = useOfflineStore.getState();
  if (id in trackFiles) return true;
  return kind !== 'tauri-native' && id in webFiles;
}

/** Engines that come with an app shell: when their adapter is not ready, the
 *  shell predates the auto cache and updating the app turns it on. */
const APP_ENGINES: readonly BackendKind[] = ['android', 'tauri-native'];

/** Android: the native player caches and decides by itself, so there is no
 *  JS driver. The page hands the device setting down whenever it changes,
 *  and mirrors native's offline state into the store the badge reads.
 *  Returns the unsubscribes. */
function followNative(adapter: AndroidCacheAdapter): Array<() => void> {
  const push = () => {
    const s = useSettingsStore.getState();
    void adapter.pushSettings({ enabled: s.autoCacheEnabled, capGb: s.autoCacheGb, dataSaver: dataSaverActive(s.dataSaver) }).then(() => adapter.reload());
  };
  let lastOffline: boolean | null = null;
  const sync = () => {
    const store = useAutoCacheStore.getState();
    store.refresh();
    const n = adapter.nativeState();
    // Native knows about a validated network even with the WebView asleep.
    // Only its changes are applied, so the page's own online/offline events
    // still count in between.
    if (n.offline !== lastOffline) {
      lastOffline = n.offline;
      if (store.online === n.offline) store.setOnline(!n.offline);
    }
    if (n.offlineStalled !== useAutoCacheStore.getState().offlineStalled) {
      const p = usePlayerStore.getState();
      useAutoCacheStore.getState().setStalled(n.offlineStalled, p.queue[p.index]?.id ?? null);
    }
  };
  push();
  sync();
  return [
    useSettingsStore.subscribe((s, prev) => {
      if (s.autoCacheEnabled !== prev.autoCacheEnabled || s.autoCacheGb !== prev.autoCacheGb || s.dataSaver !== prev.dataSaver) push();
    }),
    adapter.subscribe!(sync),
    usePlayerStore.subscribe((s, prev) => {
      if (s.isPlaying && (!prev.isPlaying || s.queue[s.index]?.id !== prev.queue[prev.index]?.id)) void adapter.reload();
    }),
  ];
}

/** The auto cache: keeps the current song and the upcoming songs on this device
 *  (lib/autoCache: policy.ts decides, the adapter stores, driver.ts runs
 *  it). Also owns the connection state the player's offline behaviour reads
 *  (`useAutoCacheStore.online`). Mounted once, by PlayerProvider. */
export function useAutoCache({ backendRef, backendKind, createAdapter = createCacheAdapter, onGone }: Options): void {
  const onGoneRef = useRef(onGone);
  useEffect(() => { onGoneRef.current = onGone; }, [onGone]);
  const conditionsRef = useRef<Conditions>({ online: true, metered: null, saveData: false, batterySaver: false });
  const driverRef = useRef<AutoCacheDriver | null>(null);

  // Connectivity: always watched, cache or no cache, because the offline
  // skip and the badge need it on every device.
  useEffect(() => watchConditions((c) => {
    conditionsRef.current = c;
    // A server found unreachable keeps the player offline until it answers
    // (lib/playback/serverReach), whatever the browser says meanwhile.
    const online = c.online && !waitingForServer();
    if (useAutoCacheStore.getState().online !== online) useAutoCacheStore.getState().setOnline(online);
    driverRef.current?.tick();
  }), []);

  useEffect(() => {
    if (!backendKind) return;
    const adapter = createAdapter(backendKind);
    let disposed = false;
    let unsubscribe: Array<() => void> = [];
    let timer: ReturnType<typeof setInterval> | null = null;

    void adapter.ready().then((ok) => {
      if (disposed) return;
      const store = useAutoCacheStore.getState();
      store.setAdapter(adapter, ok, !ok && APP_ENGINES.includes(backendKind));
      logger.breadcrumb('cache', 'auto cache ready', { kind: adapter.kind, supported: ok });
      if (!ok) return;

      if (isAndroidCacheAdapter(adapter)) {
        unsubscribe = followNative(adapter);
        // Keep migration off startup and active playback. Native claims it once per process.
        const available = () => !disposed && useAutoCacheStore.getState().online && !usePlayerStore.getState().isPlaying;
        timer = setInterval(() => {
          if (!available()) return;
          if (timer) clearInterval(timer);
          void import('@/lib/api').then(({ api }) => backfillCachedTracks(available, api)).catch(() => {});
        }, 15_000);
        return;
      }

      const resize = () => {
        void adapter.setCap?.(useSettingsStore.getState().autoCacheGb * 1024 ** 3)
          .then(() => useAutoCacheStore.getState().refresh())
          .catch(() => logger.breadcrumb('cache', 'cache size change failed'));
      };
      resize();
      const remember = () => {
        const s = usePlayerStore.getState();
        const song = s.queue[s.index];
        if (s.isPlaying && song && song.source !== 'station' && useRemoteStore.getState().mode !== 'controlling') {
          useRecentSongs.getState().heard(song);
        }
      };
      remember();
      const driver = createAutoCacheDriver({
        adapter,
        player: () => {
          const s = usePlayerStore.getState();
          return { queue: s.queue, index: s.index, loopMode: s.loopMode, context: s.context, baseCount: s.baseCount, playing: s.isPlaying };
        },
        playback: () => {
          const b = backendRef.current;
          return { playedSec: b?.getCurrentTime() ?? 0, bufferedToEnd: b?.getBufferedToEnd?.() ?? null };
        },
        conditions: () => conditionsRef.current,
        settings: () => {
          const s = useSettingsStore.getState();
          // Controlling another device: the songs play there, so nothing
          // here is worth downloading.
          return { enabled: s.autoCacheEnabled && useRemoteStore.getState().mode !== 'controlling' };
        },
        overrides: readTestOverrides(),
        onCacheChange: () => useAutoCacheStore.getState().refresh(),
        onInFlight: (id) => useAutoCacheStore.getState().setInFlight(id),
        onGone: (id) => onGoneRef.current?.(id),
        log: (event, data) => logger.breadcrumb('cache', `prefetch ${event}`, data),
        isLocal: (id) => downloadedHere(id, backendKind),
      });
      driverRef.current = driver;
      useAutoCacheStore.setState({ cancelInFlight: () => driver.cancel() });

      const syncTimer = (playing: boolean) => {
        if (playing && !timer) timer = setInterval(() => driver.tick(), TICK_MS);
        if (!playing && timer) { clearInterval(timer); timer = null; }
      };
      unsubscribe = [
        usePlayerStore.subscribe((s, prev) => {
          const cur = s.queue[s.index]?.id;
          if (s.isPlaying && (!prev.isPlaying || cur !== prev.queue[prev.index]?.id)) remember();
          if (cur && cur !== prev.queue[prev.index]?.id) driver.trackStarted(cur);
          else if (s.queue !== prev.queue || s.index !== prev.index || s.loopMode !== prev.loopMode || s.isPlaying !== prev.isPlaying) driver.tick();
          if (s.isPlaying !== prev.isPlaying) syncTimer(s.isPlaying);
        }),
        useSettingsStore.subscribe((s, prev) => {
          if (s.autoCacheGb !== prev.autoCacheGb) resize();
          if (s.autoCacheEnabled !== prev.autoCacheEnabled) driver.tick();
        }),
        // A song just downloaded drops its auto cache copy.
        useOfflineStore.subscribe((s, prev) => {
          if (s.webFiles !== prev.webFiles || s.trackFiles !== prev.trackFiles) void driver.dropDownloaded().catch(() => {});
        }),
      ];
      void driver.dropDownloaded().catch(() => {});
      if (adapter.subscribe) unsubscribe.push(adapter.subscribe(() => useAutoCacheStore.getState().refresh()));
      syncTimer(usePlayerStore.getState().isPlaying);
      const st = usePlayerStore.getState();
      const cur = st.queue[st.index]?.id;
      if (cur) driver.trackStarted(cur);
      else driver.tick();
    });

    return () => {
      disposed = true;
      for (const u of unsubscribe) u();
      if (isAndroidCacheAdapter(adapter)) adapter.dispose();
      if (timer) clearInterval(timer);
      driverRef.current?.dispose();
      driverRef.current = null;
      useAutoCacheStore.setState({ cancelInFlight: null });
    };
    // createAdapter is a test seam, fixed for the life of the provider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendKind]);
}
