#!/usr/bin/env bash
#
# Update a running Ember host to the latest main.
#
#   ./update.sh              pull, install, build, restart everything
#   ./update.sh --no-start   do everything except bring services back up
#   ./update.sh --check      show what would change, touch nothing
#   ./update.sh --here       restart Ember in this terminal even outside tmux
#
# WHERE EMBER RUNS AFTERWARDS. Run from inside tmux (or screen), Ember is
# restarted right there, in the foreground, as always. Run from a plain SSH
# shell, it is restarted in the background in a tmux session named "ember"
# (`tmux attach -t ember` to see it): started in this terminal, it would
# stop the moment the SSH window closes (bughunt O2). Without tmux installed
# it stays in this window, as before, and says how to get tmux. On a host
# where systemd runs Ember (deploy/ember.service is active, or failed: systemd gave up on it), it is restarted
# through systemd instead, from anywhere (bughunt O6); a failed unit that
# still cannot start falls back to tmux.
#
# WHY THIS EXISTS, and not just `git pull && ./start-static.sh`:
# start-static.sh deliberately SKIPS starting PocketBase when it's already
# healthy, so re-running it rebuilds the web app but leaves the old PB process
# alive. Ember adds collections and fields through pb_hooks that only run on PB
# BOOT, so without a real PB restart, new features (uploads, the privacy
# switches) silently do nothing, with no error to explain why. This script
# always restarts PocketBase.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

MODE="start"
HERE=0
for arg in "$@"; do
  case "$arg" in
    --no-start) MODE="no-start" ;;
    --check)    MODE="check" ;;
    --force)    MODE="force" ;;
    --here)     HERE=1 ;;
    "")         ;;
    *) echo "usage: $0 [--no-start|--check|--force] [--here]"; exit 1 ;;
  esac
done

ENV_FILE="$ROOT/apps/web/.env.local"
# The same reader as start-static.sh: Next's own env loader through
# scripts/read-env.mjs, so `PORT=3000 # web` is port 3000 here too, as it is
# for the web app (bughunt O3). The grep is the fallback before npm ci.
read_env() {
  local v
  if v="$(node "$ROOT/scripts/read-env.mjs" "$ROOT/apps/web" "$1" 2>/dev/null)"; then
    printf '%s' "$v"
    return 0
  fi
  [ -f "$ENV_FILE" ] || return 0
  { grep -E "^${1}=" "$ENV_FILE" || true; } | tail -1 | cut -d= -f2- | tr -d '\r"'"'"
}
# Same precedence as start-static.sh: an exported port wins over .env.local.
PORT="${PORT:-}";            [ -n "$PORT" ] || PORT="$(read_env PORT)";                PORT="${PORT:-3000}"
PB_PORT="${POCKETBASE_PORT:-}"; [ -n "$PB_PORT" ] || PB_PORT="$(read_env POCKETBASE_PORT)"; PB_PORT="${PB_PORT:-8090}"

# start-static.sh's watchdog restarts any service that exits without the
# watchdog asking. Stop the watchdog FIRST (it then stops both services itself
# and does not report them as crashes); only then clear the ports, so nothing
# stopped below gets restarted or posted to Discord as a crash.
stop_watchdog() {
  local pidfile="$ROOT/logs/watchdog.pid" pid
  [ -f "$pidfile" ] || return 0
  pid="$(tr -dc '0-9' <"$pidfile")"
  # Pids get reused (a reboot leaves a stale file): only signal a process that
  # really is start-static.sh.
  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null \
     || ! ps -p "$pid" -o command= 2>/dev/null | grep -q 'start-static'; then
    rm -f "$pidfile"
    return 0
  fi
  echo "▶ stopping the watchdog (pid $pid)…"
  kill -TERM "$pid" 2>/dev/null || true
  # 20 s: the watchdog gives each service 8 s after SIGTERM, and forcing it
  # sooner would leave its lock behind, which the next start reports to
  # Discord as an unclean shutdown.
  for _ in $(seq 1 100); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.2
  done
  # Its supervisors check that the watchdog is alive before any restart, so a
  # SIGKILL here still leaves no restart loop behind; stop_on_port below then
  # clears whatever it had not stopped yet.
  echo "  watchdog still up after 20s: forcing"
  kill -KILL "$pid" 2>/dev/null || true
}

