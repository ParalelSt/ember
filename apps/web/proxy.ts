import { NextResponse, type NextRequest } from 'next/server';
import PocketBase, { type RecordModel } from 'pocketbase';
import { serverLogger } from '@/lib/logger/server';
import { PUBLIC_PATHS, isPublicPage as isPublicPath } from '@/lib/publicPaths';
import { checkRateLimit, clientIp, type RateLimitConfig } from '@/lib/rateLimitCore';
import { linkCookie } from '@/lib/qrLogin/codes';
import { UI_MODE_PARAM, parseUiMode, uiModeSetCookie } from '@/lib/uiMode';
import { perfLogEnabled } from '@/lib/perf/hostSwitch';
import { cachedSession, holdSessions, shouldRotate, verifySession } from '@/lib/sessionCache';
import { shellSwSwitch } from '@/lib/shellSw/switch';

// Middleware runs server-side, so it needs an absolute URL. The public
// NEXT_PUBLIC_POCKETBASE_URL may be the relative `/pb` proxy path; fall back to
// localhost when it isn't absolute.
const RAW_PB_URL =
  process.env.POCKETBASE_URL ??
  process.env.NEXT_PUBLIC_POCKETBASE_URL ??
  'http://127.0.0.1:8090';
const PB_URL = /^https?:\/\//.test(RAW_PB_URL) ? RAW_PB_URL : 'http://127.0.0.1:8090';

// Public pages live in lib/publicPaths.ts (lib/api.ts reads the same list).
export { PUBLIC_PATHS };
// /api/youtube/stream/ is public for songs already on disk (shared /track
// links); the route itself refuses to fetch anything new for a caller who is
// not signed in (lib/downloadAccess, security audit 2026-09-25, M2).
const PUBLIC_API_PREFIXES = ['/api/youtube/stream/', '/api/search', '/api/tracks', '/api/youtube/search', '/api/youtube/trending', '/api/youtube/recommended', '/api/youtube/artist', '/api/youtube/album', '/api/youtube/track/', '/api/discord/', '/api/auth/',
  // The desktop updater runs in Rust with no browser session, so its feed and
  // the asset proxy must be reachable without one. They expose the latest
  // version and a proxied installer, no user data.
  '/api/desktop/',
  // The same for the phone app's updater (AppUpdater.kt): a signed-out phone
  // must still update. Only these two routes: the latest version and its
  // APK. Anything else added under /api/android/ stays behind sign-in.
  '/api/android/update', '/api/android/apk/',
  // The launch gate of every native shell (app/api/app/update): asked
  // before anyone can sign in. Only this route under /api/app/.
  '/api/app/update'];
// Exact paths, not prefixes. /api/version: which version this server runs,
// for `npm run host-check`; the same number Settings shows. /apk (rewritten
// to /api/android/latest-apk in next.config.ts): the newest Android APK, for
// installing by hand on a device nobody is signed in on, like a car head
// unit. Only the current release's APK, no user data.
const PUBLIC_API_EXACT = new Set(['/api/version', '/apk', '/api/android/latest-apk']);

/** An upload's audio or cover asked for with a signed cast link (`?st=`):
 *  a Chromecast has no session to send. Let through to the route, which
 *  checks the link (lib/streamToken) and refuses anything else it would
 *  refuse a signed-out caller. Only these two paths: a link is never a
 *  sign-in anywhere else. */
const UPLOAD_MEDIA_PATH = /^\/api\/uploads\/[A-Za-z0-9]{1,40}\/(stream|art)$/;
export function isSignedMediaRequest(path: string, params: URLSearchParams): boolean {
  return UPLOAD_MEDIA_PATH.test(path) && !!params.get('st');
}

/** Next's own files and the images in public/. Scripts are not on the list:
 *  the public ones (/sw.js, the shell worker) are in PUBLIC_PATHS, and a blanket `.js` rule
 *  let any path ending in .js (an API route included) skip the sign-in check
 *  (bughunt W01). Nothing under /api/ counts, whatever it ends in. */
export function isStaticAsset(path: string): boolean {
  if (path.startsWith('/_next/')) return true;
  if (path.startsWith('/api/')) return false;
  return /\.(png|svg|ico|webmanifest)$/.test(path);
}

