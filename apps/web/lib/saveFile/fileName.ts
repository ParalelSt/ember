/** Names and addresses for "Save song file" (a song kept as a plain audio
 *  file on the device: docs/APPS.md "Saved song files"). Shared by the host
 *  route that builds the file and the apps that store it, so a file has the
 *  same name wherever it lands. Pure: no DOM, no Node. */

import type { Track } from '@/types/track';

/** Longest file name stem, in UTF-8 bytes (file systems count bytes, 255
 *  for a whole name): room left for " (12)" and the extension. Kept the
 *  same in the Android app (PublicMusic.kt) and the desktop app (saved.rs). */
export const FILE_STEM_MAX_BYTES = 200;

const utf8Length = (cp: string) => {
  const c = cp.codePointAt(0) ?? 0;
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
};

/** The longest start of `s` that fits in `max` UTF-8 bytes, never splitting
 *  a character. */
export function cutUtf8(s: string, max: number): string {
  let used = 0;
  let out = '';
  for (const cp of s) {
    used += utf8Length(cp);
    if (used > max) break;
    out += cp;
  }
  return out;
}

/** Windows refuses these as file names whatever the extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** One part of a name: no path separators, quotes, wildcards or control
 *  characters, single spaces. */
function cleanPart(s: string | null | undefined): string {
  return (s ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Artist - Title", safe as a file name on Windows, macOS, Linux and
 *  Android, without an extension. "Song" when the track has no name. */
export function songFileStem(t: { artist?: string | null; title?: string | null }): string {
  const artist = cleanPart(t.artist);
  const title = cleanPart(t.title);
  let stem = artist && title ? `${artist} - ${title}` : title || artist;
  // Cut by bytes, on a character boundary, so an emoji is never split.
  stem = cutUtf8(stem, FILE_STEM_MAX_BYTES);
  // No leading dots (a hidden file), no trailing dots or spaces (Windows
  // drops them, and then two names collide).
  stem = stem.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!stem) return 'Song';
  return RESERVED.test(stem) ? `_${stem}` : stem;
}

/** The file name a saved song gets: `Artist - Title.m4a`. */
export function songFileName(t: { artist?: string | null; title?: string | null }, ext = 'm4a'): string {
  return `${songFileStem(t)}.${ext.replace(/^\./, '').toLowerCase()}`;
}

/** The extension for an audio Content-Type, for a file served as it is (a
 *  member upload keeps its own format). */
export function extForAudioType(contentType: string | null | undefined): string {
  const t = (contentType ?? '').split(';')[0].trim().toLowerCase();
  switch (t) {
    case 'audio/mpeg': return 'mp3';
    case 'audio/flac': return 'flac';
    case 'audio/ogg': return 'ogg';
    case 'audio/wav': return 'wav';
    case 'audio/webm': return 'webm';
    default: return 'm4a';
  }
}

/** Only these songs can be saved: a YouTube song (the host builds a tagged
 *  m4a) or a member upload (served as it is). Not a radio station, a
 *  Jamendo song (the host has no copy) or a song the host cannot play. */
export function canSaveSongFile(t: Pick<Track, 'source' | 'unavailableAt'>): boolean {
  return (t.source === 'youtube' || t.source === 'upload') && !t.unavailableAt;
}

/** Tags longer than this are cut: a title is never this long, and the
 *  values travel in a URL. */
export const TAG_MAX = 200;

/** The host route that answers the song as a file (attachment), with the
 *  tags the file should carry. Relative to the Ember server. */
export function songFileUrl(t: Pick<Track, 'id' | 'title' | 'artist' | 'album' | 'artworkUrl'>): string {
  const q = new URLSearchParams();
  const put = (k: string, v: string | null | undefined) => {
    const s = (v ?? '').trim().slice(0, TAG_MAX);
    if (s) q.set(k, s);
  };
  put('title', t.title);
  put('artist', t.artist);
  put('album', t.album);
  // Only an absolute cover: an upload's own cover is already in its file.
  if (t.artworkUrl && /^https:\/\//i.test(t.artworkUrl)) q.set('art', t.artworkUrl.slice(0, 1000));
  const qs = q.toString();
  return `/api/tracks/${encodeURIComponent(t.id)}/file${qs ? `?${qs}` : ''}`;
}

/** `attachment` with the real name for browsers that read RFC 5987
 *  (`filename*`), and an ASCII one for those that do not: a header value
 *  outside Latin-1 would make the whole answer fail. */
export function attachmentHeader(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').trim() || 'song.m4a';
  // encodeURIComponent leaves ' ( ) * alone, which RFC 5987 does not allow.
  const utf8 = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
