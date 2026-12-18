#!/usr/bin/env bash
#
# Launcher for the persistent-tunnel mode (Tailscale Funnel).
#
#   ./start-static.sh              build the web app, then start everything
#   ./start-static.sh --no-build   start everything on the existing build
#                                  (update.sh builds before it restarts Ember,
#                                  and deploy/ember.service uses this)
#
# Assumes `tailscale funnel --bg $PORT` is already running (see SETUP.md).
# Starts:
#   1. PocketBase                       (127.0.0.1:${POCKETBASE_PORT}, default 8090)
#   2. Next in PRODUCTION mode          (127.0.0.1:$PORT, default 3000), proxies /pb/* to PocketBase
#
# Both ports come from the environment, else apps/web/.env.local:
#   PORT=3000
#   POCKETBASE_PORT=8090
# Either or both may be omitted to keep the defaults. See docs/PORTS.md.
#
# PocketBase's superuser comes from POCKETBASE_ADMIN_EMAIL / _PASSWORD there
# too (or EMBER_PB_SUPERUSER_*), the owner account from EMBER_ADMIN_*. They go
# to PocketBase's boot hooks only. See SETUP.md, step 4.
#
# Production mode (not `next dev`) is used so:
#   - No dev-origin CSRF check (Tailscale tunnel hostnames work out of the box).
#   - It's faster and stable to leave running.
# Re-run this whenever you change code (it rebuilds first).
#
# WATCHDOG. This script stays in the foreground and supervises both services:
# a service that exits on its own is restarted after a backoff (5 s, 30 s,
# then 120 s). After 5 crashes within 10 minutes it posts "giving up" and
# drops to a quiet retry every 10 minutes (no posts) until the service stays
# up, which is posted once. The other service keeps running throughout. Every crash, give-up,
# terminal hangup and unclean-shutdown notice is posted to Discord through
# scripts/crash-report.mjs. Output also goes to logs/next.log,
# logs/pocketbase.log and logs/watchdog.log. See SETUP.md, "Crash logging".
#
# Works on macOS/Linux natively, and Windows under Git Bash. Ctrl+C stops.
#
# Test-only knobs (tests/watchdog.test.sh): WATCHDOG_BACKOFF ("5 30 120"),
# WATCHDOG_MAX_CRASHES (5), WATCHDOG_WINDOW (600 s), WATCHDOG_RETRY (600 s,
# the quiet retry interval after giving up), WATCHDOG_RECOVERED_AFTER (60 s
# up before a retried service counts as back), WATCHDOG_CMD_NEXT and
# WATCHDOG_CMD_PB (replace the two commands), WATCHDOG_SKIP_BUILD=1.
#
# Written for bash 3.2 as well (macOS's /bin/bash): no `wait -n`, no
# associative arrays, no BASHPID.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PB_DIR="$ROOT/pocketbase"
ENV_FILE="$ROOT/apps/web/.env.local"
LOG_DIR="$ROOT/logs"
WATCHDOG_LOG="$LOG_DIR/watchdog.log"
PID_FILE="$LOG_DIR/watchdog.pid"
LOCK_FILE="$LOG_DIR/ember.lock"

WATCHDOG_BACKOFF="${WATCHDOG_BACKOFF:-5 30 120}"
WATCHDOG_MAX_CRASHES="${WATCHDOG_MAX_CRASHES:-5}"
WATCHDOG_WINDOW="${WATCHDOG_WINDOW:-600}"
WATCHDOG_RETRY="${WATCHDOG_RETRY:-600}"
WATCHDOG_RECOVERED_AFTER="${WATCHDOG_RECOVERED_AFTER:-60}"
WATCHDOG_CMD_NEXT="${WATCHDOG_CMD_NEXT:-}"
WATCHDOG_CMD_PB="${WATCHDOG_CMD_PB:-}"
WATCHDOG_SKIP_BUILD="${WATCHDOG_SKIP_BUILD:-0}"
for arg in "$@"; do
  case "$arg" in
    --no-build) WATCHDOG_SKIP_BUILD=1 ;;
    *) echo "usage: $0 [--no-build]"; exit 1 ;;
  esac
done
ROTATE_BYTES=$((5 * 1024 * 1024))
# How long a service gets to exit after SIGTERM before SIGKILL. Kept under
# update.sh's 20 s wait for the watchdog, so a planned stop finishes inside it.
STOP_GRACE=8

# The pid this watchdog runs as. Supervisor subshells read it to notice when
# the watchdog itself is gone ($$ keeps the parent's value in a subshell).
WATCHDOG_PID=$$

pick_bin() {
  if [ -f "$1" ]; then echo "$1"
  elif [ -f "$1.exe" ]; then echo "$1.exe"
  else return 1
  fi
}