# Stop the old processes. Matched on the configured ports rather than by
# name, so this can't reach past this host's own Ember.
stop_on_port() {
  local port="$1" label="$2" pids
  pids="$(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    echo "▶ stopping $label (port $port)…"
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      sleep 1
      lsof -ti tcp:"$port" -sTCP:LISTEN >/dev/null 2>&1 || return 0
    done
    echo "  still up after 10s: forcing"
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
}

# Every stop below relies on lsof to find what listens on the ports. Without
# it nothing would be stopped and nothing would say so.
require_lsof() {
  if ! command -v lsof >/dev/null 2>&1; then
    echo "✗ lsof is required: sudo apt install lsof"
    exit 1
  fi
}

STOPPED=0
UPDATING_PID=""
stop_updating_server() {
  if [ -n "$UPDATING_PID" ]; then
    kill "$UPDATING_PID" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "$UPDATING_PID" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$UPDATING_PID" 2>/dev/null; then kill -KILL "$UPDATING_PID" 2>/dev/null || true; fi
    wait "$UPDATING_PID" 2>/dev/null || true
    UPDATING_PID=""
  fi
}
start_updating_server() {
  if [ -n "$UPDATING_PID" ]; then
    local existing_headers
    existing_headers="$(curl -sS -m 1 -D - "http://127.0.0.1:$PORT/api/version" -o /dev/null 2>/dev/null || true)"
    if [[ "$existing_headers" =~ [Xx]-[Ee]mber-[Uu]pdating:[[:space:]]*1 ]]; then return 0; fi
    stop_updating_server
  fi
  node "$ROOT/scripts/updating-server.mjs" "$PORT" &
  UPDATING_PID=$!
  for _ in $(seq 1 50); do
    kill -0 "$UPDATING_PID" 2>/dev/null || return 1
    local headers
    headers="$(curl -sS -m 1 -D - "http://127.0.0.1:$PORT/api/version" -o /dev/null 2>/dev/null || true)"
    if [[ "$headers" =~ [Xx]-[Ee]mber-[Uu]pdating:[[:space:]]*1 ]]; then return 0; fi
    sleep 0.1
  done
  return 1
}
stop_everything() {
  STOPPED=1
  require_lsof
  stop_watchdog
  if [ -z "$UPDATING_PID" ]; then stop_on_port "$PORT" "the web app"; fi
  stop_on_port "$PB_PORT" "PocketBase"
  if [ "$MODE" != "no-start" ]; then
    start_updating_server || { echo "  ⚠ updating screen did not start"; stop_updating_server; }
  fi
}

# Ember brings its own ffmpeg: the imageio-ffmpeg package ships a static
# binary. Install it if missing, then link it to .venv/bin/ffmpeg so anything
# that looks ffmpeg up by PATH finds it too (player.py and align.py ask
# ffmpeg_path.py directly). Relinked every run: an upgrade of the package
# renames the binary. A host never installs ffmpeg by hand.
link_ffmpeg() {
  local venv="$ROOT/.venv/bin"
  [ -x "$venv/pip" ] || return 0
  echo "▶ ffmpeg (bundled with imageio-ffmpeg)…"
  "$venv/pip" install -q imageio-ffmpeg || { echo "  ⚠ could not install imageio-ffmpeg"; return 0; }
  local exe
  exe="$("$venv/python" -c 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())' 2>/dev/null || true)"
  if [ -z "$exe" ] || [ ! -x "$exe" ]; then
    echo "  ⚠ imageio-ffmpeg has no ffmpeg binary for this machine; lining tabs up and some downloads will fail"
    return 0
  fi
  ln -sfn "$exe" "$venv/ffmpeg"
  echo "  $venv/ffmpeg -> $exe"
}