/** PocketBase routes only a superuser uses (as PocketBase itself sees the
 *  path, after the /pb prefix): the admin UI, superuser sign-in and
 *  management, settings, backups, logs and the collection definitions. The
 *  server's own admin client reaches PocketBase directly on POCKETBASE_URL,
 *  so nothing legitimate asks for these through /pb. next.config.ts keeps the
 *  same list out of its /pb rewrite for paths this proxy's matcher skips.
 *  /api/ember/* are the QR sign-in hook routes (pb_hooks/qr_login.pb.js):
 *  they mint sessions, so they are superuser-only AND never proxied. */
const PB_SUPERUSER_ROUTES = [
  /^\/_(\/|$)/,
  /^\/api\/(admins|settings|backups|logs|ember)(\/|$)/,
  /^\/api\/collections\/_superusers(\/|$)/,
  /^\/api\/collections(\/[^/]*)?\/?$/,
];

/** The path as a server would finally route it: percent-decoded until
 *  stable, backslashes and repeated slashes folded, dot segments resolved
 *  (never above the root), lower-cased. null when the encoding is broken. */
function normalizePath(raw: string): string | null {
  let p = raw;
  for (let i = 0; i < 5; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(p);
    } catch {
      return null;
    }
    if (decoded === p) break;
    p = decoded;
  }
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  const trailing = /[/\\]$/.test(p) && parts.length > 0 ? '/' : '';
  return ('/' + parts.join('/') + trailing).toLowerCase();
}

/** True for a /pb request that would reach PocketBase's superuser surface
 *  (bughunt W14). Checks every spelling that still lands on the same route:
 *  encoded letters or slashes, doubled slashes, dot segments, other case. */
export function isBlockedPbPath(path: string): boolean {
  const full = normalizePath(path);
  const rawPb = /^\/pb(\/|$)/i.test(path);
  const normPb = full !== null && /^\/pb(\/|$)/.test(full);
  if (!rawPb && !normPb) return false;
  // What PocketBase would be asked for once the rewrite drops the prefix.
  const targets = [rawPb ? normalizePath(path.slice(3) || '/') : null, normPb ? full.slice(3) || '/' : null];
  if (full === null || (rawPb && targets[0] === null)) return true;
  return targets.some((t) => t !== null && PB_SUPERUSER_ROUTES.some((re) => re.test(t)));
}

/** PocketBase's password and account-recovery endpoints, as PocketBase sees
 *  the path after the /pb prefix. PocketBase 0.22 has no rate limit of its
 *  own, so without this anyone could guess a member's (or the owner's)
 *  password as fast as the server answers (security audit 2026-09-25, S4). */
const PB_AUTH_ROUTE = /^\/api\/collections\/[^/]+\/(auth-with-password|auth-with-oauth2|request-[a-z-]+|confirm-[a-z-]+)\/?$/;

/** Per client IP, across all of those endpoints: a person signing in, even
 *  fumbling, or resetting a password stays far below it. */
export const PB_AUTH_LIMIT: RateLimitConfig = { windowMs: 15 * 60_000, max: 20 };

/** True for a /pb request to one of PocketBase's sign-in or recovery
 *  endpoints, however the path is spelled. */
export function isPbAuthPath(path: string): boolean {
  const full = normalizePath(path);
  if (full === null || !/^\/pb(\/|$)/.test(full)) return false;
  return PB_AUTH_ROUTE.test(full.slice(3));
}

/** Sign-up: a users record create through /pb (the collection by name or by
 *  PocketBase's own id). Not a sign-in, so it keeps a budget of its own:
 *  isPbAuthPath leaves it out and a member's password typos never cost a
 *  newcomer their Register. It still needs one: anyone could otherwise try
 *  invited emails here without check-email's limit (bughunt X1), and with
 *  no email verification a right guess claims the invite. */
const PB_SIGNUP_ROUTE = /^\/api\/collections\/(users|_pb_users_auth_)\/records\/?$/;

/** Per client IP. A real sign-up is one create, a few more with typos in
 *  the password (PocketBase refuses a short one). */
export const PB_SIGNUP_LIMIT: RateLimitConfig = { windowMs: 10 * 60_000, max: 8 };

/** True for a /pb sign-up, however the path is spelled. */
export function isPbSignUpPath(path: string): boolean {
  const full = normalizePath(path);
  if (full === null || !/^\/pb(\/|$)/.test(full)) return false;
  return PB_SIGNUP_ROUTE.test(full.slice(3));
}