# update.sh finds the running services by port with lsof. Without it an
# update would silently stop nothing, so refuse up front instead.
if ! command -v lsof >/dev/null 2>&1; then
  echo "✗ lsof is required: sudo apt install lsof"
  exit 1
fi

PB=""
if [ -z "$WATCHDOG_CMD_PB" ]; then
  PB="$(pick_bin "$PB_DIR/pocketbase")" || { echo "✗ PocketBase binary missing in $PB_DIR (see SETUP.md prereqs)"; exit 1; }
fi

# Read PORT + POCKETBASE_PORT out of apps/web/.env.local without sourcing the
# whole file (sourcing would expose every secret in there to this shell).
#
# Parsed by Next's own loader (@next/env, through scripts/read-env.mjs, the
# reader update.sh uses too) when it is installed, so a value reads here
# exactly as `next start` reads it: an unquoted `#` starts a comment, `$VAR`
# is expanded, quotes inside a value are kept. A hand parse got those wrong,
# and PocketBase's superuser password (from this file) then no longer matched
# the one Next signs in with. The grep below is the fallback for a checkout
# without node_modules.
read_env() {
  local key="$1" v
  if v="$(node "$ROOT/scripts/read-env.mjs" "$ROOT/apps/web" "$key" 2>/dev/null)"; then
    printf '%s' "$v"
    return 0
  fi
  [ -f "$ENV_FILE" ] || return 0
  # `|| true` catches grep's no-match exit (1) so pipefail doesn't kill the
  # script via set -e when the key isn't in .env.local. Empty output then
  # flows through the rest of the pipe and we keep the default.
  { grep -E "^${key}=" "$ENV_FILE" || true; } | tail -1 | cut -d= -f2- | tr -d '\r' | tr -d '"' | tr -d "'"
}

# An explicitly exported port wins over .env.local, so a second copy (a test
# sandbox, a smoke run) can use spare ports without editing the file.
PORT="${PORT:-}"
[ -n "$PORT" ] || PORT="$(read_env PORT)"
PORT="${PORT:-3000}"

POCKETBASE_PORT="${POCKETBASE_PORT:-}"
[ -n "$POCKETBASE_PORT" ] || POCKETBASE_PORT="$(read_env POCKETBASE_PORT)"
POCKETBASE_PORT="${POCKETBASE_PORT:-8090}"

# setting KEY: the exported value, else the one in apps/web/.env.local.
setting() {
  local v
  v="$(printenv "$1" || true)"
  [ -n "$v" ] || v="$(read_env "$1")"
  printf '%s' "$v"
}

# PocketBase's own accounts, for pb_hooks/ensure_superuser.pb.js and
# ensure_admin.pb.js (bughunt W14: they used to be hardcoded in the public
# repo). The superuser defaults to the web app's POCKETBASE_ADMIN_* so the
# two always match; EMBER_PB_SUPERUSER_* override it. Passed to PocketBase
# alone (see run_service), never to Next or the command line.
PB_SU_EMAIL="$(setting EMBER_PB_SUPERUSER_EMAIL)"
[ -n "$PB_SU_EMAIL" ] || PB_SU_EMAIL="$(setting POCKETBASE_ADMIN_EMAIL)"
PB_SU_PASSWORD="$(setting EMBER_PB_SUPERUSER_PASSWORD)"
[ -n "$PB_SU_PASSWORD" ] || PB_SU_PASSWORD="$(setting POCKETBASE_ADMIN_PASSWORD)"
PB_OWNER_EMAIL="$(setting EMBER_ADMIN_EMAIL)"
PB_OWNER_PASSWORD="$(setting EMBER_ADMIN_PASSWORD)"
# Optional backup schedule overrides for pb_hooks/ensure_backups.pb.js (see
# SETUP.md, "Backups"). Empty means: leave PocketBase's own setting alone.
PB_BACKUP_CRON="$(setting EMBER_BACKUP_CRON)"
PB_BACKUP_KEEP="$(setting EMBER_BACKUP_KEEP)"

# Tell Next where PB is. Overrides whatever's in .env.local so changing
# POCKETBASE_PORT alone is enough; POCKETBASE_URL stays in sync automatically.
export POCKETBASE_URL="http://127.0.0.1:${POCKETBASE_PORT}"
export PORT

mkdir -p "$LOG_DIR"

# ── helpers ──────────────────────────────────────────────────────────────

# Terminal plus logs/watchdog.log. Every write tolerates failure: after a
# hangup the terminal is gone, and a failed echo under set -e would kill the
# watchdog halfway through stopping.
say() {
  printf '%s\n' "$*" 2>/dev/null || true
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$WATCHDOG_LOG" 2>/dev/null || true
}

