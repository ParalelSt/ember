#!/usr/bin/env bash
#
# Shared by update.sh and auto-update.sh: bring yt-dlp + ytmusicapi up to date
# in ROOT/.venv. Source it, then call:  upgrade_ytdlp ROOT
#
# Sets YTDLP_BEFORE / YTDLP_AFTER (version strings, "none" if unreadable) and
# returns 0 on success (even when nothing changed), 1 when pip failed (pip's
# last lines are in YTDLP_ERR), 2 when there is no .venv to upgrade.
# pip only downloads when a newer release exists, so calling this is cheap.
# No Ember rebuild or restart is needed: every new Python run (and the
# persistent helper, which restarts itself) picks up the new version.

upgrade_ytdlp() {
  local root="$1" out rc
  YTDLP_BEFORE="none"; YTDLP_AFTER="none"; YTDLP_ERR=""
  [ -x "$root/.venv/bin/pip" ] || return 2
  YTDLP_BEFORE="$("$root/.venv/bin/python" -m yt_dlp --version 2>/dev/null || echo none)"
  out="$("$root/.venv/bin/pip" install -q --upgrade yt-dlp ytmusicapi 2>&1)"; rc=$?
  YTDLP_AFTER="$("$root/.venv/bin/python" -m yt_dlp --version 2>/dev/null || echo none)"
  if [ "$rc" -ne 0 ]; then
    # Keep the report short and never let a URL password through.
    YTDLP_ERR="$(echo "$out" | tail -n 3 | sed -E 's#(://)[^/@ ]+@#\1#g')"
    return 1
  fi
  return 0
}
