# Ember: Setup

Ember is a self-hosted Spotify-like music app. You run it from your computer; you (and anyone you invite) can use it from any phone or browser.

It's two pieces: **PocketBase** (database + auth, port 8090) and **Next.js** (the app, port 3000). They sit next to each other in one folder.

All commands below are **bash**. macOS / Linux: any terminal works. **Windows:** install **Git for Windows** and use the **Git Bash** terminal it ships with.

---

## Two ways to run it

Pick based on what you want to do *after* setup:

| Goal | Command | Extra setup |
|---|---|---|
| Use it on this computer only | `npm run dev` (after starting PB) | None |
| Permanent phone-accessible URL | `./start-static.sh` | Tailscale Funnel (one-time, free) |

The Friend setup below gets you to localhost first (cheapest path). When you're ready for phone access, jump to **Permanent URL: Tailscale Funnel**.

---

## Friend setup: start here

Get a working app on your computer in ~10 minutes.

### 1. Install the prereqs

One-time downloads:

- **Git**: https://git-scm.com/downloads *(Windows: this gives you Git Bash. Use it for everything below.)*
- **Node.js 20+**: https://nodejs.org/en/download → LTS installer.
- **Python 3.11+**: https://www.python.org/downloads. macOS already has it. **Windows:** tick *"Add Python to PATH"* in the installer.
- **PocketBase v0.22.21**: https://github.com/pocketbase/pocketbase/releases → pick your OS, unzip, drop the executable (`pocketbase` on Mac/Linux, `pocketbase.exe` on Windows) into the repo's `pocketbase/` folder *after* you clone in step 2.

### 2. Clone, install, configure

```bash
git clone https://github.com/ParalelSt/ember.git
cd ember
npm install
cp apps/web/.env.example apps/web/.env.local
```

### 3. Set up the Python venv

Needed for the YouTube source.

```bash
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt
./.venv/bin/python ffmpeg_path.py   # prints Ember's own ffmpeg
```

*(Windows: `python -m venv .venv` then `.venv\Scripts\pip install -r requirements.txt`.)*

**No ffmpeg install needed.** `imageio-ffmpeg` (in `requirements.txt`) ships a
static ffmpeg binary; `player.py` (yt-dlp) and `align.py` (lining tabs up)
find it through `ffmpeg_path.py`, and every `./update.sh` installs
the package if missing and links the binary to `.venv/bin/ffmpeg`. A system
ffmpeg on `PATH` is only the fallback. If something says "ffmpeg is missing:
run ./update.sh", that is the fix.

Drop the **PocketBase** binary from step 1 into the `pocketbase/` folder if you haven't already.

### 4. Choose the PocketBase superuser password

PocketBase has a superuser (the `/_/` admin UI login), and the web server signs in as it to read the invite list. Set its password in `apps/web/.env.local`:

```bash
POCKETBASE_ADMIN_EMAIL=admin@ember.com
POCKETBASE_ADMIN_PASSWORD=<a long random password>
```

Make one with `openssl rand -base64 24 | tr -d '/+='` (letters and digits only: quotes and `#` confuse the env file). Never use a password that has ever been in this repo; the repo is public.

`./start-static.sh` passes these two values to PocketBase as `EMBER_PB_SUPERUSER_EMAIL` / `EMBER_PB_SUPERUSER_PASSWORD`, and the `ensure_superuser.pb.js` hook then creates the superuser, or changes its password to match, on every PocketBase boot. So `.env.local` is the one place to set or change it: edit, restart, done. If you start PocketBase by hand (with `npm run dev`), pass them yourself:

```bash
cd pocketbase
EMBER_PB_SUPERUSER_EMAIL=admin@ember.com EMBER_PB_SUPERUSER_PASSWORD='<same password>' ./pocketbase serve
```

Without them, the hook changes nothing and only logs a warning: an existing superuser keeps its password, so a missing variable can never lock you out.

**Optional, the owner account.** Add `EMBER_ADMIN_EMAIL` / `EMBER_ADMIN_PASSWORD` to `.env.local` and the `ensure_admin.pb.js` hook creates that app account with `is_admin = true` on a fresh database. It is only a first password: once the account exists the hook never touches it again, so change it in the app afterwards.

### 5. Start the app

In a **second terminal**, in the repo root:

```bash
npm run dev
```

Wait for `Ready in …s`. Open **http://localhost:3000**.

