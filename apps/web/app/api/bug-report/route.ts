import type { NextRequest } from "next/server";
import {
  requireUser,
  UnauthorizedError,
  unauthorizedResponse,
} from "@/lib/auth";
import { serverLogger } from "@/lib/logger/server";
import type { ClientSnapshot, ReportContext } from "@/lib/logger/types";
import { rateLimitResponse, releaseRateLimitHit } from "@/lib/rateLimit";
import { formatSeenBefore, triageBugReport } from "@/lib/ai/triage";
import { fromError, jsonError } from "@/lib/upsertTrack";
import { withRequestLog } from '@/lib/logger/withRequestLog';
import { LOG_RETENTION_MS } from "@/lib/logger/retention";
import { scrubClientEntries, scrubServerEntry, scrubText } from "@/lib/logger/sanitize";
import { formatSteps, formatTimeline, selectSteps, selectTimeline } from "@/lib/reports/timeline";
import { entriesForReporter } from "@/lib/reports/reporterEntries";
import {
  codeFields,
  DISCORD_UNREACHABLE,
  postToDiscord,
  DISCORD_FIELD_CHARS,
  remainingEmbedBudget,
  webhookConfigured,
  webhookUrl,
  type EmbedField as EmbedFieldT,
} from "@/lib/reports/discord";
import { readReportBody } from "@/lib/reports/readBody";
import { outageExplainedByRestart } from "@/lib/reports/restartOutage";
import { cleanShellFields, reportVersionLabel } from "@/lib/versions/label";
import { perfLine, sanitizePerfBlock } from "@/lib/perf/reportBlock";
import {
  droppedAttachmentsField,
  isTooLargeForDiscord,
  safeAttachmentName,
} from "@/lib/attachments";

const REPORT_WINDOW_MS = 5 * 60 * 1000;
// How far back "Seen before" looks to tell "this keeps happening" from
// "brand new": as far as the server keeps its logs, since nothing older
// exists to count (formatSeenBefore in lib/ai/triage.ts).
const HISTORY_WINDOW_MS = LOG_RETENTION_MS;
const MAX_NOTE_LEN = 1000;
// Sane ceiling for individual context strings (route, platform, language,
// …): a client that sends something absurd here shouldn't blow up the
// digest or the Discord embed, and it's still plenty for any real value.
const MAX_CONTEXT_STRING_LEN = 300;
// The desktop tail is capped at 200 lines natively; this is the belt-and-braces
// bound on a body the client could have hand-written, and keeps the Discord
// attachment well under the 8 MB upload limit.
const MAX_DESKTOP_LOG = 200_000;

/** Embed stripe colour by AI severity; the default ember orange when there's
 *  no triage. */
const SEVERITY_COLORS = {
  low: 0x4ade80,
  medium: 0xfacc15,
  high: 0xef4444,
} as const;

/** Test suites sign in as throwaway `@ember.test` accounts. A sandbox started
 *  without its own webhook must never forward their reports anywhere; the
 *  host always sets DISCORD_BUG_REPORT_WEBHOOK_URL explicitly when it wants
 *  real reporting. */
function isSandboxReporter(email: string): boolean {
  return !webhookConfigured() && email.toLowerCase().endsWith("@ember.test");
}

/** One compact line for the Discord embed: the full per-field breakdown
 *  goes into the AI prompt (lib/ai/triage.ts's "State when reported" block);
 *  this is the human-skimmable version. */
function formatContextCompact(ctx: Partial<ReportContext> | undefined): string {
  if (!ctx) return "(no context)";
  const parts: string[] = [];
  if (ctx.route) parts.push(ctx.route);
  parts.push(ctx.online === false ? "offline" : "online");
  parts.push(
    ctx.track ? `playing ${ctx.track.source}:${ctx.track.id}` : "nothing playing",
  );
  if (ctx.queue && ctx.queue.length > 0) parts.push(`queue ${ctx.queue.index + 1}/${ctx.queue.length}`);
  return parts.join(", ");
}

interface RequestBody {
  note?: string;
  client?: ClientSnapshot;
  /** Set by lib/autoReport.ts for a silent crash report (T3). Rate-limited
   *  and triaged separately from a human-submitted report; never trusted
   *  beyond "is it truthy" (a forged flag just means someone's manual report
   *  gets the cheaper model and a different Discord title, not a security
   *  issue). */
  automatic?: boolean;
}