# Test-only: print the ports it would stop (tests/start-static-env.test.mjs).
if [ "${UPDATE_PORTS_ONLY:-0}" = "1" ]; then
  echo "web=$PORT pocketbase=$PB_PORT"
  exit 0
fi

# Test-only: run just the stop sequence (tests/watchdog.test.sh), no git.
if [ "${UPDATE_STOP_ONLY:-0}" = "1" ]; then
  stop_everything
  exit 0
fi

# Test-only: run just the ffmpeg step (tests/ffmpeg-resolve.test.mjs), no git.
if [ "${UPDATE_FFMPEG_ONLY:-0}" = "1" ]; then
  link_ffmpeg
  exit 0
fi

[ "$MODE" = "check" ] || require_lsof

# Where Ember is restarted at the end (see the top of this file). Decided
# before anything changes, so a host without tmux hears it now, not after
# Ember has been stopped.
TMUX_SESSION="ember"
SYSTEMD_UNIT="ember.service"
# A unit systemd gave up on (failed) is still the one the host boots with:
# it is started again through systemd (launch_ember clears the failed state
# first), not in tmux beside it. If it fails for a reason of its own (its
# PATH names a node an nvm upgrade removed), launch_ember falls back to tmux.
UNIT_FAILED=0
if [ "$HERE" != 1 ] && command -v systemctl >/dev/null 2>&1 \
   && systemctl --user is-active --quiet "$SYSTEMD_UNIT" 2>/dev/null; then
  RELAUNCH="systemd"
elif [ "$HERE" != 1 ] && command -v systemctl >/dev/null 2>&1 \
   && systemctl --user is-failed --quiet "$SYSTEMD_UNIT" 2>/dev/null; then
  RELAUNCH="systemd"
  UNIT_FAILED=1
elif [ -n "${TMUX:-}" ] || [ -n "${STY:-}" ] || [ "$HERE" = 1 ]; then
  RELAUNCH="here"
elif command -v systemctl >/dev/null 2>&1 \
   && systemctl --user is-enabled --quiet "$SYSTEMD_UNIT" 2>/dev/null; then
  # Enabled but stopped (inactive): the unit still boots Ember here, and an
  # update that died half way (killed, the machine went down) left it
  # stopped. Started through systemd, like a failed unit, with the same
  # fallback to tmux if it will not start.
  RELAUNCH="systemd"
  UNIT_FAILED=1
else
  RELAUNCH="tmux"
fi
# Without tmux, Ember comes back in this window as it always did, and the
# owner hears how to keep it running past a closed window. Said now, before
# anything changes, and again at the end.
say_no_tmux() {
  echo "⚠ tmux is not installed, so Ember restarts in this window and stops when"
  echo "  you close it. To keep it running after you disconnect:"
  echo
  echo "      sudo apt install tmux"
  echo
  echo "  then the next ./update.sh starts it in the background, in tmux."
}
NO_TMUX_NOTE=0
if [ "$RELAUNCH" = tmux ] && ! command -v tmux >/dev/null 2>&1; then
  RELAUNCH="here"
  if [ "$MODE" = start ] || [ "$MODE" = force ]; then
    NO_TMUX_NOTE=1
    say_no_tmux
  fi
fi

# One update at a time: this and auto-update.sh (the host's timer, see
# SETUP.md, "Automatic updates") share logs/.update.lock. A mkdir lock that
# records its owner's pid; stale when that process is gone, or after 60 min.
# Released before every exit and before exec-ing into the foreground.
UPDATE_LOCK="$ROOT/logs/.update.lock"
HAVE_LOCK=0
acquire_lock() {
  mkdir -p "$ROOT/logs"
  if ! mkdir "$UPDATE_LOCK" 2>/dev/null; then
    local owner
    owner="$(tr -dc '0-9' 2>/dev/null <"$UPDATE_LOCK/pid" || true)"
    if [ -n "$(find "$UPDATE_LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ] \
       || [ -z "$owner" ] || ! kill -0 "$owner" 2>/dev/null; then
      rm -rf "$UPDATE_LOCK"
      mkdir "$UPDATE_LOCK" 2>/dev/null || return 1
    else
      return 1
    fi
  fi
  echo "$$" >"$UPDATE_LOCK/pid"
  HAVE_LOCK=1
}
release_lock() {
  if [ "$HAVE_LOCK" = 1 ]; then rm -rf "$UPDATE_LOCK"; HAVE_LOCK=0; fi
}