(If you'd rather have one command, see **Permanent URL: Tailscale Funnel** below, `./start-static.sh` wraps PB + Next together.)

### 6. Get yourself onto the invite list

The app is invite-only. Either:

- **Hosting for yourself:** http://127.0.0.1:8090/_/ → `allowed_emails` collection → **New record** → enter your email → save.
- **A friend is the owner:** send them your email; they'll add it.

### 7. Sign in

Back at http://localhost:3000 → enter your email → set a password → done. Music search, playlists, all of it works.

---

## Permanent URL: Tailscale Funnel

Free, static `https://ember.<your-tailnet>.ts.net` over the public internet. Your computer must stay **on + signed into Tailscale** for the URL to work; visitors just open it.

Once this is set up, you stop using two terminals, `./start-static.sh` boots PocketBase + the production build of the app in one command.

### 1. Install Tailscale

https://tailscale.com/download → install → open the app once → sign in with Google / Microsoft / GitHub / Apple (creates your tailnet).

Confirm the CLI works:

```bash
tailscale --version
```

If "command not found":

- **macOS:** Tailscale menu bar → *Preferences* → **Install CLI**.
- **Windows:** make sure you installed the system installer (not the Store app); restart Git Bash.
- **Linux:** the official install script (`curl -fsSL https://tailscale.com/install.sh | sh`) drops the CLI in.

### 2. Configure Tailscale

At https://login.tailscale.com/admin:

- *DNS* → scroll to **HTTPS Certificates** → click **Enable HTTPS**.
- *Machines* → click this computer → *Edit machine name* → set to **`ember`**.
- Back on the machine row → toggle **Funnel** on.

If there's no Funnel toggle, go to *Access controls* (left sidebar, the ACL as JSON). Add a top-level key `nodeAttrs` just before the file's final `}`:

```jsonc
"nodeAttrs": [
  {"target": ["autogroup:member"], "attr": ["funnel"]},
],
```

If the line before it doesn't already end with a comma, add one. Click **Save**, refresh the Machines page, the toggle appears.

### 3. Open the public tunnel (once: persists across reboots)

```bash
tailscale funnel --bg 3000
```

It prints `https://ember.<your-tailnet>.ts.net`, your permanent URL.

### 4. Run the app with one command

```bash
./start-static.sh
```

This rebuilds the app, starts PB (if not already running), and serves the production bundle. Re-run it whenever you change code.

Stop the tunnel later: `tailscale funnel reset`.

### Updating to a new version

```bash
./update.sh            # pull, install if needed, rebuild, restart everything
./update.sh --check    # just show what's new, change nothing
./update.sh --no-start # update the code only; restart Ember yourself
./update.sh --here     # restart Ember in this window, even outside tmux
```

**Where Ember runs afterwards.** Run `./update.sh` inside tmux and Ember
restarts right there, as before. Run it from a plain SSH window and Ember
restarts in the background, in a tmux session called `ember`, and
`update.sh` finishes, so closing the window no longer stops Ember. See it
with `tmux attach -t ember` (leave again with Ctrl+B, then D). That needs
tmux (`sudo apt install tmux`); without it Ember restarts in the window you
ran `update.sh` from, as it always did, and `update.sh` says how to get
tmux. If systemd runs Ember (see **Run Ember at boot** below), `update.sh`
restarts it through systemd instead, and needs no tmux.

Every run also installs Ember's own ffmpeg (`imageio-ffmpeg`) if it is missing
and relinks it to `.venv/bin/ffmpeg`, so the host never needs a system ffmpeg.

**Don't use `git pull && ./start-static.sh` for this.** start-static.sh skips
PocketBase when it's already healthy, so you'd rebuild the web app while the
old PocketBase keeps running, and Ember creates collections and fields from
`pb_hooks` that only run at PB **boot**. New features would silently do
nothing, with no error explaining why. `update.sh` always restarts PocketBase.

It refuses to run if you have uncommitted changes, and only runs `npm ci` when
`package-lock.json` actually changed.

**If an update fails** (the install, the build, Ctrl+C, or the SSH window
closing half way), `update.sh` puts the previous version back: the previous
commit, its `node_modules` and its build, and starts it again. It ends with
`UPDATE FAILED: <which step>` and "The update did NOT go through", and Ember
keeps working on the old version until the error is fixed. Ember is still
down while the install and build run, as before: a few minutes per update.
While it runs, the previous `node_modules` and build wait next to the new ones
as `*.update-prev` (roughly 1 GB more disk), and are deleted once the new
version has built.

### Crash logging

`./start-static.sh` stays in the foreground as a **watchdog** over PocketBase
and the web app. If either one exits without being asked to (a crash, an out
of memory kill, a `kill -9`), the watchdog restarts it after 5 s, then 30 s,
then 120 s for every further crash. A service that crashes 5 times within 10
minutes gets a "giving up" report and is then retried quietly every 10
minutes, with no further posts, until it stays up; that recovery is posted
once. The other service keeps running the whole time.

**Run it inside tmux**, so closing PuTTY does not stop it. A closed SSH window
sends the watchdog SIGHUP, and it stops Ember cleanly and reports that it did.
`nohup` is not a substitute: the login shell's hangup still reaches the web
app. `lsof` must be installed (`sudo apt install lsof`); `update.sh` uses it
to find what to stop, and both scripts refuse to run without it.

```bash
tmux new -s ember        # start a session, then run ./start-static.sh in it
                         # detach and leave it running: Ctrl+B, then D
tmux attach -t ember     # come back to it later (after reconnecting over SSH)
```

**What gets posted to Discord** (one embed each, footer with the host name,
git commit and time, no @mentions):

- **A crash**: which service, how it exited (exit code, or the signal that
  killed it), and when it restarts, with the last 50 lines of its log attached.
- **Giving up** on a service after 5 crashes in 10 minutes, with its log tail.
- **Back up**: a service the watchdog gave up on stayed up again ("Next is
  back up after 3 attempts").
- **A server error** inside the web app that nothing else caught (an uncaught
  exception or an unhandled promise rejection): the message as the title, the
  stack as the text, once per distinct message per server process. The server
  keeps running after either, as Next does on its own: exiting would turn one
  error that repeats on some page into a restart loop and a give-up (see
  `apps/web/lib/crashHandlers.ts`).
- **Terminal closed**: the SSH session ended and took Ember with it.
- **Unclean shutdown**: Ember started while `logs/ember.lock` from a previous
  run was still there with its process gone, meaning the machine rebooted,
  lost power, or the watchdog was killed outright.

Planned stops are never reported: Ctrl+C, `kill <watchdog pid>` (SIGTERM),
systemd stopping it, and `./update.sh` (which stops the watchdog first, then
anything still on the ports, and does so before an `npm ci` so the install
cannot pull the web app's dependencies out from under it).

Log tails are scrubbed of bearer tokens, cookies, `pb_auth`, query-string
values and long hex/base64 blobs before they are sent. At most 10 reports go
out per hour; past that, one "too many crash reports, muted for this hour"
message and then silence until the hour is up.

**Where the posts go**: `DISCORD_CRASH_WEBHOOK_URL` if set, else
`DISCORD_BUG_REPORT_WEBHOOK_URL`, looked up in the environment and then in
`apps/web/.env.local`; with neither, the bug-report channel's built-in webhook
(read from `app/api/bug-report/route.ts`). To get crashes in their own channel,
add `DISCORD_CRASH_WEBHOOK_URL=...` to `apps/web/.env.local`.

**Log files** in `logs/` (gitignored):

| File | What |
| --- | --- |
| `next.log`, `pocketbase.log` | Each service's output (also shown in the terminal). Rotated to `.1` at 5 MB, checked at every start and restart. |
| `watchdog.log` | Starts, stops, crashes, restarts, give-ups, the quiet retries, recoveries, and any Discord posting error. |
| `errors-YYYY-MM-DD.jsonl` | The web app's own server error log (uncaught errors land here too). |
| `watchdog.pid` | The running watchdog's pid, used by `update.sh`. Removed on a clean stop. |
| `ember.lock` | pid and start time of the running watchdog. Left behind only by an unclean shutdown. |
| `next.pid`, `pocketbase.pid` | The pid of each service the watchdog started. If the watchdog is killed outright and a service outlives it, the next start stops that leftover first. Removed on a clean stop. |
| `crash-report.state` | The hourly post count for the rate limit. |

Starting a second copy while one is running refuses with the running pid.
It also refuses when another program already listens on the web or PocketBase
port, naming its pid (a PocketBase you started by hand is still used as it is).

### Run Ember at boot (systemd, optional)

Instead of tmux, systemd can run Ember: it then starts when the machine boots,
with nobody logged in, and survives any SSH window. Use one or the other, not
both. On Linux, as the user that owns the Ember folder:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/ember.service ~/.config/systemd/user/
nano ~/.config/systemd/user/ember.service   # only if Ember is not in ~/ember, or node is not in the PATH line
systemctl --user daemon-reload
systemctl --user enable --now ember
sudo loginctl enable-linger "$USER"        # keep it running while you are logged out
```

Stop the tmux copy first (Ctrl+C in it), or the unit refuses to start because
the ports are taken. Then:

```bash
systemctl --user status ember     # is it running?
journalctl --user -u ember -f     # its output (also in logs/)
./update.sh                       # updates, then restarts it through systemd
```

The unit runs `./start-static.sh --no-build`, so the watchdog, crash reports
and logs all work as described above, and it serves the build `./update.sh`
last made instead of rebuilding at every boot. After changing code by hand,
build before restarting:

```bash
(cd apps/web && npx next build --webpack) && systemctl --user restart ember
```

`systemctl --user stop ember` is a planned stop (no crash report): systemd
signals the watchdog, which stops both services, and the unit gives it 35 s
to do so.

### Automatic updates (optional)

Ember can update itself: twice a day, at 12:00 and 19:00 server time (and 2
minutes after the machine boots), it checks GitHub, and when `main` has new commits it runs `./update.sh` for you.
Needs Ember to run under systemd (see above) or tmux, so it can be started again
afterwards. No sudo, except maybe once to let it run while you are logged out.
Even with no new commits, each check also upgrades yt-dlp and ytmusicapi in
`.venv` when a newer release exists (no restart needed, one line in
`logs/auto-update.log`); set `SKIP_YTDLP_UPGRADE=1` to opt out.

```bash
./install-auto-update.sh          # turn on (safe to run again)
./install-auto-update.sh --off    # turn off
```

The installer also switches the git `origin` to the public HTTPS address if it
was an SSH or password one (it prints what it changed), then checks that GitHub
can be reached.

```bash
journalctl --user -u ember-auto-update          # what it did
systemctl --user list-timers ember-auto-update  # when the next check is
cat logs/auto-update.log                        # the last run
```

Each update restarts Ember, and Ember is down while it installs and builds:
expect a few minutes without service, and playback interrupted.
It never runs together with a manual `./update.sh`: the second one waits or says so.

It will not update when you edited a tracked file or committed on the host, and
says so instead. Only `package-lock.json` (which npm rewrites) is put back by
itself. When an update is refused or fails, it posts the reason and the end of
the output to the crash-report Discord channel, once, not at every check. To fix
a refusal, undo the edit (`git checkout -- <file>`); the next check picks it up.

---

## Project-owner-only setup

These steps are for **you** as the owner of the deployment everyone uses. Friends self-hosting do them for their own copy if they want the same features.

### Bug reports → your Discord channel

There's a "Report a bug" button under `/settings/help`. It POSTs the user's session diagnostics to a Discord webhook.

Set `DISCORD_BUG_REPORT_WEBHOOK_URL` in `apps/web/.env.local` to your webhook URL. There is no built-in default: a hardcoded one used to ship in source, a public secret scanner found it, and Discord deleted it. Webhooks are env-only now and must never be committed. Without this set, "Report a bug" returns a 503.

Server-side error logs live at `logs/errors-YYYY-MM-DD.jsonl` (gitignored, auto-deleted after 2 days). The Discord channel is your long-term archive. If your webhook ever gets abused, delete + recreate it in Discord and update the env var.

#### What a report contains

- **State when reported**: a snapshot of what the app was doing right then: app version, shell (web/capacitor/tauri), route, the current track and queue position, online/offline, the active playback backend, and (best-effort) storage quota. This is what "Where" summarizes in the Discord embed.
- **Client log**: automatic breadcrumbs plus any explicit `logger.error(...)` calls, for this session and the previous one, in a ring of 500 entries (console, cache and click crumbs each get a share of 100, 60 and 100, so a flood of one never pushes the steps out). The breadcrumbs:
  - pages, as the shaped route (`/album/:id`) with the id only on a song, album, artist, playlist, mix or chart page; a QR sign-in token, an invite code or a session id in the path is never written down, on the device or anywhere after;
  - aria-labelled button/link clicks and nav taps, console errors/warnings;
  - overlays opening and closing (Now Playing, queue, lyrics, the search sheet, the carlist);
  - playback: load, play, pause, ended, a new queue (its kind and length), every skip with its reason (`user`, `auto`, `error`) and the control (media keys, another device), shuffle and loop, the output changing (by kind: bluetooth, speaker, ...);
  - downloads: start (and the storage estimate), finish with bytes, fail with a reason code, stop, remove, clear, pin mode;
  - the connection: browser online/offline, Ember not reachable and back (with how long it lasted), as warnings, never errors;
  - lifecycle: page hidden and visible (time away), app pause and resume, the reload for an update;
  - searches: the query length and result counts, never the words. Failed api calls keep the query keys without their values.
- **Steps**: the Discord embed lists the last 10 of those steps (pages, overlays, playback, downloads, connection, lifecycle; not console, cache, api or clicks) as short lines before Evidence, and the triage prompt gets the same list (`selectSteps` in `lib/reports/timeline.ts`).
- **Server request log**: the last 5 minutes of server-side request errors and warnings (every API route logs its own outcome: see `withRequestLog`), each tagged with a request id. A client-side "api" error and the server-side entry for that same request share the id, so a report can be traced across the network boundary. Only the reporter's own: entries from other members' requests (and from requests nobody was signed in to) never go into someone's report, and server-wide entries logged outside any request (background jobs) come with their message only, no details (`lib/reports/reporterEntries.ts`).
- **Native logs**: on the Android app, native-side failures (download/service errors) are forwarded into the client log as `native:<category>` entries, buffered on the native side until the report reads them so nothing is lost to a slow app start.
- **Desktop log**: on the Tauri app, the shell's own log file (everything outside the WebView: audio engine, media controls, updater) is attached as `desktop.log`, and its tail is included in the AI prompt below.

Privacy is unchanged by any of the above: click breadcrumbs only ever record a button/link's aria-label (never its visible text or the page around it). What's scrubbed, precisely:

- The **client snapshot** (breadcrumbs, errors, "State when reported") is run through `lib/logger/sanitize.ts`'s `scrub()` on the device before it's sent: known-sensitive field names (password, token, cookie, authorization) are redacted, long strings are truncated. Paths are shaped on the device (`lib/logger/shape.ts`), so what sits in localStorage is already clean, and a previous session's archive from an older build is shaped again when it is read. The bug-report route then runs the same `scrubText()` patterns over every client entry too, including base64url runs (QR tokens, invite codes).
- **Native log** entries forwarded from the Android app go through the same client snapshot, so the same rules apply to them.
- The **desktop log tail** (Tauri) is free text from outside the WebView, so it's scrubbed differently: `scrubText()` runs each line through pattern matches for bearer tokens, cookie headers, `pb_auth` assignments, query-string values, and long hex/base64/base64url blobs, right after it's read in `BugReportDialog.tsx`, before it's ever sent.
- The **server request log window** attached to a report is also free text/data from disk, not the client's already-scrubbed snapshot: the route runs each entry's `message`, `data`, and `stack` through the same `scrubText()` before attaching it or handing it to triage. The one field left alone is `userId`: it's a PocketBase id the host's own instance already issued, not a secret, and it's useful for tracing a report back to an account.

#### AI triage (optional)

Set `ANTHROPIC_API_KEY` in `apps/web/.env.local` and every report gets read by
Claude before it lands in Discord. The embed then opens with a one-line summary
of what broke, the likely cause with log evidence, a short hypothesis of how to
reproduce it ("Reproduce"), and up to three things to check first,
colour-coded green/amber/red by severity. Claude sees the "State when
reported" block, the correlated client/server logs above, and the desktop log
tail. The raw `report.json` is still attached, and the reporter sees the same
diagnosis (including the reproduction guess) in the app.

Without the key nothing changes: reports send exactly as they do today. The
same is true if Anthropic is slow, down, or answers with nonsense, triage is
skipped and the report still goes out. It can never eat a bug report.

```bash
ANTHROPIC_API_KEY=sk-ant-…            # from https://console.anthropic.com
BUG_TRIAGE_MODEL=claude-sonnet-5      # optional; claude-haiku-4-5-20251001 is cheaper
```

A report costs well under a cent (the logs are condensed and capped before
they're sent), but **you** pay for everyone's reports since the key is yours.
The 30-second-per-user cooldown on reports caps the spend too.

#### Automatic reports

Signed-in users also get a "Send crash reports automatically" toggle in
`/settings/help` (on by default). When the client logger records an
error-level entry (an uncaught error, an unhandled promise rejection, a
backend playback failure, or a native offline error), `lib/autoReport.ts`
silently posts the same body the bug report dialog would, tagged
`automatic: true`, with the note filled in as `<category>: <message>`. It's
deduped per error fingerprint per browser session, capped at three reports a
session, debounced 2 seconds so a burst of the same error only sends once,
and it never fires while the manual dialog is open or while the toggle is
off.

The server rate-limits these separately from manual reports (3/hour per user,
independent of the 30s manual cooldown) and triages them with a cheaper
model by default, since they can fire without anyone deciding a report was
worth it:

```bash
BUG_TRIAGE_MODEL_AUTO=claude-haiku-4-5-20251001   # optional override
```

The Discord embed titles these "Automatic report from `<email>`" and adds an
"automatic" marker to the footer, so a maintainer can tell them apart from a
report someone chose to send.

#### Daily error digest

Once a day the server posts a digest of its own error log to the same Discord
channel: every server-side error and warning of the last 24 hours, grouped by
fingerprint, so a hundred occurrences of one bug read as one line rather than
a hundred. With `ANTHROPIC_API_KEY` set, the cheaper model
(`BUG_TRIAGE_MODEL_AUTO`) adds a headline and a few lines of what is worth
looking at; without it the digest still posts the grouped lines and says so in
the footer. The full grouping is attached as `digest.json`.

Off until you turn it on, because reports and the digest share one webhook and
a self-hosted copy would otherwise post into the channel baked into the app.
Set the switch on the machine that should send it:

```bash
DIGEST_ENABLED=1     # required; without it the scheduled digest never runs
DIGEST_HOUR=8        # optional; hour of the local day to send, 0-23
```

The day's send is recorded as `logs/digest-YYYY-MM-DD.sent`, so restarting the
server does not repost, and a host that was off at `DIGEST_HOUR` still sends
the digest when it comes back up. Delete that file to let the schedule send
again today.

To send one right now (admins only, and only once `DIGEST_ENABLED=1` is set;
otherwise the endpoint answers 503), POST to the manual trigger. It always
covers the last 24 hours, ignores the day's marker and writes no marker, so
it can be run as often as you like:

```bash
curl -X POST http://localhost:3000/api/admin/digest \
  -H "cookie: pb_auth=$YOUR_PB_AUTH_COOKIE"
```

It answers `{"posted": true, "groups": [...]}`, or `{"posted": false,
"reason": "quiet"}` on a day with no errors at all.

#### Performance logging

Every signed-in person's app measures how it performs (launch, page changes,
taps that took long, freezes, long tasks, memory) and sends its session in
batches: what happened since the last batch, at most 6 KB, every 5 minutes
while it is open and when it is left or closed (at most 20 an hour). Only
timings, sizes and page paths with ids taken out are sent, never what anyone
plays, searches or types. This does not follow the "Automatic reports"
setting (that is for crash reports); only the kill switch below stops it.
Nothing is reported on the spot: a slow moment is just part of the session.

The host keeps each batch as it arrives in `logs/perf-YYYY-MM-DD.jsonl` for
7 days, at most 1 MB per member per day, so a session that ends abruptly
keeps what it sent before. The server also times its own requests and once
every 5 minutes writes one `perf` line (slowest routes, event loop delay,
load, memory, running downloads and Python jobs) to the error log, plus a
warning for any request over 2 s. The daily digest gets a "Performance"
section from both.

Only an admin can read them back, from a Mac or on the host:

```bash
npm run perf                     # every member's sessions of the last 7 days
npm run perf -- <session>        # one session's events and batches, in order
npm run perf -- --user ana@example.com --days 2 --json
```

It signs in as `PERF_ADMIN_EMAIL` / `PERF_ADMIN_PASSWORD` (an admin account)
from `~/.ember-tools/sandbox.env` and asks `EMBER_HOST_URL` (or `--host`).

The kill switch, in `apps/web/.env.local`, then restart:

```bash
EMBER_PERF_LOG=off       # no request timing, no Server-Timing headers, and
                         # every app stops its perf log for the session
EMBER_PERF_SAMPLE=0.5    # optional: only this share of app sessions log (default 1)
```

### Feature and fix requests → your Discord channels

There's a "Send a request" button next to Report a bug under `/settings/help`.
Set `DISCORD_FEATURE_WEBHOOK_URL` and `DISCORD_FIX_WEBHOOK_URL` in
`apps/web/.env.local` to your own channels. Env-only, like the bug-report
webhook below: without them, sending a request returns a 503 instead of
posting anywhere.

### Desktop auto-update

The desktop apps check this server on launch and install new builds
themselves. At launch, before the music starts, they ask
`/api/app/update` (the Android app too); with an update out, a dialog offers
"Not now" and "Update now", downloads, counts down "Restarting in 7s" and
installs. "Not now" opens Ember and the next launch asks again. While Ember
runs, updates are only downloaded, never installed.

The download goes through `/api/desktop/update/...`; the server answers from
the GitHub Release and streams the installer back. That download route
(`/api/desktop/asset/<id>`) is public, so it only serves the latest published
release's update files (the macOS `.app.tar.gz`, the Windows `-setup.exe` and
`.msi`, the Linux `.AppImage`, `.deb` and `.rpm`, their `.sig`,
`latest.json`); any other asset of the repo is a 404 and GitHub is never
asked for it. An app installed from the `.msi`, `.deb` or `.rpm` updates from
its own kind of package (Windows asks to allow an `.msi` update; Linux asks
for the password of a `.deb` or `.rpm` one, and offers the download page if
that fails).

Controls, all optional:

| Where | What |
|---|---|
| Release notes: `mandatory: true` | Every older app must update: the dialog has "Quit Ember" instead of "Not now". |
| Release notes: `minVersion: 0.4.20` (or `minVersion.windows: 0.4.20`) | Apps older than that must update. Stripped from the notes the apps show. |
| `EMBER_UPDATES_PAUSED=all` (or `windows,macos,linux,android`) | Every update feed for those platforms says "no update". The kill switch for a bad release. |
| `EMBER_MIN_VERSION_WINDOWS=0.4.20` (and `_MACOS`, `_LINUX`, `_ANDROID`) | The same as `minVersion`, from the host. |
| `LINUX_DOWNLOAD_URL=https://...` | Where a `.deb`/`.rpm` app sends people to update by hand (default: the package itself through this server). |

Because the repo is private, the server needs a read-only token, and it stays
on the host, never inside the shipped app:

1. github.com/settings/tokens → **Fine-grained tokens** → this repo only →
   Repository permissions → **Contents: Read-only**.
2. Put it in `apps/web/.env.local`:

```bash
GITHUB_RELEASES_TOKEN=github_pat_...
```

3. Restart the app.

Without the token the feed just answers "no update", the desktop apps keep
working, they simply never self-update. Publishing a new version is only
`git tag v0.3.0 && git push origin v0.3.0`: CI builds every platform and
attaches the installers, and the apps pick it up on their next launch.

Note the update endpoints are reachable without a login (the updater runs in
Rust and has no session). They expose the latest version and a proxied
installer download, no user data, and the download is rate-limited.

### Custom song uploads

Library → **Upload** puts a file from someone's device onto the server. It
becomes searchable and playable for every signed-in member, the point is a
shared library that grows with things YouTube doesn't have (local bands,
demos, rips).

Nothing to configure. Worth knowing:

- Audio lands in `MUSIC_DIR/uploads` (default `my_music/uploads`), so it's
  covered by whatever backs up your music directory. **PocketBase must be
  restarted once** after updating so the `uploads` collection gets created.
- Limits: 50MB per file and 10 uploads per person per hour. Change the size
  with `MAX_UPLOAD_MB` in `apps/web/.env.local`.
- Uploads are validated by their actual bytes, not the browser's claim, and
  stored under a random filename.
- Only the uploader (or an admin) can delete an upload; the 14-day cleanup
  never touches them.

### Casting (Chromecast, Google speakers, Android TV)

The Cast button (player bar on a computer, full-screen player on a phone)
shows up when a cast device is on the same network: Chrome and the Android
app use Google Cast, Safari uses AirPlay. The desktop app has no Cast button
(its window cannot reach Cast devices). Nothing is needed on the TV side:
songs play on Google's Default Media Receiver.

A TV fetches the song itself and has no Ember sign-in, so the server hands
it short-lived signed links: one song each, six hours, and a new download
counts against the member who cast it, exactly like their own play. Worth
knowing:

- The TV must reach the server at the address friends use. With Tailscale
  Funnel that is automatic; behind another proxy, set `PUBLIC_ORIGIN` in
  `apps/web/.env.local` to that address (e.g. `https://ember.example.ts.net`).
- The links are signed with `STREAM_TOKEN_SECRET` from `apps/web/.env.local`
  when set (32+ characters, e.g. `openssl rand -hex 32`). Without it the
  server makes one and keeps it in `MUSIC_DIR/.stream-token-secret`.
  Changing or deleting it stops links already handed out.
- The equalizer and volume leveling do not apply while casting. The volume
  slider sets the TV's volume.

### Lyrics

The in-player **Lyrics** button (mic icon next to Queue) hits Genius directly, no API key needed. `player.py:cmd_lyrics` uses Genius's public search endpoint to find the song page, then scrapes the lyrics from the page HTML. Works out of the box.

### Spotify playlist import (no setup)

The Library **Import** button imports public Spotify and YouTube Music
playlists. **Both work out of the box: no keys, no developer account, nothing
in `.env.local`.**

- **Spotify**: Ember reads the playlist from Spotify's public embed page
  (`open.spotify.com/embed/playlist/<id>`, the player websites use to show a
  playlist) and takes the name and cover from Spotify's oEmbed endpoint. Any
  public playlist works, Spotify's own editorial playlists included. Spotify
  only lists the **first 100 songs** there, so a longer playlist stops at 100
  (the dialog says so). Private playlists and Liked Songs cannot be read this
  way; connecting a Spotify account for those is a later, optional stage.
- **YouTube Music and YouTube**: public and unlisted playlists, read with
  ytmusicapi, with `yt-dlp --flat-playlist` as the fallback.

Each Spotify song is matched on YouTube Music and scored (title, artist,
length, explicit flag, live/remix/cover versions, official audio vs fan
uploads). Only confident matches are added; the rest are listed at the end of
the import as "Needs review" or "Not found" so they can be added by hand.

**Why the old setup steps are gone:** this section used to ask for a
`SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` from a developer.spotify.com
app. Spotify's February 2026 Web API change means such an app can no longer
read the songs of a playlist it does not own, so those keys stopped working
for import and Ember no longer uses them. If your `apps/web/.env.local` still
has them, delete both lines.

If Spotify imports start failing with "Spotify changed its playlist page",
Spotify has changed the embed page's shape: file a bug report. The parser is
`apps/web/lib/import/embed.ts`, tested against a saved page in
`tests/fixtures/imports/`.

### Lining tabs up with the recording (optional)

Ember lines a tab up with the song it plays (`align.py`: it listens to the
recording and moves the tab's bars to where they actually sound). It needs
librosa in `.venv` (which brings numpy, scipy and soundfile); without it
every tab is still drawn, from the song's start plus the sync nudge, and the
server logs one "tab alignment is off" warning. To install:

```bash
.venv/bin/pip install librosa
```

Jobs run one at a time, about twenty seconds for a four-minute song.

### Keep yt-dlp and ytmusicapi updated  ← do this when things break

YouTube changes constantly and both libraries patch within days. A stale copy
causes symptoms that look like app bugs:

- **stale `ytmusicapi`** → radio / "Recommended for you" silently return NOTHING
  (the server log shows `watch_playlist failed ('endpoint')`)
- **stale `yt-dlp`** → 403s, songs refusing to play

```bash
./.venv/bin/pip install -U yt-dlp ytmusicapi
```

Then restart. Worth doing every month or so, and first thing whenever
recommendations go empty or playback starts failing.

Nothing server-side changes for the Android app's offline downloads: the
native app downloads through the same stream route as normal playback, so a
host with stale `yt-dlp` will see individual tracks fail to download (with
the rest of the pin still succeeding), the same as a stale-`yt-dlp` stream
403. Update `yt-dlp` as above and retry the failed tracks from the app's
Settings, Downloads screen.

### Streaming, the local cache, and 403s

**Ember plays songs off the host's disk.** The first time anyone plays a
track it's downloaded to `my_music/` with yt-dlp, then served from there,
and from that point on it never touches YouTube again. Local plays can't 403.

The cost is that a brand-new song takes a few seconds to start while it
downloads. That's the deliberate trade: reliable beats instant, especially for
the native apps.

The alternative is streaming YouTube through live, which starts instantly but
is where 403s come from, googlevideo URLs are signed for the client that
resolved them and expire, and native players (which fetch byte ranges over
several connections) trip over that far more than a browser does. If you want
that behaviour back:

```bash
STREAM_MODE=proxy        # stream live on first play; falls back to downloading on 403
STREAM_CACHE_WARM=0      # turn OFF background caching (saves disk, keeps 403 exposure)
```

> **This breaks the desktop app.** Observed in production: with `proxy` set, the
> web app plays perfectly while the native apps throw 403s constantly, because
> the Rust engine range-requests and reconnects against signed URLs that a
> browser's single progressive fetch never re-fetches. Do not set it if anyone
> uses the desktop or mobile builds.

In proxy mode, a refused stream is re-resolved once, and if that still fails
Ember downloads the track and serves the file instead. A 403 that survives all
of that means YouTube is blocking the host's IP, fix that with cookies (see
the yt-dlp cookie env vars above).

**At most two downloads at once.** However many listeners hit uncached songs,
the host runs no more than two yt-dlp processes; the rest wait their turn. The
apps also save the next couple of songs ahead of time (so a dropped connection
does not stop the music), and those requests are low priority: they only
start a download when the host is idle, and each listener gets 10 a minute.
Details in `docs/prefetch.md`.

Searches, album and artist pages and other lookups have their own slots, so
a slow download never makes a search wait, and import batches have theirs.
When every slot is taken for too long (15 s for a search, 60 s for a
download), the caller gets a "busy, try again" answer instead of piling up.

```bash
MAX_CONCURRENT_DOWNLOADS=2   # yt-dlp processes at once (default 2)
PYTHON_MAX_CONCURRENCY=4     # searches and page lookups at once (default 4)
PYTHON_MAX_BULK=2            # import batches at once (default 2)
```

**Only members fetch new songs.** A song already on the host plays for anyone
(a shared `/track` link works for a friend who is not signed in), but getting
one the host does not have yet, which runs yt-dlp with the host's YouTube
cookies, takes a signed-in account. Each member can start 60 new downloads a
minute and 600 an hour. There is no length or size cap by default (this is
meant for a host used by trusted friends); live streams are always refused,
not as a cap but because they never end, so downloading or proxying one could
never finish. Set either of these if you want a cap:

```bash
EMBER_MAX_TRACK_MINUTES=20   # longest video the host fetches (unset/0 = unlimited)
EMBER_MAX_DOWNLOAD_MB=60     # biggest audio file it downloads (unset/0 = unlimited)
```

Songs already on disk are never affected by these.

Concurrent requests for the same uncached song share ONE download, so a player
opening several byte-range connections doesn't start several yt-dlp runs. And
if a download fails outright, Ember falls back to streaming live rather than
failing the play.

**If downloads start 403ing, your yt-dlp is almost certainly stale.** YouTube
breaks older versions every few months, and the giveaway is that search and
playback of already-downloaded songs keep working while new songs won't
download. `./update.sh` upgrades yt-dlp on every run; to do it by hand:

```bash
./.venv/bin/pip install -U yt-dlp ytmusicapi
```

Disk: roughly 3-7 MB per song. The cache grows with listening, so pair it with
the daily cleanup of tracks nobody has played.

### Automatic cleanup of unplayed songs

Once a day the server deletes tracks **nobody has played in 14 days**, along
with their cached audio in `my_music/`. Anything liked, in a playlist, in a
live session, in someone's recent searches or blocked is kept regardless of
age, as is anything played inside the window and every member upload.

It runs an hour after boot and then daily. To disable, set `CLEANUP_DISABLED=1`
in `apps/web/.env.local`.

To see what it *would* delete without deleting anything (admin account needed):

```bash
curl -X POST http://127.0.0.1:3000/api/admin/cleanup -H 'Content-Type: application/json' -d '{}'
```

Add `-d '{"apply":true}'` to actually run it. The response reports how many
rows and files were removed and how much disk was freed.

### Trending chart country

Home's "Popular now" shelf is a blend of several countries' YouTube
Music daily charts, fetched a few times a day and cached in
`my_music/trending.json`. By default it blends the US, UK, German and
Serbian charts (a worldwide chart leans heavily toward whichever country has
the most listeners, which does not suit every group of friends). To change
the mix, set a comma list of two-letter codes in `apps/web/.env.local` and
restart:

```bash
TRENDING_COUNTRIES=US,GB,DE,RS   # default; a comma list of chart country codes
```

Unknown codes are dropped with a log warning; if none are left, the default
blend is used. Only countries YouTube Music has charts for work (Germany,
Austria, Hungary, Italy, Czechia and Serbia do; Croatia does not). The
setting is per server, so everyone on it sees the same blended chart.

To show a single country's chart instead of a blend, set `TRENDING_COUNTRY`
(unchanged from before, and it wins over `TRENDING_COUNTRIES` when set):

```bash
TRENDING_COUNTRY=DE      # a single chart country code; overrides TRENDING_COUNTRIES
```

An unknown code falls back to the global chart (`ZZ`).

### Charts by genre and your mixes

Home's **Charts by genre** row shows YouTube Music's genre charts (Rock,
Hard Rock & Metal, Pop, Hip Hop, Latin, Dance & Electronic, Country &
Americana, Jazz; YouTube only publishes these for the US) plus a **Balkan**
chart from Serbia's daily chart. They are fetched once a day (about 11
YouTube requests, 3 seconds apart) and cached in `my_music/charts.json`.
Nothing to set up.

**Your mixes** are each member's own mixes, one per genre family they play
(Rock & Metal, Balkan, Pop, ...), rebuilt every night for everyone who
played something in the last 90 days, and right away for a member who
opens Home with none yet. A member needs about 15 recent plays first (a
like counts double). Ember works out an artist's genre from Last.fm when it
has a key, from MusicBrainz otherwise (no key needed, but it knows fewer
Balkan and new artists, so more songs are left out of mixes), and keeps the
answers in PocketBase (`artist_genres`). All optional, in
`apps/web/.env.local`:

```bash
LASTFM_API_KEY=            # a free key from https://www.last.fm/api/account/create; better genres
MUSICBRAINZ_CONTACT=       # your email or a URL, sent to MusicBrainz as asked for (keyless lookups)
MIXES_HOUR=4               # hour of the local day for the nightly rebuild, 0-23
MIXES_DISABLED=1           # no mix builds at all (nightly or on opening Home)
GENRES_LOOKUP_DISABLED=1   # never ask Last.fm or MusicBrainz (only stored genres and charts count)
NEW_RELEASES_DISABLED=1    # no New releases row and no daily scan for it
```

An admin can set an artist's family by hand, which no lookup replaces:
`PATCH /api/admin/artist-genres/<artist>` with `{"family": "rock-metal"}`
(or `null` to keep them out of every mix). The families are listed in
`apps/web/lib/genres/taxonomy.ts`.

### Backups

The database (accounts, playlists, likes, settings, avatars, playlist
artwork) is backed up **automatically every night at 04:00 UTC**,
keeping the last 7. It uses PocketBase's own backups: each one is a zip of
`pocketbase/pb_data` in `pocketbase/pb_data/backups`. Nothing to set up;
`pocketbase/pb_hooks/ensure_backups.pb.js` turns it on the first time
PocketBase starts with it.

**These backups sit on the same disk as the database.** They cover a bad
update or a deleted playlist, not a dead disk. Download one now and then and
keep it somewhere else: **Admin → Backups** lists them (name, size, date)
with **Download** for each, and **Back up now** for a fresh one. The page
warns when disk space runs low.

**Not in the database backups:** uploaded songs and their covers, tabs and
prank sounds live in `my_music/` (`uploads/`, `tabs/`, `pranks/`).
**Admin → Backups → Download member files** streams them as one `.tar.gz`.
The cached YouTube songs in `my_music/` are left out: they download again
the next time someone plays them. Also keep a copy of `apps/web/.env.local`
(your passwords and keys) somewhere safe; it is never in any backup.

Change the schedule in PocketBase's admin UI (http://127.0.0.1:8090/_/ →
Settings → Backups); your choice is kept from then on, including turning it
off. Or set it in `apps/web/.env.local`, which wins on every start:

