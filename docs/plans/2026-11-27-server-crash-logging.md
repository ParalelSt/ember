# Server crash logging and health plan

## What you get

If Ember or one of its supporting services fails, the admin panel will show what happened, when it happened, whether it recovered, and how much memory, CPU, and disk space the app is using. A concise alert will go to the private Discord operations channel, with repeat failures grouped so a crash loop does not flood it. The host keeps the detailed records locally so Ember can report a failure even when its web process is gone.

## 1. What counts as a crash or health incident

Treat these as distinct event kinds, rather than folding every degraded state into “server crashed”:

- **Next process exit or crash loop:** the `next` service exits unexpectedly, including nonzero exit, signal termination, repeated restarts, and the watchdog giving up or entering quiet retries.
- **Node uncaught exception or unhandled rejection:** already handled by `apps/web/lib/crashHandlers.ts`; record the event and process context. These handlers currently report without forcing Next to exit. Keep that behavior unless a separately reviewed policy changes it.
- **Out of memory:** detect a process killed by a signal where possible, and independently inspect Linux cgroup v2 `memory.events` (`oom`, `oom_kill`) and systemd/journal evidence. A SIGKILL alone does not prove OOM.
- **PocketBase down or unhealthy:** process exit, failed `http://127.0.0.1:<port>/api/health`, failed start, crash loop, and recovery are separate observable states.
- **Python or yt-dlp helper failure:** a failed helper invocation or abnormal child exit, linked to the Python helper category and the affected service/request when known. A helper error is not necessarily a host crash.
- **Watchdog restart or death:** service restarts are incidents; watchdog exit/death is a separate supervisor incident. If the watchdog itself dies, systemd must be the independent observer where systemd is in use. In tmux/manual mode, the next start can report the stale `logs/ember.lock`, but cannot alert while both watchdog and app are dead.
- **Failed update:** any failed `update.sh` step, rollback, interrupted update, or failed restart. Record the failing phase and whether the old version was restored and healthy.
- **Disk full or write failure:** volume usage threshold, low free bytes, `ENOSPC` on logs/data, and estimated time to full. Disk exhaustion can prevent the logger from writing, so alert using a separate best-effort channel and preserve an external/systemd journal fallback.
- **Resource and service health incidents:** resource thresholds, event-loop lag, request error rate, stale yt-dlp, PocketBase unreachable, and service down. These are health events, not all process crashes.

Planned stops from Ctrl+C, SIGTERM, systemd stop, and `update.sh` are recorded as planned lifecycle events and must not create a crash alert.

## 2. Detection, including when Node is dead

Keep independent detection layers. The Next process cannot report its own exit, OOM kill, or a full disk after it has stopped.

| Signal | Detector and source | Record details |
| --- | --- | --- |
| Next or PocketBase exit, signal, restart, give-up, recovery | `start-static.sh` watchdog, which already supervises both processes and handles backoff | Capture status/signal, timestamp, service, restart attempt, incident id, restart delay, and scrubbed tail of `logs/next.log` or `logs/pocketbase.log` before starting the replacement. Persist the event before launching detached Discord delivery. |
| Watchdog died or unit start failed | systemd `OnFailure` helper/timer or a small independent host observer installed with `deploy/ember.service`; inspect `systemctl show` and journal metadata | Unit result, invocation id, exit status, prior service state, and journal tail. Do not rely on a child of the process being monitored. If systemd is absent, report a stale lock on next boot/start and clearly show the blind interval. |
| OOM kill | cgroup v2 `memory.events` delta and systemd/journal; watchdog signal as corroborating evidence | Counter delta, cgroup path, killed unit/process if available, prior process sample, and logs preceding the kill. Never label a SIGKILL as OOM without corroboration. |
| Uncaught exception/rejection | `apps/web/lib/crashHandlers.ts` and `apps/web/lib/logger/server.ts` | Use the existing error entry and stack, add incident classification and current process health snapshot, and retain current non-terminating behavior. |
| PocketBase became unreachable while process remains alive | Host sampler health probe to `127.0.0.1:<configured port>/api/health`, corroborated by watchdog process check | Probe result, duration, consecutive failure count, and recovery. Avoid calling PocketBase admin endpoints for health. |
| Python/yt-dlp failure | Existing Python child process callers and `apps/web/lib/pythonJobs.ts`, `apps/web/lib/logger/withRequestLog.ts`, and server logger; classify structured child exits | Executable/helper category, exit code/signal, elapsed time, and linked request id if one exists. Do not store command arguments containing credentials. |
| Update failure/interruption | `update.sh` failure trap and stage boundaries, plus the next startup's update marker reconciliation | Step (`fetch`, dependency install, build, restart, rollback), old/new commit, outcome, and bounded scrubbed tail. Write a start marker before stopping services and close it only after a verified restart or rollback. |
| Disk full / resource threshold | Linux-only sampler and write-error hooks; systemd journal as fallback | `statfs` free/total, folder sizes, threshold crossing, error, and growth estimate. Persist threshold crossing before optional Discord post. |
| Request errors/event-loop lag | `apps/web/lib/logger/withRequestLog.ts` rolling counters and a low-cost event-loop delay sampler | Windowed counts/rates and lag percentiles, without request bodies, user identifiers, or raw URLs. |

