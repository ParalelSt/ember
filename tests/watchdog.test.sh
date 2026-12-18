#!/usr/bin/env bash
#
# The start-static.sh watchdog, end to end, with fake services.
#
#   bash tests/watchdog.test.sh   # or: npm run test:watchdog
#
# No PocketBase, no Next, no build, no Discord: each scenario copies
# start-static.sh, update.sh and scripts/crash-report.mjs into a fresh temp
# ROOT (so the repo's own logs/ is never touched), swaps the two services for
# tiny fake commands through WATCHDOG_CMD_PB / WATCHDOG_CMD_NEXT, and points
# DISCORD_CRASH_WEBHOOK_URL at tests/fake-discord.mjs, which records every
# post. Ports are picked free at random. Prints PASS/FAIL per check and exits
# non-zero if any failed.

set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/watchdog-test.XXXXXX")"
POSTS="$TMP/posts.jsonl"
FAILED=0
TOTAL=0
SINK_PID=""
WD=""

check() {
  local name="$1"; shift
  TOTAL=$((TOTAL + 1))
  if "$@"; then
    echo "PASS  $name"
  else
    echo "FAIL  $name"
    # What is still running from this run's temp dir, which is what most of
    # these checks are about one way or another. ps, not pgrep: the parent and
    # the age of a stray process are what tell you where it came from.
    # shellcheck disable=SC2009
    ps -eo pid,ppid,etime,command 2>/dev/null | grep "$TMP" | grep -v grep | sed 's/^/      still running: /'
    FAILED=$((FAILED + 1))
  fi
}