# launch_ember: the last step. Here; through systemd; or in the tmux session
# in the background (the tmux server, not this terminal, is then its parent,
# so an SSH hangup never reaches it). Only the ports are passed to tmux:
# everything else comes from apps/web/.env.local, and a running tmux server
# would not see this shell's environment anyway.
# It serves the build this script just made (--no-build); only when there
# is none at all (a rollback on a host that never had one) does start-static
# build. LAUNCH_RC is the exit status once Ember is up: 1 after a rollback.
launch_ember() {
  stop_updating_server
  local flag="--no-build"
  [ -f "$ROOT/apps/web/.next/BUILD_ID" ] || flag=""
  if [ "$RELAUNCH" = here ]; then
    if [ "$NO_TMUX_NOTE" = 1 ]; then say_no_tmux; fi
    release_lock
    exec "$ROOT/start-static.sh" $flag
  fi
  local cmd pid where look
  if [ "$RELAUNCH" = systemd ]; then
    # The stop above ended the watchdog cleanly (exit 0), so systemd did not
    # restart it by itself; start the unit again. StartLimitBurst counts
    # every start, this one too: a few updates (or an update and its
    # rollback) within the unit's interval would have it refused, with Ember
    # already stopped. This start is the owner's own, so clear the count.
    systemctl --user reset-failed "$SYSTEMD_UNIT" 2>/dev/null || true
    # A unit that had failed may well fail again: that is answered below.
    systemctl --user start "$SYSTEMD_UNIT" || [ "$UNIT_FAILED" = 1 ]
    where="through systemd"
    look="systemctl --user status ember      (its output: journalctl --user -u ember -f)"
  else
    # When the watchdog stops (Ctrl+C), a shell stays in the window, like a
    # tmux window where it was started by hand.
    cmd="PORT=$(printf %q "$PORT") POCKETBASE_PORT=$(printf %q "$PB_PORT") $(printf %q "$ROOT/start-static.sh") $flag; exec \"\${SHELL:-/bin/sh}\""
    if tmux has-session -t "=$TMUX_SESSION" 2>/dev/null; then
      tmux new-window -t "$TMUX_SESSION:" -c "$ROOT" "$cmd"
    else
      tmux new-session -d -s "$TMUX_SESSION" -c "$ROOT" "$cmd"
    fi
    where="in the background, in tmux session \"$TMUX_SESSION\""
    look="tmux attach -t $TMUX_SESSION      (leave it running again: Ctrl+B, then D)"
  fi
  for _ in $(seq 1 75); do
    pid="$(tr -dc '0-9' 2>/dev/null <"$ROOT/logs/watchdog.pid" || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null \
       && ps -p "$pid" -o command= 2>/dev/null | grep -q 'start-static'; then
      echo "✓ Ember is running $where (watchdog pid $pid)."
      echo "  It keeps running when you close this window. To check on it:"
      echo
      echo "      $look"
      echo
      if [ "${LAUNCH_RC:-0}" != 0 ]; then
        echo "  The update did NOT go through: this is the previous version. Fix the"
        echo "  error above (or send it to whoever maintains Ember), then ./update.sh again."
      fi
      release_lock
      exit "${LAUNCH_RC:-0}"
    fi
    sleep 0.2
  done
  if [ "$RELAUNCH" = systemd ] && [ "$UNIT_FAILED" = 1 ]; then
    # The unit had failed before and still cannot start Ember: it is broken
    # on its own. Ember comes up outside it, as before, and the unit is
    # stopped so its retries do not fight that copy.
    echo "⚠ systemd could not start Ember (see why: $look)."
    echo "  Starting it outside systemd instead."
    systemctl --user stop "$SYSTEMD_UNIT" 2>/dev/null || true
    UNIT_FAILED=0
    if [ -z "${TMUX:-}" ] && [ -z "${STY:-}" ] && command -v tmux >/dev/null 2>&1; then
      RELAUNCH="tmux"
    else
      RELAUNCH="here"
    fi
    launch_ember
  fi
  echo "✗ Ember did not start. See why: $look"
  release_lock
  exit 1
}