The watchdog already writes service output to `logs/next.log` and `logs/pocketbase.log`, records lifecycle events in `logs/watchdog.log`, rotates service logs, and calls `scripts/crash-report.mjs` with a 50-line tail. Extend these records rather than creating a second competing restart mechanism. For systemd, use the unit journal and cgroup data to cover watchdog failure; do not make the `OnFailure` action depend on Next or the watchdog. In tmux mode there is no always-running observer after the watchdog itself is killed, so explicitly document that delivery waits until the next launch.

For each incident, gather the most recent bounded lines from relevant service logs and watchdog/update logs. Use the existing `scripts/crash-report.mjs` tailing and scrub patterns as the starting point, but scrub before both disk persistence and Discord delivery. Never put webhook URLs or environment values in event text.

## 3. Durable crash records and resource history

Add a versioned JSONL schema under the host's ignored `logs/` directory, for example `logs/crashes-YYYY-MM-DD.jsonl`. Each record should include:

- `id`, `startedAt`, `endedAt`, `kind`, `severity`, `service`, `status`, and an incident/group key.
- Safe message and stack, scrubbed bounded `lastLogLines`, and references to source log files where useful.
- App git commit/version, host platform, process start time, service uptime at failure, last restart time/reason, current and incident restart count, and whether recovery succeeded.
- Snapshot values when available: per-process RSS, CPU, open file descriptor and connection counts, Node heap limit/usage, host RAM/swap, cgroup limits/current usage, load average, app-folder sizes, volume free/total, event-loop lag, request error rate, and yt-dlp version.
- Detection source and confidence, so a watchdog observation differs from a confirmed kernel OOM event.

Write atomically or append one bounded JSON line, tolerate corrupt lines, and fail open so diagnostics never take down Ember. Keep crash records for 90 days by default, configurable with a bounded setting. Keep resource samples separately, for example `logs/health-YYYY-MM-DD.jsonl`, with 7 days at 5-minute resolution. At a 30-second sampling interval keep a bounded in-memory ring for recent incidents and live status, then persist a 5-minute aggregate (min, max, average, last) rather than writing every sample indefinitely. Add size caps and rotation, prune oldest samples safely, and expose retention and current disk budget in admin. Preserve `errors-YYYY-MM-DD.jsonl` and its existing two-day behavior for request/server errors; crash history has different retention needs.

Use host paths resolved from configuration: repository root, `MUSIC_DIR` (default `my_music`), `pocketbase/pb_data`, `logs/`, `.next`, `node_modules`, and configured backup location. Resolve each real path, avoid following symlinks outside the intended directory, deduplicate overlapping folders, and associate each directory with the filesystem that contains it. Compute sizes incrementally/cached so a 30-second health tick never recursively walks a large music cache. Refresh full directory sizes less often, such as every 15 to 60 minutes, and record daily deltas. Estimate days until full only with enough positive growth history; otherwise show “not enough history”.

## 4. Linux collection and graceful degradation

The production collector targets Linux. Read `/proc` for per-process RSS, CPU deltas, file descriptors, process start time, and host memory/swap/load. Read cgroup v2 files under `/sys/fs/cgroup` for `memory.max`, `memory.current`, `memory.events`, `cpu.max`, and relevant process membership. Check the actual unit cgroup, not blindly the root cgroup. Use `statfs` or an equivalent native filesystem stat for free/total volume space. Detect container limits and show their source.

Report **used** and **allocated** separately: process RSS and Node heap are usage; `MemoryMax`, `CPUQuota`, cgroup/container limits are allocation ceilings; host total/free RAM and swap are machine capacity, not Ember allocation. If no explicit limit exists, say “no app-specific limit detected” and show machine capacity rather than inventing an allocation. A unit may have no `MemoryMax` or `CPUQuota`; `deploy/ember.service` currently sets neither. Show Next, PocketBase, and each Python/yt-dlp child as separate processes, plus an Ember total when process attribution is reliable. Label CPU sampling interval and normalize CPU percentage consistently.

