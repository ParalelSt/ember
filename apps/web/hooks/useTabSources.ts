'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useQueries, useQuery } from '@/hooks/useHydrationSafeQuery';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { QK, useQueryTrack } from '@/hooks/useLibrary';
import { drawableTabs, type TabSummary } from '@/lib/tabSources';
import { isLinedUp, type TabTiming } from '@/lib/tabSync';
import type { TabMatch } from '@/lib/songsterr';
import type { Track } from '@/types/track';

/** The song a tab page is for: enough to look tabs up and to title the
 *  page. `track` is the full Track when Ember knows it (so it can be
 *  played); `null` for an upload that is not playing, named from its tab. */
export interface TabSong {
  id: string;
  title: string;
  artist: string;
  track: Track | null;
}

/** Resolve `/tabs/<trackId>` to a song: the playing track when it is that
 *  one, a YouTube track's metadata, an upload from the server's shared
 *  uploads, or (for anything else) the title the track's own tab row
 *  carries. */
export function useTabSong(trackId: string, current: Track | null): { song: TabSong | null; loading: boolean } {
  const isCurrent = current?.id === trackId;
  const youtubeId = trackId.startsWith('youtube:') ? trackId.slice('youtube:'.length) : null;
  const isUpload = trackId.startsWith('upload:');
  const remote = useQueryTrack(!isCurrent ? youtubeId : null);
  const uploads = useQuery({
    queryKey: QK.uploads,
    queryFn: () => api.listUploads().then((r) => r.tracks),
    enabled: !isCurrent && isUpload,
  });
  const upload = uploads.data?.find((t) => t.id === trackId) ?? null;
  const byRow = useQuery({
    queryKey: ['track-tabs', trackId, '', ''],
    queryFn: () => api.getTrackTabs(trackId, '', '').then((r) => r.tabs),
    enabled: !isCurrent && !youtubeId && (!isUpload || (uploads.isFetched && !upload)),
  });

  const known = isCurrent ? current : youtubeId ? remote.data : upload;
  if (known) {
    return { song: { id: trackId, title: known.title, artist: known.artist, track: known }, loading: false };
  }
  if (youtubeId) return { song: null, loading: remote.isLoading };
  const row = byRow.data?.find((t) => t.trackId === trackId) ?? byRow.data?.[0];
  return {
    song: row ? { id: trackId, title: row.title, artist: row.artist === 'Unknown artist' ? '' : row.artist, track: null } : null,
    loading: uploads.isLoading || byRow.isLoading,
  };
}

export interface TabSourcesState {
  /** Tabs that can be drawn, file first (lib/tabSources.ts drawableTabs). */
  tabs: TabSummary[];
  /** Songsterr link-outs for the song. */
  matches: TabMatch[];
  /** Songsterr has not answered yet. */
  matchesLoading: boolean;
  loading: boolean;
  upload: (file: File) => void;
  uploading: boolean;
  uploadError: string | null;
  /** Add a pasted text tab for the song (POST /api/tabs/text). */
  paste: (text: string) => void;
  pasting: boolean;
  pasteError: string | null;
  remove: (id: string) => void;
  saveOffset: (id: string, offsetMs: number) => Promise<unknown>;
  /** Ember is looking for the song online (the automatic search when the
   *  page opens, or "Search online again"). */
  searchingOnline: boolean;
  searchOnlineAgain: () => void;
  /** After "Search online again": what it came back with, for one quiet
   *  line. Null before or while it runs. */
  searchAgainResult: 'found' | 'none' | 'failed' | null;
  /** Line one of the song's tabs up with the recording, from the Source
   *  sheet's row. */
  lineUp: (tabId: string) => void;
  /** Tabs whose "Line it up" is still running. */
  liningUp: string[];
}

function againResult(
  pending: boolean,
  failed: boolean,
  data: { status: string; added: number } | undefined,
): TabSourcesState['searchAgainResult'] {
  if (pending || (!failed && !data)) return null;
  if (failed || data?.status === 'failed') return 'failed';
  return data && data.added > 0 ? 'found' : 'none';
}

/** "Line it up" was refused (the hourly budget, a tab that is gone, the
 *  server down): said, instead of the button just going back to how it
 *  was. A rate limit's own answer says how long to wait. */
function lineUpFailed(e: unknown): void {
  const status = (e as { status?: number } | null)?.status;
  toast.error(status === 429 && e instanceof Error ? e.message : "Couldn't line that tab up just now. Try again in a moment.");
}

/** align.py gives up after five minutes (lib/tabAlign.ts); a row waiting
 *  longer than that has nothing left to wait for. */
const ALIGN_GIVE_UP_MS = 6 * 60 * 1000;

interface AskedLineUp {
  /** The row's confidence when the job was asked for. */
  was: number | null;
  at: number;
  /** The server took the job: from then on its own status counts. */
  started?: boolean;
}