if [ "$MODE" != "check" ]; then
  if ! acquire_lock; then
    echo "✗ Another update is already running (logs/.update.lock), not starting a second one."
    echo "  Wait for it to finish, then run ./update.sh again."
    exit 1
  fi
  trap release_lock EXIT
fi

echo "▶ fetching…"
git fetch --quiet origin main
LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse origin/main)"

if [ "$LOCAL" = "$REMOTE" ]; then
  echo "✓ already up to date ($(git rev-parse --short HEAD))"
  [ "$MODE" = "check" ] && exit 0
else
  echo "  $(git rev-list --count HEAD..origin/main) new commit(s):"
  # git's own -20, not `| head -20`: head exits after 20 lines, git log then
  # dies of SIGPIPE writing the rest, and pipefail + set -e ended update.sh
  # right here (exit 141, nothing updated) whenever the host was more than
  # 20 commits behind.
  git log --oneline --no-decorate -20 HEAD..origin/main | sed 's/^/    /'
fi

if [ "$MODE" = "check" ]; then
  echo
  echo "(--check: nothing changed)"
  exit 0
fi

# Refuse to clobber local edits, on a host these are usually a hand-patched
# config someone will want back.
if ! git diff --quiet || ! git diff --cached --quiet; then
  if [ "$MODE" = "force" ]; then
    echo "▶ stashing local edits (--force)…"
    git stash push --quiet --include-untracked -m "update.sh $(date -u +%FT%TZ)"
    echo "  restore them later with: git stash pop"
  else
    echo "✗ NOT UPDATED, you have uncommitted changes, so the pull was skipped."
    git status --short | sed 's/^/    /'
    echo
    echo "  This is usually package-lock.json, which npm rewrites whenever you"
    echo "  run 'npm install' on the host. If you have not hand-edited anything:"
    echo
    echo "      git checkout -- package-lock.json && ./update.sh"
    echo
    echo "  or let the script put your edits aside for you:"
    echo
    echo "      ./update.sh --force"
    echo
    exit 1
  fi
fi

# ── from the pull on, a failure puts the previous version back (O1) ─────
# A failed install or build used to leave Ember stopped on half-new code.
# The build can't go to a separate folder while the old one keeps serving
# (Next's distDir would rewrite tsconfig.json, and two copies of Ember plus
# a build may not fit in the host's memory), so the risky steps still run
# with Ember stopped, as before. But what they replace, node_modules and the
# old build, is moved aside instead of deleted, and any failure after this
# point (or Ctrl+C, or the SSH window closing) puts back the previous
# commit, dependencies and build, and starts that version again. The copies
# set aside are deleted only once the new build has succeeded.
PREV="$(git rev-parse HEAD)"
ASIDE=""
FAIL_STEP=""
ARMED=0

# set_aside PATH (relative to ROOT): moves it to PATH.update-prev. A path
# that does not exist yet is noted too, so a rollback removes what appears.
set_aside() {
  rm -rf "$1.update-prev"
  if [ -e "$1" ]; then mv "$1" "$1.update-prev"; fi
  ASIDE="$ASIDE $1"
}

# shellcheck disable=SC2329  # called from roll_back
restore_aside() {
  local p
  for p in $ASIDE; do
    # The build cache was lent to the new build; give it back.
    if [ "$p" = apps/web/.next ] && [ -d "$p/cache" ] && [ -d "$p.update-prev" ] && [ ! -e "$p.update-prev/cache" ]; then
      mv "$p/cache" "$p.update-prev/cache"
    fi
    rm -rf "$p"
    if [ -e "$p.update-prev" ]; then mv "$p.update-prev" "$p"; fi
  done
  ASIDE=""
}