cleanup() {
  [ -n "$WD" ] && kill -TERM "$WD" 2>/dev/null
  [ -n "$SINK_PID" ] && kill "$SINK_PID" 2>/dev/null
  # Anything still running from a temp ROOT (a failed scenario's services).
  pkill -f "$TMP" 2>/dev/null
  sleep 0.5
  pkill -9 -f "$TMP" 2>/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

# wait_until SECONDS COMMAND...: polls every 0.2 s.
wait_until() {
  local deadline=$(( $(date +%s) + $1 )); shift
  while [ "$(date +%s)" -le "$deadline" ]; do
    "$@" && return 0
    sleep 0.2
  done
  return 1
}

free_port() {
  node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"
}

posts_matching() { grep -c -- "$1" "$POSTS" 2>/dev/null || true; }
has_posts() { [ "$(posts_matching "$1")" -ge "$2" ]; }
port_up() { curl -fsS -m 1 "http://127.0.0.1:$1/" >/dev/null 2>&1; }
port_down() { ! port_up "$1"; }
not_running() { ! kill -0 "$1" 2>/dev/null; }
file_missing() { [ ! -e "$1" ]; }
file_has() { grep -q -- "$2" "$1" 2>/dev/null; }
count_in() { grep -c -- "$2" "$1" 2>/dev/null || true; }
no_leftovers() { ! pgrep -f "$TMP/root" >/dev/null 2>&1; }

# ── fixtures ─────────────────────────────────────────────────────────────

cat >"$TMP/crash.sh" <<'EOF'
#!/usr/bin/env bash
echo "fake-crash started"
sleep 0.2
echo "fake-crash exiting with 1"
exit 1
EOF

# Crashes on its first 4 starts, then stays up: a service that recovers
# after the watchdog has given up on it. $1 is its start counter file.
cat >"$TMP/flaky.sh" <<'EOF'
#!/usr/bin/env bash
n=$(( $(cat "$1" 2>/dev/null || echo 0) + 1 ))
echo "$n" >"$1"
echo "fake-flaky start $n"
if [ "$n" -le 4 ]; then sleep 0.2; exit 1; fi
exec node "$2"
EOF

cat >"$TMP/healthy.mjs" <<'EOF'
import http from 'node:http';
const port = Number(process.argv[2]);
http
  .createServer((_req, res) => res.end('ok'))
  .listen(port, '127.0.0.1', () => console.log(`fake-healthy up on ${port}`));
EOF

# Ignores SIGTERM, like a service hung in shutdown.
echo "process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);" >"$TMP/stubborn.mjs"

# Stays up doing nothing; a node script (not `sleep`) so its command line
# carries the temp path and cleanup can find it.
echo 'setInterval(() => {}, 1 << 30);' >"$TMP/stay.mjs"

node "$REPO/tests/fake-discord.mjs" "$POSTS" 0 >"$TMP/sink.out" 2>&1 &
SINK_PID=$!
wait_until 10 grep -q listening "$TMP/sink.out" || { echo "FAIL  fake Discord did not start"; exit 1; }
SINK_PORT="$(sed -n 's/^listening //p' "$TMP/sink.out")"
: >"$POSTS"

export DISCORD_CRASH_WEBHOOK_URL="http://127.0.0.1:${SINK_PORT}/hook"
export WATCHDOG_SKIP_BUILD=1 WATCHDOG_BACKOFF="0 0 0" WATCHDOG_MAX_CRASHES=3 WATCHDOG_WINDOW=60
# The posts must never fall back to a real webhook: a temp ROOT has no
# .env.local or route file, and the env var above always wins anyway.
unset DISCORD_BUG_REPORT_WEBHOOK_URL

HUP_MESSAGE="Ember stopped: the terminal session closed (SIGHUP). Start it inside tmux so it keeps running after you disconnect."

ROOT_DIR="$TMP/root"
new_root() {
  pkill -f "$ROOT_DIR" 2>/dev/null
  rm -rf "$ROOT_DIR"
  mkdir -p "$ROOT_DIR/scripts"
  cp "$REPO/start-static.sh" "$REPO/update.sh" "$ROOT_DIR/"
  cp "$REPO/scripts/crash-report.mjs" "$REPO/scripts/crash-record.mjs" "$REPO/scripts/read-env.mjs" "$ROOT_DIR/scripts/"
  : >"$POSTS"
}

start_watchdog() {
  bash "$ROOT_DIR/start-static.sh" >"$TMP/run.out" 2>&1 &
  WD=$!
}

# Collects a watchdog that should already have exited. If it has not (a failed
# check), kill it first: a bare `wait` would hang the whole test run.
reap_watchdog() {
  if kill -0 "$WD" 2>/dev/null; then
    kill -KILL "$WD" 2>/dev/null
    pkill -f "$ROOT_DIR" 2>/dev/null
  fi
  wait "$WD" 2>/dev/null
  WD=""
}

stop_and_wait() {
  local sig="$1"
  kill "-$sig" "$WD" 2>/dev/null
  wait_until 15 not_running "$WD"
  local rc=$?
  reap_watchdog
  return $rc
}

# ── 1. crash, restart, give up; healthy one untouched; SIGTERM is clean ──
echo "── crash loop and give-up"
new_root
HEALTHY_PORT="$(free_port)"
PB_FAKE_PORT="$(free_port)"
export PORT="$HEALTHY_PORT" POCKETBASE_PORT="$PB_FAKE_PORT"
export WATCHDOG_CMD_PB="exec bash '$TMP/crash.sh'"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
LOGS="$ROOT_DIR/logs"

check "watchdog.pid holds the watchdog's pid" wait_until 5 file_has "$LOGS/watchdog.pid" "^$WD\$"
check "ember.lock written with pid and start time" file_has "$LOGS/ember.lock" "^pid=$WD\$"
check "the crashing service gives up after 3 crashes, posting once" wait_until 20 has_posts "pocketbase give_up" 1
sleep 2
check "crash record exists before the restart loop gives up" compgen -G "$LOGS/crashes-*.jsonl" >/dev/null
check "repeat count is recorded in the crash journal" grep -q '"repeatCount":3' "$LOGS"/crashes-*.jsonl
check "one opening and one give-up notification per incident" [ "$(posts_matching 'restart attempt 1 ')" -eq 1 ] && [ "$(posts_matching 'pocketbase give_up')" -eq 1 ]
check "the repeat is grouped: opening plus one update, not a post per crash" [ "$(posts_matching 'Ember: PocketBase crash')" -eq 2 ]
check "it was started 3 times and not again after giving up" [ "$(count_in "$LOGS/pocketbase.log" 'fake-crash started')" = 3 ]
check "the log tail is kept in the local journal" grep -q 'fake-crash exiting with 1' "$LOGS"/crashes-*.jsonl
check "crash posts carry no raw log tail" [ "$(posts_matching 'fake-crash exiting with 1')" -eq 0 ]
check "crash post says how it exited" has_posts 'exit code 1' 3
check "the healthy service keeps running" port_up "$HEALTHY_PORT"
check "next.log has the healthy service's output" file_has "$LOGS/next.log" "fake-healthy up on $HEALTHY_PORT"
check "watchdog.log records the crashes" file_has "$LOGS/watchdog.log" "PocketBase crashed (exit code 1), crash 1 of 3"
check "service output still reaches the terminal" file_has "$TMP/run.out" "fake-healthy up on $HEALTHY_PORT"

BEFORE="$(wc -l <"$POSTS")"
STOP_STARTED="$(date +%s)"
check "SIGTERM stops the watchdog" stop_and_wait TERM
check "a stop of healthy services is prompt, not the full grace period" [ $(( $(date +%s) - STOP_STARTED )) -le 4 ]
check "and the healthy service with it" wait_until 5 port_down "$HEALTHY_PORT"
check "planned stop leaves the crash journal unchanged" [ "$(wc -l <"$LOGS"/crashes-*.jsonl | tr -d ' ')" = 4 ]
sleep 1.5
check "no crash post for a planned stop" [ "$(wc -l <"$POSTS")" = "$BEFORE" ]
check "watchdog.pid removed on clean exit" file_missing "$LOGS/watchdog.pid"
check "ember.lock removed on clean exit" file_missing "$LOGS/ember.lock"
check "no process left behind (no orphaned restart loop)" wait_until 5 no_leftovers

# ── 2. leftover lock from a dead run, then SIGHUP ────────────────────────
echo "── unclean shutdown notice and terminal hangup"
new_root
mkdir -p "$ROOT_DIR/logs"
# A pid that cannot be alive: above the default pid_max on Linux and macOS.
printf 'pid=%s\nstarted=%s\n' 4999999 "2026-01-02 03:04:05 UTC" >"$ROOT_DIR/logs/ember.lock"
HEALTHY_PORT="$(free_port)"
export PORT="$HEALTHY_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/stay.mjs'"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
check "a leftover lock with a dead pid posts the unclean-shutdown notice" \
  wait_until 10 has_posts "Ember started after an unclean shutdown (machine reboot, power loss, or the process was killed)" 1
check "the notice carries the old run's start time" has_posts "2026-01-02 03:04:05 UTC" 1
check "the lock now belongs to the new run" file_has "$ROOT_DIR/logs/ember.lock" "^pid=$WD\$"
check "services come up" wait_until 10 port_up "$HEALTHY_PORT"
check "SIGHUP stops the watchdog" stop_and_wait HUP
check "SIGHUP posts the terminal-closed message" wait_until 10 has_posts \
  "$HUP_MESSAGE" 1
sleep 1.5
check "no crash post on hangup" [ "$(posts_matching 'crashed')" = 0 ]
check "services stopped on hangup" port_down "$HEALTHY_PORT"
check "pid and lock removed after hangup" file_missing "$ROOT_DIR/logs/ember.lock"
check "nothing left running after hangup" wait_until 5 no_leftovers

# ── 3. update.sh's stop sequence ─────────────────────────────────────────
echo "── update.sh stops the watchdog before the ports"
new_root
HEALTHY_PORT="$(free_port)"
PB_FAKE_PORT="$(free_port)"
export PORT="$HEALTHY_PORT" POCKETBASE_PORT="$PB_FAKE_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/healthy.mjs' $PB_FAKE_PORT"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
check "both fake services up" wait_until 10 port_up "$HEALTHY_PORT"
wait_until 10 port_up "$PB_FAKE_PORT"
UPDATE_STOP_ONLY=1 bash "$ROOT_DIR/update.sh" >"$TMP/update.out" 2>&1
check "update.sh stop sequence exits 0" [ $? = 0 ]
check "it stopped the watchdog first" file_has "$TMP/update.out" "stopping the watchdog (pid $WD)"
check "the watchdog is gone" not_running "$WD"
reap_watchdog
check "both ports are free" port_down "$HEALTHY_PORT"
check "PocketBase port free too" port_down "$PB_FAKE_PORT"
sleep 2.5
check "no crash post and no restart after update.sh's stop" [ "$(wc -l <"$POSTS" | tr -d ' ')" = 0 ]
check "update.sh leaves no pid or lock behind" file_missing "$ROOT_DIR/logs/watchdog.pid"
check "nothing restarted behind update.sh's back" no_leftovers

# ── 3b. helpers a service started die with it ─────────────────────────
# Next spawns Python helpers (downloads, align.py, ffmpeg). A stop sent to
# Next alone left them running on, and so did Next crashing.
echo "── a service's helpers stop with it"
new_root
HEALTHY_PORT="$(free_port)"
PB_FAKE_PORT="$(free_port)"
export PORT="$HEALTHY_PORT" POCKETBASE_PORT="$PB_FAKE_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/healthy.mjs' $PB_FAKE_PORT"
export WATCHDOG_CMD_NEXT="node '$TMP/stay.mjs' helper-on-stop & exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
check "the service and its helper are up" wait_until 10 port_up "$HEALTHY_PORT"
helper_running() { pgrep -f "stay.mjs $1" >/dev/null 2>&1; }
helper_gone() { ! helper_running "$1"; }
check "the helper is running" wait_until 5 helper_running helper-on-stop
check "SIGTERM stops the watchdog" stop_and_wait TERM
check "the service's helper was stopped with it" wait_until 5 helper_gone helper-on-stop

new_root
HELPER_COUNT="$TMP/helper-crash.count"
rm -f "$HELPER_COUNT"
export WATCHDOG_CMD_NEXT="echo x >>'$HELPER_COUNT'; node '$TMP/stay.mjs' helper-on-crash & sleep 0.5; exit 1"
export WATCHDOG_MAX_CRASHES=1 WATCHDOG_RETRY=600
start_watchdog
check "the crashing service started its helper" wait_until 10 file_has "$HELPER_COUNT" x
check "a service that crashes does not leave its helper running" wait_until 5 helper_gone helper-on-crash
stop_and_wait TERM
export WATCHDOG_MAX_CRASHES=3
unset WATCHDOG_RETRY

# ── 4. watchdog killed outright: its loops must not keep restarting ──────
echo "── SIGKILLed watchdog leaves no restart loop"
new_root
HEALTHY_PORT="$(free_port)"
export PORT="$HEALTHY_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/stay.mjs'"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
wait_until 10 port_up "$HEALTHY_PORT"
kill -KILL "$WD"; wait "$WD" 2>/dev/null; WD=""
# The services outlive a SIGKILLed watchdog; kill one as a crash would.
NEXT_PID="$(pgrep -f "healthy.mjs $HEALTHY_PORT" | head -1)"
kill -KILL "$NEXT_PID" 2>/dev/null
sleep 3
check "the service is not restarted once the watchdog is gone" port_down "$HEALTHY_PORT"
check "and no crash is posted for it" [ "$(posts_matching 'crashed')" = 0 ]
check "a leftover lock with a dead pid is what the next start reports" file_has "$ROOT_DIR/logs/ember.lock" "^pid="
# The other service outlived its SIGKILLed watchdog too; clear it by hand.
pkill -f "$TMP/stay.mjs" 2>/dev/null

# ── 5. a service that ignores SIGTERM is SIGKILLed after the grace period ─
echo "── stubborn service"
new_root
HEALTHY_PORT="$(free_port)"
export PORT="$HEALTHY_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/stubborn.mjs'"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
wait_until 10 port_up "$HEALTHY_PORT"
wait_until 10 pgrep -f "$TMP/stubborn.mjs" >/dev/null
STARTED="$(date +%s)"
check "SIGTERM still stops a watchdog whose service ignores SIGTERM" stop_and_wait TERM
check "within the 8 s grace plus a little" [ $(( $(date +%s) - STARTED )) -le 12 ]
check "the stubborn service was SIGKILLed, not left running" wait_until 3 no_leftovers
check "no crash post for it" [ "$(posts_matching 'crashed')" = 0 ]

# ── 6. a closing SSH session: SIGHUP to the whole process group, twice ───
echo "── process-group SIGHUP, twice 50 ms apart"
new_root
HEALTHY_PORT="$(free_port)"
export PORT="$HEALTHY_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/stay.mjs'"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
# Its own process group, like a job of the login shell PuTTY started; perl
# because macOS has no setsid. The exec keeps the pid, so pgid = $WD.
# shellcheck disable=SC2016  # $ARGV is perl's, not the shell's
perl -e 'setpgrp(0, 0); exec { $ARGV[0] } @ARGV' -- bash "$ROOT_DIR/start-static.sh" >"$TMP/run.out" 2>&1 &
WD=$!
check "services come up under a separate process group" wait_until 10 port_up "$HEALTHY_PORT"
wait_until 10 pgrep -f "$TMP/stay.mjs" >/dev/null
kill -HUP -- "-$WD"
sleep 0.05
kill -HUP -- "-$WD"
check "the watchdog stops" wait_until 15 not_running "$WD"
reap_watchdog
check "the terminal-closed post still arrives" wait_until 10 has_posts "$HUP_MESSAGE" 1
sleep 2
check "exactly one terminal-closed post" [ "$(posts_matching 'terminal session closed')" = 1 ]
check "no crash post from the hangup" [ "$(posts_matching 'crashed')" = 0 ]
check "the web service is stopped" port_down "$HEALTHY_PORT"
check "lock removed: a clean stop" file_missing "$ROOT_DIR/logs/ember.lock"
check "pid file removed too" file_missing "$ROOT_DIR/logs/watchdog.pid"
check "nothing left running" wait_until 5 no_leftovers

# ── 7. give up, retry quietly, post once when it is back ─────────────────
echo "── give-up, quiet retries, recovery"
new_root
HEALTHY_PORT="$(free_port)"
export PORT="$HEALTHY_PORT"
export WATCHDOG_CMD_PB="exec bash '$TMP/flaky.sh' '$TMP/flaky.count' '$TMP/stay.mjs'"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
rm -f "$TMP/flaky.count"
WATCHDOG_RETRY=1 WATCHDOG_RECOVERED_AFTER=2 start_watchdog
check "gives up after 3 crashes" wait_until 20 has_posts "pocketbase give_up" 1
check "posts once when the service stays up again" wait_until 30 has_posts "recovered after 2 attempts" 1
sleep 1
check "the failed retry in between posted nothing (2 crash posts only)" [ "$(posts_matching 'Ember: PocketBase crash')" = 2 ]
check "exactly one recovery post" [ "$(posts_matching 'pocketbase recovery')" = 1 ]
check "one 'still retrying' line in the log" [ "$(count_in "$ROOT_DIR/logs/watchdog.log" 'still retrying every 1 min')" = 1 ]
check "started 5 times: 3 crashes, 1 failed retry, 1 that stayed up" [ "$(cat "$TMP/flaky.count")" = 5 ]
check "the other service kept running throughout" port_up "$HEALTHY_PORT"
check "SIGTERM stops it cleanly afterwards" stop_and_wait TERM
check "nothing left running after recovery and stop" wait_until 5 no_leftovers

# ── 8. update.sh stops Ember before npm ci ───────────────────────────────
echo "── update.sh stops Ember before an npm ci"
new_root
HEALTHY_PORT="$(free_port)"
PB_FAKE_PORT="$(free_port)"
export PORT="$HEALTHY_PORT" POCKETBASE_PORT="$PB_FAKE_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/healthy.mjs' $PB_FAKE_PORT"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
# A real git checkout with a local "origin", already up to date, and no
# node_modules, so update.sh decides an install is needed.
(
  cd "$ROOT_DIR" || exit 1
  printf 'logs/\nnode_modules/\n.node_modules.stamp\n' >.gitignore
  echo '{}' >package-lock.json
  git init -q . && git checkout -q -b main && git add -A &&
    git -c user.email=test@ember.test -c user.name=test commit -q -m init &&
    git init -q --bare "$TMP/origin.git" &&
    git remote add origin "$TMP/origin.git" && git push -q origin main
) >"$TMP/git.out" 2>&1
check "test git checkout set up" [ $? = 0 ]
# A fake npm on PATH records whether Ember was still up when the install began.
mkdir -p "$TMP/bin"
cat >"$TMP/bin/npm" <<'EOF'
#!/usr/bin/env bash
pid="$(cat logs/watchdog.pid 2>/dev/null)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "watchdog=up"; else echo "watchdog=down"; fi >"$FAKE_NPM_LOG"
if curl -fsS -m 1 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then echo "web=up"; else echo "web=down"; fi >>"$FAKE_NPM_LOG"
mkdir -p node_modules
EOF
chmod +x "$TMP/bin/npm"
start_watchdog
check "Ember up before the update" wait_until 10 port_up "$HEALTHY_PORT"
wait_until 10 port_up "$PB_FAKE_PORT"
PATH="$TMP/bin:$PATH" FAKE_NPM_LOG="$TMP/npm.log" SKIP_YTDLP_UPGRADE=1 \
  bash "$ROOT_DIR/update.sh" --no-start >"$TMP/update.out" 2>&1
check "update.sh --no-start exits 0" [ $? = 0 ]
check "npm ci ran" file_has "$TMP/npm.log" "watchdog="
check "the watchdog was already stopped when npm ci started" file_has "$TMP/npm.log" "watchdog=down"
check "the web app was already stopped when npm ci started" file_has "$TMP/npm.log" "web=down"
check "the watchdog is gone" not_running "$WD"
reap_watchdog
sleep 2
check "no crash posts around the install" [ "$(posts_matching 'crashed')" = 0 ]
check "nothing restarted during or after the install" no_leftovers

# ── 9. PocketBase's accounts reach PocketBase only (bughunt W14) ─────────
echo "── PocketBase accounts from .env.local"
new_root
mkdir -p "$ROOT_DIR/apps/web"
cat >"$ROOT_DIR/apps/web/.env.local" <<'EOF'
POCKETBASE_ADMIN_EMAIL=su@w14.test
POCKETBASE_ADMIN_PASSWORD=Fake-Su-Pass-2026
EMBER_ADMIN_EMAIL=owner@w14.test
EMBER_ADMIN_PASSWORD="Fake-Owner-Pass-2026"
EMBER_BACKUP_CRON=30 3 * * *
EMBER_BACKUP_KEEP=5
EOF
HEALTHY_PORT="$(free_port)"
export PORT="$HEALTHY_PORT"
unset EMBER_PB_SUPERUSER_EMAIL EMBER_PB_SUPERUSER_PASSWORD EMBER_ADMIN_EMAIL EMBER_ADMIN_PASSWORD POCKETBASE_ADMIN_EMAIL POCKETBASE_ADMIN_PASSWORD
unset EMBER_BACKUP_CRON EMBER_BACKUP_KEEP
export WATCHDOG_CMD_PB="env | grep '^EMBER_' | sort >'$TMP/pb.env'; exec node '$TMP/stay.mjs'"
export WATCHDOG_CMD_NEXT="env | grep '^EMBER_' | sort >'$TMP/next.env'; exec node '$TMP/healthy.mjs' $HEALTHY_PORT"
start_watchdog
check "services come up" wait_until 10 port_up "$HEALTHY_PORT"
check "PocketBase gets the superuser from the app's POCKETBASE_ADMIN_*" \
  wait_until 5 grep -qsx 'EMBER_PB_SUPERUSER_PASSWORD=Fake-Su-Pass-2026' "$TMP/pb.env"
check "and the superuser email" grep -qsx 'EMBER_PB_SUPERUSER_EMAIL=su@w14.test' "$TMP/pb.env"
check "PocketBase gets the owner account (quotes stripped)" grep -qsx 'EMBER_ADMIN_PASSWORD=Fake-Owner-Pass-2026' "$TMP/pb.env"
check "PocketBase gets the backup schedule (spaces kept)" grep -qsxF 'EMBER_BACKUP_CRON=30 3 * * *' "$TMP/pb.env"
check "and the backup keep count" grep -qsx 'EMBER_BACKUP_KEEP=5' "$TMP/pb.env"
check "Next gets none of them" sh -c "[ -f '$TMP/next.env' ] && [ ! -s '$TMP/next.env' ]"
check "no password on any command line" sh -c "! ps -eo command | grep -v grep | grep -q 'Fake-Su-Pass-2026'"
check "SIGTERM stops it" stop_and_wait TERM

new_root
mkdir -p "$ROOT_DIR/apps/web"
printf 'POCKETBASE_ADMIN_EMAIL=su@w14.test\nPOCKETBASE_ADMIN_PASSWORD=Fake-Su-Pass-2026\n' >"$ROOT_DIR/apps/web/.env.local"
rm -f "$TMP/pb.env"
export EMBER_PB_SUPERUSER_PASSWORD="Exported-Pass-2026"
start_watchdog
check "an exported EMBER_PB_SUPERUSER_PASSWORD wins over .env.local" \
  wait_until 10 grep -qsx 'EMBER_PB_SUPERUSER_PASSWORD=Exported-Pass-2026' "$TMP/pb.env"
check "SIGTERM stops it" stop_and_wait TERM
unset EMBER_PB_SUPERUSER_PASSWORD

new_root
rm -f "$TMP/pb.env"
start_watchdog
check "with nothing configured it warns and still starts" wait_until 10 file_has "$TMP/run.out" "POCKETBASE_ADMIN_PASSWORD are not set"
check "PocketBase gets empty values (its hooks then change nothing)" \
  wait_until 5 grep -qsx 'EMBER_PB_SUPERUSER_PASSWORD=' "$TMP/pb.env"
check "SIGTERM stops it" stop_and_wait TERM
check "nothing left running" wait_until 5 no_leftovers

# ── 10. busy ports and leftovers of a killed watchdog (bughunt O5) ───────
echo "── ports already in use"
listener_on() { lsof -ti tcp:"$1" -sTCP:LISTEN 2>/dev/null | head -1; }
watchdog_exits() { wait_until "$1" not_running "$WD"; }
HEALTHY_PORT="$(free_port)"
PB_FAKE_PORT="$(free_port)"
export PORT="$HEALTHY_PORT" POCKETBASE_PORT="$PB_FAKE_PORT"
export WATCHDOG_CMD_PB="exec node '$TMP/healthy.mjs' $PB_FAKE_PORT"
export WATCHDOG_CMD_NEXT="exec node '$TMP/healthy.mjs' $HEALTHY_PORT"

# Another program on the web port: refuse plainly, touch nothing.
new_root
node "$TMP/healthy.mjs" "$HEALTHY_PORT" >/dev/null 2>&1 &
STRANGER=$!
wait_until 5 port_up "$HEALTHY_PORT"
start_watchdog
check "a busy web port: start-static refuses and exits" watchdog_exits 10
reap_watchdog
check "it says which port and which process" file_has "$TMP/run.out" "port $HEALTHY_PORT is already in use (pid $STRANGER"
check "the other program is left alone" kill -0 "$STRANGER"
check "no crash loop and no crash post" [ "$(posts_matching 'crashed')" = 0 ]
check "no lock left behind by the refusal" file_missing "$ROOT_DIR/logs/ember.lock"
check "PocketBase was not started either" port_down "$PB_FAKE_PORT"
kill "$STRANGER" 2>/dev/null; wait "$STRANGER" 2>/dev/null

# Another program on the PocketBase port: the same.
new_root
node "$TMP/healthy.mjs" "$PB_FAKE_PORT" >/dev/null 2>&1 &
STRANGER=$!
wait_until 5 port_up "$PB_FAKE_PORT"
start_watchdog
check "a busy PocketBase port: start-static refuses and exits" watchdog_exits 10
reap_watchdog
check "it names the PocketBase port" file_has "$TMP/run.out" "port $PB_FAKE_PORT is already in use (pid $STRANGER"
check "the web app was not started" port_down "$HEALTHY_PORT"
kill "$STRANGER" 2>/dev/null; wait "$STRANGER" 2>/dev/null

# The watchdog is SIGKILLed and both services outlive it. The next start
# stops those leftovers and supervises fresh ones instead of crash-looping.
new_root
start_watchdog
wait_until 10 port_up "$HEALTHY_PORT"
wait_until 10 port_up "$PB_FAKE_PORT"
OLD_NEXT="$(listener_on "$HEALTHY_PORT")"
OLD_PB="$(listener_on "$PB_FAKE_PORT")"
check "the service pids are recorded" sh -c "[ -n '$OLD_NEXT' ] && grep -qx '$OLD_NEXT' '$ROOT_DIR/logs/next.pid' && grep -qx '$OLD_PB' '$ROOT_DIR/logs/pocketbase.pid'"
kill -KILL "$WD"; wait "$WD" 2>/dev/null; WD=""
sleep 1
check "both services outlive the killed watchdog" sh -c "kill -0 '$OLD_NEXT' && kill -0 '$OLD_PB'"
: >"$POSTS"
start_watchdog
check "the next start stops the old web app" wait_until 20 not_running "$OLD_NEXT"
check "and the old PocketBase" wait_until 5 not_running "$OLD_PB"
check "it says it stopped leftovers" file_has "$TMP/run.out" "left running by a previous run"
check "fresh services come up" wait_until 10 port_up "$HEALTHY_PORT"
wait_until 10 port_up "$PB_FAKE_PORT"
NEW_NEXT="$(listener_on "$HEALTHY_PORT")"
check "the web port is served by the new, supervised service" sh -c "[ -n '$NEW_NEXT' ] && [ '$NEW_NEXT' != '$OLD_NEXT' ] && grep -qx '$NEW_NEXT' '$ROOT_DIR/logs/next.pid'"
sleep 2
check "no crash loop: no crash post" [ "$(posts_matching 'crashed')" = 0 ]
check "the watchdog is still running" kill -0 "$WD"
check "SIGTERM stops it" stop_and_wait TERM
check "service pid files removed on a clean stop" sh -c "[ ! -e '$ROOT_DIR/logs/next.pid' ] && [ ! -e '$ROOT_DIR/logs/pocketbase.pid' ]"
check "nothing left running" wait_until 5 no_leftovers

# ── 11. after a reboot, the old lock names this very pid ────────────────
# Pids start over at boot, and a unit started in the same boot order can get
# the pid the previous watchdog had. That pid is alive and is a
# start-static.sh: this one. It is a leftover lock, not a second copy.
echo "── a leftover lock naming the new watchdog's own pid"
new_root
mkdir -p "$ROOT_DIR/logs"
: >"$POSTS"
# exec keeps the pid, so the lock is written with the pid start-static.sh
# then runs as.
bash -c 'printf "pid=%s\nstarted=%s\n" "$$" "2026-01-03 04:05:06 UTC" >"$1/logs/ember.lock"; exec bash "$1/start-static.sh"' _ "$ROOT_DIR" >"$TMP/run.out" 2>&1 &
WD=$!
check "it starts instead of saying Ember is already running" wait_until 10 port_up "$HEALTHY_PORT"
check "no 'already running' refusal" sh -c "! grep -q 'already running' '$TMP/run.out'"
check "it reports the unclean shutdown of the previous run" wait_until 10 has_posts "2026-01-03 04:05:06 UTC" 1
check "SIGTERM stops it" stop_and_wait TERM
check "nothing left running" wait_until 5 no_leftovers

echo
echo "$((TOTAL - FAILED))/$TOTAL passed"
[ "$FAILED" = 0 ]
