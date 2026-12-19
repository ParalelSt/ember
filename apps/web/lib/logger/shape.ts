import { routeShape } from '@/lib/perf/route';

/** Pages whose id names a song, album, artist, playlist, mix or chart: an id
 *  a report may keep (see the privacy rules in SETUP.md). Every other id in a
 *  path (a QR sign-in token, an invite code, a session) is dropped. */
const ENTITY_PAGES = new Set(['album', 'artist', 'track', 'playlist', 'mix', 'chart']);

/** A page path as a breadcrumb keeps it: the shaped route (`/album/:id`),
 *  plus the id only on an entity page. Shaped on the device, so what sits in
 *  localStorage is already clean. */
export function crumbRoute(pathname: string): { route: string; id?: string } {
  const route = routeShape(pathname);
  const m = /^\/([a-z]+)\/:id$/.exec(route);
  if (!m || !ENTITY_PAGES.has(m[1])) return { route };
  const raw = pathname.split(/[?#]/, 1)[0].split('/').filter(Boolean)[1];
  if (!raw) return { route };
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {
    // A broken escape stays as it was.
  }
  return { route, id };
}

/** An api path as a log line keeps it: the query's values taken out, its
 *  keys kept (`/search?q=&stream=`), so search text never sits in the ring. */
export function logPath(path: string): string {
  const q = path.indexOf('?');
  if (q < 0) return path;
  const hash = path.indexOf('#', q);
  const query = path.slice(q + 1, hash < 0 ? undefined : hash);
  const keys = query
    .split('&')
    .filter(Boolean)
    .map((pair) => `${pair.split('=', 1)[0]}=`);
  return keys.length ? `${path.slice(0, q)}?${keys.join('&')}` : path.slice(0, q);
}