# exec_detached CMD...: execs CMD in a process group (and, with setsid, a
# session) of its own, keeping the pid. Terminal signals go to the terminal's
# process group, and a closing SSH session's shell sends SIGHUP to its jobs'
# groups; neither then reaches the command. `trap '' HUP` alone is not
# enough: Node resets every signal to its default at startup. setsid is Linux
# (util-linux); perl's setpgrp covers macOS; with neither, a plain exec.
# setsid only forks when the caller leads its process group, and a background
# subshell never does, so the pid stays the one the supervisor waits on.
exec_detached() {
  if command -v setsid >/dev/null 2>&1; then
    exec setsid "$@"
  elif command -v perl >/dev/null 2>&1; then
    exec perl -e 'setpgrp(0, 0); exec { $ARGV[0] } @ARGV or exit 127' -- "$@"
  fi
  exec "$@"
}

# post TITLE TEXT [LOGFILE]: one Discord report, in the background so a slow
# or unreachable Discord never delays a restart. Detached from the terminal so
# a report about the terminal closing is not killed by that same hangup (a
# closing PuTTY session can send SIGHUP more than once).
post() {
  local title="$1" text="$2" log="${3:-}"
  if [ -n "$log" ]; then
    ( exec_detached node "$ROOT/scripts/crash-report.mjs" --title "$title" --text "$text" --log "$log" --lines 50 ) \
      </dev/null >>"$WATCHDOG_LOG" 2>&1 &
  else
    ( exec_detached node "$ROOT/scripts/crash-report.mjs" --title "$title" --text "$text" ) \
      </dev/null >>"$WATCHDOG_LOG" 2>&1 &
  fi
}

# Persist a bounded incident before restart. Both writer and notification are
# best effort; neither participates in the restart decision.
record_crash() {
  local service="$1" kind="$2" status="$3" logfile="$4" attempt="$5" incident="${6:-}" id="" result_file writer_pid tries=0
  result_file="$(mktemp "${TMPDIR:-/tmp}/ember-crash.XXXXXX" 2>/dev/null)" || { printf ''; return 0; }
  EMBER_LOG_DIR="$LOG_DIR" node "$ROOT/scripts/crash-record.mjs" "$service" "$kind" "$status" "$logfile" "$attempt" "" "$incident" >"$result_file" 2>/dev/null &
  writer_pid=$!
  while kill -0 "$writer_pid" 2>/dev/null && [ "$tries" -lt 20 ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  if kill -0 "$writer_pid" 2>/dev/null; then kill -KILL "$writer_pid" 2>/dev/null; fi
  wait "$writer_pid" 2>/dev/null || true
  id="$(cat "$result_file" 2>/dev/null)"
  rm -f "$result_file"
  if [ -n "$id" ] && [ "$kind" != process_exit ]; then
    ( exec_detached node "$ROOT/scripts/crash-report.mjs" --event "$kind" --incident-id "$id" --title "Ember: $service $kind" --text "$status (attempt $attempt)" ) </dev/null >>"$WATCHDOG_LOG" 2>&1 &
  fi
  printf '%s' "$id"
}

# await_exit PID SECONDS: true once the process is gone, false on timeout.
# Polling, not `wait`: after a trap interrupts a `wait`, bash can forget the
# job, and a second `wait` on it then returns at once although it is alive.
await_exit() {
  local pid="$1" left=$(( $2 * 5 ))
  while kill -0 "$pid" 2>/dev/null; do
    [ "$left" -le 0 ] && return 1
    left=$((left - 1))
    sleep 0.2
  done
  return 0
}

# One generation is enough to see what led up to the latest crash, and it
# keeps a crash-looping service from filling the disk.
rotate_log() {
  local f="$1" size
  [ -f "$f" ] || return 0
  size="$(wc -c <"$f" | tr -d ' ')"
  if [ "${size:-0}" -ge "$ROTATE_BYTES" ]; then
    mv -f "$f" "$f.1"
  fi
}

# Is PID a start-static.sh watchdog? Pids get reused after a reboot, so a live
# pid alone does not prove the old watchdog is still running.
is_watchdog_pid() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ps -p "$pid" -o command= 2>/dev/null | grep -q 'start-static' || return 1
}

# ── supervision ──────────────────────────────────────────────────────────

