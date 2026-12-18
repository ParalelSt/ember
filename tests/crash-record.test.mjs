import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boundedTail, safeParseCrashLines, writeCrashEvent } from '../scripts/crash-record.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-crash-record-'));
const results = [];
const check = (name, ok) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };
try {
  const now = new Date('2026-11-27T12:00:00.000Z');
  const tail = boundedTail(`Authorization: Bearer abcdefghijklmnop\nuser@example.com\n${'x'.repeat(600)}`);
  check('tails are bounded and credential scrubbed', tail.length === 3 && tail[0].includes('[scrubbed]') && tail[2].length <= 500);
  const first = writeCrashEvent({ service: 'next', kind: 'process_exit', status: 'exit code 1', lastLogLines: 'Bearer abcdefghijklmnop' }, { logDir: dir, now });
  const repeat = writeCrashEvent({ service: 'next', kind: 'process_exit', status: 'exit code 1', lastLogLines: 'same incident' }, { logDir: dir, now: new Date(now.getTime() + 1000) });
  check('same service and failure group into one incident', Boolean(first && repeat && first.incidentId === repeat.incidentId && repeat.repeatCount === 2));
  check('schema includes bounded scrubbed event data', first?.schemaVersion === 1 && first.lastLogLines[0].includes('[scrubbed]'));
  const journal = path.join(dir, 'crashes-2026-11-27.jsonl');
  fs.appendFileSync(journal, '{broken\n');
  check('corrupt JSONL lines are ignored', safeParseCrashLines(fs.readFileSync(journal, 'utf8')).length === 2);
  fs.writeFileSync(path.join(dir, 'crashes-2026-08-01.jsonl'), '{}\n');
  writeCrashEvent({ service: 'update', kind: 'failed_update', status: 'build failed' }, { logDir: dir, now });
  check('records older than 90 days are pruned', !fs.existsSync(path.join(dir, 'crashes-2026-08-01.jsonl')));
  check('daily JSONL file written', fs.existsSync(journal));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
if (results.some(ok => !ok)) process.exitCode = 1;
