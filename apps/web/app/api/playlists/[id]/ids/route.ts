import type { NextRequest } from 'next/server';
import { requireUser, UnauthorizedError, unauthorizedResponse } from '@/lib/auth';
import { fromError } from '@/lib/upsertTrack';
import { withRequestLog } from '@/lib/logger/withRequestLog';
import { notFound, playlistAccess } from '@/lib/playlistAccess';

/** Lightweight ordered playlist index for play-all, shuffle and list search. */
export const GET = withRequestLog('playlists/[id]/ids', async (_req: NextRequest, ctx: RouteContext<'/api/playlists/[id]/ids'>) => {
  try {
    const { pb, user } = await requireUser();
    const { id } = await ctx.params;
    const access = await playlistAccess(pb, user.id, id);
    if (!access) return notFound();
    const rows = await access.db.collection('playlist_tracks').getFullList({
      filter: `playlist = "${id}"`, sort: 'position,created', fields: 'id,track,position,created',
    });
    const recordIds = [...new Set(rows.map((row) => String(row.track ?? '')).filter(Boolean))];
    // Keyed by the PocketBase record id the rows point at; the answer uses
    // the app-facing id (Track.id, the external id), like every other route.
    const tracks = new Map<string, { id: string; title: string; artist: string }>();
    for (let i = 0; i < recordIds.length; i += 200) {
      const batch = recordIds.slice(i, i + 200);
      const records = await access.db.collection('tracks').getFullList({
        filter: batch.map((trackId) => `id = "${trackId}"`).join(' || '), fields: 'id,external_id,title,artist',
      });
      for (const track of records) {
        tracks.set(track.id, { id: String(track.external_id ?? ''), title: String(track.title ?? ''), artist: String(track.artist ?? '') });
      }
    }
    // A row whose song is gone is left out, as the page route leaves it out.
    return Response.json({ tracks: rows.flatMap((row) => tracks.get(String(row.track ?? '')) ?? []) });
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    return fromError(e);
  }
});
