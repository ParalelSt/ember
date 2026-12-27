import type { NextRequest } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDownloaded,
  findCachedFile,
  isDownloading,
  isTooLargeError,
  isUnavailableError,
  MUSIC_DIR,
} from '@/lib/sources/youtube';
import { newFetchLimitResponse, saveFileLimitResponse, signedInMember } from '@/lib/downloadAccess';
import { isBusyError } from '@/lib/downloadGate';
import { buildSaveFile, cleanTag, readySaveFile, saveKey } from '@/lib/saveFile/build';
import { peekSaveJob, saveJob, waitSaveJob } from '@/lib/saveFile/jobs';
import { attachmentHeader, extForAudioType, songFileName } from '@/lib/saveFile/fileName';
import { readUpload } from '@/lib/uploads/record';
import { MIME_BY_EXT, resolveUploadPath } from '@/lib/uploads';
import { serveFile } from '@/lib/serveFile';
import { withRequestLog } from '@/lib/logger/withRequestLog';
import { serverLogger } from '@/lib/logger/server';

const YOUTUBE_ID_RE = /^youtube:([A-Za-z0-9_-]{11})$/;
const UPLOAD_ID_RE = /^upload:([A-Za-z0-9]{1,64})$/;

/** A saved file is a copy for the member's own device, never shared. */
const PRIVATE = { 'Cache-Control': 'private, no-store' };

const fail = (status: number, error: string, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers });

/** "Save song file" (docs/APPS.md "Saved song files"): the song as one
 *  audio file, sent as an attachment named `Artist - Title.m4a`.
 *
 *  - A YouTube song: the host's cached audio with the title, artist, album
 *    and cover written in (lib/saveFile/build), built once per song.
 *  - A member upload: its own file as it is (it carries its own tags).
 *
 *  Members only: `/api/tracks` is a public prefix in proxy.ts, so the check
 *  is here. A budget of its own per member (30 songs an hour, 200 a day;
 *  the same song again within the hour is free), and a song the host does
 *  not have yet also spends the normal new-fetch budget.
 *
 *  A build that takes longer than a few seconds runs on in the background:
 *  the answer is 202 `{ status: 'building' }` with Retry-After, and asking
 *  again finds the same build. `?ready=1` answers `{ status: 'ready', type }`
 *  instead of the file (the browser checks first, so an error is never
 *  saved as a song; `type` is the file's own, for the apps' Save window). */
export const GET = withRequestLog('tracks/[id]/file', async (request: NextRequest, ctx: RouteContext<'/api/tracks/[id]/file'>) => {
  const { id } = await ctx.params;
  const youtube = YOUTUBE_ID_RE.exec(id)?.[1];
  const upload = UPLOAD_ID_RE.exec(id)?.[1];
  if (!youtube && !upload) return fail(404, "This song can't be saved as a file.");

  const member = await signedInMember();
  if (!member) return fail(401, 'Sign in to save song files.');
  const limited = saveFileLimitResponse(member, id);
  if (limited) return limited;

  const q = request.nextUrl.searchParams;
  const range = request.headers.get('range');

  if (upload) {
    const row = await readUpload(upload);
    const full = row ? resolveUploadPath(String(row.filename ?? '')) : null;
    if (!row || !full || !fs.existsSync(full)) return fail(404, 'That song is not on the server any more.');
    const ext = path.extname(full).toLowerCase();
    if (q.get('ready') === '1') return Response.json({ status: 'ready', type: MIME_BY_EXT[ext] }, { headers: PRIVATE });
    const name = songFileName(
      { artist: cleanTag(q.get('artist')) || String(row.artist ?? ''), title: cleanTag(q.get('title')) || String(row.title ?? '') },
      extForAudioType(MIME_BY_EXT[ext]),
    );
    return serveFile(full, range, { ...PRIVATE, 'Content-Disposition': attachmentHeader(name) });
  }

  const videoId = youtube!;
  const tags = { title: cleanTag(q.get('title')), artist: cleanTag(q.get('artist')), album: cleanTag(q.get('album')) || null };
  const coverUrl = q.get('art');
  const key = saveKey(tags, coverUrl);
  const jobKey = `${videoId}:${key}`;
  try {
    let file = readySaveFile(MUSIC_DIR, videoId, key);
    if (!file) {
      let job = peekSaveJob(jobKey);
      if (!job) {
        const cachedSource = isDownloading(videoId) ? null : findCachedFile(videoId);
        // Joining a download already running costs nothing; a new one is a
        // fetch like any play's.
        if (!cachedSource && !isDownloading(videoId)) {
          const fetchLimited = newFetchLimitResponse(member);
          if (fetchLimited) return fetchLimited;
        }
        job = saveJob(jobKey, async () => {
          const source = cachedSource ?? (await ensureDownloaded(videoId));
          return buildSaveFile({ videoId, source, tags, coverUrl, musicDir: MUSIC_DIR });
        });
      }
      file = await waitSaveJob(jobKey, job);
      if (!file) return Response.json({ status: 'building' }, { status: 202, headers: { ...PRIVATE, 'Retry-After': '3' } });
    }
    if (q.get('ready') === '1') return Response.json({ status: 'ready', type: 'audio/mp4' }, { headers: PRIVATE });
    return serveFile(file, range, { ...PRIVATE, 'Content-Disposition': attachmentHeader(songFileName(tags)) });
  } catch (e) {
    if (isBusyError(e)) return fail(503, 'The server is busy, try again in a moment.', { 'Retry-After': String(e.retryAfter) });
    if (isUnavailableError(e)) return fail(410, 'This song is not available any more.');
    if (isTooLargeError(e)) return fail(413, e.message);
    serverLogger.warn('save-file', 'song file failed', { videoId, error: e instanceof Error ? e.message : String(e) });
    return fail(502, "Couldn't make the song file, try again later.");
  }
});