Use a small inventory of PIDs owned by the watchdog and discover Python children through their parent/process tree. Avoid expensive `lsof` scans every 30 seconds; `/proc/<pid>/fd` counts and established socket data are cheaper. “Connections” should be omitted or marked unavailable if accurate attribution is costly. Probe the existing PocketBase health endpoint. Track server uptime, per-process uptime, last restart/reason, event-loop lag (Node `monitorEventLoopDelay`), recent request error rate using existing request logs/counters, and yt-dlp version plus last checked time. Define freshness against a configurable age; `update.sh` upgrades yt-dlp, but a version being old by date is not itself proof of failure.

On macOS development and other non-Linux hosts, keep the page usable: return app-level process status and Node memory/heap where available, mark Linux-only host/cgroup/directory metrics “unavailable on this platform”, and do not fail the route or server startup. Sampling and admin routes are read-only. Protect them with the same `requireAdmin()` checks as `apps/web/app/api/admin/perf/route.ts` and use `withRequestLog`.

## 5. Admin panel: Server health / Crashes

Add an Admin section and page, tentatively `apps/web/app/(app)/admin/health/page.tsx`, linked through `apps/web/components/admin/sections.ts` and desktop navigation in `apps/web/components/admin/AdminTabs.tsx`. Add an admin-only read API such as `apps/web/app/api/admin/health/route.ts` for current status and bounded history, plus a query hook in `apps/web/hooks/useAdmin.ts`.

The “Server health” view should include:

- Live up/down/degraded state and uptime for Next, PocketBase, watchdog, and Python/yt-dlp helpers as a category, with last restart time and reason, restart count, and current incident state.
- Recent crash/health incidents in a filterable list: time range, service, kind, severity, recovered/unrecovered, and text search. Show event id, version, uptime before failure, restart count, safe message, stack when present, detection source, and expandable last log lines.
- Resource cards and history charts for each process: RSS, CPU, open files/connections if cheap, and Node heap. Clearly label limits/allocated values beside usage. Include machine RAM/swap/load and cgroup/container limits.
- Disk panel for each requested folder (music cache, `pb_data`, logs, `.next`, `node_modules`, backups): size, volume free/total, daily growth, and days-until-full estimate with a confidence/insufficient-history state.
- Health indicators for event-loop lag, request error rate, PocketBase reachability, yt-dlp version freshness, disk/RAM threshold status, last update outcome, and whether the current platform supports host metrics.
- A refresh interval around 30 seconds for live status, while history queries remain bounded and do not trigger expensive full scans.

Keep payloads capped and paginated. The route must never expose environment variables, webhook values, raw command lines, request bodies, member data, or unsanitized log text. Only admins can access this host-level operational data. Avoid coupling it to PocketBase for storage, because PocketBase itself may be down; local JSONL is the source of truth.

## 6. Discord delivery, grouping, privacy, and quiet hours

Post actionable crash and threshold incidents to the existing private operations channel via `DISCORD_CRASH_WEBHOOK_URL`, resolved by `scripts/crash-report.mjs`. `SETUP.md` currently says this falls back to `DISCORD_BUG_REPORT_WEBHOOK_URL` and then no built-in default. Keep that resolution contract explicit and verify the configured crash webhook is a private owner-controlled channel, not the public/member bug-report destination. Do not print the webhook URL in logs or admin responses.

One message per incident: assign an incident id at first detection, then group repeats for the same service and normalized failure within a time window. Update the incident record's repeat count and last-seen time; send a recovery/update message once, or one edited summary if editing is supported reliably. A crash loop must produce one opening post with attempt count updates subject to a cooldown, one give-up/escalation when the watchdog gives up, and one recovery post. Reuse the existing `scripts/crash-report.mjs` atomic hourly rate limiter as a final circuit breaker, but do not let its current ten-post hourly cap fragment one incident into many posts. Keep an incident-level dedupe state in `logs/`, including across process restarts. Threshold alerts use hysteresis and one alert per threshold crossing until resolved; avoid repeating disk/RAM alerts every sample.

Discord payloads should contain only host alias, app version, service, incident kind, time, restart/repeat counts, brief scrubbed error, uptime, and coarse resource values needed to act. Do not attach full stacks or arbitrary complete log tails by default. Do not send secrets, webhook URLs, tokens, cookies, filesystem paths that reveal personal names, user ids/emails, track names, request URLs/query values, command arguments, or other personal data. Continue `allowed_mentions: { parse: [] }` and existing scrub patterns. Keep full scrubbed diagnostic detail locally for authorized admin inspection.