/** A users record written through /pb (PocketBase's id for the users
 *  collection included), and the reset links that change a password or
 *  email by token. */
const PB_USER_RECORD = /^\/api\/collections\/(users|_pb_users_auth_)\/records\/([a-z0-9]{15})\/?$/;
const PB_USER_CONFIRM = /^\/api\/collections\/(users|_pb_users_auth_)\/confirm-(password-reset|email-change)\/?$/;

/** Whose remembered sessions (lib/sessionCache) a /pb request may end: a
 *  user id for a write to that users record, 'all' for a reset link, null
 *  for anything else. */
export function pbSessionChange(method: string, path: string): string | 'all' | null {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
  const full = normalizePath(path);
  if (full === null || !/^\/pb(\/|$)/.test(full)) return null;
  const pbPath = full.slice(3);
  if (PB_USER_CONFIRM.test(pbPath)) return 'all';
  return PB_USER_RECORD.exec(pbPath)?.[2] ?? null;
}

/** PocketBase's own error shape, so the sign-in form shows it as it shows
 *  any other PocketBase error. */
function tooManyAttempts(retryAfter: number): Response {
  return Response.json(
    { code: 429, message: `Too many attempts. Try again in about ${Math.ceil(retryAfter / 60)} min.`, data: {} },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } },
  );
}

/** QR sign-in approve links (/link/<token>, plan 1b). A signed-out phone
 *  must sign in first, but the token must not ride along in
 *  /auth?next=... where it would sit in the browser history: it waits in a
 *  short httpOnly cookie only /link can see, and next is plain /link. */
const LINK_PATH = /^\/link\/([A-Za-z0-9_-]{43})$/;
// The lookup route clears it once the card has used it (lib/qrLogin/codes).