```bash
# cron, in UTC (PocketBase runs its cron in UTC); "off" turns automatic backups off
EMBER_BACKUP_CRON=0 4 * * *
# how many automatic backups to keep
EMBER_BACKUP_KEEP=7
```

(Comments on their own line: `start-static.sh` passes the whole line after
`=` to PocketBase.)

**Restoring** replaces the whole database with the backup:

- Backup still on the host: PocketBase admin UI → Settings → Backups →
  **Restore** on the one you want. PocketBase restarts with it.
- A downloaded copy: the same page has **Upload backup**, then Restore. Or by
  hand: stop Ember (Ctrl+C), `mv pocketbase/pb_data pocketbase/pb_data.old`,
  `mkdir pocketbase/pb_data && unzip <backup>.zip -d pocketbase/pb_data`,
  then `./start-static.sh`.
- Member files: `tar -xzf ember-files-<date>.tar.gz`, then copy the folders
  inside `ember-files/` into `my_music/` (or your `MUSIC_DIR`).

### Adding more invitees

http://127.0.0.1:8090/_/ → `allowed_emails` collection → **New record** → enter the email → save. The user can now register at `/auth` on their next visit. No restart, no code change.

### Promoting an admin

http://127.0.0.1:8090/_/ → `users` collection → click the user → toggle `is_admin = true` → save. Next time they sign in, the **Admin** entry appears in their sidebar and `/admin` becomes available.

