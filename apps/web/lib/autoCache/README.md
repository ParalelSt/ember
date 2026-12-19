# Auto cache prefetch policy

`policy.ts` decides WHAT should be on disk (the current track and the next 5
playable on unmetered Wi-Fi, 2 on mobile or unknown connections) and WHEN one more prefetch download may start. It is pure: no store,
no DOM, no clock of its own. Web and desktop drive it through `useAutoCache`;
Android mirrors it in Kotlin inside `EmberPlaybackService`.

`policy.cases.json` is the contract. A port is correct when it passes every
case in it. Change the TS, this README and the table together.

## Numbers (`POLICY`)

| Name | Value | Meaning |
|---|---|---|
| `N` | 2 | upcoming songs on metered or unknown connections |
| `UNMETERED_N` | 5 | upcoming songs on unmetered connections |
| `MIN_PLAYED_SEC` | 15 | seconds of the current track played before any prefetch |
| `BUFFER_FALLBACK_SEC` | 45 | seconds played that stand in for "fully buffered" when the platform cannot tell |
| `MAX_ATTEMPTS` | 3 | answers per id per session before it is dropped |
| `BACKOFF_SEC` | 15, 30, 60, 120 | wait after answer k (1-based) is `BACKOFF_SEC[min(k, 4) - 1]` |
| `RETRY_AFTER_CAP_SEC` | 120 | a server Retry-After is clamped to this |
| `BUSY_DEFAULT_SEC` | 30 | wait after a 503 with no usable Retry-After |
| `EXPECTED_BYTES_DEFAULT` | 6291456 (6 MiB) | download size assumed when none is known |
| `PLAY_BONUS_MS` | 604800000 (7 days) | how much later each play makes a cached song look in the eviction score |
| `PLAY_BONUS_MAX` | 8 | plays counted towards that bonus |

## Input

All times are milliseconds except `playedSec`. Maps and sets are keyed by the
Ember track id (`youtube:<videoId>`, `upload:<...>`).

| Field | Type | Notes |
|---|---|---|
| `queue` | `{ id, streamUrl?, unavailableAt? }[]` | play order (shuffle is already applied) |
| `index` | int | current track; out of range means nothing is playing |
| `loopMode` | `off` / `all` / `one` | |
| `context` | `{ type } \| null` | only `type` is read (`playlist` changes the wrap point) |
| `baseCount` | int | curated list size before radio extended the queue |
| `playedSec` | number | seconds of the current track played |
| `bufferedToEnd` | bool or null | null = platform cannot tell |
| `playing` | bool | required to start a new download |
| `online`, `saveData`, `batterySaver` | bool | |
| `metered` | bool or null | false selects five, true or unknown selects two |
| `enabled` | bool | device setting `autoCacheEnabled`, on by default |
| `allowMetered` | bool | always true in the app: the auto cache works on mobile data, with no setting for it (since 2026-10; an older stored `autoCacheOnMetered` is dropped by `migrateSettings` in `stores/useSettingsStore.ts`, and by `AutoCachePrefs.kt` on Android). Kept in the policy so the shared table still covers the gate |
| `requestCurrent` | bool | web true; Android and desktop false (their players write the current track through) |
| `cached` | set of ids | ids fully in the auto cache |
| `inFlight` | id or null | the one prefetch download running |
| `bytes`, `cap` | number | total auto cache bytes, and its cap |
| `sizes` | map id -> bytes (optional) | on-disk size per cached id; missing = 0 |
| `expectedBytes` | map id -> bytes (optional) | expected download size; missing = `EXPECTED_BYTES_DEFAULT` |
| `plays` | map id -> count (optional) | times each cached id was played since it was cached; missing = 0 |
| `backoffUntil` | map id -> ms | earliest time an id may be tried again |
| `attempts` | map id -> count | answers used per id this session |
| `nowMs` | number | the clock (tests use a fake one) |

## Functions

**`desiredIds(input) -> id[]`**, priority order.
1. `index` out of range: `[]`.
2. The current track first, if it is streamable (has an id, a non-empty
   `streamUrl`, and an empty or missing `unavailableAt`).
3. Walk like the player's Next: `move = nextIndex(state at i)`; stop on null;
   `r = nextPlayable(queue, move.index, +1, wrap = loopMode == all)`; stop when
   `r.index < 0` or `r.index` was already landed on (the start index counts as
   landed). A landing that is not streamable, or whose id is already listed, is
   passed over without using a slot. Stop after the selected number of upcoming songs.
4. `nextIndex`: under loop-all, wrap to 0 when `index >= wrapPoint - 1`
   (`wrapPoint` = `min(baseCount, len)` for a `playlist` context with
   `baseCount > 0`, else `len`); otherwise `index + 1` while inside the queue;
   otherwise wrap to 0 under loop-all, else null. Loop-one behaves as off.