# Runs one service in the foreground of this (background) subshell. The real
# commands cd into their own directory; the test overrides run from ROOT.
run_service() {
  case "$1" in
    pocketbase)
      # This subshell runs PocketBase only, so the accounts go no further.
      export EMBER_PB_SUPERUSER_EMAIL="$PB_SU_EMAIL" EMBER_PB_SUPERUSER_PASSWORD="$PB_SU_PASSWORD"
      export EMBER_ADMIN_EMAIL="$PB_OWNER_EMAIL" EMBER_ADMIN_PASSWORD="$PB_OWNER_PASSWORD"
      export EMBER_BACKUP_CRON="$PB_BACKUP_CRON" EMBER_BACKUP_KEEP="$PB_BACKUP_KEEP"
      if [ -n "$WATCHDOG_CMD_PB" ]; then cd "$ROOT" && exec_detached bash -c "$WATCHDOG_CMD_PB"; fi
      # A brand new install: PocketBase fires the boot hooks before it makes
      # its own tables, so on the very first serve every ensure_* hook found
      # nothing (no superuser for Next, none of Ember's collections) until a
      # restart. Make the tables first, with no hooks loaded, then serve.
      # Only while there is no database yet: an existing one is migrated by
      # serve itself, as before.
      if [ ! -f "$PB_DIR/pb_data/data.db" ]; then
        local no_hooks
        no_hooks="$(mktemp -d)"
        (cd "$PB_DIR" && "$PB" migrate up --dir "$PB_DIR/pb_data" --migrationsDir "$PB_DIR/pb_migrations" --hooksDir "$no_hooks" >/dev/null) \
          || echo "✗ pocketbase migrate up failed on the new pb_data; serve will try again"
        rmdir "$no_hooks" 2>/dev/null || true
      fi
      # --automigrate=0: the boot hooks create and change collections, and
      # with automigrate on PocketBase wrote a migration file for each change.
      # Two in the same second got the same name and crashed the boot.
      cd "$PB_DIR" && exec_detached "$PB" serve --http "127.0.0.1:${POCKETBASE_PORT}" --automigrate=0
      ;;
    next)
      if [ -n "$WATCHDOG_CMD_NEXT" ]; then cd "$ROOT" && exec_detached bash -c "$WATCHDOG_CMD_NEXT"; fi
      # Run the next binary directly. Going through `npm start` or even `npx`
      # means npm wraps next, and npm prints a noisy "code 130 / Lifecycle
      # script failed" error on SIGINT. The binary itself handles signals
      # cleanly, and the watchdog's SIGTERM reaches next itself, not a wrapper.
      cd "$ROOT/apps/web" && exec_detached "$ROOT/node_modules/.bin/next" start -p "$PORT"
      ;;
  esac
}

# backoff_for N: seconds to wait before restart number N (1-based), the last
# listed value repeating once the list runs out.
backoff_for() {
  local n="$1" i=1 d last=0
  for d in $WATCHDOG_BACKOFF; do
    last="$d"
    if [ "$i" -ge "$n" ]; then echo "$d"; return; fi
    i=$((i + 1))
  done
  echo "$last"
}

describe_exit() {
  local rc="$1"
  if [ "$rc" -gt 128 ]; then
    echo "killed by signal $((rc - 128)) (SIG$(kill -l $((rc - 128)) 2>/dev/null || echo '?'))"
  else
    echo "exit code $rc"
  fi
}

cgroup_oom_kill_count() {
  local events="/sys/fs/cgroup/memory.events" value
  [ -r "$events" ] || return 0
  value="$(awk '$1 == "oom_kill" { print $2; found=1 } END { if (!found) print 0 }' "$events" 2>/dev/null)"
  case "$value" in ''|*[!0-9]*) echo 0 ;; *) echo "$value" ;; esac
}