The admin dashboard lets you view every user and track, delete either, toggle is_admin on others, and read recent server errors. Standard CRUD is in PB's admin UI at `/_/`.

**Owner account.** `pocketbase/pb_hooks/ensure_admin.pb.js` creates the owner's account with `is_admin = true` when `EMBER_ADMIN_EMAIL` / `EMBER_ADMIN_PASSWORD` are set and the account doesn't exist yet (see **Friend setup, step 4**). It never changes an existing account's password. Nothing is hardcoded: the repo is public.

---

### Discord "new version" reminder (CI)

`.github/workflows/release-ping.yml` pings the host once an evening (never before 19:00 Zagreb time) when main has a new version. Create a webhook in the Discord #release-notif channel and add it as the repository secret `DISCORD_RELEASE_WEBHOOK`.
Add the host's Discord user id as the repository variable `DISCORD_NOTIFY_USER_ID` (Settings, Secrets and variables, Actions). Never commit either value.
Without both, the workflow logs and does nothing; state is the tag `notified/main`.

## Reset the database (wipes all users + data)

Download a backup first (**Admin → Backups**) if you might want anything back.

```bash
rm -rf pocketbase/pb_data
./start-static.sh
```

The superuser comes back from `POCKETBASE_ADMIN_EMAIL` / `POCKETBASE_ADMIN_PASSWORD` in `.env.local` (and the owner account from `EMBER_ADMIN_*`, if set). Starting PocketBase by hand instead, pass them as shown in **Friend setup, step 4**.

