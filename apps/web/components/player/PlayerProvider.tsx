'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { toast } from 'sonner';
import { flagQueueUnavailable, usePlayerStore } from '@/stores/usePlayerStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { useSessionStore } from '@/stores/useSessionStore';
import { localArtFor, localSrcFor } from '@/lib/offlineNative';
import { useAuth } from '@/components/providers/AuthProvider';
import { useExecuteRecordPlay, useQueryHistory, useQueryLikes } from '@/hooks/useLibrary';
import { useQueryLyrics } from '@/hooks/useLyrics';
import { api, apiUrl } from '@/lib/api';
import { MAX_FAILURES_IN_A_ROW, reasonPhrase, retryStreamUrl, type UnplayableNotice } from '@/lib/playback/unplayable';
import { createUnplayableNotifier, documentVisibility, type UnplayableNotifier } from '@/lib/playback/unplayableNotifier';
import {
  clearCouldntPlay,
  dismissUnplayable,
  forgetCouldntPlay,
  recordCouldntPlay,
  settleUnplayable,
  showUnplayable,
} from '@/stores/useUnplayableStore';
import { logger } from '@/lib/logger/client';
import { queueCrumb, skipCrumb } from '@/lib/logger/crumbs';
import { onAccountPlaybackCleared } from '@/lib/playback/accountPlayback';
import { detectShell } from '@/lib/playback/detectShell';
import { chooseDuration } from '@/lib/playback/chooseDuration';
import { isUnavailable, nextIndex, nextPlayable, nextPlayableOffline, playedWalk, prevIndex, previousFromHistory, rememberPlayed, repeatsCurrent } from '@/lib/playback/queueNav';
import type { QueuedTrack } from '@/lib/playback/addToQueue';
import type { LoopMode } from '@/stores/usePlayerStore';
import { useAvailabilityProbe } from '@/hooks/player/useAvailabilityProbe';
import { useAutoCache } from '@/hooks/player/useAutoCache';
import type { BackendKind } from '@/lib/autoCache/select';
import type { QueueOrigin } from '@/lib/autoCache/native';
import { useDiscordPresence } from '@/hooks/player/useDiscordPresence';
import { useAndroidDiscordSwitch } from '@/hooks/player/useAndroidDiscordSwitch';
import { androidOwnsDiscord } from '@/lib/androidDiscord';
import { usePositionPersistence } from '@/hooks/player/usePositionPersistence';
import { useRadioExtend } from '@/hooks/player/useRadioExtend';
import { radioFromCurrent } from '@/lib/playback/startRadio';
import { useKeyboardShortcuts } from '@/hooks/player/useKeyboardShortcuts';
import { useRemoteCommands } from '@/hooks/player/useRemoteCommands';
import { useRemoteLink, type RemoteIdentity, type RemoteLinkActions } from '@/hooks/player/useRemoteLink';
import { useRemoteDevices } from '@/hooks/player/useRemoteDevices';
import { createRemoteBackend, isRemoteBackend, type RemoteLink } from '@/lib/playback/remoteBackend';
import { hereHandover, remoteHandover } from '@/lib/remote/handover';
import { NO_STORAGE_DEVICE, type CommandBody } from '@/lib/remote/types';
import { browserFamily, deviceWord } from '@/lib/versions/label';
import { deviceId as localDeviceId, detectDevicePlatform } from '@/lib/versions/device';
import { remoteDevice, targetSnapshot, useRemoteStore } from '@/stores/useRemoteStore';
import { useTrackGain } from '@/hooks/player/useTrackGain';
import { cachedTrackGain, dbToLinear, GAIN_RAMP_MS } from '@/lib/playback/normalization';
import { eqForDevice, eqNeedsConsent } from '@/lib/playback/eqDevice';
import { appVolume, isPartyEligible } from '@/lib/playback/partyDevice';
import { usePartyEligible } from '@/hooks/usePartyEligible';
import { createWebBackend } from '@/lib/playback/webBackend';
import { createCapacitorBackend } from '@/lib/playback/capacitorBackend';
import { createNativeBackend, nativeBackendReady } from '@/lib/playback/nativeBridge';
import { createTauriBackend } from '@/lib/playback/tauriBackend';
import { createAndroidBackend, androidPluginPresent } from '@/lib/playback/androidBackend';
import type { AudioBackend, AudioBackendEvents, AudioErrorInfo } from '@/lib/playback/types';
import { createCastBackend, isCastBackend, type CastRemote } from '@/lib/playback/castBackend';
import { castHandover, gateEvents, isSameSong, localHandover } from '@/lib/playback/castSwitch';
import { setCastSessionListener } from '@/lib/cast/session';
import { initCast, setCastMediaElement } from '@/lib/cast/controller';
import { clearCastSignCache, resolveCastMedia } from '@/lib/cast/signer';
import { _resetOutputs, initOutputs, setRemoteMoves } from '@/lib/outputs/controller';
import type { PlaybackContext, Track } from '@/types/track';
import { musicLevel } from '@/lib/pranks/mix';
import { isLiveTrack } from '@/lib/radio/station';
import { PrankReceiver } from './PrankReceiver';
import { UnplayableAnnouncer } from './UnplayableMessage';
import { PlayheadFrozenContext } from './playheadFrozen';
import { takeAppUpdateResume, takeUpdateResume, type ResumeTarget } from '@/lib/update/apply';

interface PlayerControls {
  current: Track | null;
  isPlaying: boolean;
  duration: number;
  queue: Track[];
  index: number;
  context: PlaybackContext | null;
  playTrack: (track: Track, list?: Track[], context?: PlaybackContext | null) => void;
  /** Start radio from a song: it first, then similar songs from the same
   *  recommendations radio uses (not the list it was picked from). The song
   *  playing now keeps playing; only what follows it is replaced. */
  startRadio: (track: Track) => void;
  /** Jump to the song at `index` of the queue as it is (the queue sheet):
   *  the queue, its context, the shuffle and the loop point all stay. */
  playAt: (index: number) => void;
  /** Go back `steps` songs through this session's play history, as
   *  Previous pressed that many times (without its restart rule): the queue
   *  sheet's "Played" list. The queue stays as it is. On the native Android
   *  player its own history does it (PlayHistory.kt, COMMAND_BACK). */
  playBack: (steps: number) => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  seek: (sec: number) => void;
  setVolume: (v: number) => void;
  /** Playback speed, pitch kept (the tab page's practice speed). 1 as
   *  recorded. */
  rate: number;
  setRate: (rate: number) => void;
  /** The engine playing now can change speed (web audio; not the desktop's
   *  native engine or Android's Media3 yet). */
  canSetRate: boolean;
  /** Load the current song again (the bar's "Couldn't load ... right now,
   *  tap to retry"). */
  retry: () => void;
  /** Move the music to another device of this account (it plays there,
   *  from here, and this device controls it). True once it has it. */
  moveTo: (deviceId: string) => Promise<boolean>;
  /** Bring the music from the device this one controls back here. */
  moveHere: () => void;
}

/** The queue as it was when this device started controlling another, put
 *  back when it stops without a move. */
interface QueueBackup {
  queue: Track[];
  index: number;
  position: number;
  context: PlaybackContext | null;
  baseCount: number;
  loopMode: LoopMode;
  shuffle: boolean;
  orderBackup: Track[] | null;
}

/** Whether the engine in charge owns the queue and moves through it by
 *  itself: the native Android player, or another device this one controls.
 *  Then next, previous and a new list go to it, and nothing loads here. */
function ownsQueue(kind: { current: BackendKind }, controlling: { current: boolean }): boolean {
  return kind.current === 'android' || controlling.current;
}

/** This device as the other ones see it ("Windows", "Android phone"). */
function remoteIdentity(): RemoteIdentity | null {
  if (typeof window === 'undefined') return null;
  const deviceId = localDeviceId();
  // A browser without storage shares one id with every other such browser:
  // it names no one device, so it neither beats nor controls.
  if (deviceId === NO_STORAGE_DEVICE) return null;
  const platform = detectDevicePlatform();
  const shell = detectShell();
  return {
    deviceId,
    label: deviceWord(platform),
    browser: platform === 'browser' && typeof navigator !== 'undefined' ? browserFamily(navigator.userAgent) : null,
    platform,
    shell: shell === 'tauri' ? 'tauri' : shell === 'capacitor' && platform === 'android' ? 'android' : 'web',
  };
}

const PlayerContext = createContext<PlayerControls | null>(null);

/** How far short of a track's known length an `ended` event may land and still
 *  count as the song finishing. Anything earlier is the engine's source giving
 *  out, not a finished song. Generous, because backends report the last second
 *  of a track coarsely (the web element's timeupdate fires a few times a
 *  second, and a desktop decoder's duration is a second opinion at best). */
const ENDED_SLACK_SEC = 5;

/** A song must stay current this long before its lyrics are looked up
 *  unprompted (skipping through songs would trip the server limit). */
const LYRICS_PREFETCH_DELAY_MS = 4000;

/** Whether radio will look for more songs at the end of the queue (the same
 *  rules as useRadioExtend): not while loop-all wraps the queue, not while
 *  hosting a group session whose queue is exactly what the group added. */
function radioCanExtend(loopMode: string): boolean {
  return loopMode !== 'all' && !useSessionStore.getState().hostingSessionId;
}

/** The notices for tracks passed over on the way to a playable one (already
 *  known unavailable, greyed in the queue). */
function skippedNotices(skipped: Track[]): UnplayableNotice[] {
  return skipped.map((t) => ({
    trackId: t.id, title: t.title, kind: 'unavailable', reason: t.unavailableReason ?? null, outcome: 'skipped',
  }));
}

/** Messages about songs that could not be played, for every engine: said
 *  in the player bar itself (stores/useUnplayableStore), never as a toast;
 *  one summary for the ones that failed while the app was in the background
 *  (lib/playback/unplayableNotifier). */
function createNotifier(): UnplayableNotifier {
  return createUnplayableNotifier({
    show: (_message, _tone, { notices, away }) => showUnplayable(notices, { away }),
    ...documentVisibility(),
  });
}

/** Whether [b] holds exactly the songs of [a] (each as often), in any
 *  order: a reorder, not a new list. */
export function sameSongs(a: Track[], b: Track[]): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const count = new Map<string, number>();
  for (const t of a) count.set(t.id, (count.get(t.id) ?? 0) + 1);
  for (const t of b) {
    const n = count.get(t.id);
    if (!n) return false;
    count.set(t.id, n - 1);
  }
  return true;
}

/** The one toast of an offline stall (see goTo). */
export const OFFLINE_STALL_TOAST = "Offline: no more cached songs. Playback resumes when you're back online.";

/** Ids with a downloaded copy the current engine can play offline: browser
 *  storage (blob: URLs) and the Android plugin's files. */
function pinnedIds(): Set<string> {
  const { webFiles, trackFiles } = useOfflineStore.getState();
  return new Set([...Object.keys(webFiles), ...Object.keys(trackFiles)]);
}

