import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** TanStack's useQuery/useQueries render saved lists while a section
 *  hydrates (React #418). App code uses hooks/useHydrationSafeQuery instead. */
const ROOTS = ['app', 'components', 'hooks', 'lib', 'stores'];
const ALLOWED = new Set([join('hooks', 'useHydrationSafeQuery.ts')]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('query hook imports', () => {
  it("no app file imports TanStack's useQuery or useQueries directly", () => {
    const offenders = ROOTS.flatMap(sources).filter((file) => {
      if (ALLOWED.has(file)) return false;
      const imports = readFileSync(file, 'utf8').match(/import\s*\{[^}]*\}\s*from\s*'@tanstack\/react-query'/g) ?? [];
      return imports.some((line) => /\buse(Query|Queries)\b(?!Client)/.test(line.replace(/useQueryClient/g, '')));
    });
    expect(offenders).toEqual([]);
  });
});
