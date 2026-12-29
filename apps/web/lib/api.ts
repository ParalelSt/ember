import type { AlbumDetail, ArtistPayload, CollectionTrack, LiveCarlist, MyUpload, Playlist, SessionState, Track } from '@/types/track';
import type { AddPosition } from '@/lib/carlist';
import { MAX_BULK, type CopyOutcome } from '@/lib/playlistCopy';
import type { CandidatePerson, CollabState, InvitePreview } from '@/lib/collab';
import { logger } from '@/lib/logger/client';
import { logPath } from '@/lib/logger/shape';
import { isPublicPage } from '@/lib/publicPaths';
import { sessionExpired } from '@/lib/sessionExpired';
import { GATEWAY_STATUSES, NO_ANSWER_MESSAGE, connectionOk } from '@/lib/connectionBlip';
import { noteRequestFailed, noteServerAnswered } from '@/stores/useConnectivity';
import { markEmberUpdating } from '@/lib/emberUpdating';
import { clipSearchQuery } from '@/lib/searchLimits';
import type { ImportItem, ImportJob, InspectResult, JobKind } from '@/lib/import/types';
import type { TransferPreview } from '@/app/api/import/upload/route';
import type { FlowState as GoogleFlowState, GooglePreview } from '@/lib/import/google/flows';
import type { TabSummary } from '@/lib/tabSources';
import type { RadioStation, StationSong } from '@/lib/radio/station';
import type { NativeDevice } from '@/lib/logger/nativeLog';
import type { NativeSurface } from '@/lib/logger/types';
import type { PublicAdminHealthPayload, HealthRange } from '@/lib/health/publicPayload';
import type { DevicePlatform } from '@/lib/versions/label';
import type { TabTiming } from '@/lib/tabSync';
import type { ChartPayload, ChartsPayload } from '@/lib/chartsView';
import type { MixPayload, MixesPayload } from '@/lib/mixesView';
import type { NewReleasesPayload } from '@/lib/newReleasesView';
import type { StoredPlugins } from '@/lib/pluginSettings';
import type { NavPatch, NavPrefs } from '@/lib/navPlaylists';
import type { PresetId, ThemeDoc, ThemeInputs } from '@/lib/theme/model';
import type { SavedTheme, ThemeSelection, ThemesList } from '@/lib/theme/saved';
import type {
  PrankAck,
  PrankLogEntry,
  PrankParams,
  PrankPerson,
  PrankRow,
  PrankSchedule,
  PrankSound,
  PrankSoundKind,
  PresenceReport,
} from '@/lib/pranks/types';
import type { BeatAnswer, BeatBody, CommandBody, StateAnswer } from '@/lib/remote/types';
import type { SearchChunk } from '@/lib/search/types';

/** One device of a member on the admin Users page (lib/versions/store.ts). */
export interface AdminDevice {
  id: string;
  platform: DevicePlatform;
  shellVersion: string | null;
  webVersion: string | null;
  lastSeen: string;
  newestShell: string | null;
  newestWeb: string | null;
  shellBehind: boolean;
  webBehind: boolean;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  isAdmin: boolean;
  created: string;
  devices: AdminDevice[];
}

export interface AdminTrack extends Track {
  /** PocketBase internal record id, used in admin PATCH / DELETE URLs. */
  recordId: string;
  /** An uploaded song whose upload was deleted: the catalog row is kept
   *  (playlists may hold it) but there is nothing left to stream. */
  missing?: true;
}

export interface AdminInvite {
  id: string;
  email: string;
  created: string;
}

/** GET /api/admin/native-log: the phone app's player log per device. */
export interface AdminNativeLog {
  since: number;
  hours: 24 | 48;
  devices: NativeDevice[];
}

/** GET /api/admin/backups (lib/backups.ts). */
export interface AdminBackupsStatus {
  backups: { name: string; size: number; modified: string; auto: boolean }[];
  /** Null when PocketBase's settings could not be read. */
  schedule: { cron: string; keep: number; s3: boolean } | null;
  /** Free space on pb_data's disk; null when the OS will not say. */
  disk: { free: number; total: number; low: boolean } | null;
  memberFiles: { files: number; bytes: number };
}

// Cookies handle auth (PocketBase `pb_auth` cookie), no manual Bearer headers.
// API_BASE stays empty for the web build (same-origin); a Capacitor/native
// shell can set NEXT_PUBLIC_API_BASE_URL to the server's URL.
export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE_URL ?? '').replace(/\/+$/, '');
export const apiUrl = (relPath: string) => `${API_BASE}${relPath}`;

interface ReqOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** Statuses that are an answer, not a fault (a cap reached, a refusal
   *  with reasons): logged as a warning, so they never trigger a silent
   *  crash report. The error still throws, carrying the response body. */
  expected?: number[];
  /** A background write nobody waits on (the play history record, Discord
   *  presence): retried on a network failure like a GET, and a final
   *  failure is only a warning, never an automatic bug report. */
  background?: boolean;
}

/** Waits before each retry of a request that got no HTTP answer at all (a
 *  connection blip). Only GETs and background writes retry: a retried POST
 *  could apply twice. */
export const NETWORK_RETRY_DELAYS_MS = [300, 1000];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A body that is not JSON. */
const UNREADABLE = Symbol('unreadable');

const isAbort = (e: unknown, signal?: AbortSignal) =>
  !!signal?.aborted || (e instanceof Error && e.name === 'AbortError');

/** What a call that got no answer from Ember met, for its log entry: the
 *  status of whatever answered in Ember's place (`answered`: the Funnel's
 *  502 while Ember restarts, a Wi-Fi sign-in page's 200), or the browser's
 *  own error when nothing answered at all (`error`: DNS, TLS, a dropped
 *  socket), plus how long the attempt took (`ms`: a quick refusal or a
 *  stall), and whether the page was in the background. Without these an
 *  outage report could not tell a stopped server from a phone that could
 *  not get out (reports 2026-11-13 and 2026-11-21). */
function failureCause(failure: unknown, startedAt: number): Record<string, unknown> {
  const out: Record<string, unknown> = { ms: Math.round(performance.now() - startedAt) };
  const answered = (failure as { answered?: unknown } | null)?.answered;
  if (typeof answered === 'number') out.answered = answered;
  else if (failure instanceof Error) out.error = `${failure.name}: ${failure.message}`;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') out.hidden = true;
  return out;
}

/** The thrown error for an HTTP failure: logged (a warning for answers
 *  like 401/429 or `expected`, an error otherwise), carrying `status` and
 *  the body, and a 401 sends the browser to sign in. */