**`nextAction(input) -> action`**. First match wins:
1. `!enabled` -> idle `disabled`
2. `!online` -> idle `offline`
3. `batterySaver` -> idle `battery`
4. `saveData` -> idle `metered` (even with `allowMetered`)
5. `metered == true && !allowMetered` -> idle `metered`
6. `inFlight != null`: in `desiredIds` -> idle `busy`; otherwise `{ abort, id }`
7. `!playing`, `!(playedSec >= 15)`, or `bufferedToEnd == false`, or
   (`bufferedToEnd == null && !(playedSec >= 45)`) -> idle `not-settled`
8. `room = cap - bytes + reclaimable`, where reclaimable is the sum of `sizes`
   over cached ids outside the protected set (see eviction). For each id of
   `desiredIds` in order: skip the current track's id when `!requestCurrent`;
   skip if cached; skip if `attempts >= 3`; skip if `backoffUntil > nowMs`
   (remember the smallest such time); skip if expected size `> room`;
   otherwise `{ start, id }`.
9. Something skipped for backoff -> idle `backoff` with `wakeAtMs` = the smallest
   `backoffUntil` seen. Only this reason carries `wakeAtMs`.
10. Something skipped for size -> idle `cap`.
11. idle `nothing`.

Gates 1 to 5 never abort an in-flight download; the driver decides whether
to cancel (for example when the listener turns the setting off).

**`onResult(input, id, result) -> { backoffUntil, attempts, drop }`**. Returns
new maps; other ids are untouched.
- `done`: remove `id` from both maps; `drop = false`.
- `gone` (410): remove the backoff, set `attempts = 3`; `drop = true`.
- `retry-after` (429 or 503) and `failed`: `k = attempts + 1` is stored.
  Wait: Retry-After seconds if present, finite and `>= 0`, clamped to 120;
  else 30 for a 503; else `BACKOFF_SEC[min(k, 4) - 1]`. Store
  `backoffUntil = nowMs + wait * 1000`. `drop = k >= 3`.
- Feeding the maps back in keeps a dropped id out, since its attempts are 3.

**`evictionScore(lastUsed, plays) -> number`**. `lastUsed + min(plays,
PLAY_BONUS_MAX) * PLAY_BONUS_MS`; a missing `lastUsed` is the lowest score
whatever the plays. A song played often stays even when not played lately;
with no plays this is least recently used.

**`evictionOrder(input, lastUsed) -> id[]`**. Cached ids minus the protected
set (the current track's id, even when it cannot be streamed, plus
`desiredIds`), sorted by `evictionScore(lastUsed[id], plays[id])` ascending;
ties sort by id (plain string order). Only the auto cache is ever evicted:
downloads the listener chose live elsewhere (`playlists/` and `tracks/` in
browser storage, `OfflineStore` on Android) and no adapter touches them.

**`evictToFit(input, lastUsed, incomingBytes) -> { evict, fits }`**. If
`bytes + incomingBytes <= cap`: `{ [], true }`. Else take ids from
`evictionOrder` one by one, subtracting `sizes[id]` (missing = 0), until it
fits: `{ taken, true }`. If it never fits: `{ [], false }` (delete nothing, skip
the write).

## The case table

`policy.cases.json` is one object:

- `defaults.input`: a complete input. Each case's `input` is shallow-merged over
  it (a key replaces the default whole).
- `cached` is a JSON array; `sizes`, `expectedBytes`, `backoffUntil`, `attempts`,
  `plays` and `lastUsed` are JSON objects keyed by id.
- `policy[]`: `{ name, input, expectedDesired, expectedAction }`.
- `onResult[]`: `{ name, input, steps[] }`; each step is
  `{ id, result, nowMs?, expected }` and feeds its `backoffUntil` and
  `attempts` into the next step.
- `evictionOrder[]`: `{ name, input, lastUsed, expected }`.
- `evictToFit[]`: `{ name, input, lastUsed, incomingBytes, expected }`.

Result shapes are JSON as written above: `{ "kind": "start", "id": ... }`,
`{ "kind": "idle", "reason": ..., "wakeAtMs"?: ... }`, and for results
`{ "kind": "retry-after", "status": 503, "seconds": null }`, `{ "kind": "gone" }`,
`{ "kind": "failed" }`, `{ "kind": "done", "bytes": ... }`.

Android and desktop ports read this file from here (copy it into their test
resources with a build step, or commit a copy plus a test asserting it is
byte-identical); the vitest suite `policy.test.ts` runs every case.

