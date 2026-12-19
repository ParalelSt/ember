import type { NextConfig } from "next";
import { execSync } from "node:child_process";
import pkg from "./package.json";

// Where the real PocketBase server lives (server-side / proxy target).
const POCKETBASE_ORIGIN = process.env.POCKETBASE_URL ?? 'http://127.0.0.1:8090';

// The superuser-only PocketBase routes, as a lookahead for the /pb rewrite
// (the same list as PB_SUPERUSER_ROUTES in proxy.ts): the admin UI, superuser
// sign-in and management, settings, backups, logs, collection definitions,
// and the QR sign-in hook routes (/api/ember/*, pb_hooks/qr_login.pb.js).
const PB_SUPERUSER_ROUTES = [
  '_(?:/|$)',
  'api/(?:admins|settings|backups|logs|ember)(?:/|$)',
  'api/collections/_superusers(?:/|$)',
  'api/collections(?:/[^/]*)?/?$',
].join('|');

// Build-time version stamp: the app version from package.json (the one the
// changelog tracks, see docs/changelog-system.md) plus short git SHA and build
// date, e.g. "0.3.0 (a1b2c3d 2026-09-18)". Shown in the settings footer +
// logged to the console on boot + attached to bug reports, so "which version
// is actually running?" is answerable at a glance on any deployment.
function gitSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    // Not a git checkout (tarball deploy).
    return 'unknown';
  }
}

function appVersion(): string {
  return `${pkg.version} (${gitSha()} ${new Date().toISOString().slice(0, 10)})`;
}

/** The build's identity for the Android app's shell service worker
 *  (public/shell-sw.js): the app version plus the git sha, e.g.
 *  "0.7.56-2ac0ba8". Next's own build id, NEXT_PUBLIC_BUILD_ID for the page
 *  and the x-ember-build header on every response all carry this one value,
 *  so the worker can tell which build rendered a page and never puts two
 *  builds' pages in one snapshot. No date in it: the config is evaluated
 *  more than once per build, and every evaluation must agree. Only
 *  characters that are safe in a cache name and a query string. */
function shellBuildId(version: string, sha: string): string {
  return `${version}-${sha}`.replace(/[^A-Za-z0-9._-]/g, '_');
}

const BUILD_ID = shellBuildId(pkg.version, gitSha());

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_APP_VERSION: appVersion(),
    NEXT_PUBLIC_BUILD_ID: BUILD_ID,
  },
  generateBuildId: async () => BUILD_ID,
  // Allow tunnel hostnames to talk to the dev server. Without this, Next 16
  // blocks cross-origin dev requests as a CSRF safeguard. Add a custom domain
  // here too if you run `next dev` behind a named tunnel on one.
  allowedDevOrigins: ['*.trycloudflare.com', '*.ts.net'],

  experimental: {
    // Visited pages stay in the client router cache (seconds), so going back
    // to one is instant instead of a fresh server render.
    staleTimes: { dynamic: 60, static: 300 },
    // proxy.ts sits in front of /api, and Next buffers every request body it
    // proxies up to this size, silently truncating anything past it (no
    // error, just a partial body, see the proxyClientMaxBodySize docs). A
    // bug report or request can carry attachments (lib/attachments.ts) plus
    // its JSON, and a song upload can be up to MAX_UPLOAD_MB (lib/uploads.ts,
    // 50MB default): stay comfortably above the largest of those plus
    // multipart overhead, or uploads over ~12MB silently arrive empty
    // ("No file uploaded", bughunt W04).
    proxyClientMaxBodySize: '55mb',
  },

  // Same-origin proxy for PocketBase: the browser calls `/pb/*` and Next
  // forwards it to the real PocketBase server. This keeps the whole app on a
  // single public origin, so one static tunnel URL covers everything.
  // PocketBase's superuser surface is never forwarded (bughunt W14): proxy.ts
  // answers it with a 404, and this pattern leaves the same routes out for the
  // paths proxy.ts's matcher skips (anything ending in .png, .svg...).
  // The upload page moved from the Library to Settings; old links and
  // bookmarks keep working.
  async redirects() {
    return [{ source: '/library/uploads', destination: '/settings/uploads', permanent: true }];
  },

  async headers() {
    return [
      // Which build rendered a response: the shell worker keeps a page in a
      // build's snapshot only when this matches (public/shell-sw/policy.js).
      { source: '/:path*', headers: [{ key: 'x-ember-build', value: BUILD_ID }] },
      // A worker script must never come from a cache: an update (or the
      // kill switch, proxy.ts) has to reach the phone on its next check.
      { source: '/shell-sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: '/shell-sw/:path*', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },

  async rewrites() {
    return [
      // The short download address for the Android app (typed into a car
      // head unit's browser): the newest APK. Public in proxy.ts.
      { source: '/apk', destination: '/api/android/latest-apk' },
      {
        source: `/pb/:path((?!${PB_SUPERUSER_ROUTES})(?:.*))`,
        destination: `${POCKETBASE_ORIGIN}/:path`,
      },
    ];
  },
};

export default nextConfig;