function httpFailure(res: Response, data: unknown, method: string, path: string, expected?: number[]): Error {
  const err = (data !== UNREADABLE && data && typeof data === 'object' ? data : { error: res.statusText }) as { error?: string };
  // proxy.ts stamps every response with x-request-id; surfacing it here
  // lets triage line up this client-side entry with the matching
  // server-side withRequestLog entry for the same request.
  const reqId = res.headers.get('x-request-id') || undefined;
  // Query values (search text) never go into the ring: only their keys.
  const logged = logPath(path);
  const entry = { method, path: logged, status: res.status, body: err.error, reqId };
  // A 401 is an answer too (the session is gone), not a fault: as an error
  // it sent an automatic bug report per call (bughunt V5). So is a 429:
  // the route's own limit said no, which the server logs as a warning too
  // (withRequestLog).
  if (res.status === 401 || res.status === 429 || expected?.includes(res.status)) logger.warn('api', `${method} ${logged} → ${res.status}`, entry);
  else logger.error('api', `${method} ${logged} → ${res.status}`, entry);
  // Attach the HTTP status so callers can branch on it (e.g. 409 = already
  // in the playlist → a friendly toast instead of the raw server text).
  const error = new Error(err.error || `Request failed: ${res.status}`) as Error & { status?: number; body?: unknown };
  error.status = res.status;
  error.body = err;
  // The session expired or was never there (proxy.ts answers unauth /api/*
  // with this same 401 JSON, see bughunt W05): drop it, so every other
  // signed-in fetch stops (bughunt V5), and send the browser to sign in
  // rather than let every caller handle it. Public pages (/auth itself,
  // /track, /privacy, /terms) stay where they are: they work signed out.
  if (res.status === 401 && typeof window !== 'undefined') {
    sessionExpired();
    if (!isPublicPage(window.location.pathname)) {
      const next = window.location.pathname + window.location.search;
      window.location.href = `/auth?next=${encodeURIComponent(next)}`;
    }
  }
  return error;
}

async function req<T>(path: string, { method = 'GET', body, signal, expected, background }: ReqOptions = {}): Promise<T> {
  let res: Response;
  let data: unknown;
  // A FormData body carries its own multipart boundary: setting the header
  // by hand would strip it and the upload would arrive unreadable.
  const form = body instanceof FormData;
  const retryDelays = method === 'GET' || background ? NETWORK_RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    let updatingResponse = false;
    const startedAt = performance.now();
    try {
      res = await fetch(`${API_BASE}/api${path}`, {
        method,
        headers: body && !form ? { 'Content-Type': 'application/json' } : undefined,
        body: form ? (body as FormData) : body ? JSON.stringify(body) : undefined,
        credentials: 'include',
        signal,
      });
      updatingResponse = res.status === 503 && res.headers.get('x-ember-updating') === '1';
      // A body that stopped arriving is a network failure (thrown on); one
      // that arrived but is not JSON came from something else.
      data = await res.json().catch((e: unknown) => {
        if (e instanceof SyntaxError) return UNREADABLE;
        throw e;
      });
      if (updatingResponse) {
        markEmberUpdating();
        throw Object.assign(new Error('Ember is updating'), { status: 503, emberUpdating: true });
      }
      // Ember answers every call with JSON. A success that is not JSON (a
      // Wi-Fi sign-in page answering in its place), or a gateway status
      // without it (the Tailscale
      // Funnel while Next restarts), is no answer from the server: as one
      // it showed "Unexpected token '<'" in toasts, sent a bug report per
      // call, and told the offline player the server was back.
      if (data !== UNREADABLE || !(res.ok || GATEWAY_STATUSES.includes(res.status))) break;
      // `answered`: something did answer (a server restart, a sign-in
      // page), which the player tells apart from being offline.
      failure = Object.assign(new Error(NO_ANSWER_MESSAGE), { answered: res.status });
    } catch (e) {
      failure = e;
    }
    if (updatingResponse) {
      markEmberUpdating();
      throw Object.assign(new Error('Ember is updating'), { status: 503, emberUpdating: true });
    }
    // Network-level failure (offline, DNS, CORS, a dropped connection, no
    // answer from Ember), or the caller aborting, which is never retried.
    // `network` tells autoReport this is a possible blip, not a fault on its
    // own.
    const aborted = isAbort(failure, signal);
    const logged = logPath(path);
    const entry = { method, path: logged, network: !aborted, ...failureCause(failure, startedAt) };
    if (!aborted && attempt < retryDelays.length) {
      logger.warn('api', `${method} ${logged} network error, retrying`, { ...entry, attempt: attempt + 1 });
      await sleep(retryDelays[attempt]);
      continue;
    }
    if (background) {
      logger.warn('api', `${method} ${logged} network error`, entry);
    } else {
      logger.error('api', `${method} ${logged} network error`, entry, failure as Error);
    }
    // No answer after the retries: the connectivity store checks whether
    // Ember is down or the device is offline (stores/useConnectivity).
    if (!aborted) noteRequestFailed();
    throw failure;
  }
  // Any HTTP answer, even an error status, means the connection is back.
  connectionOk();
  noteServerAnswered();
  if (!res.ok) throw httpFailure(res, data, method, path, expected);
  return data as T;
}

/** Like req, but silent: no client log entry on failure. The target's side
 *  of pranks goes through this, so nothing on their device (console, bug
 *  reports) ever mentions one. */
async function quiet<T>(path: string, { method = 'GET', body }: ReqOptions = {}): Promise<T> {
  const res = await fetch(`${API_BASE}/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'include',
  });
  if (!res.ok) {
    if (res.status === 401) sessionExpired();
    const secs = Number(res.headers.get('retry-after'));
    throw Object.assign(new Error(`Request failed: ${res.status}`), {
      status: res.status,
      retryAfterMs: Number.isFinite(secs) && secs > 0 ? secs * 1000 : null,
    });
  }
  return (await res.json()) as T;
}

/** Like quiet, for the remote control's polls and commands: no log entry
 *  per failed poll, but the error keeps the server's sentence (a 409 says
 *  which device is not reachable), the status and Retry-After. */
async function remoteCall<T>(path: string, { method = 'GET', body, signal }: ReqOptions = {}): Promise<T> {
  const res = await fetch(`${API_BASE}/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'include',
    signal,
  });
  const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
  if (!res.ok) {
    if (res.status === 401) sessionExpired();
    const secs = Number(res.headers.get('retry-after'));
    const message = typeof data?.error === 'string' ? data.error : `Request failed: ${res.status}`;
    throw Object.assign(new Error(message), {
      status: res.status,
      retryAfterMs: Number.isFinite(secs) && secs > 0 ? secs * 1000 : null,
    });
  }
  return data as T;
}