/** Validate `client.context`: must be a plain object when present (an old
 *  or malformed client could send anything, e.g. a track field sent as a
 *  bare string), and every string field is capped so one huge value can't
 *  bloat the digest or the Discord embed. Never rejects the report: a bad
 *  context is dropped, not fatal. */
function sanitizeContext(ctx: unknown): ReportContext | undefined {
  if (ctx === null || ctx === undefined) return undefined;
  if (typeof ctx !== "object" || Array.isArray(ctx)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ctx as Record<string, unknown>)) {
    out[k] = typeof v === "string" ? v.slice(0, MAX_CONTEXT_STRING_LEN) : v;
  }
  return cleanShellFields(out) as unknown as ReportContext;
}

export const POST = withRequestLog('bug-report', async (request: NextRequest) => {
  try {
    const { user } = await requireUser();

    const parsed = await readReportBody<RequestBody>(request);
    if (!parsed.ok && parsed.error) return jsonError(parsed.error, 400);
    const body = parsed.ok ? parsed.body : null;
    const files = parsed.ok ? parsed.files : [];
    if (
      !body ||
      !body.client ||
      !Array.isArray(body.client.current) ||
      !Array.isArray(body.client.previous)
    ) {
      return jsonError("Invalid report body", 400);
    }
    // Never trust the flag beyond "is it truthy": it only picks a rate-limit
    // bucket, a triage model and a Discord title, none of which are a
    // security boundary (see the RequestBody doc comment above).
    const automatic = body.automatic === true;

    // Automatic (lib/autoReport.ts) and manual reports get separate limits:
    // a human hitting Submit twice by accident is a 30s cooldown, while
    // autoReport.ts already caps itself at 3 per browser session but that
    // cap is client-side and per-tab, so the server enforces its own
    // per-hour ceiling per user across every tab/device.
    const limited = automatic
      ? rateLimitResponse(`bug-report:auto:${user.id}`, { windowMs: 60 * 60 * 1000, max: 3 })
      : rateLimitResponse(`bug-report:${user.id}`, { windowMs: 30 * 1000, max: 1 });
    if (limited) return limited;
    // A person whose report Discord did not take is told to try again: give
    // the try back, or that try met the 30 s limit (as requests does). An
    // automatic report keeps it spent: each try costs a model call, and its
    // hourly cap must hold while Discord is away.
    const notSent = (res: Response): Response => {
      if (!automatic) releaseRateLimitHit(`bug-report:${user.id}`);
      return res;
    };

    // Checked before the webhook itself: a sandbox with no webhook of its
    // own has nowhere to send a test account's report anyway, so this skips
    // straight past the AI triage call and the "not configured" error below.
    if (isSandboxReporter(user.email)) {
      return Response.json({ ok: true, skipped: "test account" });
    }

    // The last few minutes of the server's log: the report carries the
    // reporter's share of it, and it says whether Ember just restarted.
    const recent = await serverLogger.recentSince(Date.now() - REPORT_WINDOW_MS);

    // An automatic "network errors for over 30s" report sent right after
    // Ember restarted (an update keeps it down for the whole build) reports
    // the restart, which the host already knows about: not posted, and no
    // model call spent on it. Logged, so the digest still counts them.
    if (
      outageExplainedByRestart({
        automatic,
        note: String(body.note ?? ""),
        serverEntries: recent,
        now: Date.now(),
        windowMs: REPORT_WINDOW_MS,
      })
    ) {
      serverLogger.info("api", "bug-report: outage report across a server restart, not posted", {
        userId: user.id,
      });
      return Response.json({ ok: true, skipped: "server restart" });
    }

    const webhook = webhookUrl();
    if (!webhook) {
      return jsonError(
        "Bug reporting not configured on this server. Ask the owner to set DISCORD_BUG_REPORT_WEBHOOK_URL in apps/web/.env.local.",
        503,
      );
    }

    // Scrubbed like every other field: an automatic note carries a raw
    // error message, and a person can paste anything.
    const note = scrubText(String(body.note ?? ""))
      .slice(0, MAX_NOTE_LEN)
      .trim();
    // The desktop log travels inside the client snapshot but goes out as its
    // own attachment, so strip it here: inlined it would also sit in
    // report.json, doubling the payload for no extra information.
    // The device only scrubbed secret-named keys; the patterns run here,
    // the same as for the server's own entries and the note.
    const { desktopLog: rawDesktopLog, perf: rawPerf, ...clientRest } = body.client;
    const perf = sanitizePerfBlock(rawPerf);
    const client = {
      ...clientRest,
      current: scrubClientEntries(clientRest.current),
      previous: scrubClientEntries(clientRest.previous),
      context: sanitizeContext(clientRest.context),
      ...(perf ? { perf } : {}),
    };
    const desktopLog =
      typeof rawDesktopLog === "string" ? scrubText(rawDesktopLog.slice(-MAX_DESKTOP_LOG)) : "";

    // Only what the reporter's own requests logged, plus server-wide
    // entries cut to their message: the log is everyone's, and this report
    // goes to Discord and the triage model under the reporter's name.
    const server = entriesForReporter(recent, user.id).map(scrubServerEntry);
    // Wider window, counts only: how often has each error fingerprint in
    // this report shown up in the kept logs (formatSeenBefore, shared with
    // the triage prompt below). Never displayed verbatim, so it doesn't need
    // scrubServerEntry's redaction pass.
    // Problems only (the report's own entries are errors): routine info lines
    // must not push older occurrences past the read cap.
    const history = await serverLogger.entriesSince(Date.now() - HISTORY_WINDOW_MS, (e) => e.level !== "info");

    const userAgent = request.headers.get("user-agent") ?? "unknown";
    const reportedAtMs = Date.now();
    const reportedAt = new Date(reportedAtMs).toISOString();

    const counts = {
      client_current: client.current.length,
      client_previous: client.previous.length,
      client_errors_current: client.current.filter((e) => e.kind === "error")
        .length,
      client_errors_previous: client.previous.filter((e) => e.kind === "error")
        .length,
      server_errors: server.length,
    };

    // Ask Claude what went wrong. Best-effort: null when there's no API key
    // or the call fails, and the report goes out exactly as it did before.
    const triage = await triageBugReport({
      note,
      client,
      server,
      userAgent,
      context: client.context,
      desktopLog,
      history,
      automatic,
    });

    const payload = {
      reportedAt,
      reporter: { id: user.id, email: user.email },
      userAgent,
      note: note || null,
      sessionId: client.sessionId,
      counts,
      triage,
      client,
      server,
    };

    const fileBlob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });

    // Discord caps a field value at 1024 characters. Most fields here are
    // short by construction and just get a safety truncation; "Evidence"
    // (the timeline) is the one field long enough to actually hit the cap
    // in practice, so it gets split across fields instead (see below).
    const field = (name: string, value: string, inline = false) => ({
      name,
      value: value.length > DISCORD_FIELD_CHARS ? `${value.slice(0, DISCORD_FIELD_CHARS - 3)}...` : value,
      inline,
    });

    // Same selection (error-priority pick, dedupe, then buildTimeline) as
    // the AI prompt (lib/ai/triage.ts's buildDigest), so the maintainer
    // reading Discord and the model reading the prompt reason over the same
    // events, just cut to a different length (25 lines here vs the prompt's
    // larger cap).
    const timelineText = formatTimeline(
      selectTimeline({ client: client.current, server, reportedAt: reportedAtMs, maxLines: 25 }),
    );
    const seenBeforeText = formatSeenBefore(server, history);
    // "What did they just do": the last steps (pages, overlays, playback,
    // downloads, the connection) as short lines, ahead of the error-weighted
    // Evidence. The same lines the triage prompt gets.
    const stepsText = formatSteps(selectSteps(client.current, reportedAtMs));

    const whatBroke = triage?.summary || note || "(no note)";
    // Footer carries severity/area/confidence (when triaged) plus an
    // "automatic" marker so a maintainer can tell a silent crash report
    // (lib/autoReport.ts) from one a person chose to send, at a glance.
    const footerParts = [
      triage ? `severity: ${triage.severity}` : null,
      triage ? `area: ${triage.area}` : null,
      triage ? `confidence: ${triage.confidence}` : null,
      automatic ? "automatic" : null,
    ].filter((p): p is string => p !== null);
    const title = `${automatic ? "Automatic report" : "Bug report"} from ${user.email}`;
    const description = note || "_(no note)_";
    const footerText = footerParts.join(" · ");

    // Everything but "Evidence" is built first so its size is known before
    // Evidence claims whatever's left of the embed's 6000-character budget
    // (codeFields' maxChars, via remainingEmbedBudget): a busy report can
    // have plenty of "Reproduce"/"Check first" text of its own, and Evidence
    // must never push the total over what Discord accepts.
    const beforeEvidence: EmbedFieldT[] = [
      field("What broke", whatBroke),
      field("Version", reportVersionLabel(client.context)),
      { name: "Where", value: formatContextCompact(client.context), inline: false },
      ...(perf ? [field("Perf", perfLine(perf))] : []),
      ...codeFields("Steps", stepsText, 1),
    ];
    const afterEvidence: EmbedFieldT[] = [
      field("Seen before", seenBeforeText),
      ...(triage
        ? [
            field("Reproduce", triage.reproduction),
            ...(triage.nextSteps.length
              ? [field("Check first", triage.nextSteps.map((s) => `• ${s}`).join("\n"))]
              : []),
          ]
        : []),
      {
        name: "Client errors",
        value: `${counts.client_errors_current} now / ${counts.client_errors_previous} prev`,
        inline: true,
      },
      {
        name: "Server errors",
        value: String(counts.server_errors),
        inline: true,
      },
      {
        name: "Breadcrumbs",
        value: `${counts.client_current} now / ${counts.client_previous} prev`,
        inline: true,
      },
      { name: "Session", value: "`" + client.sessionId + "`", inline: false },
      { name: "User-agent", value: userAgent.slice(0, 1000), inline: false },
    ];
    const otherFieldsChars = [...beforeEvidence, ...afterEvidence].reduce(
      (n, f) => n + f.name.length + f.value.length,
      0,
    );
    // With files attached, room is kept for the "Attachments" field a resend
    // without them adds (see below), so that resend never overruns the budget.
    const droppedField = files.length > 0 ? droppedAttachmentsField(files) : null;
    const reservedChars = droppedField ? droppedField.name.length + droppedField.value.length : 0;
    const usedChars =
      title.length + description.length + footerText.length + otherFieldsChars + reservedChars;
    const evidenceFields = codeFields("Evidence", timelineText, 6, remainingEmbedBudget(usedChars));

    const embed = {
      title,
      description,
      color: triage ? SEVERITY_COLORS[triage.severity] : 0xff5a3a,
      timestamp: reportedAt,
      footer: footerParts.length > 0 ? { text: footerText } : undefined,
      fields: [...beforeEvidence, ...evidenceFields, ...afterEvidence],
    };

    const buildForm = (withUserFiles: boolean) => {
      const fields =
        !withUserFiles && droppedField ? [...embed.fields, droppedField] : embed.fields;
      const form = new FormData();
      form.append("payload_json", JSON.stringify({ embeds: [{ ...embed, fields }] }));
      form.append("files[0]", fileBlob, "report.json");
      if (desktopLog) {
        form.append(
          "files[1]",
          new Blob([desktopLog], { type: "text/plain" }),
          "desktop.log",
        );
      }
      // The reporter's screenshots and clips follow report.json (and the
      // desktop log): at most 2 + MAX_ATTACHMENTS files, inside Discord's 10.
      const firstUserFile = desktopLog ? 2 : 1;
      if (withUserFiles) {
        files.forEach((f, i) =>
          form.append(`files[${firstUserFile + i}]`, f, safeAttachmentName(f.name, i)),
        );
      }
      return form;
    };

    let discordRes = await postToDiscord(webhook, { method: "POST", body: buildForm(true) });
    let failText = discordRes.ok ? "" : await discordRes.text().catch(() => "");
    // Discord's size limit can be lower than ours (it depends on the
    // server's boosts): rather than lose the report, send it once more
    // without the reporter's files and say so in the embed.
    let attachmentsDropped = false;
    if (!discordRes.ok && files.length > 0 && isTooLargeForDiscord(discordRes.status, failText)) {
      attachmentsDropped = true;
      discordRes = await postToDiscord(webhook, { method: "POST", body: buildForm(false) });
      failText = discordRes.ok ? "" : await discordRes.text().catch(() => "");
    }
    if (discordRes.status === DISCORD_UNREACHABLE) {
      serverLogger.error("api", "bug-report: Discord unreachable", { detail: failText.slice(0, 200) });
      return notSent(jsonError("Couldn't reach Discord, please try again", 502));
    }
    if (!discordRes.ok) {
      return notSent(jsonError(
        `Discord rejected the report (${discordRes.status}): ${failText.slice(0, 200)}`,
        502,
      ));
    }

    // The triage is for the Discord channel only: the reporter never sees it.
    return Response.json(attachmentsDropped ? { ok: true, attachmentsDropped } : { ok: true });
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    return fromError(e);
  }
});