/** Of the tabs someone pressed "Line it up" on, the ones still waiting: the
 *  row is there, its confidence is the one it had when the job was asked
 *  for, the server has not said the job is over, and align.py has not had
 *  longer than its own cap. A failed job leaves the confidence as it was,
 *  as does one that worked out the same answer again, so the server's word
 *  is what ends those (they used to sit on "Lining it up" for six minutes).
 *  Worked out at render time, so a finished job needs no effect to clear it. */
function stillWaiting(
  asked: Record<string, AskedLineUp>,
  rows: TabSummary[] | undefined,
  statusOf: (tabId: string) => string | undefined = () => undefined,
): string[] {
  return Object.entries(asked)
    .filter(([tabId, started]) => {
      if (Date.now() - started.at >= ALIGN_GIVE_UP_MS) return false;
      const status = started.started ? statusOf(tabId) : undefined;
      if (status && status !== 'running') return false;
      if (!rows) return true;
      const row = rows.find((t) => t.id === tabId);
      return !!row && (row.timing?.confidence ?? null) === started.was;
    })
    .map(([tabId]) => tabId);
}

/** The source chain for one song, plus the
 *  flows that add to it: search online, add a file, delete, and save the
 *  sync nudge for everyone. */
export function useTabSources(song: TabSong | null): TabSourcesState {
  const qc = useQueryClient();
  const id = song?.id ?? '';
  const title = song?.title ?? '';
  const artist = song?.artist ?? '';
  const tabsKey = ['track-tabs', id, title, artist];

  // Tabs the listener asked to line up from the Source sheet. While one is
  // waiting the chain is re-read every few seconds; a tab leaves the list
  // when its row comes back with a different confidence (align.py wrote a
  // new timing), or when the job has had longer than align.py's own cap.
  const [waiting, setWaiting] = useState<Record<string, AskedLineUp>>({});

  // How each started job stands, asked every few seconds while it runs
  // (the same cache as the drawn tab's useTabAlignment).
  const startedIds = Object.entries(waiting).filter(([, w]) => w.started).map(([tabId]) => tabId);
  const jobStatuses = useQueries({
    queries: startedIds.map((tabId) => ({
      queryKey: ['tab-align', tabId],
      queryFn: () => api.getTabAlignment(tabId),
      refetchInterval: (q: { state: { data?: { status: string } } }) => (q.state.data?.status === 'running' ? 4000 : false),
      retry: false,
    })),
  });
  const statusByTab = new Map(startedIds.map((tabId, k) => [tabId, jobStatuses[k]?.data?.status]));
  const statusOf = (tabId: string) => statusByTab.get(tabId);
  // A job that finished brings its row new timing: read the chain again.
  const readyKey = startedIds.filter((tabId) => statusByTab.get(tabId) === 'ready').join(',');
  useEffect(() => {
    if (readyKey) void qc.invalidateQueries({ queryKey: ['track-tabs', id] });
  }, [readyKey, id, qc]);

  const tabsQuery = useQuery({
    queryKey: tabsKey,
    queryFn: () => api.getTrackTabs(id, title, artist).then((r) => r.tabs),
    enabled: !!song,
    refetchInterval: (q) => (stillWaiting(waiting, q.state.data, statusOf).length > 0 ? 4000 : false),
  });
  const liningUp = stillWaiting(waiting, tabsQuery.data, statusOf);
  const matchesQuery = useQuery({
    queryKey: ['tabs', id],
    queryFn: () => api.getTabs(title, artist).then((r) => r.matches),
    enabled: !!song && !!title,
    staleTime: 60 * 60 * 1000,
  });

  // Look online once per song: the server remembers it was searched and
  // answers "cached" after that, so this costs a site request only the
  // first time any listener opens the song (the owner's
  // decision). Asked after the store answered, so the page draws what it
  // has at once.
  const online = useQuery({
    queryKey: ['tabs-online', id, title, artist],
    queryFn: () => api.findTabsOnline(id, title, artist),
    enabled: !!song && !!title && tabsQuery.isFetched,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });
  const onlineAdded = online.data?.added ?? 0;
  useEffect(() => {
    if (onlineAdded > 0) void qc.invalidateQueries({ queryKey: ['track-tabs', id] });
  }, [onlineAdded, id, qc]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['track-tabs', id] });
  };
  const upload = useMutation({
    mutationFn: (file: File) => api.uploadTabFile(file, { title, artist, trackId: id }),
    onSuccess: refresh,
  });
  const paste = useMutation({
    mutationFn: (text: string) => api.addTabText(text, { title, artist, trackId: id }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (tabId: string) => api.deleteTabFile(tabId),
    onSuccess: refresh,
    // The page has no other place to say it: the tab just stayed.
    onError: () => toast.error("Couldn't delete that tab. Try again in a moment."),
  });
  const searchAgain = useMutation({
    mutationFn: () => api.findTabsOnline(id, title, artist, true),
    onSuccess: (r) => {
      if (r.added > 0) void qc.invalidateQueries({ queryKey: ['track-tabs', id] });
    },
    // Songsterr's own list is asked again too ("Look again" on the empty
    // page): it may have the song by now.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['tabs', id] });
    },
  });
  const saveOffset = useMutation({
    mutationFn: ({ tabId, offsetMs }: { tabId: string; offsetMs: number }) => api.saveTabOffset(tabId, offsetMs),
    onSuccess: refresh,
  });
  const lineUpOne = useMutation({
    mutationFn: (tabId: string) => api.lineTabUp(tabId),
    onSuccess: async (_d, tabId) => {
      await qc.cancelQueries({ queryKey: ['tab-align', tabId] });
      qc.setQueryData(['tab-align', tabId], { status: 'running' as const });
      setWaiting((m) => (m[tabId] ? { ...m, [tabId]: { ...m[tabId], started: true } } : m));
    },
    onError: (e, tabId) => {
      setWaiting((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== tabId)));
      lineUpFailed(e);
    },
  });

  return {
    tabs: song ? drawableTabs(tabsQuery.data ?? []) : [],
    matches: matchesQuery.data ?? [],
    matchesLoading: !!song && !!title && matchesQuery.isLoading,
    loading: !!song && tabsQuery.isLoading,
    upload: (file) => upload.mutate(file),
    uploading: upload.isPending,
    uploadError: upload.error ? (upload.error as Error).message : null,
    paste: (text) => paste.mutate(text),
    pasting: paste.isPending,
    pasteError: paste.error ? (paste.error as Error).message : null,
    remove: (tabId) => remove.mutate(tabId),
    saveOffset: (tabId, offsetMs) => saveOffset.mutateAsync({ tabId, offsetMs }),
    searchingOnline: online.isFetching || searchAgain.isPending,
    searchOnlineAgain: () => searchAgain.mutate(),
    searchAgainResult: againResult(searchAgain.isPending, searchAgain.isError, searchAgain.data),
    lineUp: (tabId) => {
      if (!tabId) return;
      const was = (tabsQuery.data ?? []).find((t) => t.id === tabId)?.timing?.confidence ?? null;
      setWaiting((m) => ({ ...m, [tabId]: { was, at: Date.now() } }));
      lineUpOne.mutate(tabId);
    },
    liningUp,
  };
}