# supervise NAME LABEL LOGFILE, run as a background subshell (one per
# service). State lives in plain globals: each subshell is its own process,
# and the TERM trap must see the same variables whatever function it lands in.
supervise() {
  SUP_NAME="$1"; SUP_LABEL="$2"; SUP_LOG="$3"
  SUP_CHILD=""; SUP_SLEEPER=""; SUP_STOPPING=0; SUP_CRASHES=""; SUP_INCIDENT_ID=""
  # After giving up: count of quiet retries, and whether the "still retrying"
  # log line has been written yet.
  SUP_GAVE_UP=0; SUP_ATTEMPTS=0; SUP_RETRY_LOGGED=0
  # Every exit status is inspected by hand; errexit would end the loop on the
  # first non-zero `wait`.
  set +e
  trap 'sup_on_term' TERM
  # Only the watchdog decides when services stop; its own trap sends the
  # SIGTERM. This loop and its tee stay in the watchdog's process group, so
  # they ignore terminal signals; the services themselves are detached (see
  # exec_detached), since Node would undo an inherited ignore.
  trap '' HUP INT

  while :; do
    [ "$SUP_STOPPING" = 1 ] && exit 0
    rotate_log "$SUP_LOG"
    # Output to the log file and to the terminal. $! is the service itself:
    # the process substitution is created inside the forked child.
    local oom_before
    oom_before="$(cgroup_oom_kill_count)"
    run_service "$SUP_NAME" > >(tee -a "$SUP_LOG") 2>&1 &
    SUP_CHILD=$!
    # For the next start, in case this watchdog is killed outright and the
    # service outlives it (see clear_leftover).
    echo "$SUP_CHILD" >"$LOG_DIR/$SUP_NAME.pid" 2>/dev/null
    # A stop that landed between the fork and the line above found no child
    # to signal; deliver it now, or the wait below would sit until the
    # service exits by itself.
    [ "$SUP_STOPPING" = 1 ] && kill -TERM "$SUP_CHILD" 2>/dev/null
    say "▶ $SUP_LABEL started (pid $SUP_CHILD)"

    if [ "$SUP_GAVE_UP" = 1 ] || [ -n "$SUP_INCIDENT_ID" ]; then
      sup_watch_recovery
    fi

    wait "$SUP_CHILD"
    local rc=$?
    if [ "$SUP_STOPPING" = 1 ]; then
      sup_stop_child
      exit 0
    fi
    # It exited on its own: whatever it had started goes with it.
    stop_leftovers "$SUP_CHILD"
    SUP_CHILD=""

    # A shutdown signal can reach the service a moment before it reaches the
    # watchdog (system shutdown TERMs everything at once). Let any pending
    # trap run before calling this a crash.
    sup_sleep 1
    [ "$SUP_STOPPING" = 1 ] && exit 0
    # The watchdog was killed outright (kill -9): nobody would stop a restarted
    # service later, so leave it down instead of orphaning a restart loop.
    kill -0 "$WATCHDOG_PID" 2>/dev/null || exit 0

    local reason
    reason="$(describe_exit "$rc")"
    local oom_after
    oom_after="$(cgroup_oom_kill_count)"
    if [ "$oom_after" -gt "$oom_before" ] 2>/dev/null; then reason="OOM kill confirmed by cgroup memory.events (oom_kill increased)"; fi
    # Given up already: no posts and no crash counting, just try again later.
    if [ "$SUP_GAVE_UP" = 1 ]; then
      incident_id="$(record_crash "$SUP_NAME" process_exit "$reason" "$SUP_LOG" "$((SUP_ATTEMPTS + 1))" "$SUP_INCIDENT_ID")"
      [ -n "$incident_id" ] && SUP_INCIDENT_ID="$incident_id"
      if [ "$SUP_RETRY_LOGGED" = 0 ]; then
        say "↻ $SUP_LABEL is still down ($reason); still retrying every $(( (WATCHDOG_RETRY + 59) / 60 )) min without posting"
        SUP_RETRY_LOGGED=1
      fi
      sup_sleep "$WATCHDOG_RETRY"
      [ "$SUP_STOPPING" = 1 ] && exit 0
      kill -0 "$WATCHDOG_PID" 2>/dev/null || exit 0
      SUP_ATTEMPTS=$((SUP_ATTEMPTS + 1))
      continue
    fi

    local now t kept="" count=0
    now="$(date +%s)"
    for t in $SUP_CRASHES; do
      if [ $((now - t)) -lt "$WATCHDOG_WINDOW" ]; then kept="$kept $t"; count=$((count + 1)); fi
    done
    SUP_CRASHES="$kept $now"
    count=$((count + 1))
    local incident_id
    incident_id="$(record_crash "$SUP_NAME" process_exit "$reason" "$SUP_LOG" "$count")"
    [ -n "$incident_id" ] && SUP_INCIDENT_ID="$incident_id"

    local window_min
    window_min=$(( (WATCHDOG_WINDOW + 59) / 60 ))

    if [ "$count" -ge "$WATCHDOG_MAX_CRASHES" ]; then
      say "✗ $SUP_LABEL crashed ($reason), $count crashes within ${window_min} min: giving up on it"
      record_crash "$SUP_NAME" give_up "$reason after $count attempts" "$SUP_LOG" "$count" "$incident_id" >/dev/null
      # Keep retrying instead of leaving it down for good: a crash caused by
      # something outside Ember (a full disk, PocketBase briefly gone) should
      # not need someone to log in once it clears.
      SUP_GAVE_UP=1; SUP_ATTEMPTS=1; SUP_RETRY_LOGGED=0
      sup_sleep "$WATCHDOG_RETRY"
      [ "$SUP_STOPPING" = 1 ] && exit 0
      kill -0 "$WATCHDOG_PID" 2>/dev/null || exit 0
      continue
    fi

    local delay
    delay="$(backoff_for "$count")"
    say "✗ $SUP_LABEL crashed ($reason), crash $count of $WATCHDOG_MAX_CRASHES within ${window_min} min; restarting in ${delay}s"
    if [ -n "$incident_id" ]; then
      local report_event=repeat
      [ "$count" = 1 ] && report_event=opening
      ( exec_detached node "$ROOT/scripts/crash-report.mjs" --event "$report_event" --incident-id "$incident_id" --title "Ember: $SUP_LABEL crash" --text "$reason; restart attempt $count after ${delay}s." ) </dev/null >>"$WATCHDOG_LOG" 2>&1 &
    fi

    sup_sleep "$delay"
    [ "$SUP_STOPPING" = 1 ] && exit 0
    kill -0 "$WATCHDOG_PID" 2>/dev/null || exit 0
  done
}

