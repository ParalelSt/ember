import 'server-only';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Every file of the running build under .next/static, as the URL a page
 *  asks for it by (/_next/static/..., each segment encoded the way Next
 *  writes its script tags). The shell service worker (public/shell-sw.js)
 *  stores them all, so the app can start with no network.
 *
 *  Listed at request time rather than at build time: the lazily loaded
 *  chunks (the full-screen player, lyrics, the Classic look) are in here
 *  too, and no build step has to remember to write a list. Source maps are
 *  left out; nothing a page runs asks for them. */
export async function listStaticFiles(staticDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, rel: string[]): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const parts = [...rel, e.name];
      if (e.isDirectory()) await walk(path.join(dir, e.name), parts);
      else if (e.isFile() && !e.name.endsWith('.map')) {
        out.push('/_next/static/' + parts.map((p) => encodeURIComponent(p)).join('/'));
      }
    }
  }
  await walk(staticDir, []);
  return out.sort();
}

/** Where `next start` keeps the build: apps/web/.next/static. */
export function staticDir(): string {
  return path.join(process.cwd(), '.next', 'static');
}