// ── lining a tab up with the recording ────────────────────────────────────

export interface TabAlignment {
  /** Where the tab sits in the recording, once it is known. */
  timing: TabTiming | null;
  /** A job is running (the fetch started one, or "Line it up" did). */
  running: boolean;
  /** Why the last attempt failed, if it did. */
  error: string | null;
  lineUp: () => void;
}

/** The alignment of the tab on screen: what the
 *  server worked out, whether a job is running now (asked again every few
 *  seconds while it is), and the button that runs it again. Every kind of
 *  tab can be lined up (stage 7 ranks them by how well they match). */
export function useTabAlignment(tab: TabSummary | null): TabAlignment {
  const qc = useQueryClient();
  const id = tab?.id ?? '';
  const known = isLinedUp(tab?.timing);
  const query = useQuery({
    queryKey: ['tab-align', id],
    queryFn: () => api.getTabAlignment(id),
    enabled: !!id,
    // A tab already lined up needs no asking; one that is not may have a
    // job running from the search that found it.
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 3000 : false),
    staleTime: known ? Infinity : 0,
    retry: false,
  });
  // The tab rides along with the press: switching tabs while the request is
  // out must not mark the newly drawn tab as the one lining up.
  const lineUp = useMutation({
    mutationFn: (tabId: string) => api.lineTabUp(tabId),
    onSuccess: async (_d, tabId) => {
      // A status read that left before the press would land after this and
      // put back "none" (or the old failure), and the polling would stop.
      await qc.cancelQueries({ queryKey: ['tab-align', tabId] });
      qc.setQueryData(['tab-align', tabId], { status: 'running' as const });
    },
    onError: lineUpFailed,
  });

  // A job that finished brings the row its timing.
  const status = query.data?.status;
  useEffect(() => {
    if (status === 'ready' && tab?.id) void qc.invalidateQueries({ queryKey: ['track-tabs'] });
  }, [status, tab?.id, qc]);

  return {
    timing: query.data?.status === 'ready' ? (query.data.timing ?? null) : (tab?.timing ?? null),
    running: status === 'running' || (lineUp.isPending && lineUp.variables === id),
    error: query.data?.status === 'failed' ? (query.data.error ?? 'It could not be lined up.') : null,
    lineUp: () => {
      if (id) lineUp.mutate(id);
    },
  };
}
