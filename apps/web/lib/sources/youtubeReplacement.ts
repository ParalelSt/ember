import 'server-only';
import { createAdminClient } from '@/lib/pocketbase/server';
import { searchTracks } from '@/lib/sources/youtube';
import type { Track } from '@/types/track';

type TrackRow = { id: string; title: string; artist?: string; duration_sec?: number; replacement_video_id?: string; unavailable_reason?: string };

function fold(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\b(official|audio|video|lyrics?|topic)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function equivalent(original: TrackRow, candidate: Track): boolean {
  const title = fold(original.title);
  const artist = fold(original.artist ?? '');
  const candidateTitle = fold(candidate.title);
  const candidateArtist = fold(candidate.artist ?? '');
  return !!title && !!artist && title === candidateTitle && artist === candidateArtist &&
    Number.isFinite(original.duration_sec) && Math.abs((candidate.durationSec ?? 0) - original.duration_sec!) <= 10;
}

/** Resolve and remember a close YouTube upload without changing the catalog identity. */
export async function replacementVideoId(videoId: string): Promise<string | null> {
  let pb: Awaited<ReturnType<typeof createAdminClient>>;
  let row: TrackRow;
  try {
    pb = await createAdminClient();
    row = await pb.collection('tracks').getFirstListItem<TrackRow>(`external_id = "youtube:${videoId}"`);
  } catch { return null; }
  if (row.replacement_video_id && /^[A-Za-z0-9_-]{11}$/.test(row.replacement_video_id)) return row.replacement_video_id;
  if (row.unavailable_reason && !['removed', 'unavailable'].includes(row.unavailable_reason)) return null;
  if (!row.title || !row.artist || !row.duration_sec) return null;
  let candidates: Track[];
  try { candidates = await searchTracks(`${row.title} ${row.artist}`, { limit: 30 }); }
  catch { return null; }
  const viable = candidates.filter((track) => track.sourceId !== videoId && equivalent(row, track));
  if (!viable.length) return null;
  // Search results from Topic/official channels rank above other exact matches.
  const selected = viable.find((track) => /\b(topic|vevo|official)\b/i.test(`${track.artist} ${track.title}`)) ?? viable[0];
  const replacementId = selected.sourceId;
  if (!/^[A-Za-z0-9_-]{11}$/.test(replacementId)) return null;
  await pb.collection('tracks').update(row.id, { replacement_video_id: replacementId }).catch(() => {});
  return replacementId;
}

export async function getReplacementVideoId(videoId: string): Promise<string | null> {
  try {
    const pb = await createAdminClient();
    const row = await pb.collection('tracks').getFirstListItem<TrackRow>(`external_id = "youtube:${videoId}"`, { fields: 'replacement_video_id' });
    return row.replacement_video_id && /^[A-Za-z0-9_-]{11}$/.test(row.replacement_video_id) ? row.replacement_video_id : null;
  } catch { return null; }
}
