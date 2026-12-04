import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Owner, 2026-12-04: phones show no scrollbar at all (it sat at the top of the
// full-screen player and stayed visible). Desktop keeps the thin ember bar.
describe('phone scrollbars', () => {
  const css = readFileSync(path.join(process.cwd(), 'app/globals.css'), 'utf8');
  const start = css.indexOf('@media (max-width: 767.98px), (hover: none) and (pointer: coarse)');
  const block = css.slice(start, css.indexOf('}\n  }', start) + 5);

  it('hides both engines\' scrollbars on phones and touch-only screens', () => {
    expect(start).toBeGreaterThan(-1);
    expect(block).toMatch(/html, \* \{ scrollbar-width: none; \}/);
    expect(block).toMatch(/::-webkit-scrollbar \{ display: none;/);
  });

  it('keeps the thin ember bar for everything else', () => {
    expect(css).toContain('scrollbar-width: thin;');
    expect(css).toMatch(/::-webkit-scrollbar \{ width: 6px; height: 6px; \}/);
    expect(css.indexOf('scrollbar-width: thin;')).toBeLessThan(start);
  });
});