Quiet hours: no quiet-hours mechanism is currently documented for the crash webhook. Default to **no quiet hours for actionable crashes, service down, OOM, or imminent disk exhaustion**. For warning-only resource thresholds, either keep them in the six-hour perf rollup or make quiet hours configurable and document timezone, delivery delay, and whether recovery cancels a queued alert. Do not silently suppress critical alerts.

## 7. No host-user pings

The owner has disabled host-user pings. Every Discord post must use `allowed_mentions: { parse: [] }`, contain no `@everyone`, `@here`, role mention, or user mention, and never use the webhook username/avatar or content to trigger mentions. Add tests that assert this for crash, recovery, threshold, and health rollup payloads. No direct message, notification, or user ping is part of this design.

## 8. Six-hour private perf-logs health line

Extend `apps/web/lib/reports/perfRollupJob.ts` and `apps/web/lib/reports/perfRollupEmbeds.ts` to add a short host health line to the existing six-hour rollup in the private perf-logs thread. Reuse the existing six-hour UTC slots and state handling. The line should summarize interval min/average/peak for Next/PocketBase/Python RSS and CPU, cgroup or container limits if present, machine RAM/swap/load, disk free and key folder growth, uptime/restarts, PocketBase status, event-loop lag, request error rate, and yt-dlp version freshness. Include unavailable markers rather than false zeroes. Never attach raw process lists, stacks, or user data.

Use the sampler's persisted window for history, with a bounded JSON attachment only if the existing rollup attachment is an appropriate fit. The regular rollup must contain a useful health line even if no client performance sessions were recorded; current `runPerfRollup()` returns quiet when session count is zero, so explicitly adjust that gate when host health data is available. Preserve `EMBER_PERF_LOG=off`, current retry semantics, and one post per six-hour window. Health threshold incidents remain separate immediate crash-webhook posts, deduplicated per incident.

## 9. Deployment and script changes

Treat `start-static.sh`, `update.sh`, and the watchdog as availability-critical code. Make changes incrementally, retain current behavior by default, and always leave the old service logs and a clear rollback path.

- **`start-static.sh`:** write structured lifecycle records before restart attempts; capture log tails before rotating or replacing a service; track incident ids, restart counts, recovery, Python child processes, and sampler startup/shutdown. Guard all instrumentation and disk writes so telemetry failures never prevent starting/stopping either service. Do not add high-frequency disk scans or block restart paths on Discord.
- **`scripts/crash-report.mjs`:** keep it dependency-free so it works during partial `npm ci` or failed builds. Add incident grouping/dedupe state, summary updates, threshold incident type, payload privacy tests, and bounded retries/timeouts. Keep it detached and best effort.
- **`update.sh`:** add a small update transaction marker before stopping Ember; write stage transitions, commit/version, failed step, rollback result, and a tail of update output to `logs/`. Clear/close the marker only after new version or rollback is verified healthy. Capture failed update and rollback outcomes through the standalone crash reporter, never through importing app code. Ensure disk-full handling does not mask the original error, and do not delete the prior build/dependencies until new service health is confirmed. Preserve existing lock, stop order, rollback behavior, tmux/systemd detection, and `--check`, `--no-start`, and `--here` semantics.
- **`deploy/ember.service`:** add resource delegation only after measuring safe limits; first expose systemd's actual cgroup data without imposing a new `MemoryMax` or `CPUQuota`. Add an independent `OnFailure` unit/helper and appropriate journal access only if it works for user units and the documented install procedure. Ensure the observer itself has no dependency on the app build or node_modules.
- **`SETUP.md`:** document Linux host metrics, private webhook destination, retention, unavailable metrics on non-Linux hosts, systemd versus tmux detection coverage, privacy, alert thresholds, and troubleshooting. Update the crash logging description to match actual incident grouping and no-ping policy.

## 10. Phases, effort, and tests

Effort is a rough engineering estimate, excluding deployment observation time.