/** Player provider, owns a swappable AudioBackend (web <audio> today, native
 *  bridge in the shells) and orchestrates playback, persistence-on-write merges,
 *  radio mode, Discord, and remote/media controls. The backend is ref-held and
 *  built on first client render; `backendReady` re-runs dependent effects once
 *  it exists. PlayerControls is identical to before, no consumer changes. */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const queue = usePlayerStore((s) => s.queue);
  const index = usePlayerStore((s) => s.index);
  // Not the playhead: it is reported 4 times a second while audio plays,
  // and every render here rebuilds the whole player. The views that show it
  // read usePlayerPosition; Discord presence reads it in a child of its own.
  const duration = usePlayerStore((s) => s.duration);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const context = usePlayerStore((s) => s.context);
  const setIndex = usePlayerStore((s) => s.setIndex);
  const setPosition = usePlayerStore((s) => s.setPosition);
  const setDuration = usePlayerStore((s) => s.setDuration);
  const setIsPlaying = usePlayerStore((s) => s.setIsPlaying);
  const setStoreVolume = usePlayerStore((s) => s.setVolume);

  const { user } = useAuth();
  const { data: history = [] } = useQueryHistory();
  const { data: liked = [] } = useQueryLikes();
  const recordPlay = useExecuteRecordPlay();

  const backendRef = useRef<AudioBackend | null>(null);
  /** Which engine is live, and whether we've already swapped away from a
   *  broken native one (only ever done once, a fallback loop would be worse
   *  than the original fault). */
  const backendKindRef = useRef<BackendKind>('web');
  /** The engine in use, as state, so the auto cache can pick the adapter
   *  that goes with it: set at startup, and again when a broken desktop
   *  engine falls back to web audio (which cannot open the Rust cache). */
  const [initialKind, setInitialKind] = useState<BackendKind | null>(null);
  const fellBackRef = useRef(false);
  /** Track id currently handed to the backend, guards redundant re-loads. */
  const loadedTrackRef = useRef<string | null>(null);
  /** Track id whose CURRENTLY loaded src is a downloaded local file, else null.
   *  onError needs it to know whether retrying over the network is worth
   *  anything. */
  const localSrcTrackRef = useRef<string | null>(null);
  /** Track id we have already swapped from its local file to the stream, so a
   *  stream that also fails cannot bounce back and forth. */
  const streamFallbackRef = useRef<string | null>(null);
  /** Track id whose loaded src is an auto-cached copy (a blob: URL from the
   *  cache adapter). A copy that will not play is dropped from the cache. */
  const cacheSrcTrackRef = useRef<string | null>(null);
  /** Where the loaded song plays from (the load breadcrumb's `source`), for
   *  the log line of a song the engine ended early. */
  const loadedSourceRef = useRef<{ trackId: string; source: 'local' | 'cache' | 'stream' } | null>(null);
  /** The offline stall toast is shown once per offline spell, not per skip. */
  const offlineToastShownRef = useRef(false);
  const eventsRef = useRef<AudioBackendEvents | null>(null);
  /** The provider's own event handlers, ungated: a cast engine gets them
   *  through its own gate (see startCasting). */
  const rawEventsRef = useRef<AudioBackendEvents | null>(null);
  /** Casting (Google Cast, from a browser): the local engine waits in
   *  localBackendRef, stopped, while a cast engine plays on the TV. The
   *  queue, next, loop and radio stay here, as always. */
  const castingRef = useRef(false);
  const localBackendRef = useRef<AudioBackend | null>(null);
  const [casting, setCasting] = useState(false);
  /** Controlling another device of this account (lib/remote): the local
   *  engine waits in localBackendRef, stopped, while a remote backend
   *  turns every control into a command for the device that plays. */
  const controllingRef = useRef(false);
  const [controlling, setControlling] = useState(false);
  const backupRef = useRef<QueueBackup | null>(null);
  /** moveHere, for startCasting (defined further down). */
  const moveHereRef = useRef<() => void>(() => {});
  /** The engine has reported a play state at least once (the native Android
   *  player answers its first getState some time after the page starts). */
  const engineHeardRef = useRef(false);
  /** When the store's queue/index last changed BECAUSE the native player said
   *  so. The queue-push effect and the load-on-id-change effect both skip
   *  changes inside this window, or a car tap would bounce straight back. A
   *  timestamp rather than a flag: not every native change fires both effects,
   *  and a flag nobody consumed would swallow the next real change. */
  const nativeChangeAt = useRef(0);
  const fromNative = () => Date.now() - nativeChangeAt.current < 300;
  /** The queue last handed to the native Android player, so the queue-push
   *  effect does not send the same list a second time. */
  const sentQueueRef = useRef<Track[] | null>(null);
  const loadAndPlayRef = useRef<((t: Track | null, autoplay: boolean) => void) | null>(null);
  const fallbackToWebAudioRef = useRef<((reason: string) => void) | null>(null);
  const [backendReady, setBackendReady] = useState(false);
  /** The page's own engine, even while a cast engine stands in for it: the
   *  one whose output the Devices picker moves. */
  const localEngine = useCallback(() => localBackendRef.current ?? backendRef.current, []);

  const userInteracted = useRef(false);
  const playAtRef = useRef<((i: number) => void) | null>(null);
  // Back from an update tapped while a song played (lib/update/apply.ts):
  // that song starts again by itself, from where it was. Declared
  // before the engine starts, so the store is in place before anything
  // loads; the engine's first load then plays it (userInteracted).
  // The Android app keeps its own copy of the note through the install (the
  // install ends the app before the WebView writes its storage to disk): it
  // arrives a moment later, and that song starts once the engine is up.
  const [appResume, setAppResume] = useState<ResumeTarget | null>(null);
  /** Where the song resumed after an update starts (once, for that song). */
  const resumeStartRef = useRef<{ trackId: string; sec: number } | null>(null);
  useEffect(() => {
    const st = usePlayerStore.getState();
    const resume = takeUpdateResume(st.queue);
    if (resume) {
      usePlayerStore.setState({ index: resume.index, position: resume.positionSec ?? 0 });
      resumeStartRef.current = resume.positionSec ? { trackId: resume.trackId, sec: resume.positionSec } : null;
      userInteracted.current = true;
      logger.breadcrumb('playback', 'resumed after an update', { trackId: resume.trackId });
      return;
    }
    let live = true;
    void takeAppUpdateResume(st.queue).then((r) => {
      if (live && r) setAppResume(r);
    });
    return () => {
      live = false;
    };
  }, []);
  const notifierRef = useRef<UnplayableNotifier | null>(null);
  /** Say why these songs did not play (see createNotifier). */
  const announce = useCallback((notices: UnplayableNotice[], opts?: { away?: boolean }) => {
    if (!notices.length) return;
    // The queue's "Couldn't play" list is kept at once, even in the
    // background; the bar's message waits for the listener (the notifier).
    recordCouldntPlay(notices);
    notifierRef.current ??= createNotifier();
    notifierRef.current.report(notices, opts);
  }, []);
  useEffect(() => () => {
    notifierRef.current?.dispose();
    notifierRef.current = null;
  }, []);
  /** Songs that failed back to back since one last played a second: past
   *  MAX_FAILURES_IN_A_ROW the player stops instead of racing through a
   *  queue where nothing plays (radio would keep refilling it). */
  const failStreakRef = useRef(0);
  /** A dead song at the end of the queue, waiting for radio to find the
   *  next one: what to say, and whether to move on, once radio answers. */
  const awaitingRadioRef = useRef<UnplayableNotice | null>(null);
  /** The lists that draw the unavailable badge (the probe owns them). */
  const refreshFlaggedListsRef = useRef<() => void>(() => {});
  /** The dead-song handler, as a latest-callback ref for the backend events. */
  const deadCurrentRef = useRef<(track: { id: string; title: string }, reason: string | null) => void>(() => {});

  // Latest-callback refs so remote commands / onEnded call current logic
  // without re-registering handlers or rebuilding the backend.
  const nextRef = useRef<() => void>(() => {});
  const prevRef = useRef<() => void>(() => {});
  /** Ids of the songs played before the current one, newest last: what
   *  Previous goes back to (the rule is in lib/playback/queueNav, "Play
   *  history"). This session only, and not on the native Android player,
   *  which owns the queue and keeps its own (PlayHistory.kt). */
  const playedRef = useRef<string[]>([]);
  /** Every change to the history goes through here, so the queue sheet's
   *  copy (the store's `played`) is always the stack Previous uses. Not on
   *  Android: there the native player's history is the one Previous
   *  follows, and the store has what it sends (onPlayed). */
  const setPlayed = useCallback((ids: string[]) => {
    playedRef.current = ids;
    if (!ownsQueue(backendKindRef, controllingRef)) usePlayerStore.setState({ played: ids });
  }, []);

  const current = queue[index] ?? null;

  // Ambient lyrics prefetch, fires the moment a track becomes current, so the
  // panel has data ready when opened (React Query caches it). The lookup
  // needs a session: signed out it only collected 401s (bughunt V5).
  // Only once the song has stayed current for LYRICS_PREFETCH_DELAY_MS:
  // skipping quickly through songs would otherwise start a Genius lookup per
  // song and trip the server's per-member limit. Opening the lyrics view
  // fetches at once (same query key, so this prefetch is just a warm cache).
  const [lyricsPrefetchId, setLyricsPrefetchId] = useState<string | null>(null);
  useEffect(() => {
    if (!current) return;
    const id = current.id;
    const t = setTimeout(() => setLyricsPrefetchId(id), LYRICS_PREFETCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [current?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // The song after it too, once these are in: its lyrics show at once.
  useQueryLyrics(current && current.id === lyricsPrefetchId ? current : null, !!user, queue[index + 1] ?? null);

  const partyVolume = useSettingsStore((s) => s.partyVolume);
  // Party mode is desktop-only (Tauri, or a mouse-driven web browser): see
  // lib/playback/partyDevice. A phone, tablet or the Android app must behave
  // exactly as if the account's partyVolume were off, even when it is on
  // from another, eligible device.
  const partyEligible = usePartyEligible();
  const partyActive = partyVolume && partyEligible;
  const muted = usePlayerStore((s) => s.muted);
  const loopMode = usePlayerStore((s) => s.loopMode);

  // Volume normalization: the current song's measured gain as a multiplier
  // for setVolume. Not on the native Android engine, which moves between
  // songs by itself and applies the gain there (setNormalize, below).
  const normalizeVolume = useSettingsStore((s) => s.normalizeVolume);
  const normalizeOn = normalizeVolume && initialKind !== null && initialKind !== 'android';
  const trackGainDb = useTrackGain(current?.id, queue[index + 1]?.id, normalizeOn);
  const normGain = normalizeOn ? dbToLinear(trackGainDb) : 1;
  const normGainRef = useRef(1);

  // The stored playhead: who owns it, when it is written, where a track
  // resumes. Called here, before the backend is built, because the backend's
  // events report positions and persist on pause.
  const positions = usePositionPersistence({ backendRef, backendReady });

  // Stable callback, so the backend's one-time event object can close over
  // it: asks the server whether a failing track has actually died.
  const offlineFailRef = useRef<((failed: { id: string }) => void) | null>(null);
  const probeAvailability = useAvailabilityProbe(nextRef, offlineFailRef, !!user, refreshFlaggedListsRef);

  // Build the backend once, on first client render. Events map straight to the
  // store writes the old element listeners performed.
  useEffect(() => {
    if (backendRef.current) return;
    const events: AudioBackendEvents = {
      onTime: (sec) => {
        // The song is really playing (the playhead moved past the start), so
        // the run of failed songs is over. Not on 'play': web audio reports
        // that for every load, even one the host then answers 410, which
        // reset the count on every dead song and let a radio full of them
        // skip on forever (seen live on the sandbox, 2026-09-30).
        if (sec >= 1 && !backendRef.current?.isTransitioning()) {
          failStreakRef.current = 0;
          // A song that would not load earlier plays after all.
          const st = usePlayerStore.getState();
          const playingId = st.queue[st.index]?.id;
          if (playingId) forgetCouldntPlay(playingId);
        }
        // For the views only: usePositionPersistence saves it (every 5 s while
        // shown, on pause, on leave).
        usePlayerStore.getState().reportPosition(sec);
        positions.noteTime(sec);
      },
      onDuration: (d) => {
        // The engine's figure is a second opinion, not the truth: see
        // chooseDuration. A desktop decoder streaming over HTTP often has no
        // idea how long the song is.
        const st = usePlayerStore.getState();
        setDuration(chooseDuration(st.queue[st.index]?.durationSec ?? 0, d));
      },
      onQueueIndex: (i, info) => {
        // Native advanced or the car skipped. Mirror it; do NOT load anything.
        const st = usePlayerStore.getState();
        // By the song native plays when it says which: its index means this
        // list's entry only while the two lists agree, and a mismatch showed
        // one song while another played (bug report 2026-11-17). The copy
        // nearest that index, for a song listed twice; none here leaves the
        // bar alone (the backend asks native for its queue).
        const id = info?.trackId;
        let at = i;
        if (id && st.queue[i]?.id !== id) {
          at = -1;
          st.queue.forEach((t, k) => {
            if (t.id === id && (at < 0 || Math.abs(k - i) < Math.abs(at - i))) at = k;
          });
        }
        if (at >= 0 && at < st.queue.length && at !== st.index) {
          nativeChangeAt.current = Date.now();
          // Native is playing it now, so it counts as loaded.
          loadedTrackRef.current = st.queue[at].id;
          setIndex(at);
        }
      },
      // The native player's play history (Android), for the queue sheet.
      onPlayed: (ids) => {
        if (backendKindRef.current === 'android') usePlayerStore.setState({ played: ids });
      },
      onQueueReplaced: (tracks, i, info) => {
        nativeChangeAt.current = Date.now();
        // What native has now: not to be sent back (the setQueue effect).
        sentQueueRef.current = tracks;
        const at = Math.max(0, Math.min(i, tracks.length - 1));
        loadedTrackRef.current = tracks[at]?.id ?? null;
        const st = usePlayerStore.getState();
        // A remote device says where its queue came from (native does not).
        const ctx = info && 'context' in info ? { context: info.context ?? null } : null;
        // The same songs in another order: the car's Shuffle button (native
        // reorders the queue itself). The list it came from still holds; the
        // shuffle flag and its way back follow native's.
        if (sameSongs(st.queue, tracks)) {
          const on = info?.shuffle ?? st.shuffle;
          usePlayerStore.setState({
            queue: tracks,
            index: at,
            shuffle: on,
            orderBackup: !on ? null : st.shuffle ? st.orderBackup : st.queue.slice(),
            ...ctx,
          });
          return;
        }
        // Native radio only adds songs after ours: the playlist this came
        // from and the shuffle (with its way back) still hold.
        const appended = tracks.length > st.queue.length && st.queue.every((t, k) => t.id === tracks[k]?.id);
        if (appended) {
          const added = tracks.slice(st.queue.length);
          usePlayerStore.setState({
            queue: tracks,
            index: at,
            orderBackup: st.orderBackup ? [...st.orderBackup, ...added] : null,
            ...ctx,
          });
          return;
        }
        // A new list (a tap in the car): not this page's shuffle either, or
        // the shuffle button would show on with nothing to undo. A remote
        // device's list keeps its own shuffle: turning it off there needs
        // no order from here.
        usePlayerStore.setState({
          queue: tracks,
          index: at,
          context: ctx ? ctx.context : null,
          shuffle: ctx ? !!info?.shuffle : false,
          orderBackup: null,
        });
      },
      onShuffle: (on, info) => {
        // The car's or the notification's Shuffle button. Native says so
        // before it sends the reordered queue, so the queue here is still the
        // order to go back to. A page that starts on a queue native had
        // already shuffled has no such order: native keeps it, and puts it
        // back itself when shuffle goes off.
        const st = usePlayerStore.getState();
        if (st.shuffle === on) return;
        usePlayerStore.setState({ shuffle: on, orderBackup: on && !info?.initial ? st.queue.slice() : null });
      },
      onLoopMode: (mode) => {
        // The car or the notification's Repeat button. Mirror it; the loop
        // effect then finds native already there and sends nothing back.
        if (usePlayerStore.getState().loopMode !== mode) usePlayerStore.getState().setLoopMode(mode);
      },
      onEnded: () => {
        // The native Android player advances by itself; `ended` only means the
        // whole queue ran out, and there is nothing to load from here. A
        // remote device does too.
        if (ownsQueue(backendKindRef, controllingRef)) return;
        // Read the latest loop state at fire time so a stale closure can't lock
        // us into the wrong mode.
        const state = usePlayerStore.getState();
        const cur = state.queue[state.index];
        // The backend's own clock is the freshest reading; the store's is the
        // last one it reported. The higher of the two, because mistaking a
        // real end for a failure would cost the listener their auto-advance.
        const pos = Math.max(backendRef.current?.getCurrentTime() ?? 0, state.position);
        const dur = state.duration;
        logger.breadcrumb('playback', 'ended', {
          trackId: cur?.id ?? null,
          position: Math.round(pos),
          duration: Math.round(dur),
        });
        // An "ended" that arrives while the playhead is still well short of
        // the song's known length did not come from a finished song: it came
        // from a source that gave out (a stream that died, a seek the decoder
        // could not service). Advancing the queue there IS the skip the
        // listener sees, so run the error path instead: it keeps the song and
        // retries it. Without a known duration there is nothing to compare
        // against, so the event is taken at face value.
        // Web audio's own length is the file's real one (read from the file
        // itself, so a stream that died still reports the whole song): an
        // end at it is a finished song even when the catalog's length, which
        // wins in chooseDuration when the two are far apart, is longer. The
        // desktop decoder's length is only a guess, so it does not count.
        // A live station has no end: one that ends is a stream that broke
        // (the station went off air, the host's proxy lost it). The error
        // path says so and offers a retry; moving on to the next station by
        // itself would be a surprise.
        if (cur && isLiveTrack(cur)) {
          handleError();
          return;
        }
        const kind = backendKindRef.current;
        const engineDur = kind === 'web' || kind === 'capacitor' ? backendRef.current?.getDuration() ?? 0 : 0;
        const endedAtEngineEnd = Number.isFinite(engineDur) && engineDur > 0 && pos >= engineDur - ENDED_SLACK_SEC;
        if (dur > 0 && pos < dur - ENDED_SLACK_SEC && !endedAtEngineEnd) {
          // Enough to tell the causes apart from the report alone: a source
          // that gave out (stream vs a cached or local file), or a length
          // that was never this audio's (catalog vs what the engine read
          // from the file; the desktop engine's own is in its app log).
          const loaded = loadedSourceRef.current;
          logger.error('playback', 'the engine ended a track early', {
            trackId: cur?.id ?? null,
            position: Math.round(pos),
            duration: Math.round(dur),
            backend: backendKindRef.current,
            trackSource: cur?.source ?? null,
            source: loaded && loaded.trackId === cur?.id ? loaded.source : null,
            catalogDuration: Math.round(cur?.durationSec ?? 0),
            engineDuration: Math.round(backendRef.current?.getDuration() ?? 0),
          });
          handleError();
          return;
        }
        // Loop-one, or loop-all over a single song: the same song again,
        // from the audio already loaded. Going through next() here loaded
        // it again from the network, a gap of seconds on every repeat.
        if (cur && repeatsCurrent({ queue: state.queue, index: state.index, loopMode: state.loopMode, context: state.context, baseCount: state.baseCount })) {
          // A cast receiver unloads a finished song: there is nothing left
          // to seek in, so it gets the song again.
          if (isCastBackend(backendRef.current)) {
            loadedTrackRef.current = null;
            positions.requestStartAt(0);
            loadAndPlayRef.current?.(cur, true);
            return;
          }
          backendRef.current?.seek(0);
          backendRef.current?.play();
          return;
        }
        skipCrumb('next', 'auto');
        nextRef.current();
      },
      // onPlay/onPause fire for every real backend transition: user toggle,
      // remote command, auto-advance, recovery: so this is the one place
      // 'play'/'pause' breadcrumbs are recorded (a per-caller breadcrumb in
      // toggle() would double them up).
      // Both are idempotent, which both branches needed for their own reason:
      // the web backend reports play twice (the 'play' event and the play()
      // promise), and the Android backend re-asserts play/pause on every native
      // state event so the store converges on what the car is actually doing.
      // Only a real flip writes the flag or leaves a breadcrumb.
      onPlay: () => {
        engineHeardRef.current = true;
        // Something real is playing, so the listener has asked for music:
        // Space and the OS media keys start it without going through
        // toggle(), and the web-audio fallback must not then load it paused.
        userInteracted.current = true;
        const cur = usePlayerStore.getState();
        if (cur.isPlaying) return;
        setIsPlaying(true);
        logger.breadcrumb('playback', 'play', { trackId: cur.queue[cur.index]?.id ?? null });
      },
      onPause: () => {
        engineHeardRef.current = true;
        // Always persist (a pause is the moment the playhead is worth keeping,
        // even when the store already says paused because an error path got
        // there first); only the flip and its breadcrumb are guarded.
        positions.persistRef.current();
        const cur = usePlayerStore.getState();
        if (!cur.isPlaying) return;
        setIsPlaying(false);
        logger.breadcrumb('playback', 'pause', { trackId: cur.queue[cur.index]?.id ?? null });
      },
      onError: (info) => handleError(info),
      // The Android player says which songs it could not play and what it
      // did (it has already skipped them): grey them in the queue, say why.
      onUnplayable: (notices, opts) => {
        let flagged = false;
        for (const n of notices) {
          if (n.kind === 'unavailable' && flagQueueUnavailable(n.trackId, n.reason ?? null)) flagged = true;
        }
        if (flagged) refreshFlaggedListsRef.current();
        announce(notices, opts);
      },
    };
    // The error path, named so `onEnded` can run it for an "ended" that is
    // really a failure (see there). Declared after `events` and hoisted, so
    // both callbacks close over the same function.
    function handleError(info?: AudioErrorInfo) {
      {
        // A native engine that can't play is worse than no native engine:
        // retry this track on web audio before giving up on it. Unless the
        // engine says the HOST could not deliver the song, in which case web
        // audio would ask the same server the same question, the listener
        // would wait through a second failure, and the session would lose its
        // OS media keys over one bad track.
        if (
          backendKindRef.current === 'tauri-native'
          && !fellBackRef.current
          && info?.canRetryOnWebAudio !== false
        ) {
          fallbackToWebAudioRef.current?.('audio backend reported an error');
          return;
        }
        // The Android player owns playback and keeps going (or advances) after
        // a bad item; forcing "paused" here left the bar stuck until reload.
        // An app build that explains its failures (onUnplayable) needs
        // nothing more; an older one only says "error", so the page asks the
        // host about the song it was on and says why it was skipped.
        if (ownsQueue(backendKindRef, controllingRef)) {
          if (backendKindRef.current === 'android' && !info?.nativeExplains && info?.trackId) explainNativeFailure(info.trackId);
          return;
        }
        // A downloaded file that will not play (deleted under us, or a
        // half-written one) must not cost the song: stream it instead, once,
        // from where the playhead was. Offline there is nothing to fall back
        // to, so the normal error handling stands.
        const st = usePlayerStore.getState();
        const track = st.queue[st.index];
        // An auto-cached copy that will not play (evicted under us, or a bad
        // file) is dropped, so neither the player nor the offline skip counts
        // on it again. The stream fallback below still applies.
        if (track && cacheSrcTrackRef.current === track.id) {
          cacheSrcTrackRef.current = null;
          logger.error('playback', 'cached copy would not play, dropping it', { trackId: track.id });
          void useAutoCacheStore.getState().adapter.evict([track.id])
            .then(() => useAutoCacheStore.getState().refresh());
        }
        const online = typeof navigator === 'undefined' || navigator.onLine;
        if (track && online && localSrcTrackRef.current === track.id && streamFallbackRef.current !== track.id) {
          streamFallbackRef.current = track.id;
          localSrcTrackRef.current = null;
          // Drop the dead path so the next play does not retry it. The native
          // plugin's next status() event is still the source of truth.
          useOfflineStore.getState().dropTrackFile(track.id);
          logger.error('playback', 'downloaded file would not play, streaming instead', { trackId: track.id });
          positions.requestStartAt(positions.resumeTargetFor(track.id));
          loadAndPlayRef.current?.(track, true);
          return;
        }
        // Stop, but keep the playhead where the listener was. Resetting it to
        // 0 meant that pressing play again, or clicking the song again, began
        // the track from the start: the "the same song starts over" half of
        // the report. The stored playhead already belongs to this track (see
        // usePositionPersistence), so a retry resumes from it.
        setIsPlaying(false);
        // Was the track itself the problem? The probe asks the server, flags
        // the queue entry if so, and skips on. See useAvailabilityProbe.
        // If the server has nothing against it, the song simply would not
        // load, and the listener gets told that instead of watching a player
        // that has quietly stopped.
        probeAvailability(
          (track) => announce([{ trackId: track.id, title: track.title, kind: 'transient', outcome: 'stopped' }]),
          (track, reason) => deadCurrentRef.current(track, reason),
        );
      }
    }
    /** An older Android app build's bare "error": the native player has
     *  moved on (or stopped at the end), so all that is left to do is ask
     *  the host why and say so. */
    function explainNativeFailure(trackId: string) {
      const st = usePlayerStore.getState();
      const track = st.queue.find((t) => t.id === trackId);
      if (!track || isUnavailable(track)) return;
      api.getTrackAvailability(trackId).then(({ unavailable, reason }) => {
        const now = usePlayerStore.getState();
        const outcome = now.queue[now.index]?.id !== trackId ? 'skipped' : 'stopped';
        if (unavailable && flagQueueUnavailable(trackId, reason)) refreshFlaggedListsRef.current();
        announce([{ trackId, title: track.title, kind: unavailable ? 'unavailable' : 'transient', reason, outcome }]);
      }).catch(() => {});
    }
    // Per-shell backend: tauri has a native engine (Part 5); capacitor keeps
    // web audio but mirrors the session to the native media-session plugin
    // (Part 3a, foreground service = background playback); plain web uses the
    // bare <audio> backend.
    const shell = detectShell();
    let create = createWebBackend;
    if (shell === 'capacitor') {
      // Newer APKs carry the native Media3 player (Android Auto); older ones
      // only have the media-session plugin. Both keep working against this server.
      create = androidPluginPresent() ? createAndroidBackend : createCapacitorBackend;
    } else if (shell !== 'web' && nativeBackendReady(shell)) {
      create = shell === 'tauri' ? createTauriBackend : createNativeBackend;
    }
    // The local engine's events stop counting while a cast engine plays:
    // a late pause or error from the stopped element must not reach the
    // player (see startCasting).
    rawEventsRef.current = events;
    eventsRef.current = gateEvents(events, () => !castingRef.current && !controllingRef.current);
    backendKindRef.current = create === createWebBackend ? 'web'
      : create === createCapacitorBackend ? 'capacitor'
      : create === createAndroidBackend ? 'android'
      : create === createTauriBackend ? 'tauri-native' : 'native-stub';
    backendRef.current = create(eventsRef.current);
    setInitialKind(backendKindRef.current);
    // Casting: AirPlay (Safari) moves the web engine's own element; the
    // controller finds out which way this page can cast at all.
    setCastMediaElement(backendRef.current.mediaElement?.() ?? null);
    initCast();
    // The Devices button: where this engine can send its sound.
    initOutputs({ kind: backendKindRef.current, localBackend: localEngine });
    // lib/logger has no ref to backendKindRef, so the provider is the one
    // place that pushes it into the context envelope (see logger.setContext).
    logger.setContext({ backendKind: backendKindRef.current });
    // Visible in devtools; tells you instantly whether the desktop app is on
    // the Rust engine or fell back to web audio.
    logger.breadcrumb('playback', 'backend selected', {
      shell,
      backend: create === createWebBackend ? 'web'
        : create === createCapacitorBackend ? 'capacitor'
        : create === createAndroidBackend ? 'android'
        : create === createTauriBackend ? 'tauri-native' : 'native-stub',
    });
    setBackendReady(true);
    return () => {
      setCastMediaElement(null);
      _resetOutputs();
      localBackendRef.current?.destroy();
      localBackendRef.current = null;
      backendRef.current?.destroy();
      backendRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Volume curve + party gain. Muted forces 0 (stored value preserved). A
  // ducking prank sound scales the music down while it plays (duck < 1);
  // every engine gets that through the same setVolume.
  const [duck, setDuck] = useState(1);
  const duckRef = useRef(1);
  /** The song the engine's normalization gain was last set for. */
  const normTrackRef = useRef<string | null>(null);
  /** Hands the engine the slider, party gain and a song's normalization
   *  gain. A gain for a new song lands at once (loadAndPlay sends it before
   *  the song makes a sound); a different gain for the same song (it arrived
   *  after the song started, or the setting was switched) fades in over
   *  GAIN_RAMP_MS instead of jumping, while the song is playing. */
  const pushVolume = useCallback((trackId: string | null, norm: number) => {
    const b = backendRef.current;
    if (!b) return;
    // Paused, nothing is heard: no need to fade.
    const rampMs = trackId === normTrackRef.current && norm !== normGainRef.current && !b.isPaused() ? GAIN_RAMP_MS : 0;
    normTrackRef.current = trackId;
    normGainRef.current = norm;
    const st = usePlayerStore.getState();
    // Controlling another device: the slider is that device's own volume
    // (a phone has none, so nothing is ever sent from one).
    if (controllingRef.current) {
      b.setVolume(appVolume(st.volume));
      return;
    }
    // Party mode is desktop-only (lib/playback/partyDevice): an ineligible
    // device plays as if it were off, so its engine never builds a graph for it.
    const party = useSettingsStore.getState().partyVolume && isPartyEligible();
    // A cast device gets the listener's own level only: nothing else in the
    // page (a sound ducking the music) turns the TV down.
    const duckLevel = castingRef.current ? 1 : duckRef.current;
    b.setVolume(musicLevel(appVolume(st.volume), st.muted, duckLevel), { gain: party ? 2 : 1, normGain: norm, ...(rampMs ? { rampMs } : {}) });
  }, []);
  useEffect(() => {
    duckRef.current = duck;
    pushVolume(current?.id ?? null, normGain);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendReady, volume, partyActive, muted, duck, normGain, current?.id]);

  // Volume mapping, same slider range 0..1 in both modes:
  //   normal: engine level = v^1.5, so the top (v = 1) is full output.
  //   party (desktop, opted in): linear, then gain 2, so the top is 2x full.
  // Turning party off therefore needs no snap: every v plays at v^1.5, which
  // is never louder than the v * 2 it played at in party mode.

  /** Swap a failing native engine for plain web audio, once, and resume.
   *
   *  nativeBackendReady() can only check that Tauri's invoke() EXISTS, and it
   *  does even when the capability denies every command, which is precisely
   *  what shipped in v0.2.0: the app chose the Rust engine, every call was
   *  refused, and the result was silence with a track apparently playing.
   *  A dead native engine must cost OS media keys, never the music. */
  /** The engine swap itself, for good: the native engine is destroyed and
   *  plain web audio takes over with the current volume. Loads nothing. */
  const swapToWebAudio = useCallback(() => {
    fellBackRef.current = true;
    try { backendRef.current?.destroy(); } catch { /* already broken */ }
    backendRef.current = createWebBackend(eventsRef.current!);
    backendKindRef.current = 'web';
    setInitialKind('web');
    logger.setContext({ backendKind: 'web' });
    // A different engine picks its output differently (the desktop app's
    // web view has none to pick).
    initOutputs({ kind: 'web', localBackend: localEngine });
    // partyVolume lives in the settings store, not the player store.
    const st = usePlayerStore.getState();
    const party = useSettingsStore.getState().partyVolume && isPartyEligible();
    backendRef.current.setVolume(musicLevel(appVolume(st.volume), st.muted, duckRef.current), {
      gain: party ? 2 : 1,
      normGain: normGainRef.current,
    });
  }, [localEngine]);

  const fallbackToWebAudio = useCallback((reason: string) => {
    if (backendKindRef.current === 'web' || fellBackRef.current) return;
    logger.error('playback', 'native audio failed, falling back to web audio', { reason });

    const st0 = usePlayerStore.getState();
    const failing = st0.queue[st0.index];
    const resumeAt = failing ? positions.resumeTargetFor(failing.id) : 0;
    swapToWebAudio();

    const st = usePlayerStore.getState();
    const track = st.queue[st.index];
    if (track) {
      positions.requestStartAt(resumeAt);
      // Play only if the listener has asked for anything, the same rule as
      // the launch load: a restored song whose paused launch load failed
      // used to start playing by itself (bughunt 2026-09-25 D7). The song
      // counts as not loaded yet: it is not, on this engine, and a paused
      // load of a "loaded" song is skipped.
      loadedTrackRef.current = null;
      loadAndPlayRef.current?.(track, userInteracted.current);
    }
    // `positions` is a stable object of stable callbacks, so this callback's
    // identity does not change: it is listed to satisfy the deps rule, not
    // because it can ever differ.
  }, [positions, swapToWebAudio]);

  // Load + (optionally) play a track. Must run from a user gesture for autoplay
  // (React 19 effects are async and lose the activation token). The first call
  // restores the persisted position; later calls start fresh (see
  // usePositionPersistence). `next` is the queue about to be set and where it
  // came from, for the native Android player: without it, a tap in a new list
  // was first sent as a one-song queue and then again as the whole list, and
  // the one send it now gets must carry the new list's context and baseCount
  // (the auto cache's loop-all wrap), which the store does not hold yet.
  const loadAndPlay = useCallback((
    track: Track | null,
    autoplay: boolean,
    next?: QueueOrigin & { list: Track[] },
    opts?: { listenerRetry?: boolean; at?: number; startAt?: number },
  ) => {
    let b = backendRef.current;
    if (!b) return;
    // A start asked for with this load (a song moved here from another
    // device) wins over every other rule below.
    if (opts?.startAt !== undefined && track) positions.requestStartAt(opts.startAt);
    // The song an update interrupted starts again where it was (once).
    const back = autoplay ? resumeStartRef.current : null;
    if (autoplay) resumeStartRef.current = null;
    const backAt = track && back && back.trackId === track.id ? back.sec : undefined;
    if (backAt !== undefined && opts?.startAt === undefined) positions.requestStartAt(backAt);
    if (!track) {
      b.stop();
      b.setMetadata(null);
      loadedTrackRef.current = null;
      return;
    }
    // Cold-start hydration runs more than once (three times, in a traced
    // launch), and each pass re-downloads and re-decodes the same track. Worse,
    // those loads carry autoplay=false: if one lands just after the user hits
    // play, it replaces their playing audio with a PAUSED sink, the "had to
    // click play a few times" bug. A silent re-load of the track that's already
    // loaded is never useful, so drop it.
    if (!autoplay && loadedTrackRef.current === track.id) return;
    // A live station always starts at "now": a stored playhead (minutes
    // into the last listen) means nothing in a stream with no length.
    if (isLiveTrack(track)) positions.requestStartAt(0);
    // A cast device plays the TRACK: it signs its own link, since neither a
    // cached copy's blob: URL nor a cookie-bound stream reaches a TV.
    if (castingRef.current && isCastBackend(b)) {
      loadedTrackRef.current = track.id;
      localSrcTrackRef.current = null;
      cacheSrcTrackRef.current = null;
      const startAt = positions.startAt(track.id);
      setDuration(chooseDuration(track.durationSec ?? 0, null));
      logger.breadcrumb('playback', 'load', { trackId: track.id, backend: 'cast', source: 'cast' });
      b.loadTrack(track, { autoplay, startAt });
      return;
    }
    if (ownsQueue(backendKindRef, controllingRef) && b.setQueue) {
      // The native player owns the queue: hand it the whole thing and the
      // index to start at. It diffs, so an unchanged queue never restarts.
      // A remote device gets it as a command (cut at the song, capped).
      let queue = next?.list ?? usePlayerStore.getState().queue;
      // The entry the caller moved to, when it says: a song listed twice (a
      // copy added to the queue by hand) must not jump to its first copy.
      const at = opts?.at;
      let idx = at !== undefined && queue[at]?.id === track.id ? at : queue.findIndex((t) => t.id === track.id);
      if (idx < 0) { queue = [track]; idx = 0; }
      loadedTrackRef.current = track.id;
      // A song picked or moved to starts from the top: hand the stored
      // playhead to THIS track at 0, so nothing later can resume it at the
      // previous song's timestamp (see usePositionPersistence). The saved
      // queue restored at a cold start (autoplay off) resumes where the
      // listener was instead, as on web and desktop; it used to go back to
      // 0:00 whenever Android had closed the app. Native only applies it
      // when it has to start the song (not when it is already playing it).
      if (autoplay) positions.requestStartAt(opts?.startAt ?? backAt ?? 0);
      const startSec = positions.startAt(track.id);
      setDuration(chooseDuration(track.durationSec ?? 0, null));
      sentQueueRef.current = queue;
      const origin = next ? { context: next.context, baseCount: next.baseCount } : undefined;
      if (startSec > 0) b.setQueue(queue, idx, autoplay, origin, startSec);
      else if (origin) b.setQueue(queue, idx, autoplay, origin);
      else b.setQueue(queue, idx, autoplay);
      return;
    }
    loadedTrackRef.current = track.id;
    // Hands the stored playhead to this track and returns where it resumes.
    const startAt = positions.startAt(track.id);
    // Same for the length. Without this the slider keeps the PREVIOUS song's
    // duration until the engine volunteers one, which on desktop it often
    // never does.
    setDuration(chooseDuration(track.durationSec ?? 0, null));
    // A browser-storage download is a blob: URL only this page can read. The
    // desktop Rust engine fetches outside the webview, so it keeps streaming
    // online; offline, web audio playing the downloaded copy beats silence.
    const downloads = useOfflineStore.getState();
    const webCopy = downloads.webFiles[track.id] ?? null;
    if (webCopy && backendKindRef.current === 'tauri-native' && !navigator.onLine) {
      logger.breadcrumb('playback', 'offline: web audio for a downloaded copy', { trackId: track.id });
      swapToWebAudio();
      b = backendRef.current!;
    }
    // The desktop engine downloads what it plays to a file first, which a
    // station never finishes (it would grow for as long as it plays), and it
    // decodes fewer formats than a browser (AAC+ stations). Web audio plays
    // stations instead; like a downloaded copy offline, the swap is for the
    // rest of the session.
    if (isLiveTrack(track) && backendKindRef.current === 'tauri-native') {
      logger.breadcrumb('playback', 'live station: web audio', { trackId: track.id });
      swapToWebAudio();
      b = backendRef.current!;
    }
    const readsBlobs = backendKindRef.current === 'web' || backendKindRef.current === 'capacitor';
    // A downloaded copy plays even online: instant, and no data used.
    const local = localSrcFor(track, downloads.trackFiles) ?? (readsBlobs ? webCopy : null);
    // Then an auto-cached copy, same reasons. The adapter only hands out a
    // source this engine can load (a blob: URL for web audio); an engine
    // with its own cache (desktop) gets the key and opens the file itself,
    // with the stream URL as its fallback.
    const cache = useAutoCacheStore.getState().adapter;
    const cachedSrc = local ? null : cache.localSrcFor(track.id);
    // A song saved as a file on desktop (lib/saveFile, its path in
    // trackFiles) goes by the same key: the engine looks for the saved
    // file first, then its cache.
    const savedHere = backendKindRef.current === 'tauri-native' && track.id in downloads.trackFiles;
    const cacheKey = !local && (savedHere || cache.has(track.id)) ? track.id : undefined;
    localSrcTrackRef.current = local || cachedSrc ? track.id : null;
    cacheSrcTrackRef.current = cachedSrc ? track.id : null;
    // Only a fresh LOCAL load re-arms the one-shot stream fallback; the
    // fallback's own load is not local, so it cannot re-arm itself.
    if (local || cachedSrc) streamFallbackRef.current = null;
    const source = local ? 'local' : cachedSrc || cacheKey ? 'cache' : 'stream';
    loadedSourceRef.current = { trackId: track.id, source };
    logger.breadcrumb('playback', 'load', {
      trackId: track.id,
      backend: backendKindRef.current,
      source,
    });
    // The new song's gain, when it is already known, goes to the engine
    // BEFORE the load: the render that would set it comes after the audio may
    // have started, and until then the previous song's gain was on it.
    const norm = useSettingsStore.getState().normalizeVolume ? dbToLinear(cachedTrackGain(track.id)) : 1;
    pushVolume(track.id, norm);
    // The listener's own retry asks the host for a real attempt, past the
    // failure it remembers for a couple of minutes (retryStreamUrl).
    const streamSrc = apiUrl(track.streamUrl);
    b.load(local ?? cachedSrc ?? (opts?.listenerRetry ? retryStreamUrl(streamSrc) : streamSrc), { autoplay, startAt, ...(cacheKey ? { cacheKey } : {}) });
    // Set metadata in the same synchronous turn so the notification carries
    // across a track boundary (Firefox Android tears it down otherwise).
    // Local art (the same downloaded copy) wins over the remote artworkUrl.
    b.setMetadata(track, localArtFor(track, downloads.artFiles));
  }, [positions, swapToWebAudio, pushVolume, setDuration]);

  // Latest callbacks for the backend's events (wired once). A layout effect,
  // not a write during render: it still lands before any passive effect.
  useLayoutEffect(() => {
    loadAndPlayRef.current = loadAndPlay;
    fallbackToWebAudioRef.current = fallbackToWebAudio;
  });

  /** The level the music plays at, for an engine that just took over. */
  const applyVolume = useCallback((b: AudioBackend) => {
    const st = usePlayerStore.getState();
    const party = useSettingsStore.getState().partyVolume && isPartyEligible();
    b.setVolume(musicLevel(appVolume(st.volume), st.muted, duckRef.current), { gain: party ? 2 : 1, normGain: normGainRef.current });
  }, []);

  /** A Google Cast session started (or the page joined one): the song moves
   *  to the TV, from where it is. The local engine stops and waits. The
   *  volume slider now sets the TV's volume; the equalizer and volume
   *  normalization do not apply there. */
  const startCasting = useCallback((remote: CastRemote, deviceName: string, opts: { resumed: boolean }) => {
    // Controlling another device: the music comes here first (that device
    // pauses), from where it is there, and then goes to the TV. Taking the
    // remote engine for the local one would cast nothing and lose the
    // player when the cast ends.
    let fromRemote: { startAt: number; autoplay: boolean } | null = null;
    if (controllingRef.current) {
      const b = backendRef.current;
      const snap = isRemoteBackend(b) ? b.snapshot() : null;
      const here = snap ? hereHandover(snap, Date.now(), useRemoteStore.getState().offset) : null;
      moveHereRef.current();
      if (here) fromRemote = { startAt: here.startAt, autoplay: here.autoplay };
    }
    const local = backendRef.current;
    if (!local || castingRef.current || controllingRef.current || !rawEventsRef.current) return;
    const st0 = usePlayerStore.getState();
    const playing = st0.queue[st0.index];
    const remoteNow = opts.resumed ? remote.status() : null;
    const plan = fromRemote ?? castHandover({
      localTime: local.getCurrentTime(),
      localPaused: local.isPaused(),
      resumed: opts.resumed,
      remote: remoteNow,
      sameSong: !!playing && isSameSong(remoteNow?.contentId, playing),
    });
    castingRef.current = true;
    local.stop();
    localBackendRef.current = local;
    const resolve = (t: Track) => {
      const st = usePlayerStore.getState();
      const at = st.queue.findIndex((q) => q.id === t.id);
      return resolveCastMedia(t, at >= 0 ? st.queue.slice(at + 1, at + 5) : []);
    };
    const cast = createCastBackend(
      gateEvents(rawEventsRef.current, () => castingRef.current && backendRef.current === cast),
      remote,
      resolve,
    );
    backendRef.current = cast;
    setCasting(true);
    // The cast engine only passes on the level once the listener MOVES the
    // slider: starting to cast (or reloading the page) never resets the TV.
    applyVolume(cast);
    logger.breadcrumb('playback', 'cast started', { resumed: opts.resumed });
    const st = usePlayerStore.getState();
    const track = st.queue[st.index];
    // Joined a session already playing this song (the page was reloaded):
    // follow the TV as it is, no reload, no re-buffering.
    if (track && opts.resumed && remoteNow && remoteNow.state !== 'idle' && isSameSong(remoteNow.contentId, track)) {
      loadedTrackRef.current = track.id;
      setDuration(chooseDuration(track.durationSec ?? 0, remoteNow.duration || null));
      cast.adopt();
      return;
    }
    if (track) {
      positions.requestStartAt(plan.startAt);
      loadedTrackRef.current = null;
      loadAndPlay(track, plan.autoplay);
    }
    if (!opts.resumed) {
      toast(`Playing on ${deviceName}`, { description: 'The equalizer and volume leveling are off while casting.' });
    }
  }, [applyVolume, loadAndPlay, positions, setDuration]);

  /** The session ended: the song comes back here, paused where the TV was. */
  const stopCasting = useCallback(() => {
    if (!castingRef.current) return;
    const cast = backendRef.current;
    const local = localBackendRef.current;
    const plan = localHandover(cast?.getCurrentTime() ?? 0);
    castingRef.current = false;
    localBackendRef.current = null;
    backendRef.current = local;
    try { cast?.destroy(); } catch { /* the session is gone anyway */ }
    // Links belong to whoever cast; the next session may be someone else.
    clearCastSignCache();
    setCasting(false);
    setIsPlaying(false);
    logger.breadcrumb('playback', 'cast ended');
    if (!local) return;
    applyVolume(local);
    const st = usePlayerStore.getState();
    const track = st.queue[st.index];
    if (track) {
      positions.requestStartAt(plan.startAt);
      loadedTrackRef.current = null;
      // The entry it was on: a song queued twice must not go back to its
      // first copy (the Android player starts at the index it is handed).
      loadAndPlay(track, plan.autoplay, undefined, { at: st.index });
    }
  }, [applyVolume, loadAndPlay, positions, setIsPlaying]);

  /** This device as the account's other devices see it (lib/remote). */
  const identity = useMemo(() => remoteIdentity(), []);

  /** A command for the device this one controls (or another one). */
  const sendRemote = useCallback((target: string, command: CommandBody) => {
    if (!identity) return Promise.reject(new Error('no device id'));
    return api.remote.command(target, identity.deviceId, command);
  }, [identity]);

  /** The other device, as the remote backend reaches it. */
  const remoteLink = useMemo<RemoteLink>(() => ({
    label: () => remoteDevice(useRemoteStore.getState().target)?.label ?? 'The other device',
    snapshot: () => targetSnapshot(),
    offset: () => useRemoteStore.getState().offset,
    subscribe: (cb) => useRemoteStore.subscribe((st, prev) => {
      if (st.devices !== prev.devices || st.target !== prev.target) cb();
    }),
    send: (command) => {
      const target = useRemoteStore.getState().target;
      return target ? sendRemote(target, command) : Promise.reject(Object.assign(new Error('not controlling'), { status: 409 }));
    },
    notify: (message) => toast(message),
  }), [sendRemote]);

  /** Start controlling another device of this account: the local engine
   *  stops and waits, the remote backend takes over, and every control
   *  goes there. The local queue is kept aside, so stopping without a move
   *  puts it back. (A move sends the music first: moveTo.) */
  const startControlling = useCallback((deviceId: string) => {
    const local = backendRef.current;
    if (!local || controllingRef.current || castingRef.current || !rawEventsRef.current) return;
    const st = usePlayerStore.getState();
    const position = local.getCurrentTime() || st.position;
    backupRef.current = {
      queue: st.queue, index: st.index, position, context: st.context, baseCount: st.baseCount,
      loopMode: st.loopMode, shuffle: st.shuffle, orderBackup: st.orderBackup,
    };
    controllingRef.current = true;
    local.stop();
    // The native Android player must not play on (or keep a queue for the
    // lock screen and the car) while another device plays.
    if (backendKindRef.current === 'android' && local.setQueue) {
      local.setQueue([], 0, false);
      sentQueueRef.current = [];
    }
    localBackendRef.current = local;
    useRemoteStore.getState().set({ mode: 'controlling', target: deviceId });
    const remote = createRemoteBackend(
      gateEvents(rawEventsRef.current, () => controllingRef.current && backendRef.current === remote),
      remoteLink,
    );
    backendRef.current = remote;
    loadedTrackRef.current = null;
    playedRef.current = [];
    usePlayerStore.setState({ played: [] });
    // Noted, never sent: attaching leaves the other device's volume alone.
    remote.setVolume(appVolume(st.volume));
    remote.adopt();
    setControlling(true);
    logger.setContext({ backendKind: 'remote' });
    logger.breadcrumb('playback', 'remote control started');
  }, [remoteLink]);

  /** Stop controlling. `adopt` (a move here): the other device's song and
   *  what it has up next play here, from where its playhead is, playing if
   *  it was. Otherwise the queue kept aside comes back, paused where it
   *  was; `restore: false` only swaps the engines back. */
  const stopControlling = useCallback((opts: { adopt?: boolean; restore?: boolean } = {}) => {
    if (!controllingRef.current) return;
    const remote = backendRef.current;
    const snap = isRemoteBackend(remote) ? remote.snapshot() : null;
    const rs = useRemoteStore.getState();
    const offset = rs.offset;
    const local = localBackendRef.current;
    controllingRef.current = false;
    localBackendRef.current = null;
    backendRef.current = local;
    try { remote?.destroy(); } catch { /* it only stops its own timers */ }
    rs.set({
      mode: 'local',
      target: null,
      // A device left on purpose is not attached to again until it changes.
      dismissed: opts.adopt && rs.target && snap ? { deviceId: rs.target, changedAt: snap.changedAt } : rs.dismissed,
    });
    setControlling(false);
    setIsPlaying(false);
    logger.setContext({ backendKind: backendKindRef.current });
    logger.breadcrumb('playback', 'remote control ended', { adopt: !!opts.adopt });
    const backup = backupRef.current;
    backupRef.current = null;
    if (!local) return;
    applyVolume(local);
    loadedTrackRef.current = null;
    const here = opts.adopt && snap ? hereHandover(snap, Date.now(), offset) : null;
    if (here) {
      const list = here.queue;
      usePlayerStore.setState({ queue: list, index: 0, context: here.context, baseCount: list.length, shuffle: false, orderBackup: null });
      loadAndPlay(list[0], here.autoplay, { list, context: here.context, baseCount: list.length }, { at: 0, startAt: here.startAt });
      return;
    }
    if (opts.restore === false || !backup) return;
    usePlayerStore.setState({
      queue: backup.queue, index: backup.index, context: backup.context, baseCount: backup.baseCount,
      loopMode: backup.loopMode, shuffle: backup.shuffle, orderBackup: backup.orderBackup,
    });
    const track = backup.queue[backup.index];
    if (track) loadAndPlay(track, false, undefined, { at: backup.index, startAt: backup.position });
  }, [applyVolume, loadAndPlay, setIsPlaying]);
  const stopControllingRef = useRef(stopControlling);
  useLayoutEffect(() => {
    stopControllingRef.current = stopControlling;
  });

  /** The output picker's "move the music there" (W7 lists the devices). */
  /** Move the music to another device of the account: what plays here
   *  (or, while controlling one device, what that one plays) goes there from
   *  where it is, playing if it was, and this device then controls it. True
   *  once the device has it; a refusal (it is not reachable) is said in a
   *  toast and nothing changes here. */
  const moveTo = useCallback(async (deviceId: string): Promise<boolean> => {
    if (identity && deviceId === identity.deviceId) return false;
    if (controllingRef.current && useRemoteStore.getState().target === deviceId) return false;
    const b = backendRef.current;
    const st = usePlayerStore.getState();
    const plan = remoteHandover({
      queue: st.queue, index: st.index, position: b?.getCurrentTime() || st.position,
      isPlaying: !(b?.isPaused() ?? true), context: st.context,
    });
    try {
      if (plan) await sendRemote(deviceId, { type: 'setQueue', args: plan });
    } catch (e) {
      toast((e as Error)?.message || 'Could not move the music');
      return false;
    }
    // From one remote device to another: the first pauses by the
    // one-at-a-time rule once the second plays.
    if (controllingRef.current) useRemoteStore.getState().set({ target: deviceId });
    else startControlling(deviceId);
    return true;
  }, [identity, sendRemote, startControlling]);

  const moveHere = useCallback(() => {
    if (!controllingRef.current) return;
    const target = useRemoteStore.getState().target;
    if (target) void sendRemote(target, { type: 'pause' }).catch(() => {});
    stopControlling({ adopt: true });
  }, [sendRemote, stopControlling]);
  useLayoutEffect(() => {
    moveHereRef.current = moveHere;
  });

  // The output picker's "Your devices" rows (lib/outputs/controller).
  useEffect(() => setRemoteMoves({ moveTo, moveHere }), [moveTo, moveHere]);

  // Google Cast sessions (lib/cast/session). Registered once the engine
  // exists, so a session the page joined while starting up is picked up.
  useEffect(() => {
    if (!backendReady) return;
    return setCastSessionListener({ start: startCasting, end: stopCasting });
  }, [backendReady, startCasting, stopCasting]);

  // The last account's queue was dropped (sign-out, another account signing
  // in). The native Android player keeps a queue of its own: stop it and hand
  // it an empty one, so the old songs neither play on (lock screen, car) nor
  // count as the next account's plays. Not on a cold start with nothing
  // saved: native may be playing for the car then. Registered at mount, before
  // AuthProvider's own effects can say it.
  useEffect(
    () =>
      onAccountPlaybackCleared(() => {
        // Another account's devices are not this one's to control.
        if (controllingRef.current) stopControllingRef.current({ restore: false });
        const b = backendRef.current;
        if (backendKindRef.current !== 'android' || !b?.setQueue) return;
        b.stop();
        b.setQueue([], 0, false);
        sentQueueRef.current = [];
        loadedTrackRef.current = null;
      }),
    [],
  );

  // Drives load+autoplay on track changes nobody loaded yet: cold-load
  // hydration of a persisted queue, and index changes that did not go through
  // playTrack/next/prev (those load in the gesture, before the index moves).
  useEffect(() => {
    if (!backendReady) return;
    // A change the native player reported is already playing there; loading
    // it again would restart it (and echo the queue back).
    if (ownsQueue(backendKindRef, controllingRef) && fromNative()) return;
    // Already handed to the backend by the gesture that changed the track.
    // Loading it again aborted that load's play(): a pause/play flicker on
    // every change, and two loads (two error toasts) on desktop.
    if (!current || loadedTrackRef.current !== current.id) {
      // At the store's own entry: a restored queue that lists this song
      // twice must not start the Android player on the first copy.
      loadAndPlay(current, userInteracted.current, undefined, { at: usePlayerStore.getState().index });
    }
    // The native Android player records plays itself (car-initiated ones too).
    // A live station is not a song: never a play in history.
    // Nor does a device this one controls: the play is that device's.
    if (current && userInteracted.current && user && !ownsQueue(backendKindRef, controllingRef) && !isLiveTrack(current)) recordPlay.mutate(current);
    if (!current) {
      setIsPlaying(false);
      setPosition(0);
      setDuration(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendReady, current?.id]);

  /** The loop and next/prev rules live in lib/playback/queueNav. Everything,
   *  the queue and index included, is read at call time: two skips in one
   *  task (a guest session's batch of skip commands, media keys) used to both
   *  start from the last render's index and land on the same song. */
  const navState = useCallback(() => {
    const st = usePlayerStore.getState();
    return { queue: st.queue, index: st.index, loopMode: st.loopMode, context: st.context, baseCount: st.baseCount };
  }, []);

  /** Advance to the first playable track at/after `target` (walking by
   *  `step`, wrapping under loop-all), toasting whatever it skips over. Used
   *  by next/prev instead of jumping straight to `target` so an unavailable
   *  track never becomes "current" even for an instant. */
  /** Offline with nothing playable ahead. Still playing (a Next pressed
   *  mid-song): the song carries on and only the toast says why nothing
   *  happened. Stopped: a stall, remembered with the song to come back to.
   *  One toast per offline spell, whatever happens. */
  const stallOffline = useCallback((targetId: string | null) => {
    const b = backendRef.current;
    const stopped = !b || b.isPaused();
    logger.breadcrumb('playback', 'offline: nothing cached ahead', { trackId: targetId, stopped });
    if (!offlineToastShownRef.current) {
      offlineToastShownRef.current = true;
      toast(OFFLINE_STALL_TOAST);
    }
    if (stopped) {
      setIsPlaying(false);
      useAutoCacheStore.getState().setStalled(true, targetId);
    }
  }, [setIsPlaying]);

  const goTo = useCallback((target: number, step: 1 | -1, stallId?: string, opts?: { back?: boolean }) => {
    const st = usePlayerStore.getState();
    const ac = useAutoCacheStore.getState();
    // Moving on (Next, a natural advance, a tap in the queue) remembers the
    // song being left, for Previous. Going back (Previous itself) does not,
    // or a second Previous would bounce between the same two songs.
    const leaving = st.queue[st.index];
    const remember = (to: number) => {
      if (opts?.back || !leaving || to === st.index || isUnavailable(leaving)) return;
      setPlayed(rememberPlayed(playedRef.current, leaving.id));
    };
    // Offline, only a track with a copy on this device can play: walk past
    // the rest (not flagged, just out of reach). Nothing left means a stall
    // (see stallOffline); the connection coming back loads the song we
    // stopped at (see the effect below).
    if (!ac.online && !ownsQueue(backendKindRef, controllingRef)) {
      const cached = new Set(ac.adapter.entries().keys());
      const r = nextPlayableOffline(st.queue, target, step, st.loopMode === 'all', cached, pinnedIds());
      announce(skippedNotices(r.skipped));
      if (r.index < 0) {
        stallOffline(stallId ?? r.uncached[0]?.id ?? null);
        return;
      }
      if (ac.offlineStalled) ac.setStalled(false);
      if (r.uncached.length > 0) {
        logger.breadcrumb('playback', 'offline: skipped uncached', { count: r.uncached.length });
      }
      remember(r.index);
      loadAndPlay(st.queue[r.index], true, undefined, { at: r.index });
      setIndex(r.index);
      return;
    }
    const r = nextPlayable(st.queue, target, step, st.loopMode === 'all');
    announce(skippedNotices(r.skipped));
    if (r.index < 0) {
      toast.error("Nothing left to play: the songs left in the queue aren't available.");
      return;
    }
    remember(r.index);
    loadAndPlay(st.queue[r.index], true, undefined, { at: r.index });
    setIndex(r.index);
  }, [announce, loadAndPlay, setIndex, setPlayed, stallOffline]);

  // The current song failed while offline (useAvailabilityProbe): move to the
  // next song with a local copy; with none, stall on the failed song itself,
  // since that is the one to load again when the connection returns.
  useEffect(() => {
    offlineFailRef.current = (failed) => {
      const st = usePlayerStore.getState();
      const move = nextIndex({ queue: st.queue, index: st.index, loopMode: st.loopMode, context: st.context, baseCount: st.baseCount });
      if (!move) stallOffline(failed.id);
      else goTo(move.index, 1, failed.id);
    };
  }, [goTo, stallOffline]);

  // A prefetch the host answered 410: the song is gone before we get to it.
  // Grey it in the queue now (with the host's reason), so next/prev walk
  // past it and it never becomes "current" at all. No message yet: nothing
  // has been skipped. Stable (refs only), so the cache is not rebuilt.
  const onPrefetchGone = useCallback((id: string) => {
    const flag = (reason: string | null) => {
      if (flagQueueUnavailable(id, reason)) refreshFlaggedListsRef.current();
    };
    api.getTrackAvailability(id).then(({ reason }) => flag(reason), () => flag(null));
  }, []);
  useAutoCache({ backendRef, backendKind: initialKind, onGone: onPrefetchGone });

  // Back online: the badge clears, prefetching resumes (useAutoCache), and a
  // stall is undone by loading the song we stopped at, PAUSED: autoplay is
  // refused without a gesture, and a song starting on its own after minutes
  // of silence would be a surprise anyway. The listener presses play.
  useEffect(() => useAutoCacheStore.subscribe((s, prev) => {
    if (s.online === prev.online || !s.online) return;
    offlineToastShownRef.current = false;
    if (!s.offlineStalled) return;
    const id = s.stalledTrackId;
    s.setStalled(false);
    toast('Back online', { duration: 2500 });
    if (!id || ownsQueue(backendKindRef, controllingRef)) return;
    const st = usePlayerStore.getState();
    const i = st.queue.findIndex((t) => t.id === id);
    if (i < 0) return;
    logger.breadcrumb('playback', 'online: loading the stalled song paused', { trackId: id });
    // The stalled song may be the one that failed to load: its failed load
    // must not count as "already loaded".
    loadedTrackRef.current = null;
    loadAndPlay(st.queue[i], false);
    setIndex(i);
  }), [loadAndPlay, setIndex]);

  const next = useCallback(() => {
    userInteracted.current = true;
    // The native player owns the queue (and keeps playing when this WebView is
    // gone), so it decides what comes next: loop, radio tail and all.
    if (ownsQueue(backendKindRef, controllingRef)) { backendRef.current?.next?.(); return; }
    const move = nextIndex(navState());
    if (!move) {
      // The end of the queue, offline: radio cannot extend it, so say why
      // the music stopped.
      if (!useAutoCacheStore.getState().online) stallOffline(null);
      return;
    }
    // goTo, not loadAndPlay: it walks past anything unavailable before it
    // can become "current" even for an instant.
    goTo(move.index, 1);
  }, [goTo, navState, stallOffline]);

  const prev = useCallback(() => {
    userInteracted.current = true;
    // The native player keeps its own play history (PlayHistory.kt), so the
    // notification, the lock screen and the car go back the same way.
    if (ownsQueue(backendKindRef, controllingRef)) { backendRef.current?.prev?.(); return; }
    const b = backendRef.current;
    const st = usePlayerStore.getState();
    // The song actually played before this one, when the history has it
    // (lib/playback/queueNav, "Play history"); else the song above.
    const back = previousFromHistory(st.queue, st.index, playedRef.current);
    // A station has no start to go back to: Previous always means the
    // station before it, however long this one has played.
    const at = b && !isLiveTrack(st.queue[st.index]) ? b.getCurrentTime() : 0;
    const move = prevIndex(navState(), at, back?.index);
    if (!move) return;
    if ('restart' in move) {
      b?.seek(0);
      return;
    }
    // Popped only now that Previous really goes back (a restart keeps it);
    // nothing usable left on it means it is spent.
    if (back && move.index === back.index) setPlayed(back.history);
    else if (!back) setPlayed([]);
    goTo(move.index, -1, undefined, { back: true });
  }, [goTo, navState, setPlayed]);

  const playBack = useCallback((steps: number) => {
    userInteracted.current = true;
    // A device this one controls sends no history to go back through.
    if (controllingRef.current) return;
    const st = usePlayerStore.getState();
    // The native player goes back through its own history (the store has
    // what it sent): it is told the queue entry the list showed.
    if (backendKindRef.current === 'android') {
      const to = playedWalk(st.queue, st.index, st.played)[steps - 1];
      if (to) backendRef.current?.back?.(to.index);
      return;
    }
    const to = playedWalk(st.queue, st.index, playedRef.current)[steps - 1];
    if (!to) return;
    // Where Previous pressed `steps` times leaves the history: going back
    // never remembers the song being left.
    setPlayed(to.history);
    goTo(to.index, -1, undefined, { back: true });
  }, [goTo, setPlayed]);

  useEffect(() => {
    nextRef.current = next;
  }, [next]);
  useEffect(() => {
    prevRef.current = prev;
  }, [prev]);

  /** The song playing turned out to be gone (the host said so). Say why and
   *  move on, unless too many in a row have failed (then stop, and say that).
   *  At the end of the queue, radio (useRadioExtend) is already fetching a
   *  successor, since nothing playable is left: wait for it. */
  useEffect(() => { deadCurrentRef.current = (track, reason) => {
    const notice: UnplayableNotice = { trackId: track.id, title: track.title, kind: 'unavailable', reason, outcome: 'skipped' };
    failStreakRef.current += 1;
    if (failStreakRef.current >= MAX_FAILURES_IN_A_ROW) {
      failStreakRef.current = 0;
      awaitingRadioRef.current = null;
      setIsPlaying(false);
      announce([{ ...notice, outcome: 'gave-up' }]);
      return;
    }
    const st = usePlayerStore.getState();
    const move = nextIndex(navState());
    if (move && nextPlayable(st.queue, move.index, 1, st.loopMode === 'all').index >= 0) {
      announce([notice]);
      skipCrumb('next', 'error');
      nextRef.current();
      return;
    }
    if (radioCanExtend(st.loopMode) && st.radioHeldFor !== track.id) {
      awaitingRadioRef.current = notice;
      return;
    }
    announce([{ ...notice, outcome: 'stopped' }]);
  }; }, [announce, navState, setIsPlaying]);
  const onRadioExtended = useCallback((added: number, forTrackId: string) => {
    const waiting = awaitingRadioRef.current;
    if (!waiting) return;
    const st = usePlayerStore.getState();
    // The listener moved on while radio looked: nothing to wait for.
    if (st.queue[st.index]?.id !== waiting.trackId) {
      awaitingRadioRef.current = null;
      return;
    }
    // An answer for an earlier song, or one that found nothing playable yet.
    if (forTrackId !== waiting.trackId) return;
    awaitingRadioRef.current = null;
    if (added > 0 && nextPlayable(st.queue, st.index + 1, 1, false).index >= 0) {
      announce([waiting]);
      skipCrumb('next', 'error');
      nextRef.current();
    } else {
      announce([{ ...waiting, outcome: 'stopped' }]);
    }
  }, [announce]);
  // A device this one controls extends its own queue. On Android the page's
  // radio (ranked with history and likes) runs while the page is alive; the
  // native player's own radio sees it got there first and stays out
  // (EmberPlaybackService.fetchRadio), and covers the car and a closed app.
  useRadioExtend({ current: controlling ? null : current, queue, index, history, liked, context, loopMode, onExtended: onRadioExtended });

  // Discord presence: see DiscordPresence below (rendered as a child).
  const [discordHere, setDiscordHere] = useState<'page' | 'app' | null>(null);
  useEffect(() => setDiscordHere(androidOwnsDiscord() ? 'app' : 'page'), []);

  // Queue-owning backend (Android): whenever the store's queue changes from
  // THIS side (radio append, add to queue, a queue sheet edit), hand the new
  // queue over. A queue that came from native is skipped, or it would bounce,
  // and so is one playTrack has just handed over itself: both are this ref.
  // By identity, not by time: an edit made just after native moved to the
  // next song still has to reach it.
  useEffect(() => {
    // Not before the first load: the page's opening render would send the
    // saved queue here, and then the cold-start load sends it again.
    if (!backendReady || !ownsQueue(backendKindRef, controllingRef)) return;
    const b = backendRef.current;
    // The mirror of a device this one controls only changes by its
    // snapshots; a new list from here went over as setQueue already. What
    // is new here is "Add to queue": those songs go over as they are. Only
    // songs added here carry the mark, so a snapshot never echoes back.
    if (controllingRef.current) {
      const known = new Set(sentQueueRef.current ?? []);
      const added = queue.filter((t) => (t as QueuedTrack).queued && !known.has(t));
      sentQueueRef.current = queue;
      if (added.length && isRemoteBackend(b)) b.addToQueue(added);
      return;
    }
    if (!b?.setQueue || !current || queue === sentQueueRef.current) return;
    sentQueueRef.current = queue;
    b.setQueue(queue, index, usePlayerStore.getState().isPlaying);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue]);

  // The native Android player normalizes by itself (it moves between songs
  // without this page), so it only needs the setting.
  // Sent again when casting ends: a change made while the cast backend
  // (which has neither) was in charge never reached the local engine.
  useEffect(() => {
    backendRef.current?.setNormalize?.(normalizeVolume);
  }, [backendReady, initialKind, normalizeVolume, casting, controlling]);

  // The equalizer, on every engine: web audio builds its filters the first
  // time it is switched on, the desktop engine and the Android player keep
  // it natively across songs. Sent again when the engine changes (a native
  // engine that fell back to web audio). A phone on web audio only applies
  // it once it was chosen there (lib/playback/eqDevice).
  const equalizer = useSettingsStore((s) => s.equalizer);
  const eqChosenHere = useSettingsStore((s) => s.eqChosenHere);
  useEffect(() => {
    backendRef.current?.setEq?.(eqForDevice(equalizer, eqNeedsConsent(initialKind), eqChosenHere));
    // `casting`: the local engine is back when a cast ends, and a change made
    // while casting went to the cast backend, which has no equalizer.
  }, [backendReady, initialKind, equalizer, eqChosenHere, casting, controlling]);

  // The shuffle button, for the native Android player: the queue it
  // reorders goes over with setQueue (above); native keeps the flag, which
  // the car's Shuffle button shows, and the order to go back to. A change
  // native reported itself is not sent back (the backend drops it).
  // A new list shuffled while shuffle was already on sends its own order.
  // Off from a page that never had the order (the car shuffled before it
  // opened) asks native to put the queue back; any other off must not, or
  // a new list would be put in the old one's order.
  const shuffleOn = usePlayerStore((s) => s.shuffle);
  const orderBackup = usePlayerStore((s) => s.orderBackup);
  const lastShuffle = useRef<{ on: boolean; hadOrder: boolean }>({ on: false, hadOrder: false });
  useEffect(() => {
    if (!backendReady) return;
    const prev = lastShuffle.current;
    lastShuffle.current = { on: shuffleOn, hadOrder: !!orderBackup };
    const restore = !shuffleOn && prev.on && !prev.hadOrder;
    backendRef.current?.setShuffle?.(shuffleOn, shuffleOn && orderBackup ? orderBackup.map((t) => t.id) : undefined, restore);
  }, [backendReady, shuffleOn, orderBackup]);

  // The native Android player repeats (or stops at the end) by itself, so
  // it has to be told the loop mode. Other backends have no setLoop: the
  // provider applies the mode itself in onEnded and next/prev.
  useEffect(() => {
    backendRef.current?.setLoop?.(loopMode);
  }, [backendReady, loopMode, controlling]);

  // Web audio and the desktop engine play one song at a time: when the song
  // playing is also the next one (loop-one, loop-all over one song), they
  // loop it themselves, from the audio they hold. Waiting for `ended` and
  // seeking back left a gap, and on web audio the play() after that seek
  // loaded the whole song again. Re-sent when the engine changes (the
  // desktop app falling back to web audio, a cast session ending).
  const repeatOne = usePlayerStore((s) =>
    repeatsCurrent({ queue: s.queue, index: s.index, loopMode: s.loopMode, context: s.context, baseCount: s.baseCount }),
  );
  useEffect(() => {
    backendRef.current?.setRepeatOne?.(repeatOne);
  }, [backendReady, repeatOne, initialKind, casting, controlling]);

  // The Android backend's setRemoteCommands/setMetadata are no-ops: the native
  // Media3 session owns the lock screen and the car, so this registers nothing
  // twice.
  useRemoteCommands({ backendRef, backendReady, engine: initialKind, current, nextRef, prevRef });

  const seek = useCallback((sec: number) => {
    // A live station has nowhere to seek to.
    const st = usePlayerStore.getState();
    if (isLiveTrack(st.queue[st.index])) return;
    backendRef.current?.seek(sec);
  }, []);

  // Practice speed (the tab page). Kept here so a swap to web audio (a
  // native engine that failed) carries it over.
  const [rate, setRateState] = useState(1);
  const setRate = useCallback((next: number) => {
    const r = Number.isFinite(next) && next > 0 ? next : 1;
    setRateState(r);
    backendRef.current?.setRate?.(r);
  }, []);
  useEffect(() => {
    backendRef.current?.setRate?.(rate);
    // Only on a new engine: setRate itself applies every change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendReady, initialKind]);
  const canSetRate = (initialKind === 'web' || initialKind === 'capacitor') && !casting && !controlling;

  const playTrack = useCallback((
    track: Track,
    list?: Track[],
    nextContext?: PlaybackContext | null,
    opts?: { autoplay?: boolean; startAt?: number },
  ) => {
    userInteracted.current = true;
    // Tapping a search result plays just that song then flows into radio, not
    // the variant-heavy results list. Other contexts queue their whole list.
    const isSearch = nextContext?.type === 'search';
    const queueList = !isSearch && list && list.length ? list : [track];
    let i = queueList.findIndex((t) => t.id === track.id);
    if (i < 0) i = 0;

    // Tapped track is already known dead: hop to the next playable one in
    // this same list instead of loading a track we know will fail.
    if (isUnavailable(track)) {
      const r = nextPlayable(queueList, Math.max(i, 0), 1, false);
      if (r.index < 0) {
        toast.error(`Couldn't play "${track.title}": ${reasonPhrase(track.unavailableReason)}.`);
        return;
      }
      announce(skippedNotices(r.skipped));
      track = queueList[r.index];
      i = r.index;
    }

    // Synchronously start so the user-gesture token survives (React 19 effects
    // are async).
    const context: PlaybackContext = nextContext ?? { type: 'single' };
    // Play history (what Previous goes back to): a tap on another song of
    // the list already playing (the same songs in the same order at the top
    // of the queue, songs added with "Add to queue" aside) is a jump within
    // it, so the song being left is remembered. Any other list is a new
    // queue, with a fresh history.
    const before = usePlayerStore.getState();
    const isQueued = (t: Track) => !!(t as QueuedTrack).queued;
    const listed = before.queue.filter((t) => !isQueued(t));
    const sameList = listed.length >= queueList.length
      && queueList.every((t, k) => listed[k]?.id === t.id);
    const leaving = before.queue[before.index];
    if (!sameList) setPlayed([]);
    else if (leaving && leaving.id !== track.id && !isUnavailable(leaving)) {
      setPlayed(rememberPlayed(playedRef.current, leaving.id));
    }
    // Within the same list, songs queued by hand and not played yet stay
    // next, after the song tapped (Spotify's way).
    const handQueued = sameList ? before.queue.filter((t, k) => k > before.index && isQueued(t)) : [];
    const queue = handQueued.length ? [...queueList.slice(0, i + 1), ...handQueued, ...queueList.slice(i + 1)] : queueList;
    // Size of the curated list, before radio extends it.
    const baseCount = queue.length;
    loadAndPlay(track, opts?.autoplay ?? true, { list: queue, context, baseCount }, { at: i, ...(opts?.startAt !== undefined ? { startAt: opts.startAt } : {}) });
    if (!sameList) queueCrumb(context, queue.length, i);
    usePlayerStore.setState({
      queue,
      index: i,
      context,
      baseCount,
      // A new queue invalidates any shuffle snapshot, without this, turning
      // shuffle off later would restore a PREVIOUS list's order. Callers that
      // want a shuffled start (the playlist Shuffle button) set it right after.
      shuffle: false,
      orderBackup: null,
      radioHeldFor: null,
    });
    // loadAndPlay (above) already records a 'load' breadcrumb with track id +
    // source, and the backend's onPlay event records 'play' once it actually
    // starts: logging 'play' here too would be a third, earlier copy of the
    // same transition.
  }, [announce, loadAndPlay, setPlayed]);

  // The Android app's resume note (above), once the engine is up.
  useEffect(() => {
    if (!backendReady || !appResume) return;
    setAppResume(null);
    const st = usePlayerStore.getState();
    if (st.queue[appResume.index]?.id !== appResume.trackId) return;
    resumeStartRef.current = appResume.positionSec ? { trackId: appResume.trackId, sec: appResume.positionSec } : null;
    logger.breadcrumb('playback', 'resumed after an app update', { trackId: appResume.trackId });
    playAtRef.current?.(appResume.index);
  }, [backendReady, appResume]);

  const playAt = useCallback((i: number) => {
    userInteracted.current = true;
    const st = usePlayerStore.getState();
    if (i < 0 || i >= st.queue.length) return;
    // The device this one controls moves to that entry of its own queue.
    const b = backendRef.current;
    if (controllingRef.current && isRemoteBackend(b)) {
      b.playAt(i);
      return;
    }
    // goTo walks past an unavailable song (and, offline, one with no copy
    // here), exactly like Next does.
    goTo(i, 1);
  }, [goTo]);

  useEffect(() => {
    playAtRef.current = playAt;
  }, [playAt]);

  useKeyboardShortcuts({ backendRef });

  // b.play()/b.pause() both fire the backend's onPlay/onPause, which is
  // where the 'play'/'pause' breadcrumbs are recorded (see the events object
  // above): logging here too would double them for every manual toggle.
  const toggle = useCallback(() => {
    userInteracted.current = true;
    const b = backendRef.current;
    if (!current || !b) return;
    if (b.isPaused()) {
      b.play();
    } else {
      b.pause();
    }
  }, [current]);

  const setVolume = useCallback(
    (v: number) => setStoreVolume(Math.max(0, Math.min(1, v))),
    [setStoreVolume],
  );

  // The listener's own play, pause, next, previous and picks answer the
  // bar's message about a song that could not play, so it gives way to the
  // song (and a stop that waited for them is over). Only these: the
  // provider's own skips past a dead song call the plain versions, which
  // must not wipe the "Skipped" they have just put up.
  const userPlayTrack = useCallback((track: Track, list?: Track[], nextContext?: PlaybackContext | null) => {
    dismissUnplayable();
    // A new queue: what could not play in the old one is not about it.
    clearCouldntPlay();
    playTrack(track, list, nextContext);
  }, [playTrack]);
  const startRadio = useCallback((track: Track) => {
    // Loop-all wraps the queue instead of extending it, so radio would never
    // start: turn it off (loop-one keeps its meaning).
    if (usePlayerStore.getState().loopMode === 'all') usePlayerStore.getState().setLoopMode('off');
    const same = controllingRef.current ? null : radioFromCurrent(usePlayerStore.getState(), track);
    if (!same) {
      userPlayTrack(track, [track], { type: 'single' });
      return;
    }
    dismissUnplayable();
    clearCouldntPlay();
    setPlayed([]);
    usePlayerStore.setState({ ...same, context: { type: 'single' } });
  }, [userPlayTrack, setPlayed]);
  const userPlayAt = useCallback((i: number) => { dismissUnplayable(); playAt(i); }, [playAt]);
  const userPlayBack = useCallback((steps: number) => { dismissUnplayable(); playBack(steps); }, [playBack]);
  const userToggle = useCallback(() => { dismissUnplayable(); toggle(); }, [toggle]);
  const userNext = useCallback(() => { dismissUnplayable(); skipCrumb('next', 'user'); next(); }, [next]);
  const userPrev = useCallback(() => { dismissUnplayable(); skipCrumb('previous', 'user'); prev(); }, [prev]);
  const retry = useCallback(() => {
    dismissUnplayable();
    userInteracted.current = true;
    const st = usePlayerStore.getState();
    const track = st.queue[st.index];
    if (!track) return;
    // The native player keeps the song it failed on and reloads it itself,
    // with the same retry mark as below.
    if (ownsQueue(backendKindRef, controllingRef)) {
      const b = backendRef.current;
      if (b?.retry) b.retry();
      else b?.play();
      return;
    }
    loadAndPlay(track, true, undefined, { listenerRetry: true });
  }, [loadAndPlay]);

  // Playback moved on without the app's buttons (the lock screen, the car,
  // the native player): a message that stopped the music is over once
  // another song is current or the music starts again.
  const wasPlayingRef = useRef(isPlaying);
  const currentId = current?.id ?? null;
  useEffect(() => {
    const started = isPlaying && !wasPlayingRef.current;
    wasPlayingRef.current = isPlaying;
    settleUnplayable(currentId, started);
  }, [currentId, isPlaying]);

  // Controlling playback on the account's other devices (lib/remote).
  // This device's heartbeat, while it is the one that plays: other devices
  // see what plays here and their commands come back with the answer.
  const linkActionsRef = useRef<RemoteLinkActions | null>(null);
  useLayoutEffect(() => {
    linkActionsRef.current = {
      play: () => {
        userInteracted.current = true;
        const st = usePlayerStore.getState();
        if (st.queue[st.index]) backendRef.current?.play();
      },
      pause: () => backendRef.current?.pause(),
      next: () => { skipCrumb('next', 'user', 'remote'); nextRef.current(); },
      prev: () => { skipCrumb('previous', 'user', 'remote'); prevRef.current(); },
      seek,
      playAt,
      playTrack: (track, list, ctx) => {
        dismissUnplayable();
        clearCouldntPlay();
        playTrack(track, list, ctx);
      },
      // A queue another device sent (a move, a tap there): exactly that
      // list, from that entry, with its context, where it said, playing or
      // not. Not playTrack: that keeps one song of a search and turns
      // shuffle off.
      playQueue: (tracks, index, ctx, o) => {
        const track = tracks[index];
        if (!track) return;
        userInteracted.current = true;
        dismissUnplayable();
        clearCouldntPlay();
        setPlayed([]);
        const st = usePlayerStore.getState();
        const context: PlaybackContext = ctx ?? { type: 'single' };
        const baseCount = tracks.length;
        loadAndPlay(track, o.autoplay, { list: tracks, context, baseCount }, { at: index, startAt: o.startAt });
        queueCrumb(context, tracks.length, index, 'remote');
        // Shuffle stays as it was here; turning it off keeps this order.
        usePlayerStore.setState({ queue: tracks, index, context, baseCount, orderBackup: st.shuffle ? tracks.slice() : null });
      },
    };
  });
  useRemoteLink({ enabled: !!user && backendReady && !controlling, identity, actionsRef: linkActionsRef });
  // The other devices: on open (and back from hidden) a device that plays
  // nothing starts controlling the one that plays.
  const onAttach = useCallback((id: string) => startControlling(id), [startControlling]);
  const onDetach = useCallback(() => stopControlling(), [stopControlling]);
  // Busy here (no attaching): music in the store, the engine itself not
  // paused, or a native Android player that has not said yet what it is
  // doing (at a cold start it may be playing for the lock screen or the car).
  const localPlaying = useCallback(() => {
    if (controllingRef.current) return false;
    if (backendKindRef.current === 'android' && !engineHeardRef.current) return true;
    const b = localEngine();
    return usePlayerStore.getState().isPlaying || (!!b && !b.isPaused());
  }, [localEngine]);
  useRemoteDevices({ enabled: !!user && backendReady, me: identity?.deviceId ?? null, localPlaying, onAttach, onDetach });

  const value = useMemo<PlayerControls>(
    () => ({
      current, isPlaying, duration, queue, index, context,
      playTrack: userPlayTrack, startRadio, playAt: userPlayAt, playBack: userPlayBack, toggle: userToggle, next: userNext, prev: userPrev,
      seek, setVolume, rate, setRate, canSetRate, retry, moveTo, moveHere,
    }),
    [current, isPlaying, duration, queue, index, context, userPlayTrack, startRadio, userPlayAt, userPlayBack, userToggle, userNext, userPrev, seek, setVolume, rate, setRate, canSetRate, retry, moveTo, moveHere],
  );

  // Pranks (admin only, never announced) sit beside the tree rather than in
  // this component, so their store reads don't re-render the whole player.
  return (
    <PlayerContext.Provider value={value}>
      <PrankReceiver backendRef={backendRef} engineRef={backendKindRef} onDuck={setDuck} />
      {discordHere === 'page' && <DiscordPresence current={current} isPlaying={isPlaying} />}
      {discordHere === 'app' && <AndroidDiscordSwitch />}
      {/* Songs that could not play, said once for screen readers; the bar
          and the full-screen player show it (components/player/UnplayableMessage). */}
      <UnplayableAnnouncer />
      {children}
    </PlayerContext.Provider>
  );
}

/** Discord presence, in a child of its own: it watches the playhead for
 *  seeks, so only this empty component re-renders several times a second,
 *  never the provider. */
function DiscordPresence({ current, isPlaying }: { current: Track | null; isPlaying: boolean }) {
  const position = usePlayerStore((s) => s.position);
  const duration = usePlayerStore((s) => s.duration);
  useDiscordPresence({ current, isPlaying, position, duration });
  return null;
}

/** In the Android app the player service publishes the card by itself:
 *  the page only hands down the switch, with no playhead and no station
 *  song poll. */
function AndroidDiscordSwitch() {
  useAndroidDiscordSwitch();
  return null;
}

export function usePlayer() {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be used inside PlayerProvider');
  return ctx;
}

/** The playhead, for the views that show it. Not part of usePlayer: it is
 *  reported several times a second while audio plays, and every usePlayer
 *  reader (each track list page among them) re-rendered with it. The volume
 *  is not either (a slider drag is as busy): read the store for it. */
export function usePlayerPosition(): number {
  const frozen = useContext(PlayheadFrozenContext);
  const last = useRef(0);
  // Frozen (a closed view): the selector answers the last value, so the
  // store's reports re-render nothing; open again, it reads the live one.
  const position = usePlayerStore((s) => (frozen ? last.current : s.position));
  last.current = position;
  return position;
}