/** A file goes as multipart so it is never turned into a JSON string;
 *  pasted text goes as plain JSON. */
/** One page of Liked songs (GET /api/likes?page=), newest first, and the
 *  size of the whole list. */
export interface LikedPage {
  tracks: CollectionTrack[];
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
}

/** Which songs of a pasted link the person has already liked. */
export interface LinkLikedCounts {
  count: number;
  sample: { title: string; artist: string }[];
  newSample: { title: string; artist: string }[];
}

/** The bulk routes take MAX_BULK songs a request (Select all on a long
 *  Liked songs picks more): the rest follow in order, one request at a
 *  time, and the answers add up. */
async function inBatches(tracks: Track[], send: (batch: Track[]) => Promise<CopyOutcome>): Promise<CopyOutcome> {
  if (tracks.length <= MAX_BULK) return send(tracks);
  const out: CopyOutcome = { added: 0, skipped: [] };
  for (let i = 0; i < tracks.length; i += MAX_BULK) {
    const r = await send(tracks.slice(i, i + MAX_BULK));
    out.added += r.added;
    out.skipped.push(...r.skipped);
  }
  return out;
}

/** A pasted link's refusals that are answers (lib/sources/spotify.ts and
 *  the YouTube Music playlist reader): not a playlist, private, gone, or
 *  nothing in it to import. */
const LINK_REFUSALS = [400, 403, 404, 422];

function transferBody(input: {
  file?: File;
  text?: string;
  destination?: JobKind;
  skipLiked?: boolean;
}): FormData | { text: string; destination?: JobKind; skipLiked?: true } {
  if (!input.file) {
    return {
      text: input.text ?? '',
      ...(input.destination ? { destination: input.destination } : {}),
      ...(input.skipLiked ? { skipLiked: true as const } : {}),
    };
  }
  const form = new FormData();
  form.append('file', input.file);
  if (input.destination) form.append('destination', input.destination);
  if (input.skipLiked) form.append('skipLiked', '1');
  return form;
}

/** The streamed search: GET /api/search?stream=1, read one JSON line at a
 *  time and handed over as each arrives (uploads, artists, songs, videos,
 *  done). A JSON answer instead (the empty-query Trending list, or an older
 *  server that does not stream) comes out as one `legacy` chunk, so either
 *  way the caller gets chunks. Errors throw like `req`'s (status attached,
 *  429 a warning, 401 to sign in); a connection that drops before anything
 *  arrived is tried again like a GET. */