| Phase | Work | Effort | Tests and acceptance |
| --- | --- | --- | --- |
| 0. Schema and contracts | Define crash/health schemas, retention, incident identity, privacy allowlist, Linux capability detection, and threshold configuration. | 1 to 2 days | Unit tests for schema validation, safe serialization, scrubbed tails, no mentions, missing webhook, unsupported platform, and malformed JSONL. |
| 1. External crash capture | Extend watchdog and standalone reporter; persist crash/restart/recovery/give-up records and group repeats. Add update transaction markers and failure reports. | 3 to 5 days | Extend `tests/watchdog.test.sh` for one incident per loop, bounded tails, restart counter, OOM evidence versus unknown SIGKILL, reporter outage, rate limits, planned stops, watchdog death simulation, interrupted update, and rollback failure. Keep tests isolated in temp roots. |
| 2. Linux health sampler | Add a small host collector and rolling/persisted health samples, cgroup limits and host capacity, process inventory, filesystem sizes/free space, growth and threshold incident state. | 4 to 6 days | Fixture-based `/proc`, cgroup v2, statfs, missing permissions/files, process exit during sample, macOS fallback, low-cost sampling, retention/rotation, folder symlink bounds, days-until-full insufficiency, and threshold hysteresis. |
| 3. Admin health and crash UI | Add admin route, hooks, nav section, live status, filters, details, charts and disk/resource panels. | 3 to 5 days | Admin authorization tests, route payload limits and redaction, empty/corrupt history, filters/pagination, unavailable platform states, live refresh, and visual checks at desktop/mobile. |
| 4. Discord and six-hour rollup | Add incident and threshold summaries to the private crash webhook, plus host health line in perf rollup. | 2 to 4 days | Fake webhook verifies private target selection, no mentions, scrubbed payload, dedupe across restart, recovery once, critical alerts unaffected by quiet hours, warning cooldown/hysteresis, rollup with zero sessions, retry/idempotency and perf off switch. |
| 5. Host rollout and hardening | Update setup docs, deploy to one Linux host in observe-only mode, confirm overhead and alert quality, then enable configured thresholds. | 1 to 2 days plus observation | Compare process/cgroup values with `systemctl show`, `/proc`, and `df`; test service restart, PocketBase outage, controlled disk/RAM warning, reboot, update failure simulation, tmux and systemd modes; verify rollback and retention. |

## 11. Risks and mitigations

- **Observer shares the failure domain:** a dead watchdog cannot send its own alert. Use systemd/journal as an independent observer where configured, and state the tmux/manual-mode limitation honestly.
- **A telemetry bug can keep Ember down:** make sampling/reporting best effort, never put it on a critical startup or restart path, and use temp-root watchdog/update integration tests before deployment.
- **Disk full disables local records:** reserve bounded log space, rotate/prune before growth, detect write failures, and retain journald evidence. Do not recursively scan huge folders in the 30-second loop.
- **Attribution can be wrong:** CPU/RSS ownership and cgroup membership vary by launch mode; show source and confidence, distinguish machine capacity from app allocation, and never infer a missing limit.
- **Sampling creates overhead:** aggregate 30-second in-memory samples to five-minute durable records, bound open-file checks and folder scans, and measure CPU/disk cost during rollout.
- **Discord storms or duplicate alerts:** persist incident keys and counters, group repeats across restarts, add hysteresis and a final rate limiter, and test concurrent reporters.
- **Sensitive data leaks through logs:** allowlist fields in remote messages, scrub all locally stored arbitrary text, avoid request bodies and raw command lines, keep admin APIs private, and test known credentials in messages and tails.
- **Update rollback can fail or hide the first failure:** retain old build/dependencies until the new service is healthy, record each stage before destructive steps, and report rollback status separately.
- **Health metrics can look precise while stale:** timestamp every sample, expose last sample age, mark unavailable/stale values, and show confidence for growth and days-until-full estimates.
- **Threshold noise:** require consecutive samples and hysteresis, group one threshold crossing into an incident, and keep warning thresholds out of critical crash alerts.

## 10-line summary

1. Record Next, PocketBase, Python helper, watchdog, OOM, disk, and update incidents locally.
2. Have the watchdog capture service tails before restart, and systemd observe watchdog failure.
3. Group crash loops into one incident with repeat counts, escalation, and recovery state.
4. Keep bounded crash history for 90 days and five-minute health history for 7 days.
5. Sample process RSS, CPU, Node heap, machine RAM/swap/load, cgroup limits, and disk usage.
6. Measure MUSIC_DIR, pb_data, logs, .next, node_modules, and backups with growth estimates.
7. Add an admin-only Server health / Crashes page with live status, filters, details, and charts.
8. Post private, scrubbed, no-mention crash alerts and a concise host line in each six-hour perf rollup.
9. Keep Linux metrics best effort and show unsupported host metrics clearly on macOS.
10. Ship in tested phases, preserve rollback behavior, and monitor overhead and alert quality.