## Driving it: `CacheAdapter` and `useAutoCache`

`hooks/player/useAutoCache.ts` (mounted once by `PlayerProvider`) runs the
policy on every platform through one interface, `CacheAdapter` in
`adapter.ts`. `driver.ts` holds the loop (framework-free); the hook wires it
to the stores and decides when to tick: on a track change, play/pause, queue
and loop changes, a settings change, a connection change, and every 5 s while
a song plays (the 15 s and "fully buffered" gates are crossed by the clock).

```ts
export type CacheAdapterKind = 'opfs' | 'tauri' | 'android-native' | 'none';
export interface CacheEntry { bytes: number; lastUsedAt: number; plays?: number }
export interface CacheStats { bytes: number; count: number; cap: number }

export interface CacheAdapter {
  readonly kind: CacheAdapterKind;
  readonly writesThrough: boolean;
  ready(): Promise<boolean>;
  has(id: string): boolean;
  localSrcFor(id: string): string | null;
  prefetch(track: Track, signal: AbortSignal): Promise<FetchResult>;
  touch(id: string): void;
  evict(ids: string[]): Promise<void>;
  entries(): ReadonlyMap<string, CacheEntry>;
  stats(): CacheStats;
  setCap?(bytes: number): Promise<void>;
  clear(): Promise<void>;
  subscribe?(listener: () => void): () => void;
}
```

What each member must do:

| Member | Contract |
|---|---|
| `kind` | which store this is; `'none'` makes Settings say caching is not available |
| `writesThrough` | true when the player itself keeps the current track (Android SimpleCache, the desktop stream temp file); the driver then passes `requestCurrent = false` |
| `ready()` | load the index; resolve false (never reject) when the device or shell cannot cache, for example an old app without the cache commands |
| `has(id)` | sync, from memory: fully on disk |
| `localSrcFor(id)` | sync: a URL the CURRENT engine can load, else null. OPFS returns a blob: URL; desktop and Android return null |
| `prefetch(track, signal)` | download `apiUrl(track.streamUrl)` with `?prefetch=1` (`withPrefetchParam`), write it under the id, and resolve the `FetchResult` for `onResult` (`resultForStatus` maps 429/503 with Retry-After, 410 and other errors). Never reject. On abort, clean up and resolve anything: an aborted result is ignored |
| `touch(id)` | a play: lastUsedAt = now and plays + 1; no-op for an unknown id |
| `evict(ids)` | delete these (unknown ids ignored). The driver only asks for what `evictToFit` returned, so never the current track or the window |
| `entries()` | sync snapshot id -> `{ bytes, lastUsedAt, plays }`; feeds `cached`, `sizes`, `plays` and the eviction order |
| `stats()` | totals and the cap (1 to 100 GB per device, default 2 GB; web also respects half the storage quota) |
| `clear()` | delete everything auto-cached; never pinned downloads |
| `subscribe` | optional: for adapters whose contents change outside the driver (the native Android cache); the hook refreshes the UI on each call |

The device setting `autoCacheGb` defaults to 2. A change calls `setCap` on
web and desktop, or sends `capGb` with `setAutoCache` on Android. Each store
trims the lowest scored entries when its limit falls, with the same
`evictionScore`: OPFS keeps `plays` in its index, the desktop shell in its own
(`cache.rs`, counted by `cache_touch`), and Android in the SimpleCache's
content metadata (`MediaCache.countPlay` on each song start), where the
evictor drops whole songs and skips the current song and the window
(`AutoCacher` hands them over each tick). Android's `cacheStats` returns the
full ID index (`cachedIds`) alongside totals. Offline Home requests
`cachedTracks({ limit: 50 })` separately for playable recent songs and
other cached songs ordered by last access.
The smaller player state events describe the current queue only. Home
filters plays by current pins and whole cache entries before taking 50.

A song is kept once per device. The driver's `isLocal` (a downloaded copy
exists: `webFiles` or the Android app's `trackFiles`) counts as cached, so a
downloaded song is never prefetched, the one playing included; and
`dropDownloaded()` evicts the auto cache copy of every downloaded song except
the one playing and the one downloading (run at start, when the downloads
change, and on each track start). A browser-storage download copies a song
the auto cache holds instead of fetching it, and stores one file per song
under `tracks/` however many playlists list it (`lib/offline.ts`). Android
does the same natively: `MediaCache.dropDownloaded` on each song change, and
the download service copies a whole cached song (`MediaCache.copyWhole`)
instead of fetching it. A downloaded song plays from its file, which never
goes through the cache (`OfflineAudio`).

