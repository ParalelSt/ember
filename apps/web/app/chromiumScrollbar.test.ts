import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Chromium 121+ (the Windows app's WebView2) ignores ::-webkit-scrollbar rules
// wherever scrollbar-color or a non-none scrollbar-width applies, and draws a
// classic bar with arrow buttons instead. Those properties are Firefox-only.
describe('chromium scrollbars', () => {
  const css = readFileSync(path.join(process.cwd(), 'app/globals.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  const head = '@supports not selector(::-webkit-scrollbar)';
  const start = css.indexOf(head);
  let end = css.indexOf('{', start);
  for (let depth = 0; end < css.length; end++) {
    if (css[end] === '{') depth++;
    if (css[end] === '}' && --depth === 0) break;
  }
  const firefoxOnly = css.slice(start, end + 1);
  const rest = css.slice(0, start) + css.slice(end + 1);

  it('keeps the standard properties inside the Firefox-only block', () => {
    expect(start).toBeGreaterThan(-1);
    expect(firefoxOnly).toContain('scrollbar-width: thin;');
    expect(firefoxOnly).toContain('scrollbar-color:');
    expect(rest).not.toMatch(/scrollbar-color\s*:/);
    // `none` only hides a bar, so it is safe in either engine.
    expect(rest).not.toMatch(/scrollbar-width\s*:(?!\s*none)/);
  });

  it('removes the arrow buttons', () => {
    expect(rest).toMatch(/::-webkit-scrollbar-button \{ display: none; width: 0; height: 0; \}/);
  });
});
