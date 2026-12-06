#!/usr/bin/env node
/** One list of what was fixed, made and rejected, kept in the private
 *  Discord channel #tracker. Claude keeps it; the owner only reads it.
 *
 *    npm run tracker -- scan [--days 30]      messages not tracked yet
 *    npm run tracker -- seen <link|id>...     not worth tracking
 *    npm run tracker -- fixed|made|rejected <link> "summary" [--version 0.7.31] [--branch fix/some-branch] [--reason "..."]
 *    npm run tracker -- open <link> "summary" accepted, not done yet
 *    npm run tracker -- release 0.7.31 [--ref HEAD]   version on fixed/made items shipped in it
 *    npm run tracker -- post                  write the list to #tracker (edits in place)
 *    npm run tracker -- list                  show the list here
 *
 *    npm run tracker -- sync                  new messages into the list, posts only if it changed
 *    npm run tracker -- install|uninstall|status   run sync every 5 minutes by itself (launchd)
 *
 *  fixed/made/rejected/open/release post by themselves; --no-post skips it.
 *  A new item needs the full message link (right click, Copy Message Link);
 *  an id alone works for an item that is already tracked.
 *  State: ~/.ember-tools/tracker.json. Decisions: trackerLogic.mjs. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EMBER_CHANNELS, MAIN, ROOT, TOOLS_DIR, botToken, discord, fail, parseArgs, say, sh, tryGit } from './lib.mjs';
import {
  STATUSES,
  emptyState,
  bodyHash,
  markSeen,
  needsPost,
  plistText,
  syncMessages,
  messageLink,
  messageText,
  newMessages,
  normalizeState,
  parseTarget,
  renderTracker,
  splitMessages,
  stampRelease,
  upsertItem,
} from './trackerLogic.mjs';

const stateFile = path.join(TOOLS_DIR, 'tracker.json');
const loadState = () => (fs.existsSync(stateFile) ? normalizeState(JSON.parse(fs.readFileSync(stateFile, 'utf8'))) : emptyState());
function saveState(state) {
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, stateFile);
}

const channelNames = Object.fromEntries(Object.entries(EMBER_CHANNELS).map(([name, id]) => [id, name]));
// #suggestions is the board game chat (OMR), not Ember.
const SOURCES = ['bug-reports', 'recommendations', 'fix-recommendations', 'ideas'];

/** Discord call that reports instead of stopping the tool. */
async function api(method, pathname, body, tries = 3) {
  const res = await fetch(`https://discord.com/api/v10${pathname}`, {
    method,
    headers: { Authorization: `Bot ${botToken()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 429 && tries > 1) {
    // Discord says how long to wait.
    await new Promise((r) => setTimeout(r, Math.min(30, Number(data?.retry_after) || 1) * 1000 + 100));
    return api(method, pathname, body, tries - 1);
  }
  return { ok: res.ok, status: res.status, data };
}

const lockFile = path.join(TOOLS_DIR, 'tracker.lock');
/** One writer at a time. Waits up to `waitMs` for the lock; false when it stays taken. */
async function takeLock(waitMs) {
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      let stale = false;
      try {
        const pid = Number(fs.readFileSync(lockFile, 'utf8'));
        const old = Date.now() - fs.statSync(lockFile).mtimeMs > 10 * 60 * 1000;
        try {
          process.kill(pid, 0);
        } catch {
          stale = true;
        }
        stale ||= old;
      } catch {
        stale = true;
      }
      if (stale) fs.rmSync(lockFile, { force: true });
      else if (Date.now() >= until) return false;
      else await new Promise((r) => setTimeout(r, 300));
    }
  }
}
const dropLock = () => fs.rmSync(lockFile, { force: true });

async function findTrackerChannel() {
  const bug = await api('GET', `/channels/${EMBER_CHANNELS['bug-reports']}`);
  if (!bug.ok) return null;
  const list = await api('GET', `/guilds/${bug.data.guild_id}/channels`);
  if (!list.ok) return null;
  return list.data.find((c) => c.type === 0 && c.name === 'tracker')?.id ?? null;
}

async function post(state, { force = true } = {}) {
  if (!state.channelId) {
    state.channelId = await findTrackerChannel();
    if (!state.channelId) {
      say('No #tracker channel exists yet. Create a private text channel named "tracker" (the bot needs access); the list is kept locally until then.');
      saveState(state);
      return;
    }
    saveState(state);
  }
  const text = renderTracker(state);
  if (!force && !needsPost(state, text)) return say('No change, nothing posted.');
  const chunks = splitMessages(text);
  const ids = [];
  for (let i = 0; i < chunks.length; i++) {
    const payload = { content: chunks[i], allowed_mentions: { parse: [] }, flags: 4 };
    let res = state.messageIds[i] ? await api('PATCH', `/channels/${state.channelId}/messages/${state.messageIds[i]}`, payload) : null;
    // The old message is gone (deleted by hand): make a new one.
    if (!res || res.status === 404) res = await api('POST', `/channels/${state.channelId}/messages`, payload);
    if (!res.ok) {
      say(`✗ Discord said ${res.status} writing the list to #tracker (is the bot allowed in it?). The local list is saved.`);
      return;
    }
    ids.push(res.data?.id ?? state.messageIds[i]);
  }
  for (const extra of state.messageIds.slice(chunks.length)) await api('DELETE', `/channels/${state.channelId}/messages/${extra}`);
  state.messageIds = ids;
  state.postedHash = bodyHash(text);
  saveState(state);
  say(`✓ #tracker updated (${chunks.length} message${chunks.length > 1 ? 's' : ''})`);
}

async function guildId() {
  const bug = await discord(`/channels/${EMBER_CHANNELS['bug-reports']}`);
  return bug.guild_id;
}

async function scan(days) {
  const state = loadState();
  const cutoff = Date.now() - days * 864e5;
  const guild = await guildId();
  let shown = 0;
  for (const name of SOURCES) {
    const id = EMBER_CHANNELS[name];
    const messages = [];
    let before = '';
    for (;;) {
      const page = await discord(`/channels/${id}/messages?limit=100${before}`);
      if (!page.length) break;
      messages.push(...page.filter((m) => Date.parse(m.timestamp) >= cutoff));
      before = `&before=${page[page.length - 1].id}`;
      if (page.length < 100 || Date.parse(page[page.length - 1].timestamp) < cutoff) break;
    }
    for (const m of newMessages(messages, state)) {
      const text = messageText(m).slice(0, 120) || '(attachment only)';
      say(`${m.id.slice(-6)}  ${name}  ${m.author?.username ?? '?'}  ${m.timestamp.slice(0, 10)}`);
      say(`    ${text}`);
      say(`    ${messageLink(guild, id, m.id)}`);
      shown++;
    }
  }
  say(shown ? `\n${shown} not tracked yet.` : 'Nothing untracked.');
}

const LABEL = 'com.ember.tracker';
const plistPath = path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const logPath = path.join(TOOLS_DIR, 'tracker.log');
const domain = () => `gui/${process.getuid()}`;

function install() {
  const inMain = fs.existsSync(path.join(MAIN, 'scripts/ember/tracker.mjs'));
  const script = path.join(inMain ? MAIN : ROOT, 'scripts/ember/tracker.mjs');
  say(`Using ${inMain ? 'the main checkout' : 'this worktree'}: ${script}`);
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, plistText({ label: LABEL, node: process.execPath, script, log: logPath, interval: 300 }));
  sh('launchctl', ['bootout', `${domain()}/${LABEL}`]);
  const res = sh('launchctl', ['bootstrap', domain(), plistPath]);
  if (res.status !== 0) fail(`launchctl bootstrap failed: ${(res.stderr || '').trim()}`);
  say(`✓ tracker sync runs every 5 minutes. Log: ${logPath}`);
}

