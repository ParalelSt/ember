import { requireUser, UnauthorizedError, unauthorizedResponse } from '@/lib/auth';
import { fromError } from '@/lib/upsertTrack';
import { withRequestLog } from '@/lib/logger/withRequestLog';

/** The ids (Track.id, the app-facing external id) of every liked song, and
 *  nothing else: what the hearts need, a small fraction of the full list. A
 *  row whose song is gone is left out, as GET /api/likes leaves it out. */
export const GET = withRequestLog('likes/ids', async () => {
  try {
    const { pb, user } = await requireUser();
    const rows = await pb.collection('likes').getFullList<{ expand?: { track?: { external_id?: string } } }>({
      filter: `user = "${user.id}"`,
      sort: '-liked_at,-created',
      fields: 'expand.track.external_id',
      expand: 'track',
      batch: 1000,
    });
    return Response.json({ ids: rows.map((row) => String(row.expand?.track?.external_id ?? '')).filter(Boolean) });
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    return fromError(e);
  }
});
