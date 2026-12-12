import type { CollectionTrack, Track } from '@/types/track';
import type { OfflineTrackEntry } from '@/lib/offline';

const SOURCES: readonly Track['source'][] = ['youtube', 'upload', 'jamendo', 'station'];

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The stream route of a track id, for stored JSON that lacks one. */
function streamUrlFor(source: Track['source'], sourceId: string): string {
  if (source === 'youtube') return `/api/youtube/stream/${sourceId}`;
  if (source === 'upload') return `/api/uploads/${sourceId}/stream`;
  return '';
}

/** A Track from the JSON a download stored: the Android app keeps each
 *  pinned song exactly as the page handed it to pin() (a Track, with
 *  `addedAt` for Liked and playlists), browser storage keeps a smaller
 *  manifest entry. Missing fields get the Track defaults; anything without
 *  an id and a title is not a song and gives null. The id is the one the
 *  player resolves the local file by (localSrcFor, OfflineAudio). */
export function toTrack(raw: unknown): CollectionTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const title = str(r.title);
  if (!id || !title) return null;
  const colon = id.indexOf(':');
  const prefix = colon > 0 ? id.slice(0, colon) : '';
  const source = (SOURCES as readonly string[]).includes(r.source as string)
    ? (r.source as Track['source'])
    : (SOURCES as readonly string[]).includes(prefix) ? (prefix as Track['source']) : 'youtube';
  const sourceId = str(r.sourceId) ?? (colon > 0 ? id.slice(colon + 1) : id);
  const duration = Number(r.durationSec);
  const track: CollectionTrack = {
    id,
    source,
    sourceId,
    title,
    artist: str(r.artist) ?? '',
    artistId: str(r.artistId),
    album: str(r.album),
    albumId: str(r.albumId),
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
    artworkUrl: str(r.artworkUrl),
    streamUrl: str(r.streamUrl) ?? streamUrlFor(source, sourceId),
    addedAt: str(r.addedAt) ?? '',
  };
  if (r.unavailableAt !== undefined) track.unavailableAt = str(r.unavailableAt);
  if (r.unavailableReason !== undefined) track.unavailableReason = str(r.unavailableReason);
  return track;
}

/** The songs of one stored list, the unreadable ones left out. */
export function toTracks(list: readonly unknown[]): CollectionTrack[] {
  const out: CollectionTrack[] = [];
  for (const raw of list) {
    const t = toTrack(raw);
    if (t) out.push(t);
  }
  return out;
}

/** A browser-storage manifest entry as a Track (it has no art URL: the art
 *  is a local file, and the remote one does not load offline anyway). */
export function entryToTrack(entry: OfflineTrackEntry): CollectionTrack | null {
  return toTrack({ ...entry, artworkUrl: null });
}