function uninstall() {
  sh('launchctl', ['bootout', `${domain()}/${LABEL}`]);
  fs.rmSync(plistPath, { force: true });
  say('✓ tracker sync stopped and removed');
}

function status(state) {
  const loaded = sh('launchctl', ['print', `${domain()}/${LABEL}`]).status === 0;
  say(`Automatic sync: ${loaded ? 'loaded' : 'not loaded'}`);
  say(`Last sync: ${state.lastSync ?? 'never'}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const noPost = argv.includes('--no-post');
  const { flags, rest } = parseArgs(argv.filter((a) => a !== '--no-post'));
  const [command, ...args] = rest;
  const done = async (next) => {
    saveState(next);
    if (!noPost) await post(next, { force: false });
  };
  let state = loadState();
  const mutating = ['seen', 'release', ...STATUSES, 'post'].includes(command);
  if (mutating) {
    if (!(await takeLock(30000))) fail('The tracker is busy (a sync is running). Try again in a minute.');
    process.on('exit', dropLock);
    state = loadState();
  }

  if (command === 'install') return install();
  if (command === 'uninstall') return uninstall();
  if (command === 'status') return status(state);
  if (command === 'sync') {
    // Another sync (or a command) is running: skip quietly, the next tick catches up.
    if (!(await takeLock(0))) return say('Another tracker run is in progress, skipping.');
    try {
      const fresh = loadState();
      const guild = await guildId();
      const channels = Object.fromEntries(SOURCES.map((n) => [n, EMBER_CHANNELS[n]]));
      const fetchPage = async (id, after) => {
        const res = await api('GET', `/channels/${id}/messages?limit=100&after=${after}`);
        if (!res.ok) throw new Error(`Discord said ${res.status} reading ${id}`);
        return res.data;
      };
      const { state: next, seenCount } = await syncMessages(fresh, { channels, fetchPage, guildId: guild });
      next.lastSync = new Date().toISOString();
      saveState(next);
      say(`${next.lastSync} sync: ${seenCount} new message${seenCount === 1 ? '' : 's'}`);
      if (!noPost) await post(next, { force: false });
    } finally {
      dropLock();
    }
    return;
  }
  if (command === 'scan') return scan(Number(flags.days) > 0 ? Number(flags.days) : 30);
  if (command === 'list') return say(renderTracker(state));
  if (command === 'post') return post(state);

  if (command === 'seen') {
    const ids = args.map((a) => parseTarget(a)?.id).filter(Boolean);
    if (!ids.length) fail('Give message links or ids: tracker seen <link|id>...');
    saveState(markSeen(state, ids));
    return say(`✓ ${ids.length} marked as not worth tracking`);
  }

  if (command === 'release') {
    const version = args[0];
    if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) fail('Give a version: tracker release 0.7.31');
    const ref = typeof flags.ref === 'string' ? flags.ref : 'HEAD';
    // The version goes only on items whose fix is really in the release:
    // an item records the branch it was fixed on, and the branch is
    // checked against `ref` with git cherry (cherry-picks count too).
    // Any git trouble counts as not shipped. null here means shipped.
    const notShipped = (item) => {
      if (!item.branch) return 'no branch';
      if (tryGit(['rev-parse', '--verify', `refs/heads/${item.branch}`]) === null) return 'branch missing';
      const cherry = tryGit(['cherry', ref, item.branch]);
      return cherry !== null && !cherry.split('\n').some((l) => l.startsWith('+')) ? null : `not in ${ref}`;
    };
    const { state: next, count, skipped } = stampRelease(state, version, (item) => notShipped(item) === null);
    say(`✓ ${count} item${count === 1 ? '' : 's'} now in ${version}`);
    for (const item of skipped) say(`  not stamped (${notShipped(item)}): ${item.summary}`);
    if (skipped.length) say('Stamp one by hand: npm run tracker -- fixed <id> --version <version>');
    return done(next);
  }

  if (STATUSES.includes(command)) {
    const target = parseTarget(args[0]);
    const summary = args.slice(1).join(' ').trim();
    if (!target) fail(`Give the message link or id: tracker ${command} <link> "summary"`);
    const old = state.items.find((i) => i.id === target.id);
    if (!old && !target.channelId) fail('A new item needs the full message link (Copy Message Link in Discord).');
    if (!old && !summary) fail('Give a short summary after the link.');
    const item = {
      id: target.id,
      status: command,
      summary: summary || undefined,
      reason: typeof flags.reason === 'string' ? flags.reason : undefined,
      version: typeof flags.version === 'string' ? flags.version : undefined,
      branch: typeof flags.branch === 'string' ? flags.branch : undefined,
    };
    if (!old) {
      item.channel = channelNames[target.channelId] ?? 'unknown';
      item.link = messageLink(target.guild, target.channelId, target.id);
      item.at = new Date().toISOString();
    }
    say(`✓ ${command}: ${summary || old.summary}`);
    return done(upsertItem(state, item));
  }

  say('Usage: npm run tracker -- scan | seen | fixed | made | rejected | open | release | post | list');
  process.exit(command ? 1 : 0);
}

try {
  await main();
} catch (err) {
  fail(`tracker: ${err.message}`);
}
