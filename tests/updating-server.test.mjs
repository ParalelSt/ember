import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('stand-in responds with updating status, version JSON, and the update page', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['scripts/updating-server.mjs', String(port)], { cwd: root, stdio: 'ignore' });
  t.after(() => child.kill('SIGTERM'));
  let response;
  for (let tries = 0; tries < 50; tries++) {
    try {
      response = await fetch(`http://127.0.0.1:${port}/api/version`);
      break;
    } catch {
      await delay(20);
    }
  }
  assert.ok(response, 'server should start');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-ember-updating'), '1');
  assert.equal(response.headers.get('connection'), 'close');
  assert.deepEqual(await response.json(), { updating: true });

  const page = await fetch(`http://127.0.0.1:${port}/playlist/1`);
  assert.equal(page.status, 503);
  assert.equal(page.headers.get('x-ember-updating'), '1');
  assert.equal(page.headers.get('connection'), 'close');
  const html = await page.text();
  assert.match(html, /Ember is updating/);
  assert.match(html, /This takes about two minutes/);
  assert.match(html, /keep listening to songs that are already downloaded/i);
  assert.match(html, /fetch\('\/api\/version'/);
  assert.match(html, /setTimeout\(check,3000\)/);
});

test('stand-in serves when started through a symlinked path', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updating-link-'));
  const link = path.join(dir, 'scripts-link');
  fs.symlinkSync(path.join(root, 'scripts'), link);
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(link, 'updating-server.mjs'), String(port)], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true }); });
  let response;
  for (let tries = 0; tries < 50 && !response; tries++) {
    try {
      response = await fetch(`http://127.0.0.1:${port}/api/version`);
    } catch {
      await delay(100);
    }
  }
  assert.equal(response?.status, 503);
});