Data saver (`lib/dataSaver.ts`, Settings > Downloads, off by default) makes
the OPFS prefetch and browser downloads ask for `?quality=low`, YouTube's
~70 kbps Opus, about half the size; the entry records `low`, and a download
reuses a cached copy only of the quality it wants. Android does it natively
(`DataSaver.kt`) for streams too, since its cache keeps what plays, and never
lets one SimpleCache entry hold bytes of both copies. Not offered in the
iPhone app, Safari or the desktop app (no Opus there).

The driver downloads at most one id at a time, evicts with `evictToFit`
before each write (the expected size is `durationSec` x 20 kB/s, else the
policy default), trims again by the real size after a download, cancels the
download in flight when the policy says `abort` or a device gate (disabled,
offline, battery, metered) closes, and sets one timer for a `backoff` wake.

### Plugging a platform in

`select.ts` maps the engine PlayerProvider picked to an adapter:

| Engine | Adapter | Notes |
|---|---|---|
| `web`, `capacitor` | `opfsAdapter.ts` | blob: URLs the audio element plays; `noneAdapter` without OPFS |
| `tauri-native` | `tauriAdapter.ts` | the shell's `cache_*` commands; `localSrcFor` is null, the engine opens the file by `LoadOptions.cacheKey` |
| `android` | `androidAdapter.ts` | a mirror of the native player's own cache: never downloads (`prefetch` resolves failed) or evicts; `useAutoCache` runs no driver, only hands the setting down (`setNativeAutoCache`) and mirrors `offline` / `offlineStalled` into `useAutoCacheStore` |
| anything else | `noneAdapter` | |

An app engine (`tauri-native`, `android`) whose adapter resolves `ready()`
false is an app build from before the auto cache: `useAutoCacheStore.needsAppUpdate`
is set and Settings says to update the app. When a broken desktop engine
falls back to web audio, the provider switches the adapter to OPFS too.
A new platform adds one `case` there.

How the player uses the adapter (`PlayerProvider.loadAndPlay`, web and
desktop engines; the Android engine owns its own queue and never asks):

1. a pinned download (`lib/offline*`) wins;
2. else `adapter.localSrcFor(id)`, when non-null, is the URL handed to
   `AudioBackend.load`;
3. `LoadOptions.cacheKey` is set to the track id whenever `adapter.has(id)`
   and no pinned copy was used. The URL is then the stream URL (step 2 gave
   null), so an engine with its own cache (desktop) opens the cached file by
   the key and keeps the URL as its fallback. Web audio ignores `cacheKey`.

`AudioBackend.getBufferedToEnd?()` feeds `bufferedToEnd`: true once the
current track is fully downloaded, false while it still is, null when the
engine cannot tell (absent reads as null). Web audio reads `audio.buffered`.

### Offline behaviour (web and desktop engines)

`useAutoCacheStore.online` (event driven, optimistic at load) is the one
connection signal. Offline, Next and auto-advance use
`queueNav.nextPlayableOffline`: only tracks that are auto-cached or pinned can
be landed on; the rest are skipped without being flagged. Nothing left means a
stall: one toast per offline spell, `offlineStalled = true` (the badge says
"Offline, nothing cached ahead"), no retry loop. A Next pressed mid-song with
nothing ahead only toasts; the song carries on. A song that fails while
offline (its stream gave out, or its cached file vanished; a broken cached
copy is evicted) moves on the same way, and stalls on itself when nothing is
ahead. When the connection returns, the stall clears and the song it stopped
at is loaded paused; the listener presses play. The availability probe asks
the server nothing while offline.

The browser can call itself online while nothing gets through (a weak
mobile signal). When the availability probe gets no HTTP answer at all,
`lib/playback/serverReach` puts `online` to false and the failed song goes
the offline way above; any later answer from the server (an api call, or
its own HEAD for a small icon every 10 s) puts it back.

### Offline behaviour (Android app)

The native player decides by itself (`OfflinePlayback.kt`); the page only
mirrors `offline` and `offlineStalled`. Offline is no validated network, or
one that carries nothing: a song stuck loading for 8 s, or a load failing on
the connection, makes the player ask the server (`ConnectionHealth.kt`), and
no answer counts as offline. The playing song loads whole
(`SongLoadControl.kt`), so it finishes from memory; after it, songs on the
phone play and the rest are passed over. With nothing on the phone ahead the
player waits on the song with play left on (`offlineStalled`), and goes on
by itself when the server answers again.

### Tests

`adapter.test.ts`, `opfsAdapter.test.ts` (fake OPFS in
`test-utils/fakeOpfs.ts`), `hooks/player/useAutoCache.test.tsx` (fake adapter,
fake timers), `components/player/PlayerProvider.autoCache.test.tsx`, and the
browser test `tests/auto-cache-ui.test.mjs`.