discard_aside() {
  local p
  for p in $ASIDE; do rm -rf "$p.update-prev"; done
  ASIDE=""
}

fail() { FAIL_STEP="$1"; exit 1; }

report_failed_update() {
  local outcome="$1" incident="" result_file writer_pid tries=0
  result_file="$(mktemp "${TMPDIR:-/tmp}/ember-crash.XXXXXX" 2>/dev/null)" || return 0
  EMBER_LOG_DIR="$ROOT/logs" node "$ROOT/scripts/crash-record.mjs" update failed_update "${FAIL_STEP:-update failed}" "$ROOT/logs/update.log" 1 "$outcome" >"$result_file" 2>/dev/null &
  writer_pid=$!
  while kill -0 "$writer_pid" 2>/dev/null && [ "$tries" -lt 20 ]; do sleep 0.1; tries=$((tries + 1)); done
  if kill -0 "$writer_pid" 2>/dev/null; then kill -KILL "$writer_pid" 2>/dev/null; fi
  wait "$writer_pid" 2>/dev/null || true
  incident="$(cat "$result_file" 2>/dev/null)"
  rm -f "$result_file"
  if [ -n "$incident" ]; then
    ( node "$ROOT/scripts/crash-report.mjs" --event opening --incident-id "$incident" --title "Ember update failed" --text "Step: ${FAIL_STEP:-unknown}; rollback: $outcome" ) </dev/null >>"$ROOT/logs/watchdog.log" 2>&1 &
  fi
}

# shellcheck disable=SC2329  # called from the EXIT trap
roll_back() {
  set +e
  trap '' INT TERM HUP
  echo
  echo "✗ UPDATE FAILED: ${FAIL_STEP:-an unexpected error (see above)}."
  if [ "$(git rev-parse HEAD)" != "$PREV" ]; then
    echo "▶ putting back the previous version ($(git rev-parse --short "$PREV"))…"
    git reset --hard --quiet "$PREV"
  fi
  restore_aside
  if [ "$STOPPED" = 0 ]; then
    echo "  Ember was not stopped: it still runs the previous version."
    report_failed_update "previous version remained running"
    release_lock
    exit 1
  fi
  if [ "$MODE" = "no-start" ]; then
    echo "  Ember was stopped for the install and stays stopped (--no-start)."
    report_failed_update "previous files restored; service left stopped by --no-start"
    release_lock
    exit 1
  fi
  echo "▶ restarting the previous version…"
  # Back to default signals: an ignored one would stay ignored in start-static.
  trap - INT TERM HUP
  LAUNCH_RC=1
  # launch_ember ends the script (exit or exec), so the record comes first.
  report_failed_update "previous files restored; restarting the previous version"
  launch_ember
}

# shellcheck disable=SC2329  # called from a trap
on_exit() {
  if [ "$ARMED" = 1 ] && [ "$1" != 0 ]; then roll_back; else stop_updating_server; fi
}
trap 'on_exit $?; release_lock' EXIT
trap 'fail "interrupted"' INT TERM HUP
ARMED=1

echo "▶ pulling…"
git pull --ff-only --quiet origin main || fail "git pull failed"

