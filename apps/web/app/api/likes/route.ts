import type { NextRequest } from 'next/server';
import { requireUser, UnauthorizedError, unauthorizedResponse } from '@/lib/auth';
import { mapTrackRow, type TrackRecord } from '@/lib/mapTrack';
import type { CollectionTrack, Track } from '@/types/track';
import { fromError, jsonError, upsertCatalogTrack } from '@/lib/upsertTrack';
import { withRequestLog } from '@/lib/logger/withRequestLog';
import { isUniqueHit } from '@/lib/pocketbase/uniqueHit';

/** Liked songs, newest first. With `?page=` (1-based, `perPage` up to 100,
 *  50 by default) just that page and the count of the whole list: the Liked
 *  page paints its first page at once. Without it, every liked song: the
 *  apps' own copy, the car's browse tree and the offline download need the
 *  whole list. */
export const GET = withRequestLog('likes', async (request?: NextRequest) => {
  try {
    const { pb, user } = await requireUser();
    const params = request?.nextUrl?.searchParams;
    const paged = !!params?.has('page');
    const page = Math.max(1, Math.floor(Number(params?.get('page'))) || 1);
    const perPage = Math.min(100, Math.max(1, Math.floor(Number(params?.get('perPage'))) || 50));
    const options = {
      // liked_at is what a transfer sets, so imported songs sort into the
      // list where they belong (ensure_likes_fields.pb.js); `created` is the
      // tie-break and covers a row written before the backfill ran.
      filter: `user = "${user.id}"`,
      sort: '-liked_at,-created',
      expand: 'track',
    };
    const result = paged
      ? await pb.collection('likes').getList(page, perPage, options)
      : { items: await pb.collection('likes').getFullList(options), totalItems: -1, totalPages: -1 };
    // addedAt: when it was liked (a transfer backdates liked_at; a row from
    // before the backfill only has `created`), for "Date added".
    const tracks = result.items.flatMap((r): CollectionTrack[] => {
      const track = mapTrackRow(((r.expand?.track as unknown) ?? null) as TrackRecord | null);
      return track ? [{ ...track, addedAt: String(r.liked_at || r.created || '') }] : [];
    });
    return Response.json(
      paged ? { tracks, page, perPage, totalItems: result.totalItems, totalPages: result.totalPages } : { tracks },
    );
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    return fromError(e);
  }
});

export const POST = withRequestLog('likes', async (request: NextRequest) => {
  try {
    const { pb, user } = await requireUser();
    const body = (await request.json().catch(() => null)) as { track?: Track } | null;
    const track = body?.track;
    if (!track?.id) return jsonError('track required', 400);

    const trackRecordId = await upsertCatalogTrack(track);

    try {
      await pb.collection('likes').create({
        user: user.id,
        track: trackRecordId,
        liked_at: new Date().toISOString(),
        origin: 'user',
      });
    } catch (e) {
      // Unique (user, track): already liked. Treat as idempotent. Any other
      // 400 is a like that was not saved, and must not answer as if it was.
      if (!isUniqueHit(e, ['user', 'track'])) throw e;
    }
    return Response.json({ ok: true }, { status: 201 });
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    return fromError(e);
  }
});