/** A Cookie header without the named cookie. */
function withoutCookie(header: string, name: string): string {
  return header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${name}=`))
    .join('; ');
}

/** The original request was https: TLS ends at the tunnel, so trust
 *  X-Forwarded-Proto for the scheme the browser used. */
function requestIsHttps(req: NextRequest): boolean {
  return req.headers.get('x-forwarded-proto') === 'https' || req.nextUrl.protocol === 'https:';
}

/** `?ui=legacy` or `?ui=new` on a page: set this device's UI cookie
 *  (lib/uiMode) and send the browser to the same URL without the parameter.
 *  The sign-in checks run on that next request, so /auth?next= and /link
 *  work as they would without it. null when the request is not a switch:
 *  no parameter, an unknown value, a non-GET, or an API, /pb or static path. */
export function uiModeSwitch(req: NextRequest): NextResponse | null {
  const mode = parseUiMode(req.nextUrl.searchParams.get(UI_MODE_PARAM));
  if (!mode) return null;
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  const path = req.nextUrl.pathname;
  if (path.startsWith('/api/') || path === '/pb' || path.startsWith('/pb/') || isStaticAsset(path)) return null;
  const url = req.nextUrl.clone();
  url.searchParams.delete(UI_MODE_PARAM);
  const redirect = NextResponse.redirect(url);
  redirect.headers.append('set-cookie', uiModeSetCookie(mode, requestIsHttps(req)));
  return redirect;
}

/** The host turned the shell service worker off (EMBER_SHELL_SW=off,
 *  lib/shellSw/switch.ts): the browser's next check of /shell-sw.js gets the
 *  kill-switch worker instead, which removes it and its snapshots. null when
 *  the request is anything else or the switch is on. */
export function shellSwKill(req: NextRequest): NextResponse | null {
  if (req.nextUrl.pathname !== '/shell-sw.js' || shellSwSwitch() !== 'off') return null;
  const url = req.nextUrl.clone();
  url.pathname = '/shell-sw-kill.js';
  url.search = '';
  const res = NextResponse.rewrite(url);
  res.headers.set('cache-control', 'no-cache');
  return res;
}

export default async function proxy(req: NextRequest) {
  const kill = shellSwKill(req);
  if (kill) return kill;

  // The superuser surface never goes through the public app (bughunt W14):
  // anyone who reached it could try the superuser password from the internet.
  if (isBlockedPbPath(req.nextUrl.pathname)) {
    return new NextResponse('Not found', { status: 404 });
  }

  // `?ui=legacy` / `?ui=new`: switch this device's look, then come back.
  const uiSwitch = uiModeSwitch(req);
  if (uiSwitch) return uiSwitch;

  // Sign-in and recovery attempts through /pb, counted per client IP. The
  // body is PocketBase's own error shape, so the sign-in form shows the
  // message as it shows any other PocketBase error.
  if (req.method === 'POST' && isPbAuthPath(req.nextUrl.pathname)) {
    const limit = checkRateLimit(`pb-auth:${clientIp(req)}`, PB_AUTH_LIMIT);
    if (!limit.ok) return tooManyAttempts(limit.retryAfter);
  }
  if (req.method === 'POST' && isPbSignUpPath(req.nextUrl.pathname)) {
    const limit = checkRateLimit(`pb-signup:${clientIp(req)}`, PB_SIGNUP_LIMIT);
    if (!limit.ok) return tooManyAttempts(limit.retryAfter);
  }

  // Per-request id, attached to outgoing responses + any server log lines.
  // Set on both the forwarded request (so route handlers in withRequestLog
  // can read it back via req.headers) and the response (so the client's
  // api error entries can correlate with the server-side log line: see
  // lib/api.ts).
  const reqId = Math.random().toString(36).slice(2, 10);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-request-id', reqId);

  // Load the user from the pb_auth cookie. PocketBase's exportToCookie /
  // loadFromCookie round-trip means we don't need to manually parse the JWT.
  const pb = new PocketBase(PB_URL);
  try {
    pb.authStore.loadFromCookie(req.headers.get('cookie') ?? '', 'pb_auth');
  } catch (e) {
    serverLogger.error('middleware', 'loadFromCookie threw', undefined, e, { reqId, route: req.nextUrl.pathname });
  }

  // The TLS terminates at the tunnel; trust X-Forwarded-Proto for the
  // original scheme so we match Secure correctly behind Tailscale Funnel
  // / Cloudflare Tunnel / any reverse proxy.
  const isHttps = requestIsHttps(req);
  const cookieOpts = { httpOnly: false, secure: isHttps, sameSite: 'lax' } as const;
  const setCookies: string[] = [];
  /** PocketBase could not be asked at all (down, unreachable): the session
   *  may be fine, so an API call must not hear "signed out". */
  let checkFailed = false;
  /** How long the session check took, for the Server-Timing header. */
  let authMs: number | null = null;

  // The session check (docs/android-performance.md, section 9). A token
  // PocketBase accepted moments ago is accepted from memory
  // (lib/sessionCache: hashed, bounded, SESSION_CACHE_TTL_MS, never past the
  // token's expiry); otherwise PocketBase is asked with an auth refresh. The
  // browser only gets the new token once its own is an hour old: a cookie
  // that changed on every request meant no answer was ever reused, and the
  // route checked it all over again.
  if (pb.authStore.isValid) {
    const token = pb.authStore.token;
    const cookieRecord = pb.authStore.record;
    /** Keep `nextToken` with PocketBase's record in the auth store. The
     *  browser gets a cookie only for a new token, or when the cookie's copy
     *  names another member or another admin flag than PocketBase's: the
     *  rest of the copy (name, avatar, theme) the browser keeps current
     *  itself, and memory may be a little older than it. */
    const settle = (nextToken: string, record: RecordModel) => {
      pb.authStore.save(nextToken, record);
      const differs = cookieRecord?.id !== record.id || (cookieRecord?.is_admin === true) !== (record.is_admin === true);
      if (nextToken !== token || differs) setCookies.push(pb.authStore.exportToCookie(cookieOpts));
    };
    const authStart = performance.now();
    const hit = cachedSession(token);
    if (hit) {
      settle(token, hit);
      authMs = performance.now() - authStart;
    } else {
      try {
        const fresh = await verifySession(token, async () => {
          const res = await pb.collection('users').authRefresh({ requestKey: null });
          return { record: res.record, token: res.token };
        });
        authMs = performance.now() - authStart;
        settle(shouldRotate(token, fresh.token) ? fresh.token : token, fresh.record);
      } catch (e) {
        // An expired or invalid token is ROUTINE, someone came back after a
        // fortnight, or the server was reinstalled. Logging it as an error fills
        // the host's error log (and every bug report, which counts server errors)
        // with non-events and buries the real ones. Only unexpected failures,
        // PocketBase unreachable, a 5xx, deserve the error log.
        const status = (e as { status?: number } | undefined)?.status;
        const expiredSession = status === 401 || status === 403;
        if (!expiredSession) {
          serverLogger.error('middleware', 'authRefresh failed', { status }, e, {
            reqId,
            route: req.nextUrl.pathname,
          });
          checkFailed = true;
        }
        authMs = performance.now() - authStart;
        pb.authStore.clear();
        if (expiredSession) {
          // A session PocketBase refuses is dead for good (bughunt V5): drop
          // the cookie in the browser, and keep it from this request's render,
          // whose root layout would otherwise paint a signed-in shell from it
          // and set every signed-in fetch off into a 401.
          setCookies.push(pb.authStore.exportToCookie(cookieOpts));
          requestHeaders.set('cookie', withoutCookie(req.headers.get('cookie') ?? '', 'pb_auth'));
        }
      }
    }
  }

  // A change to a member's account through /pb (their own password or
  // email) can end their other sessions at PocketBase: stop vouching for
  // them from memory, and keep nothing about them until PocketBase has had
  // time to apply it (it has not seen the request yet). A password reset by
  // link names nobody: everyone.
  const sessionChange = pbSessionChange(req.method, req.nextUrl.pathname);
  if (sessionChange) holdSessions(sessionChange);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('x-request-id', reqId);
  // The page reads this from its resource timing to tell a slow session
  // check from a slow page (docs/android-performance.md, section 3).
  if (authMs !== null && perfLogEnabled()) response.headers.append('server-timing', `auth;dur=${authMs.toFixed(1)}`);
  for (const c of setCookies) response.headers.append('set-cookie', c);

  // Only a record that came with a live token counts: the cookie's copy of
  // an expired session is not a session (the routes refuse it too).
  const user = pb.authStore.isValid ? pb.authStore.record : null;
  const path = req.nextUrl.pathname;

  const isPublicPage = isPublicPath(path);
  const isPublicApi = PUBLIC_API_EXACT.has(path) || (path.startsWith('/api/') && PUBLIC_API_PREFIXES.some((p) => path.startsWith(p)))
    || isSignedMediaRequest(path, req.nextUrl.searchParams);
  // /pb/* is the same-origin proxy to PocketBase; it must stay open to anons
  // so the sign-in / sign-up endpoints work before there's a session.
  // PocketBase enforces its own per-collection rules on the other side.
  const isPbProxy = path.startsWith('/pb/');
  if (!user && !isPublicPage && !isPublicApi && !isPbProxy && !isStaticAsset(path)) {
    // An API call with no session gets a plain 401 JSON body, not a
    // redirect: fetch() follows redirects and hands the caller the sign-in
    // page's HTML, which res.json() then chokes on ("Unexpected token '<'",
    // bughunt W05). Pages still redirect to /auth as before; lib/api.ts's
    // req() is the one that sends the browser to /auth on a 401.
    if (path.startsWith('/api/')) {
      if (checkFailed) {
        return Response.json(
          { error: 'Could not check your session, try again' },
          { status: 503, headers: response.headers },
        );
      }
      return Response.json(
        { error: 'Unauthorized' },
        { status: 401, headers: response.headers },
      );
    }
    const url = req.nextUrl.clone();
    url.pathname = '/auth';
    const isLink = path.startsWith('/link/');
    if (isLink) url.search = '';
    url.searchParams.set('next', isLink ? '/link' : path);
    const redirect = NextResponse.redirect(url);
    for (const c of setCookies) redirect.headers.append('set-cookie', c);
    const linkToken = LINK_PATH.exec(path)?.[1];
    if (linkToken) redirect.headers.append('set-cookie', linkCookie(linkToken, 300, isHttps));
    return redirect;
  }

  if (user && path === '/auth') {
    const url = req.nextUrl.clone();
    url.pathname = '/';
    url.search = '';
    return NextResponse.redirect(url);
  }

  return response;
}

export const config = {
  // Skip Next internals + static assets so we don't burn auth checks on every
  // image fetch. Everything else passes through (pages + API routes).
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|svg|webmanifest)$).*)'],
};