# After a give-up: polls the freshly restarted service until it has stayed up
# WATCHDOG_RECOVERED_AFTER seconds (then posts once and resumes normal
# supervision) or exits (then the caller's wait collects it at once). Polling,
# because bash 3.2 has no `wait -n` to wait on the service and a timer together.
sup_watch_recovery() {
  local started recovered_attempts="$SUP_ATTEMPTS" t
  if [ "$recovered_attempts" -eq 0 ]; then
    for t in $SUP_CRASHES; do recovered_attempts=$((recovered_attempts + 1)); done
  fi
  started="$(date +%s)"
  while kill -0 "$SUP_CHILD" 2>/dev/null; do
    if [ $(( $(date +%s) - started )) -ge "$WATCHDOG_RECOVERED_AFTER" ]; then
      local word=attempts
      [ "$recovered_attempts" = 1 ] && word=attempt
      say "✓ $SUP_LABEL is back up after $recovered_attempts $word"
      record_crash "$SUP_NAME" recovery "recovered after $recovered_attempts $word" "$SUP_LOG" "$recovered_attempts" "$SUP_INCIDENT_ID" >/dev/null
      SUP_INCIDENT_ID=""
      SUP_GAVE_UP=0; SUP_ATTEMPTS=0; SUP_RETRY_LOGGED=0; SUP_CRASHES=""
      return 0
    fi
    sup_sleep 1
    [ "$SUP_STOPPING" = 1 ] && return 0
  done
}

# Sleeps in the background and waits, so a stop during a backoff of up to two
# minutes is handled at once rather than when the sleep ends.
sup_sleep() {
  [ "$1" -gt 0 ] 2>/dev/null || return 0
  sleep "$1" &
  SUP_SLEEPER=$!
  [ "$SUP_STOPPING" = 1 ] && kill "$SUP_SLEEPER" 2>/dev/null
  wait "$SUP_SLEEPER"
  SUP_SLEEPER=""
}

# shellcheck disable=SC2329  # called from a trap
sup_on_term() {
  SUP_STOPPING=1
  if [ -n "$SUP_SLEEPER" ]; then kill "$SUP_SLEEPER" 2>/dev/null; fi
  if [ -n "$SUP_CHILD" ]; then kill -TERM "$SUP_CHILD" 2>/dev/null; fi
}

# Waits for the (already SIGTERMed) service to exit, SIGKILLing it after
# STOP_GRACE.
sup_stop_child() {
  [ -n "$SUP_CHILD" ] || return 0
  # A second SIGTERM must not cut this short, or the service would be left
  # running while the loop exits.
  trap '' TERM
  if ! await_exit "$SUP_CHILD" "$STOP_GRACE"; then
    say "✗ $SUP_LABEL ignored SIGTERM for ${STOP_GRACE}s; killing it"
    kill -KILL "$SUP_CHILD" 2>/dev/null
    await_exit "$SUP_CHILD" 3
  fi
  # Collect the exit status if bash still lists it as a child. It may not:
  # a `wait` interrupted by a trap can drop the job, which is exactly why
  # this polls instead of waiting again.
  wait "$SUP_CHILD" 2>/dev/null
  stop_leftovers "$SUP_CHILD"
  say "■ $SUP_LABEL stopped"
}

# stop_leftovers PID: once a service has exited, stops what it started and
# left running in its process group (exec_detached made it the group's
# leader): Next's Python helpers, their ffmpeg. Next does not stop them
# itself, and a download or align.py would otherwise run on for minutes after
# a stop or a crash, beside the next start's own. SIGTERM, then SIGKILL after
# 2 s. With no group of its own (no setsid or perl) there is none to stop.
stop_leftovers() {
  local group="$1"
  kill -TERM -- "-$group" 2>/dev/null || return 0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 -- "-$group" 2>/dev/null || return 0
    sleep 0.2
  done
  kill -KILL -- "-$group" 2>/dev/null
  return 0
}

SUPERVISORS=""
BUILD_PID=""
STOPPING=0

signal_supervisors() {
  local pid
  for pid in $SUPERVISORS; do kill -TERM "$pid" 2>/dev/null || true; done
}

stop_supervisors() {
  local pid
  signal_supervisors
  for pid in $SUPERVISORS; do
    # Each supervisor gives its service STOP_GRACE seconds, then kills it and
    # allows a little more, so this waits for all of that and then some.
    await_exit "$pid" $((STOP_GRACE + 6)) || say "✗ a supervisor did not stop in time"
    wait "$pid" 2>/dev/null || true
  done
  SUPERVISORS=""
}

