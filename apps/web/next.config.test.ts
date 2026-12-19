// @vitest-environment node
import { describe, it, expect } from 'vitest';
import nextConfig from './next.config';
import { MAX_UPLOAD_BYTES } from './lib/uploads';

// [bughunt W04] Next buffers a proxied request body up to
// proxyClientMaxBodySize and silently truncates the rest (no error, see
// node_modules/next/dist/docs/.../proxyClientMaxBodySize.md), so a song
// upload near the 50MB cap in lib/uploads.ts must fit comfortably under the
// configured limit or it arrives as "No file uploaded".
describe('next.config proxyClientMaxBodySize', () => {
  it('keeps visited dynamic pages and static pages in the router cache', () => {
    expect(nextConfig.experimental?.staleTimes).toEqual({ dynamic: 60, static: 300 });
  });

  it('covers the largest allowed upload plus multipart overhead', () => {
    const raw = nextConfig.experimental?.proxyClientMaxBodySize;
    expect(raw).toBeDefined();
    const match = /^(\d+(?:\.\d+)?)(b|kb|mb|gb)$/i.exec(String(raw));
    expect(match).not.toBeNull();
    const [, num, unit] = match!;
    const multiplier = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[unit.toLowerCase()]!;
    const bytes = Number(num) * multiplier;

    expect(bytes).toBeGreaterThan(MAX_UPLOAD_BYTES);
    // Regression guard: 12mb (the old value) truncated a 13MB upload, see
    // FIXER-BRIEF repro. Fail loudly if it ever regresses that low again.
    expect(bytes).toBeGreaterThan(12 * 1024 * 1024);
  });
});

// The /pb rewrite leaves PocketBase's superuser surface out for paths
// proxy.ts's matcher skips; the QR sign-in hook routes (/api/ember/*) are on
// that list too (plan 2d).
describe('next.config /pb rewrite', () => {
  async function pbPathPattern(): Promise<RegExp> {
    const rewrites = await (nextConfig.rewrites as () => Promise<{ source: string }[]>)();
    const pb = rewrites.find((r) => r.source.startsWith('/pb/'));
    const inner = /^\/pb\/:path\((.*)\)$/.exec(pb!.source)![1];
    return new RegExp(`^${inner}$`);
  }

  it('never forwards the /api/ember hook routes', async () => {
    const re = await pbPathPattern();
    for (const p of ['api/ember/qr-login/mint', 'api/ember/qr-login/revoke-all', 'api/ember', 'api/ember/', 'api/admins/auth-with-password']) {
      expect(re.test(p), p).toBe(false);
    }
  });

  it('still forwards the member-facing API', async () => {
    const re = await pbPathPattern();
    for (const p of ['api/collections/users/auth-with-password', 'api/files/x/y/z.png', 'api/realtime', 'api/emberx']) {
      expect(re.test(p), p).toBe(true);
    }
  });
});

describe('next.config redirects', () => {
  it('sends the old /library/uploads URL to Settings > Uploads', async () => {
    const rules = await nextConfig.redirects!();
    expect(rules).toContainEqual(
      expect.objectContaining({ source: '/library/uploads', destination: '/settings/uploads' }),
    );
  });
});

// The short Android download address the head unit help text gives out.
describe('next.config /apk rewrite', () => {
  it('sends /apk to the newest-APK route', async () => {
    const rewrites = await (nextConfig.rewrites as () => Promise<{ source: string; destination: string }[]>)();
    expect(rewrites).toContainEqual({ source: '/apk', destination: '/api/android/latest-apk' });
  });
});

// The shell service worker (public/shell-sw.js) names its snapshot after the
// build and keeps a page only when x-ember-build matches, so Next's build id,
// the id the page registers the worker with and the header must be one value.
describe('next.config build identity', () => {
  it('uses one build id for Next, the page and the x-ember-build header', async () => {
    const id = await nextConfig.generateBuildId!();
    expect(id).toBe(nextConfig.env?.NEXT_PUBLIC_BUILD_ID);
    expect(id).toMatch(/^[A-Za-z0-9._-]+$/);
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === '/:path*');
    expect(all?.headers).toContainEqual({ key: 'x-ember-build', value: id });
  });

  it('never lets a cache hold the worker scripts', async () => {
    const rules = await nextConfig.headers!();
    for (const source of ['/shell-sw.js', '/shell-sw/:path*']) {
      const rule = rules.find((r) => r.source === source);
      expect(rule?.headers, source).toContainEqual({ key: 'Cache-Control', value: 'no-cache' });
    }
  });
});