# Install against what is ACTUALLY on disk, not against what changed in this
# pull. Comparing the two commits' lockfiles looks right but silently does the
# wrong thing whenever an install was skipped or interrupted earlier: the next
# pull sees no further lockfile change and leaves node_modules missing a
# package, which surfaces much later as a type error in the build. A stamp of
# the lockfile written only after a SUCCESSFUL install is self-correcting.
LOCK_SHA="$(git hash-object package-lock.json)"
STAMP="$ROOT/.node_modules.stamp"
if [ ! -d "$ROOT/node_modules" ] || [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$LOCK_SHA" ]; then
  # npm ci deletes node_modules first. Stop Ember before that, so the
  # running web app is not left without its dependencies, crashing, and
  # being restarted and reported by the watchdog while the install runs.
  stop_everything
  # npm ci empties every workspace's node_modules as well as the root's.
  set_aside node_modules
  for ws in apps/*/; do set_aside "${ws}node_modules"; done
  set_aside .node_modules.stamp
  echo "▶ installing dependencies, npm ci…"
  npm ci || fail "installing dependencies (npm ci) failed"
  echo "$LOCK_SHA" > "$STAMP"
else
  echo "▶ dependencies already match the lockfile, skipping npm ci"
fi

# yt-dlp goes stale fast: YouTube breaks older versions every few months, and
# when it does, downloads start returning 403 while everything else looks fine.
# It has bitten this project more than once, so keep it current on every update.
if [ "${SKIP_YTDLP_UPGRADE:-0}" != "1" ] && [ -x "$ROOT/.venv/bin/pip" ]; then
  echo "▶ updating yt-dlp + ytmusicapi…"
  BEFORE="$("$ROOT/.venv/bin/python" -m yt_dlp --version 2>/dev/null || echo none)"
  "$ROOT/.venv/bin/pip" install -q --upgrade yt-dlp ytmusicapi || \
    echo "  ⚠ upgrade failed, carrying on, but 403s on downloads usually mean a stale yt-dlp"
  AFTER="$("$ROOT/.venv/bin/python" -m yt_dlp --version 2>/dev/null || echo none)"
  if [ "$BEFORE" = "$AFTER" ]; then
    echo "  yt-dlp $AFTER (already current)"
  else
    echo "  yt-dlp $BEFORE → $AFTER"
  fi
fi

link_ffmpeg

if [ "$MODE" = "no-start" ]; then
  discard_aside
  ARMED=0
  echo
  echo "✓ code updated and dependencies installed."
  echo "  Now build and restart it yourself: ./start-static.sh builds first."
  echo "  (Under systemd, plain ./update.sh does all of this for you.)"
  echo "  Make sure POCKETBASE"
  echo "  actually restarts, or new collections/fields won't be created."
  echo "  Give PocketBase EMBER_PB_SUPERUSER_EMAIL / EMBER_PB_SUPERUSER_PASSWORD"
  echo "  (the same values as POCKETBASE_ADMIN_* in apps/web/.env.local), or its"
  echo "  superuser is left as it is. See SETUP.md, step 4."
  exit 0
fi

stop_everything

# The build replaces apps/web/.next, which the old version was serving; set
# the old one aside, but lend the new build its cache so it stays as fast.
echo "▶ building the web app (production, webpack)…"
start_updating_server || { echo "  ⚠ updating screen did not start; continuing with build"; stop_updating_server; }
set_aside apps/web/.next
if [ -d apps/web/.next.update-prev/cache ]; then
  mkdir -p apps/web/.next
  mv apps/web/.next.update-prev/cache apps/web/.next/cache
fi
# --webpack opts out of Turbopack, which refuses to follow the .venv/bin/python
# symlink that escapes the project root (see start-static.sh).
( cd "$ROOT/apps/web" && npx next build --webpack ) || fail "the build failed"

# Past the last step that can fail: keep the new version.
discard_aside
ARMED=0
trap - INT TERM HUP

# Say plainly what is now running. "I ran the update and nothing changed" is
# otherwise indistinguishable from a rebuild of the same commit.
NOW="$(git rev-parse HEAD)"
if [ "$NOW" = "$(git rev-parse origin/main)" ]; then
  APP_VER="$(node -p "require('$ROOT/apps/web/package.json').version" 2>/dev/null || echo '?')"
  echo "✓ updated to $APP_VER ($(git rev-parse --short HEAD)): $(git log -1 --format=%s | cut -c1-60)"
else
  echo "✗ STILL BEHIND origin/main at $(git rev-parse --short HEAD), the pull did not take."
fi

echo "▶ restarting (PocketBase reboots, so pb_hooks run)…"
launch_ember