release_lock() {
  rm -f "$PID_FILE" "$LOCK_FILE" "$LOG_DIR/next.pid" "$LOG_DIR/pocketbase.pid"
}

# Every planned stop ends here: Ctrl+C, SIGTERM (update.sh, systemd, kill) and
# SIGHUP (the SSH / PuTTY window closed). None of them is a crash.
# shellcheck disable=SC2329  # called from a trap
on_signal() {
  local sig="$1"
  [ "$STOPPING" = 1 ] && return 0
  STOPPING=1
  trap '' INT TERM HUP
  if [ "$sig" = HUP ]; then
    say "✗ the terminal session closed (SIGHUP); stopping Ember"
    post "Ember stopped: terminal closed" \
      "Ember stopped: the terminal session closed (SIGHUP). Start it inside tmux so it keeps running after you disconnect."
  else
    say ""
    say "▶ stopping… ($sig)"
  fi
  # Supervisors first: they must know this is a planned stop before anything
  # else changes, so a service that dies on the same Ctrl+C is not counted as
  # a crash. Then the build, then wait for the supervisors to finish.
  signal_supervisors
  if [ -n "$BUILD_PID" ]; then
    kill_tree "$BUILD_PID"
    wait "$BUILD_PID" 2>/dev/null || true
  fi
  stop_supervisors
  release_lock
  say "■ watchdog stopped"
  exit 0
}

# The build is npx -> node -> worker processes; TERM to the top one alone
# would leave the rest compiling.
# shellcheck disable=SC2329  # called from a trap
kill_tree() {
  local pid="$1" kid
  for kid in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$kid"; done
  kill -TERM "$pid" 2>/dev/null || true
}

# ── unclean shutdown check, then claim the lock ──────────────────────────

UNCLEAN_SINCE=""
if [ -f "$LOCK_FILE" ]; then
  old_pid="$(sed -n 's/^pid=//p' "$LOCK_FILE" | head -1)"
  # After a reboot the pid can be this very run's (pids start over at boot):
  # that is the previous run's lock, not a second copy.
  if [ "$old_pid" != "$$" ] && is_watchdog_pid "$old_pid"; then
    echo "✗ Ember is already running here (watchdog pid $old_pid)."
    echo "  Stop it first: Ctrl+C in its terminal, or: kill $old_pid"
    exit 1
  fi
  UNCLEAN_SINCE="$(sed -n 's/^started=//p' "$LOCK_FILE" | head -1)"
  UNCLEAN_SINCE="${UNCLEAN_SINCE:-an unknown time}"
fi

# ── the ports must be free (bughunt O5) ──────────────────────────────────
# A service started on a busy port only crash-loops (EADDRINUSE) while the
# old process keeps serving. The services run detached, so a watchdog that
# was killed outright leaves them running; this is the only copy left (the
# lock check above) so those are stopped here. Anything else is refused.