export async function* searchStream(q: string, signal?: AbortSignal): AsyncGenerator<SearchChunk> {
  const path = `/search?q=${encodeURIComponent(clipSearchQuery(q ?? ''))}&stream=1`;
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    const startedAt = performance.now();
    try {
      res = await fetch(`${API_BASE}/api${path}`, { credentials: 'include', signal });
      break;
    } catch (e) {
      const aborted = isAbort(e, signal);
      const logged = logPath(path);
      const entry = { method: 'GET', path: logged, network: true, ...failureCause(e, startedAt) };
      if (!aborted && attempt < NETWORK_RETRY_DELAYS_MS.length) {
        logger.warn('api', `GET ${logged} network error, retrying`, { ...entry, attempt: attempt + 1 });
        await sleep(NETWORK_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      if (!aborted) logger.error('api', `GET ${logged} network error`, entry, e as Error);
      throw e;
    }
  }
  connectionOk();
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.includes('ndjson')) {
    const data = await res.json().catch((e: unknown) => {
      if (e instanceof SyntaxError) return UNREADABLE;
      throw e;
    });
    if (!res.ok) throw httpFailure(res, data, 'GET', path);
    if (data === UNREADABLE) throw Object.assign(new Error(NO_ANSWER_MESSAGE), { answered: res.status });
    yield { type: 'legacy', tracks: (data as { tracks?: Track[] }).tracks ?? [] };
    return;
  }
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffered += decoder.decode(value, { stream: !done });
      const lines = buffered.split('\n');
      buffered = done ? '' : (lines.pop() ?? '');
      for (const line of lines) if (line.trim()) yield JSON.parse(line) as SearchChunk;
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

export const api = {
  /** A pasted paragraph is cut to what the route takes, rather than
   *  refused with a 400 that read as "search failed". */
  search: (q: string) =>
    req<{ tracks: Track[] }>(`/search?q=${encodeURIComponent(clipSearchQuery(q ?? ''))}`),
  /** The search UI's streamed search (see searchStream above). */
  searchStream: (q: string, signal?: AbortSignal) => searchStream(q, signal),
  getTrending: () =>
    req<{ tracks: Track[]; title: string | null; country: string; fetchedAt: string | null; stale: boolean }>('/youtube/trending'),
  getCharts: () => req<ChartsPayload>('/charts'),
  getNewReleases: () => req<NewReleasesPayload>('/new-releases'),
  getChart: (slug: string) => req<ChartPayload>(`/charts/${encodeURIComponent(slug)}`, { expected: [404] }),
  getMixes: () => req<MixesPayload>('/mixes'),
  getMix: (key: string) => req<MixPayload>(`/mixes/${encodeURIComponent(key)}`, { expected: [404] }),
  // 502/503/504: the Python helper failing (the server logs why at error).
  // Newer hosts answer the chart instead; an older one, or a failure of the
  // chart too, is an outside failure radio gets past, not a bug report.
  getRecommended: (seedSourceId?: string) =>
    req<{ tracks: Track[] }>(`/youtube/recommended${seedSourceId ? `?seed=${encodeURIComponent(seedSourceId)}` : ''}`, { expected: [502, 503, 504] }),
  // 404 (and 400, an id that is not one) is an answer: the page says
  // "not found" (BrowseError, the shared track page), not a fault.
  getArtist: (channelId: string) =>
    req<ArtistPayload>(`/youtube/artist/${encodeURIComponent(channelId)}`, { expected: [400, 404] }),
  getAlbum: (browseId: string) => req<AlbumDetail>(`/youtube/album/${encodeURIComponent(browseId)}`, { expected: [400, 404] }),
  getTrack: (videoId: string) =>
    req<{ track: Track }>(`/youtube/track/${encodeURIComponent(videoId)}`, { expected: [400, 404] }),
  getTrackAvailability: (id: string) =>
    req<{ unavailable: boolean; reason: string | null }>(`/tracks/${encodeURIComponent(id)}/availability`),
  /** Volume normalization gain in dB (null: not measured yet). Quiet: it is
   *  asked on every song change, and offline that failing is expected.
   *  `?v=2` (the -9 LUFS policy) steps around answers under the old policy
   *  that the browser may still hold for a day. */
  getTrackGain: (id: string) =>
    quiet<{ gainDb: number | null }>(`/tracks/${encodeURIComponent(id)}/loudness?v=2`),
  getReplacements: (id: string) =>
    req<{ candidates: Track[] }>(`/tracks/${encodeURIComponent(id)}/replacements`),

  listPlaylists: () => req<{ playlists: Playlist[] }>('/playlists'),
  createPlaylist: (name: string) =>
    req<{ playlist: Playlist }>('/playlists', { method: 'POST', body: { name } }),
  // 404 is an answer (deleted, or no longer shared with you), not a fault.
  getPlaylist: (id: string) =>
    req<{ playlist: Playlist; tracks: CollectionTrack[] }>(`/playlists/${encodeURIComponent(id)}`, { expected: [404] }),
  /** One slice of the playlist's songs (position order) plus how many it has
   *  in all, so a big playlist opens on its first page. */
  getPlaylistPage: (id: string, page: number, perPage: number) =>
    req<{ playlist: Playlist; tracks: CollectionTrack[]; totalItems: number; page: number; perPage: number }>(
      `/playlists/${encodeURIComponent(id)}?page=${page}&perPage=${perPage}`,
      { expected: [404] },
    ),
  /** The whole playlist's songs in order, as ids with title and artist only:
   *  play-all, shuffle and search work from it. */
  getPlaylistIds: (id: string) =>
    req<{ tracks: { id: string; title: string; artist: string }[] }>(`/playlists/${encodeURIComponent(id)}/ids`, { expected: [404] }),
  renamePlaylist: (id: string, name: string) =>
    req<{ playlist: { id: string; name: string } }>(`/playlists/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name }, expected: [403, 404] }),
  /** Move one song to a new 0-based place in the playlist's own order. */
  movePlaylistTrack: (id: string, trackId: string, to: number) =>
    req<{ ok: true }>(`/playlists/${encodeURIComponent(id)}/tracks/move`, { method: 'POST', body: { trackId, to }, expected: [404] }),
  // Collaborative playlists (docs/collaborative-playlists.md).
  getPlaylistCollab: (id: string) => req<CollabState>(`/playlists/${encodeURIComponent(id)}/collab`, { expected: [404] }),
  setPlaylistCollaborative: (id: string, collaborative: boolean) =>
    req<CollabState>(`/playlists/${encodeURIComponent(id)}/collab`, { method: 'PATCH', body: { collaborative }, expected: [403, 404] }),
  newPlaylistInvite: (id: string) =>
    req<{ inviteCode: string }>(`/playlists/${encodeURIComponent(id)}/invite`, { method: 'POST', expected: [403, 404, 409] }),
  stopPlaylistInvite: (id: string) =>
    req<{ inviteCode: null }>(`/playlists/${encodeURIComponent(id)}/invite`, { method: 'DELETE', expected: [403, 404] }),
  addPlaylistMember: (id: string, userId: string) =>
    req<{ members: CollabState['members'] }>(`/playlists/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: { userId },
      expected: [403, 404, 409],
    }),
  /** The owner removes someone, or a member removes themselves (leave). */
  removePlaylistMember: (id: string, userId: string) =>
    req<{ ok: true; inviteCode?: string }>(`/playlists/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      expected: [403, 404],
    }),
  listPlaylistPeople: (id: string) => req<{ people: CandidatePerson[] }>(`/playlists/${encodeURIComponent(id)}/people`, { expected: [403, 404] }),
  /** What an invite link leads to, without joining (the invite card). */
  previewPlaylistInvite: (code: string) =>
    req<InvitePreview>('/playlists/join/preview', { method: 'POST', body: { code }, expected: [404] }),
  joinPlaylist: (code: string) =>
    req<{ playlistId: string; joined: boolean }>('/playlists/join', { method: 'POST', body: { code }, expected: [404, 409] }),
  /** Copy songs into a playlist: the server skips the ones already there
   *  (lib/playlistCopy's rule) and says which. */
  bulkAddToPlaylist: (id: string, tracks: Track[]) =>
    inBatches(tracks, (batch) =>
      req<CopyOutcome>(`/playlists/${encodeURIComponent(id)}/tracks/bulk`, { method: 'POST', body: { tracks: batch }, expected: [404] }),
    ),
  /** 409 (`isAlreadyInPlaylist`): the song is already there. An answer the
   *  app shows as "Already in <playlist>", never an automatic bug report.
   *  404 on adds and removes: the playlist was deleted, or you were taken
   *  off it, since the list on screen was read. An answer too. */
  addToPlaylist: (id: string, track: Track) =>
    req<{ ok: true }>(`/playlists/${encodeURIComponent(id)}/tracks`, { method: 'POST', body: { track }, expected: [404, 409] }),
  /** Songs per playlist (yours and shared ones), for the head unit's
   *  covers sidebar. */
  playlistSongCounts: () => req<{ counts: Record<string, number> }>('/playlists/counts'),
  /** The playlists (yours and the ones shared with you) that already have
   *  this song, for the Add to playlist menu's marks. */
  playlistsContaining: (trackId: string) =>
    req<{ playlistIds: string[] }>(`/playlists/containing?track=${encodeURIComponent(trackId)}`),
  removeFromPlaylist: (id: string, trackId: string) =>
    req<{ ok: true }>(`/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}`, { method: 'DELETE', expected: [404] }),
  replaceInPlaylist: (playlistId: string, trackId: string, track: Track) =>
    req<{ ok: true; merged: boolean; track: Track }>(
      `/playlists/${encodeURIComponent(playlistId)}/tracks/${encodeURIComponent(trackId)}/replace`,
      { method: 'POST', body: { track } },
    ),
  //, Carlist live sessions,
  createSession: (body: { name?: string; seedPlaylistId?: string }) =>
    req<{ session: { id: string; code: string; name: string } }>('/sessions', { method: 'POST', body }),
  joinSession: (code: string) =>
    req<{ session: { id: string; name: string; code: string } }>('/sessions/join', {
      method: 'POST',
      body: { code },
      expected: [404],
    }),
  /** The live carlist you host or joined (the Carlist button), or null. */
  getLiveCarlist: () => req<{ carlist: LiveCarlist | null }>('/sessions'),
  /** 404 (gone) and 403 (not joined): the carlist page says "Carlist not
   *  found". Asked every 2 s, so a fault here would file a report a poll. */
  getSession: (id: string) => req<SessionState>(`/sessions/${encodeURIComponent(id)}`, { expected: [403, 404] }),
  // 410 on the calls below: the carlist ended (by its host, or left idle)
  // between two polls. An answer, not a fault.
  /** `ahead`: songs that play before it (-1: it is the first). */
  addToSession: (id: string, track: Track, position: AddPosition = 'end') =>
    req<{ ok: true; position: AddPosition; ahead: number }>(`/sessions/${encodeURIComponent(id)}/tracks`, {
      method: 'POST',
      body: { track, position },
      expected: [410],
    }),
  /** `index`: the queue row the skipper sees playing, so a skip that
   *  arrives after the song already changed skips nothing more. */
  skipSession: (id: string, index?: number) =>
    req<{ ok: true; stale?: boolean }>(`/sessions/${encodeURIComponent(id)}/skip`, {
      method: 'POST',
      body: index === undefined ? undefined : { index },
      expected: [410],
    }),
  /** Play this queued song now (same people as Skip): `id` is the queue
   *  item's id. The host jumps to it and carries on in queue order. */
  playSessionItem: (id: string, itemId: string) =>
    req<{ ok: true }>(`/sessions/${encodeURIComponent(id)}/play`, {
      method: 'POST',
      body: { id: itemId },
      expected: [410],
    }),
  /** Take a queued song out (host: any; member: their own). 409: it is
   *  playing now. */
  removeSessionItem: (id: string, itemId: string) =>
    req<{ ok: true; nowIndex: number }>(
      `/sessions/${encodeURIComponent(id)}/tracks/${encodeURIComponent(itemId)}`,
      { method: 'DELETE', expected: [409, 410] },
    ),
  consumeSessionCommands: (id: string) =>
    req<{ commands: { type: string }[] }>(`/sessions/${encodeURIComponent(id)}/commands/consume`, {
      method: 'POST',
      expected: [410],
    }),
  publishSessionNow: (id: string, index: number) =>
    req<{ ok: true }>(`/sessions/${encodeURIComponent(id)}/now`, { method: 'POST', body: { index }, expected: [410] }),
  endSession: (id: string) => req<{ ok: true }>(`/sessions/${encodeURIComponent(id)}/end`, { method: 'POST' }),
  saveSession: (id: string, name?: string) =>
    req<{ playlist: { id: string; name: string } }>(`/sessions/${encodeURIComponent(id)}/save`, { method: 'POST', body: { name } }),
  /** Inspect a pasted playlist link for the create dialog's preview. A link
   *  that is not a playlist (400), private (403), gone (404) or empty (422)
   *  is an answer, said in the route's own sentence. */
  importInspect: (url: string, opts: { liked?: boolean } = {}) =>
    req<InspectResult & { liked?: LinkLikedCounts }>('/import/inspect', {
      method: 'POST',
      body: opts.liked ? { url, liked: true } : { url },
      expected: LINK_REFUSALS,
    }),
  /** Queue the import of a pasted link. The default destination creates the
   *  playlist now; `liked` makes its songs likes and returns no playlist. */
  importStart: (url: string, destination: JobKind = 'playlist', opts: { skipLiked?: boolean } = {}) =>
    req<{ job: ImportJob; playlistId: string | null }>('/import/jobs', {
      method: 'POST',
      body: opts.skipLiked ? { url, destination, skipLiked: true } : { url, destination },
      expected: LINK_REFUSALS,
    }),
  /** What is in an uploaded file or a pasted list, without starting
   *  anything. Over 20 MB (413) or nothing readable in it (422) is an
   *  answer, in the route's own sentence. */
  transferPreview: (input: { file?: File; text?: string }) =>
    req<{ preview: TransferPreview }>('/import/upload?preview=1', { method: 'POST', body: transferBody(input), expected: [413, 422] }),
  /** Queue a transfer from an uploaded file or a pasted list. */
  transferStart: (input: { file?: File; text?: string; destination?: JobKind; skipLiked?: boolean }) =>
    req<{ job: ImportJob; playlistId: string | null }>('/import/upload', {
      method: 'POST',
      body: transferBody(input),
      expected: [413, 422],
    }),
  /** Is Google sign-in set up on this server? */
  googleLikesConfig: () => req<{ configured: boolean }>('/import/liked/google'),
  /** A new Google sign-in for the YouTube Music likes: the code to type on
   *  Google's page. No token ever comes back here, only the flow's id. */
  googleLikesBegin: () =>
    req<{ flowId: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }>(
      '/import/liked/google',
      { method: 'POST' },
    ),
  /** How that sign-in stands; `checking` while YouTube Music says which
   *  likes are songs, `preview` once it has. */
  googleLikesStatus: (flowId: string) =>
    req<{ state: GoogleFlowState; preview?: GooglePreview; checking?: { done: number; total: number }; message?: string }>(
      `/import/liked/google/${encodeURIComponent(flowId)}`,
      // 404: the sign-in is over (ran out, or the server restarted), an
      // answer the dialog says in words.
      { expected: [404] },
    ),
  /** Queue the transfer of the likes that sign-in read. 404: the sign-in
   *  is over, said in words. */
  googleLikesStart: (flowId: string) =>
    req<{ job: ImportJob; playlistId: null; truncated: boolean; note: string | null }>(
      `/import/liked/google/${encodeURIComponent(flowId)}/start`,
      { method: 'POST', expected: [404] },
    ),
  /** Cancel it: the server revokes whatever Google handed out. */
  googleLikesCancel: (flowId: string) =>
    req<{ cancelled: boolean }>(`/import/liked/google/${encodeURIComponent(flowId)}`, { method: 'DELETE' }),
  listImportJobs: () => req<{ jobs: ImportJob[] }>('/import/jobs'),
  getImportJob: (id: string) => req<{ job: ImportJob; items: ImportItem[] }>(`/import/jobs/${encodeURIComponent(id)}`),
  updateImportJob: (id: string, action: 'cancel' | 'retry' | 'dismiss') =>
    req<{ job: ImportJob }>(`/import/jobs/${encodeURIComponent(id)}`, { method: 'PATCH', body: { action } }),
  /** Settle one imported song: put `track` in at its source position, or
   *  leave the song out. */
  pickImportItem: (id: string, track: Track) =>
    req<{ item: ImportItem; job: ImportJob }>(`/import/items/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: { action: 'pick', track },
    }),
  skipImportItem: (id: string) =>
    req<{ item: ImportItem; job: ImportJob }>(`/import/items/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: { action: 'skip' },
    }),
  /** Undo a Use or a Skip: the song goes back to `to`. */
  undoImportItem: (id: string, to: 'review' | 'missing') =>
    req<{ item: ImportItem; job: ImportJob }>(`/import/items/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: { action: 'undo', to },
    }),
  //, Recent searches (server-backed so they sync across devices),
  listBlockedTracks: () => req<{ tracks: Track[] }>('/blocked-tracks'),
  blockTrack: (track: Track) => req<{ ok: true }>('/blocked-tracks', { method: 'POST', body: { track } }),
  unblockTrack: (trackId: string) =>
    req<{ ok: true }>(`/blocked-tracks/${encodeURIComponent(trackId)}`, { method: 'DELETE' }),
  listRecentSearches: () => req<{ tracks: Track[] }>('/recent-searches'),
  addRecentSearch: (track: Track) =>
    req<{ ok: true }>('/recent-searches', { method: 'POST', body: { track } }),
  clearRecentSearches: () => req<{ ok: true }>('/recent-searches', { method: 'DELETE' }),
  removeRecentSearch: (trackId: string) =>
    req<{ ok: true }>(`/recent-searches/${encodeURIComponent(trackId)}`, { method: 'DELETE' }),
  //, Live radio (lib/radio): Radio Browser's stations through the host.
  /** Stations near a point; the caller rounds it first (radioCoords). */
  radioNearby: (lat: number, lng: number) =>
    req<{ stations: RadioStation[] }>(`/radio/nearby?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, { expected: [502] }),
  radioCountry: (code: string) => req<{ stations: RadioStation[] }>(`/radio/country?code=${encodeURIComponent(code)}`, { expected: [502] }),
  radioSearch: (q: string) => req<{ stations: RadioStation[] }>(`/radio/search?q=${encodeURIComponent(q)}`, { expected: [502] }),
  radioFavorites: () => req<{ stations: RadioStation[] }>('/radio/favorites'),
  addRadioFavorite: (id: string) =>
    req<{ station: RadioStation }>('/radio/favorites', { method: 'POST', body: { id } }),
  removeRadioFavorite: (id: string) =>
    req<{ ok: true }>(`/radio/favorites/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** The song a station is playing (its stream's ICY title), null for none. */
  radioNow: (id: string) =>
    req<{ song: StationSong | null }>(`/radio/now/${encodeURIComponent(id)}`, { background: true }),
  /** What other members played in the last ~30 min (newest per user). */
  listening: () =>
    req<{ items: { userName: string; playedAt: string; track: Track }[] }>('/listening'),
  deletePlaylist: (id: string) => req<{ ok: true }>(`/playlists/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Upload (or replace) a playlist cover image, multipart. 413 and 415 (too
   *  large, not an image it takes) are answers the toast says. */
  updatePlaylistArtwork: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('artwork', file);
    return req<{ playlist: Playlist }>(`/playlists/${encodeURIComponent(id)}/artwork`, {
      method: 'PATCH',
      body: fd,
      expected: [413, 415],
    });
  },

  /** Every liked song, newest first. */
  listLikes: () => req<{ tracks: CollectionTrack[] }>('/likes'),
  /** One page of Liked songs (1-based) with the size of the whole list. */
  listLikesPage: (page: number, perPage: number) =>
    req<LikedPage>(`/likes?page=${page}&perPage=${perPage}`),
  /** The ids of every liked song (the hearts). */
  listLikeIds: () => req<{ ids: string[] }>('/likes/ids'),
  /** Like many songs at once (copying into Liked songs). `confirmed` is the
   *  member's yes to "this likes every one of them": the route refuses
   *  without it. */
  bulkLike: (tracks: Track[]) =>
    inBatches(tracks, (batch) => req<CopyOutcome>('/likes/bulk', { method: 'POST', body: { tracks: batch, confirmed: true } })),
  like: (track: Track) => req<{ ok: true }>('/likes', { method: 'POST', body: { track } }),
  unlike: (trackId: string) =>
    req<{ ok: true }>(`/likes/${encodeURIComponent(trackId)}`, { method: 'DELETE' }),

  /** Guitar tabs for a track (Songsterr). Links only, they block embedding. */
  getTabs: (title: string, artist: string) =>
    req<{ matches: { id: number; artist: string; title: string; hasChords: boolean; instruments: string[]; url: string }[] }>(
      `/tabs?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`,
    ),
  /** Every tab for one track (files, pasted, found online), file first:
   *  the source chain the tab page picks from. */
  getTrackTabs: (trackId: string, title: string, artist: string) =>
    req<{ tabs: TabFile[] }>(
      `/tabs/files?kind=all&trackId=${encodeURIComponent(trackId)}&title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`,
    ),
  /** Add a Guitar Pro or MusicXML file for a song, multipart. 413 and 415
   *  (too large, not a tab file) are answers the page says. */
  uploadTabFile: async (file: File, meta: { title: string; artist: string; trackId?: string }): Promise<{ tab: TabFile }> => {
    const form = new FormData();
    form.append('file', file);
    form.append('title', meta.title || file.name);
    form.append('artist', meta.artist);
    if (meta.trackId) form.append('trackId', meta.trackId);
    try {
      return await req<{ tab: TabFile }>('/tabs/files', { method: 'POST', body: form, expected: [413, 415] });
    } catch (e) {
      // No sentence from the server (a proxy's page): still one for people.
      if (e instanceof Error && e.message.startsWith('Request failed')) e.message = 'That file could not be added.';
      throw e;
    }
  },
  /** Add a text tab someone pasted (POST /api/tabs/text): the server reads
   *  it with the same parser as the preview (lib/tabText.ts) and keeps it
   *  for everyone. A paste it cannot read answers 422 with why. */
  addTabText: (text: string, meta: { title: string; artist: string; trackId?: string }) =>
    req<{ tab: TabFile }>('/tabs/text', { method: 'POST', body: { text, ...meta }, expected: [422] }),
  /** Save a tab's sync nudge for everyone (its uploader or an admin). */
  saveTabOffset: (id: string, offsetMs: number) =>
    req<{ tab: TabFile }>(`/tabs/files/${encodeURIComponent(id)}`, { method: 'PATCH', body: { offsetMs } }),
  deleteTabFile: (id: string) => req<{ ok: true }>(`/tabs/files/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Look for the song's tab online (Ultimate Guitar). Once per song: the
   *  server answers "cached" when it was searched before; `again` searches
   *  anew (the ⋯ menu's "Search online again"). */
  findTabsOnline: (trackId: string, title: string, artist: string, again = false) =>
    req<{ status: 'found' | 'none' | 'cached' | 'failed'; searchedAt: string | null; added: number }>('/tabs/online', {
      method: 'POST',
      body: { trackId, title, artist, again },
    }),
  /** How a tab's alignment with the recording stands,
   *  and starting it ("Line it up"). */
  getTabAlignment: (tabId: string) =>
    req<{ status: 'ready' | 'running' | 'failed' | 'none'; timing?: TabTiming; error?: string }>(
      `/tabs/align?tabId=${encodeURIComponent(tabId)}`,
    ),
  lineTabUp: (tabId: string) => req<{ status: 'running' }>('/tabs/align', { method: 'POST', body: { tabId } }),

  //, Custom uploads (songs members add from their own files),
  listUploads: () => req<{ tracks: Track[] }>('/uploads'),
  deleteUpload: (id: string) =>
    req<{ ok: true }>(`/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Your own uploads, with size and added date (Settings > Uploads). */
  listMyUploads: () => req<{ uploads: MyUpload[] }>('/uploads/mine'),
  /** Edit an upload's details (yours, or any for an admin). */
  updateUpload: (id: string, patch: { title?: string; artist?: string; album?: string }) =>
    req<{ upload: MyUpload }>(`/uploads/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  /** Set an upload's cover: a JPEG or PNG, multipart. */
  setUploadCover: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return req<{ upload: MyUpload }>(`/uploads/${encodeURIComponent(id)}/cover`, { method: 'POST', body: fd });
  },
  removeUploadCover: (id: string) =>
    req<{ upload: MyUpload }>(`/uploads/${encodeURIComponent(id)}/cover`, { method: 'DELETE' }),
  /** Multipart. `durationSec` is read in the browser, the server has no
   *  ffprobe to rely on. 413 and 415 (too large, not audio) are answers. */
  uploadTrack: (
    file: File,
    meta: { title: string; artist: string; album?: string; durationSec: number },
  ) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('title', meta.title);
    fd.append('artist', meta.artist);
    if (meta.album) fd.append('album', meta.album);
    fd.append('durationSec', String(Math.round(meta.durationSec)));
    return req<{ track: Track }>('/uploads', { method: 'POST', body: fd, expected: [413, 415] });
  },

  getHistory: () => req<{ tracks: Track[] }>('/history'),
  recordPlay: (track: Track) =>
    req<{ ok: true }>('/history', { method: 'POST', body: { track }, background: true }),

  updateDiscord: (track: Track | null, isPlaying: boolean, positionSec = 0, durationSec = 0) =>
    req<{ ok: true; shared: boolean; owner?: boolean }>('/discord/update', {
      method: 'POST',
      body: { track, isPlaying, positionSec, durationSec },
      background: true,
    }),

  //, Privacy: two independent "don't broadcast what I'm playing" switches,
  getPrivacy: () => req<{ shareDiscord: boolean; shareListening: boolean }>('/privacy'),
  updatePrivacy: (patch: { shareDiscord?: boolean; shareListening?: boolean }) =>
    req<{ shareDiscord: boolean; shareListening: boolean }>('/privacy', {
      method: 'PATCH',
      body: patch,
    }),

  // What's new: the version last marked read and "Don't show New tags", per user.
  getChangelog: () => req<{ seenVersion: string; hideNew: boolean; readIds: string[] }>('/changelog'),
  updateChangelog: (patch: { seenVersion?: string; hideNew?: boolean; readIds?: string[] }) =>
    req<{ seenVersion: string; hideNew: boolean; readIds: string[] }>('/changelog', {
      method: 'PATCH',
      body: patch,
    }),

  // Plugin switches (Settings > Plugins), per user. A missing key was never saved.
  getPlugins: () => req<StoredPlugins>('/plugins'),
  updatePlugins: (patch: StoredPlugins) =>
    req<StoredPlugins>('/plugins', {
      method: 'PATCH',
      body: patch,
    }),

  // Sidebar / Drawer playlist order: pins and last-opened times, per user.
  getNavPlaylists: () => req<NavPrefs>('/nav-playlists'),
  patchNavPlaylists: (patch: NavPatch) =>
    req<NavPrefs>('/nav-playlists', { method: 'PATCH', body: patch }),

  // Themes (Settings > Appearance). The active theme follows the account;
  // saved themes are a list per person, each optionally shared with
  // everyone. 409 (the cap) and 422 (unreadable colours, with `findings`
  // on error.body) are answers the page shows, not faults.
  getTheme: () => req<ThemeDoc>('/theme'),
  setTheme: (selection: ThemeSelection) =>
    req<ThemeDoc>('/theme', { method: 'PATCH', body: selection, expected: [404, 422] }),
  listThemes: () => req<ThemesList>('/themes'),
  createTheme: (theme: { name: string; base: PresetId; inputs: ThemeInputs; shared?: boolean }) =>
    req<{ theme: SavedTheme }>('/themes', { method: 'POST', body: theme, expected: [409, 422] }),
  duplicateTheme: (id: string, name?: string) =>
    req<{ theme: SavedTheme }>('/themes', {
      method: 'POST',
      body: name === undefined ? { duplicateOf: id } : { duplicateOf: id, name },
      expected: [404, 409],
    }),
  updateSavedTheme: (id: string, patch: { name?: string; base?: PresetId; inputs?: ThemeInputs; shared?: boolean }) =>
    req<{ theme: SavedTheme; active?: ThemeDoc }>(`/themes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
      expected: [404, 422],
    }),
  // 404 on these two: the theme was deleted meanwhile (another device), an
  // answer the page says ("that theme is gone").
  deleteSavedTheme: (id: string) =>
    req<{ ok: true; active?: ThemeDoc }>(`/themes/${encodeURIComponent(id)}`, { method: 'DELETE', expected: [404] }),

  /** Multipart. 413 and 415 (a picture too large, or not one it takes) are
   *  answers. `user` is absent when nothing changed. */
  updateProfile: ({ name, avatar, removeAvatar }: { name?: string; avatar?: File; removeAvatar?: boolean }) => {
    const fd = new FormData();
    if (name !== undefined) fd.set('name', name);
    if (avatar) fd.set('avatar', avatar);
    if (removeAvatar) fd.set('removeAvatar', 'true');
    return req<{ ok: true; user?: { id: string; email: string; name: string; avatarUrl: string | null } }>('/profile', {
      method: 'PATCH',
      body: fd,
      expected: [413, 415],
    });
  },

  admin: {
    health: (range: HealthRange = '24h', service = 'all', kind = 'all') => req<PublicAdminHealthPayload>(`/admin/health?range=${range}&service=${service}&kind=${kind}`),
    listUsers: () => req<{ users: AdminUser[] }>('/admin/users'),
    updateUser: (id: string, patch: { name?: string; isAdmin?: boolean }) =>
      req<{ ok: true; user: AdminUser }>(
        `/admin/users/${encodeURIComponent(id)}`,
        { method: 'PATCH', body: patch },
      ),
    deleteUser: (id: string) =>
      req<{ ok: true }>(`/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    resetUserPassword: (id: string, password: string) =>
      req<{ ok: true; selfReset: boolean }>(
        `/admin/users/${encodeURIComponent(id)}/password`,
        { method: 'POST', body: { password } },
      ),
    /** Ends every session of that member (rotates their token key). */
    signOutUserEverywhere: (id: string) =>
      req<{ ok: true; self: boolean }>(
        `/admin/users/${encodeURIComponent(id)}/revoke`,
        { method: 'POST', body: {} },
      ),

    listTracks: (params: { page?: number; q?: string } = {}) => {
      const qs = new URLSearchParams();
      if (params.page) qs.set('page', String(params.page));
      if (params.q) qs.set('q', params.q);
      const tail = qs.toString();
      return req<{
        tracks: AdminTrack[];
        page: number;
        totalPages: number;
        totalItems: number;
      }>(`/admin/tracks${tail ? `?${tail}` : ''}`);
    },
    updateTrack: (recordId: string, patch: { title?: string; artist?: string; album?: string }) =>
      req<{ ok: true; track: AdminTrack | null }>(
        `/admin/tracks/${encodeURIComponent(recordId)}`,
        { method: 'PATCH', body: patch },
      ),
    deleteTrack: (recordId: string) =>
      req<{ ok: true }>(`/admin/tracks/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),

    listInvites: () => req<{ invites: AdminInvite[] }>('/admin/invites'),
    // Already on the list (409) or not an address the route takes (400):
    // the page shows the sentence.
    addInvite: (email: string) =>
      req<{ ok: true; invite: AdminInvite }>('/admin/invites', { method: 'POST', body: { email }, expected: [400, 409] }),
    deleteInvite: (id: string) =>
      req<{ ok: true }>(`/admin/invites/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    nativeLog: (opts: { surface?: NativeSurface; hours?: 24 | 48 } = {}) => {
      const qs = new URLSearchParams();
      if (opts.surface) qs.set('surface', opts.surface);
      if (opts.hours) qs.set('hours', String(opts.hours));
      const tail = qs.toString();
      return req<AdminNativeLog>(`/admin/native-log${tail ? `?${tail}` : ''}`);
    },
    backups: () => req<AdminBackupsStatus>('/admin/backups'),
    backupNow: () =>
      req<AdminBackupsStatus>('/admin/backups', { method: 'POST', expected: [409] }),

    pranks: {
      list: (target?: string) =>
        req<{ pranks: PrankLogEntry[]; enabled: boolean }>(
          `/admin/pranks${target ? `?target=${encodeURIComponent(target)}` : ''}`,
        ),
      send: (body: { targetId: string; kind: 'ping' | 'sound'; soundId?: string; params?: Partial<PrankParams> }) =>
        req<{ prank: PrankLogEntry }>('/admin/pranks', { method: 'POST', body }),
      people: () => req<{ people: PrankPerson[] }>('/admin/pranks/people'),
      settings: () => req<{ enabled: boolean; forcedOff: boolean }>('/admin/pranks/settings'),
      setEnabled: (enabled: boolean) =>
        req<{ enabled: boolean; cancelled: number }>('/admin/pranks/settings', { method: 'PATCH', body: { enabled } }),
      sounds: () => req<{ sounds: PrankSound[] }>('/admin/pranks/sounds'),
      uploadSound: (input: { file: File; kind: PrankSoundKind; name?: string }) => {
        const form = new FormData();
        form.append('file', input.file);
        form.append('kind', input.kind);
        if (input.name) form.append('name', input.name);
        return req<{ sound: PrankSound }>('/admin/pranks/sounds', { method: 'POST', body: form });
      },
      renameSound: (id: string, name: string) =>
        req<{ sound: PrankSound }>(`/admin/pranks/sounds/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }),
      deleteSound: (id: string) =>
        req<{ ok: true }>(`/admin/pranks/sounds/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      schedules: () => req<{ schedules: PrankSchedule[] }>('/admin/pranks/schedules'),
      repeat: (body: {
        targetId: string;
        soundId: string;
        intervalSec: number;
        endsAt: string;
        params?: Partial<PrankParams>;
      }) => req<{ schedule: PrankSchedule }>('/admin/pranks/schedules', { method: 'POST', body }),
      stopRepeat: (id: string) =>
        req<{ ok: true; cancelled: number }>(`/admin/pranks/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      stopAll: () => req<{ stopped: number; cancelled: number }>('/admin/pranks/stop-all', { method: 'POST' }),
    },
  },

  /** The target's side: quiet on purpose (see quiet()). */
  pranks: {
    inbox: () => quiet<{ pranks: PrankRow[] }>('/pranks/inbox'),
    ack: (id: string, body: PrankAck) =>
      quiet<{ ok: true }>(`/pranks/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    presence: (body: PresenceReport) => quiet<{ ok: true }>('/pranks/presence', { method: 'POST', body }),
  },

  /** Controlling playback on your other devices (lib/remote). */
  remote: {
    beat: (body: BeatBody, signal?: AbortSignal) => remoteCall<BeatAnswer>('/remote/beat', { method: 'POST', body, signal }),
    state: (device: string, rev: number | null, controlling: string | null = null) =>
      remoteCall<StateAnswer>(`/remote/state?device=${encodeURIComponent(device)}${rev !== null ? `&rev=${rev}` : ''}${controlling ? `&controlling=${encodeURIComponent(controlling)}` : ''}`),
    command: (target: string, from: string, command: CommandBody) =>
      remoteCall<{ id: string }>('/remote/command', { method: 'POST', body: { target, from, ...command } }),
  },
};

/** One row of the tab store. */
export type TabFile = TabSummary;
