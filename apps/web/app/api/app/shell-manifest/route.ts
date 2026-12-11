import { withRequestLog } from '@/lib/logger/withRequestLog';
import { listStaticFiles, staticDir } from '@/lib/shellManifest';

export const dynamic = 'force-dynamic';

/** GET /api/app/shell-manifest: what the Android app's shell service worker
 *  (public/shell-sw.js) stores at install, `{ buildId, files }`.
 *
 *  `buildId` is the build this server runs (next.config.ts). The worker was
 *  registered for one build and gives up when this differs: the host is
 *  part way through an update, and a snapshot mixing two builds would serve
 *  pages whose chunks are missing.
 *
 *  503 with no build id or no files (a dev server, a missing build): an
 *  empty snapshot would look complete and serve a page with no scripts.
 *  Behind sign-in like any other route (proxy.ts): only the app of someone
 *  signed in installs the worker. */
export const GET = withRequestLog('app/shell-manifest', async () => {
  const buildId = process.env.NEXT_PUBLIC_BUILD_ID ?? '';
  const files = buildId ? await listStaticFiles(staticDir()) : [];
  if (!buildId || files.length === 0) {
    return Response.json({ error: 'No build to snapshot' }, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({ buildId, files }, { headers: { 'cache-control': 'no-store' } });
});