port_pids() { lsof -ti tcp:"$1" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ' || true; }

# Did the previous run start PID as service NAME? logs/NAME.pid holds the pid
# it started; the service runs in a process group of its own (exec_detached),
# so anything it forked shares that group id.
is_leftover() {
  local pid="$1" name="$2" recorded pgid
  recorded="$(tr -dc '0-9' 2>/dev/null <"$LOG_DIR/$name.pid" || true)"
  [ -n "$recorded" ] || return 1
  [ "$pid" = "$recorded" ] && return 0
  pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
  [ "$pgid" = "$recorded" ]
}

# clear_leftover PORT NAME LABEL: stops what listens on PORT if all of it is
# the previous run's NAME. Leaves anything else for the check below.
clear_leftover() {
  local port="$1" name="$2" label="$3" pids pid
  pids="$(port_pids "$port")"
  [ -n "${pids// /}" ] || return 0
  for pid in $pids; do is_leftover "$pid" "$name" || return 0; done
  say "▶ stopping the $label left running by a previous run (pid ${pids% })"
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
  for _ in $(seq 1 50); do
    [ -z "$(port_pids "$port" | tr -d ' ')" ] && return 0
    sleep 0.2
  done
  say "  still up after 10s: forcing"
  # shellcheck disable=SC2086
  kill -9 $pids 2>/dev/null || true
  sleep 0.5
}

# refuse_busy PORT LABEL: exits with a plain message if PORT is taken.
refuse_busy() {
  local port="$1" label="$2" pids pid what
  pids="$(port_pids "$port")"
  [ -n "${pids// /}" ] || return 0
  pid="${pids%% *}"
  what="$(ps -p "$pid" -o command= 2>/dev/null | cut -c1-70 || true)"
  echo "✗ port $port is already in use (pid $pid: ${what:-unknown}), so $label can't start there."
  echo "  If it is an old Ember that outlived its watchdog: kill $pid, then start again."
  echo "  Otherwise stop that program, or give Ember another port in apps/web/.env.local (PORTS.md)."
  exit 1
}

clear_leftover "$PORT" next "web app"
clear_leftover "$POCKETBASE_PORT" pocketbase "PocketBase"
refuse_busy "$PORT" "the web app"
# A PocketBase someone started by hand is used as it is (see below), as long
# as it answers; anything else on its port is refused like the web port.
PB_ALREADY_UP=0
if [ -z "$WATCHDOG_CMD_PB" ] && curl -fsS -m 1 "http://127.0.0.1:${POCKETBASE_PORT}/api/health" > /dev/null 2>&1; then
  PB_ALREADY_UP=1
else
  refuse_busy "$POCKETBASE_PORT" "PocketBase"
fi

printf 'pid=%s\nstarted=%s\n' "$$" "$(date '+%Y-%m-%d %H:%M:%S %Z')" >"$LOCK_FILE"
echo "$$" >"$PID_FILE"
say "▶ watchdog started (pid $$)"

# Traps go in right after the lock is ours: earlier, a stop would remove a
# lock that belongs to another running copy.
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap 'on_signal HUP' HUP

if [ -n "$UNCLEAN_SINCE" ]; then
  say "⚠ the previous run (started $UNCLEAN_SINCE) did not shut down cleanly"
  post "Ember: unclean shutdown" \
    "Ember started after an unclean shutdown (machine reboot, power loss, or the process was killed). The previous run started at $UNCLEAN_SINCE."
fi

# ── start ────────────────────────────────────────────────────────────────

# Skip starting PB if it's already running and no watchdog owns it (e.g. the
# user started it manually). Avoids a port-conflict crash loop.
if [ "$PB_ALREADY_UP" = 1 ]; then
  say "▶ PocketBase already running on :${POCKETBASE_PORT}, skipping start (not supervised)."
else
  if [ -z "$PB_SU_EMAIL" ] || [ -z "$PB_SU_PASSWORD" ]; then
    say "⚠ POCKETBASE_ADMIN_EMAIL / POCKETBASE_ADMIN_PASSWORD are not set in apps/web/.env.local:"
    say "  PocketBase's superuser is left as it is, and sign-up needs it. See SETUP.md, step 4."
  fi
  say "▶ starting PocketBase on :${POCKETBASE_PORT}…"
  supervise pocketbase PocketBase "$LOG_DIR/pocketbase.log" &
  SUPERVISORS="$SUPERVISORS $!"
fi

if [ "$WATCHDOG_SKIP_BUILD" != 1 ]; then
  say "▶ building the web app (production, webpack)…"
  # --webpack opts out of Turbopack, which refuses to follow the .venv/bin/python
  # symlink that escapes the project root (used by lib/sources/youtube.ts to
  # spawn the Python player). Webpack happily ignores it.
  # Run in the background and wait, so Ctrl+C / SIGTERM during a long build is
  # handled straight away instead of after it finishes.
  ( cd "$ROOT/apps/web" && exec npx next build --webpack ) &
  BUILD_PID=$!
  if ! wait "$BUILD_PID"; then
    BUILD_PID=""
    # A failed build leaves nothing to serve, and a PocketBase supervisor left
    # behind would be an orphaned restart loop; stop it and exit plainly.
    say "✗ build failed; stopping PocketBase. Fix the error above and run ./start-static.sh again."
    STOPPING=1
    trap '' INT TERM HUP
    stop_supervisors
    release_lock
    exit 1
  fi
  BUILD_PID=""
fi

say "▶ starting Next on :${PORT} (production)…"
supervise next Next "$LOG_DIR/next.log" &
SUPERVISORS="$SUPERVISORS $!"

echo ""
echo "═══════════════════════════════════════════════════════"
echo "  📱  App is live at your Tailscale Funnel URL"
echo "      (https://ember.<your-tailnet>.ts.net)"
echo ""
echo "  🔧  PocketBase admin (local only):"
echo "      http://127.0.0.1:${POCKETBASE_PORT}/_/"
echo ""
echo "  🪵  Logs: $LOG_DIR"
echo "═══════════════════════════════════════════════════════"
echo ""
echo "  (Ctrl+C to stop. Closing the terminal stops it too: use tmux.)"
echo ""

# Supervisors keep retrying even after giving up, so this returns only if one
# died unexpectedly; kept so the lock is still released in that case. A signal interrupts this wait and on_signal takes over.
# shellcheck disable=SC2086
wait $SUPERVISORS || true
say "✗ every supervised service has stopped; the watchdog exits"
release_lock
exit 1