---

## Troubleshooting

**Songs won't play / `502` on `/api/youtube/stream/...`**: yt-dlp is probably stale. YouTube changes their signature scrambler every couple weeks and yt-dlp ships daily fixes. Update + restart:

```bash
./.venv/bin/pip install -U yt-dlp
```

Then `Ctrl+C` whatever's running and start it again. `./.venv/bin/yt-dlp --version` should show today's date-ish.

**`./.venv/bin/python: command not found`**: you skipped the venv step. Go back to **Friend setup → 3**.

**`/auth` shows "PocketBase admin credentials not configured"**: you didn't paste `POCKETBASE_ADMIN_EMAIL` / `POCKETBASE_ADMIN_PASSWORD` into `apps/web/.env.local`. Re-do **Friend setup → 4**. The invite-only check needs them to read the `allowed_emails` collection.

**`/auth` shows "Failed to authenticate as PB admin":** PocketBase's superuser password doesn't match `POCKETBASE_ADMIN_PASSWORD`. Restart with `./start-static.sh` (or `./update.sh`): that restarts PocketBase with the password from `.env.local`, and its hook brings the superuser in line. `logs/pocketbase.log` says what it did (`[ensure_superuser] ...`).

**The PocketBase admin UI (`/_/`) says 404 on the public URL:** that is on purpose. The app's `/pb` proxy never forwards the admin UI or the superuser API to the internet. Open it on the host itself: `http://127.0.0.1:8090/_/`, or from your own computer through an SSH tunnel (`ssh -L 8090:127.0.0.1:8090 you@host`, then http://127.0.0.1:8090/_/).

**"Bug reporting not configured" 503 when clicking Report a bug**: the Discord webhook isn't set. Set `DISCORD_BUG_REPORT_WEBHOOK_URL` in `apps/web/.env.local`, then `./update.sh`. There is no built-in default anymore (ask the project owner for the URL if you don't have your own).

**Friends can't reach your Tailscale Funnel URL after switching wifi**: Tailscale Funnel binding can get stale when your network changes. On the hosting machine:

```bash
tailscale funnel reset
tailscale funnel --bg 3000
```

If still nothing, try the phone on mobile data instead of wifi, some restrictive wifi networks block `*.ts.net`.
