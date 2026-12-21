import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveCredential } from "./lib/credential_files.mjs";
import {
  UNCHANGED_OBSERVATION,
  appendDigestShadowMonitorObservation,
  digestShadowObservationFingerprint,
  findingSeverity,
  lastObservationPath,
  observationFromCycle,
  observationMarker,
  stateObservationPath,
} from "./digest_shadow_monitor_observation.mjs";

export const DIGEST_SHADOW_READY_STATUS = "READY";
export const DIGEST_SHADOW_DEGRADED_UPSTREAM_STATUS = "DEGRADED_UPSTREAM";
export const DIGEST_SHADOW_UPSTREAM_ISSUE_TITLE = "Digest shadow source is unavailable";
/** Own title so READY may close the build/STARTED issue without hiding a delivery fault. */
export const DIGEST_SHADOW_DELIVERY_ISSUE_TITLE = "Digest delivery receipt needs attention";
/** Same 12-minute window the started-stall recovery playbook uses. */
export const DIGEST_SHADOW_STARTED_GRACE_MS = 12 * 60 * 1000;
/** Soak window before paging on transient upstream SODA/source outages in digest shadow.
 * Sized above a full 691-watch delivery-free rebuild (~14-16m) so the automatic retry
 * has time to finalize before the single delayed re-probe runs. */
export const DIGEST_SHADOW_UPSTREAM_SOAK_MS = 25 * 60 * 1000;

/** True when report findings name a delivery-ledger fault (missing, incomplete, or zero sends). */
export function hasDigestDeliveryFault(findings = [], report = {}) {
  const text = [
    ...(Array.isArray(findings) ? findings : []),
    ...(Array.isArray(report?.findings) ? report.findings : []),
  ].map((row) => String(row || "")).join("\n").toLowerCase();
  if (!text) return false;
  return /terminal delivery receipt missing/.test(text)
    || /delivery receipt is started/.test(text)
    || /delivery receipt is pending/.test(text)
    || /delivery receipt missing/.test(text)
    || /zero accepted sends/.test(text)
    || /enqueued digest has zero accepted sends/.test(text);
}

/**
 * True only when the report itself carries today's TERMINAL delivery receipt.
 * Absence of delivery findings is not enough: morning probes run before the
 * 14:00 UTC delivery deadline and never see delivery findings, so closing on
 * "no findings" would falsely clear yesterday's delivery incident.
 */
export function isDigestDeliveryTerminalForToday(report = {}, today) {
  const delivery = report?.delivery;
  if (!delivery || typeof delivery !== "object") return false;
  const day = String(delivery.day || "");
  return day === String(today) && String(delivery.status || "") === "TERMINAL";
}

function adminKey() {
  return resolveCredential({
    inlineVars: ["CITYSCROLL_ADMIN_KEY", "ADMIN_KEY"],
    fileVars: ["CITYSCROLL_ADMIN_KEY_FILE"],
  });
}

/** Earliest credible start clock on a STARTED summary (progress, ran_at, or created). */
export function digestShadowStartedAtMs(summary = {}) {
  for (const value of [summary.progress_at, summary.ran_at, summary.observed_at, summary.created_at]) {
    const ms = Date.parse(value || "");
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** True while a same-day STARTED rehearsal is still inside the recovery grace window. */
export function isDigestShadowStartedWithinGrace(summary, now, graceMs = DIGEST_SHADOW_STARTED_GRACE_MS) {
  if (summary?.status !== "STARTED") return false;
  const startedAt = digestShadowStartedAtMs(summary);
  if (!Number.isFinite(startedAt)) return false;
  return new Date(now).getTime() - startedAt < graceMs;
}

/**
 * Name the fault from the actual finding, not from HTTP alone.
 * Delivery findings win even when the shadow rehearsal itself is READY.
 * A READY rehearsal with hold/catch-up attention (and no delivery fault) is not digest_build.
 */
export function classifyDigestShadowFaultDomain({
  healthy = false,
  upstream = false,
  unreachable = null,
  withinGrace = false,
  summary = {},
  report = {},
  findings = [],
} = {}) {
  if (hasDigestDeliveryFault(findings, report)) return "digest_delivery";
  if (healthy || withinGrace) return null;
  if (upstream) return "upstream_source";
  if (unreachable) return "rehearsal_reachability";
  if (summary?.status === DIGEST_SHADOW_READY_STATUS && summary?.ok !== false) {
    if (report?.hold?.pending_catch_up_status && report.hold.pending_catch_up_status !== "absent") {
      return "catch_up";
    }
    return "hold_attention";
  }
  return "digest_build";
}

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]));
  if (typeof value !== "string") return value;
  return value.replace(/([?&](?:token|s)=)[^&\s]+/gi, "$1[redacted]").replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]");
}

function issueBody(result) {
  return `${result.body || "The independent correctness monitor reported a failure."}\n\nObserved at: ${result.observed_at}`;
}

function issueIntent(job, result, mode, extra = {}) {
  const issue = {
    mode,
    title: extra.title || job.issue_title,
    title_aliases: extra.title_aliases || [],
    body_contains: extra.body_contains || [],
    body: issueBody(result),
  };
  if (extra.observation_marker) issue.observation_marker = extra.observation_marker;
  return issue;
}

function digestShadowUnreachableReason({ response, report, summary, parseFailure, today }) {
  if (parseFailure) return { reason: "rehearsal-response-unreadable", detail: `the response body did not parse: ${parseFailure}` };
  if (report?.error === "not-run") return { reason: "rehearsal-not-run", detail: `no rehearsal is stored for ${today}` };
  if (report?.error === "no-store") return { reason: "rehearsal-store-unavailable", detail: "the rehearsal store was not reachable" };
  if (report?.error === "shadow-read-failed") return { reason: "rehearsal-read-failed", detail: `the stored rehearsal could not be read: ${report.detail || "no detail given"}` };
  if (report?.error) return { reason: "rehearsal-error", detail: `the rehearsal route answered ${JSON.stringify(report.error)}` };
  if (!summary?.status) return { reason: "rehearsal-summary-absent", detail: `HTTP ${response.status} carried no rehearsal summary` };
  if (summary.run_day !== today) return { reason: "rehearsal-stale", detail: `the newest stored rehearsal is for ${summary.run_day || "an unknown day"}, not ${today}` };
  return null;
}

/** A READY rehearsal can still leave subscriber mail stopped. The issue must say that, not only the rehearsal policy. */
export function recoveryHoldBlock(report = {}) {
  const hold = report?.hold;
  if (!hold || typeof hold !== "object") return null;
  const pending = hold.pending_catch_up_status;
  const blocked = pending === "pending" || pending === "malformed" || pending === "unavailable"
    || hold.catch_up_required === true
    || (hold.recovery_of && typeof hold.recovery_of === "object");
  if (!blocked) return null;
  const decision = hold.recovery_of?.decision_id || hold.decision_id || "unrecorded";
  return {
    decision_id: String(decision).slice(0, 120),
    delivery_policy: hold.delivery_policy || "unrecorded",
  };
}

export function digestShadowEffectiveDeliveryBody(block) {
  if (!block) return null;
  return `Effective delivery state: blocked by recovery hold ${block.decision_id}. Subscriber mail is stopped until that hold is cleared. The rehearsal delivery policy is ${block.delivery_policy}, which does not describe the block by itself.`;
}

function digestShadowIssueBody({ healthy, upstream, unreachable, observed, redlines, incidents, report }) {
  const blocked = digestShadowEffectiveDeliveryBody(recoveryHoldBlock(report));
  if (blocked && healthy) return blocked;
  const observation = (report?.summary?.observations || report?.observations || [])
    .find((row) => row?.severity === "info" || row?.code === "quiet_watermark" || row?.code === "expected_catch_up_explosion");
  if (healthy && observation) {
    return `The digest shadow rehearsal is READY. It did not page because this run was classified as “${observation.classification || observation.code}.”\n\n${JSON.stringify({ code: observation.code, classification: observation.classification, evidence: sanitize(observation.evidence) }, null, 2)}`;
  }
  if (healthy) return "The digest shadow rehearsal is READY.";
  if (unreachable) {
    return `The digest shadow rehearsal could not be read: ${unreachable.detail}. Nothing is claimed about the digest itself.\n\n${JSON.stringify({ reason: unreachable.reason, route_error: sanitize(report?.error || null), detail: sanitize(report?.detail || null) }, null, 2)}`;
  }
  if (upstream) {
    return `The digest shadow rehearsal found no fault in the digest; a source it reads did not answer.\n\n${JSON.stringify({ upstream_incidents: sanitize(incidents) }, null, 2).slice(0, 16000)}`;
  }
  return `The digest shadow rehearsal reported ${observed || "an unnamed status"}.\n\n${JSON.stringify({ redlines: sanitize(redlines), upstream_incidents: sanitize(incidents), degraded_receipt: sanitize(report?.degraded_receipt || null) }, null, 2).slice(0, 16000)}`;
}

async function triggerDigestShadowRebuild({ url, key, fetchImpl }) {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    return {
      triggered: Boolean(response?.ok),
      http_status: response?.status ?? null,
      run_id: payload?.run_id || null,
      status: payload?.status || null,
      error: response?.ok ? null : (payload?.error || `HTTP ${response?.status ?? "unknown"}`),
    };
  } catch (error) {
    return {
      triggered: false,
      http_status: null,
      run_id: null,
      status: null,
      error: String(error?.message || error),
    };
  }
}

async function recordDigestShadowCycle(job, context, {
  result,
  fingerprint = null,
  marker = null,
  commentWritten = false,
  commentSuppressed = null,
  upstreamFirstSeenAt = null,
  upstreamRunDay = null,
  upstreamReprobeAttempted = false,
  upstreamRebuildTriggeredAt = null,
  upstreamRebuildRunId = null,
}) {
  await mkdir(join(context.stateDir, "jobs", job.id), { recursive: true });
  if (fingerprint) {
    await writeFile(lastObservationPath(context.stateDir, job.id), `${JSON.stringify({
      fingerprint,
      marker,
      run_key: context.runKey,
      observed_at: result.observed_at,
      degraded_reason: result.degraded_reason || null,
      upstream_first_seen_at: upstreamFirstSeenAt,
      upstream_run_day: upstreamRunDay,
      upstream_reprobe_attempted: upstreamReprobeAttempted,
      upstream_rebuild_triggered_at: upstreamRebuildTriggeredAt,
      upstream_rebuild_run_id: upstreamRebuildRunId,
    }, null, 2)}\n`, "utf8");
  }
  const observation = observationFromCycle({
    runKey: context.runKey,
    result,
    commentWritten,
    commentSuppressed,
  });
  const paths = [stateObservationPath(context.stateDir, job.id)];
  if (context.observationPath) paths.push(context.observationPath);
  for (const path of [...new Set(paths)]) {
    await appendDigestShadowMonitorObservation(path, observation, { now: context.now });
  }
  return observation;
}

/**
 * True when a digest-shadow monitor cycle is soaking a transient DEGRADED_UPSTREAM
 * observation and the soak window has elapsed without a delayed re-probe yet.
 */
export async function digestShadowUpstreamReprobeDue(stateDir, jobId, now, { soakMs = DIGEST_SHADOW_UPSTREAM_SOAK_MS } = {}) {
  let previous = null;
  try { previous = JSON.parse(await readFile(lastObservationPath(stateDir, jobId), "utf8")); } catch { return false; }
  if (!previous || previous.degraded_reason !== "upstream-source-unavailable-soaking") return false;
  if (previous.upstream_reprobe_attempted) return false;
  const nowDate = now instanceof Date ? now : new Date(now);
  const today = nowDate.toISOString().slice(0, 10);
  if (previous.upstream_run_day !== today) return false;
  const firstMs = Date.parse(previous.upstream_first_seen_at || "");
  if (!Number.isFinite(firstMs)) return false;
  return (nowDate.getTime() - firstMs) >= soakMs;
}

/** Mark that the single delayed re-probe for today's soaking upstream observation ran. */
export async function markDigestShadowUpstreamReprobed(stateDir, jobId) {
  const path = lastObservationPath(stateDir, jobId);
  let previous = null;
  try { previous = JSON.parse(await readFile(path, "utf8")); } catch { return; }
  if (!previous || previous.upstream_reprobe_attempted) return;
  previous.upstream_reprobe_attempted = true;
  await writeFile(path, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
}

/** Probe GET /admin/digest-shadow and decide whether to open, comment, or stay quiet. */
export async function runDigestShadowJob(job, context) {
  const url = process.env.CITYSCROLL_DIGEST_SHADOW_URL || "https://api.cityscroll.org/admin/digest-shadow";
  const fetchImpl = context.fetchImpl || globalThis.fetch;
  const key = adminKey();
  if (!key) {
    const result = {
      observed_at: context.now.toISOString(),
      status: "degraded",
      http_status: null,
      degraded_reason: "admin-credential-missing",
      summary: {},
      finding_severity: "attention",
      comment_written: true,
      comment_suppressed: null,
      body: "The digest shadow probe has no admin credential, so the rehearsal was not contacted. This is a scheduler configuration fault, not an upstream failure.",
    };
    const fingerprint = digestShadowObservationFingerprint({}, { degraded_reason: "admin-credential-missing" });
    await recordDigestShadowCycle(job, context, {
      result,
      fingerprint,
      marker: observationMarker(fingerprint),
      commentWritten: true,
    });
    return { result, issue: issueIntent(job, result, "open", { title: "Digest shadow probe has no admin credential" }) };
  }
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` } });
  let report = {};
  let parseFailure = null;
  try { report = await response.json(); } catch (error) { parseFailure = String(error?.message || error); report = {}; }
  const summary = report.summary || (report.status ? report : {});
  const today = context.now.toISOString().slice(0, 10);
  const observed = summary.status || null;
  const findings = Array.isArray(report.findings) ? report.findings : [];
  // Verified READY for today closes the build/STARTED attention issue even when
  // HTTP is 503 for hold/catch-up attention. Delivery findings are a separate
  // fault domain with their own issue title — READY must never close those.
  const rehearsalReady = summary.run_day === today
    && observed === DIGEST_SHADOW_READY_STATUS
    && summary.ok !== false;
  const deliveryFault = hasDigestDeliveryFault(findings, report);
  const recoveryBlock = recoveryHoldBlock(report);
  const buildClear = rehearsalReady && !deliveryFault && !recoveryBlock;
  const healthy = response.ok && buildClear;
  const upstream = observed === DIGEST_SHADOW_DEGRADED_UPSTREAM_STATUS && summary.run_day === today;
  const redlines = Array.isArray(summary.redlines) ? summary.redlines : [];
  const incidents = Array.isArray(summary.upstream_incidents) ? summary.upstream_incidents : [];
  const unreachable = digestShadowUnreachableReason({ response, report, summary, parseFailure, today });
  const startedNotFinished = observed === "STARTED" && summary.run_day === today;
  const withinGrace = startedNotFinished && isDigestShadowStartedWithinGrace(summary, context.now);
  const startedOverdue = startedNotFinished && !withinGrace;
  const previousPath = lastObservationPath(context.stateDir, job.id);
  let previous = null;
  try { previous = JSON.parse(await readFile(previousPath, "utf8")); } catch { previous = null; }
  const upstreamSoakMs = Number.isFinite(context.upstreamSoakMs) ? context.upstreamSoakMs : DIGEST_SHADOW_UPSTREAM_SOAK_MS;
  const upstreamFirstSeenAt = upstream
    ? ((previous?.upstream_run_day === today && previous?.upstream_first_seen_at)
      ? previous.upstream_first_seen_at
      : context.now.toISOString())
    : null;
  const upstreamElapsedMs = upstream && upstreamFirstSeenAt
    ? (context.now.getTime() - Date.parse(upstreamFirstSeenAt))
    : 0;
  const upstreamWithinSoak = upstream && upstreamSoakMs > 0 && upstreamElapsedMs < upstreamSoakMs;
  let upstreamRebuildTriggeredAt = (upstream && previous?.upstream_run_day === today && previous?.upstream_rebuild_triggered_at)
    ? previous.upstream_rebuild_triggered_at
    : null;
  let upstreamRebuildRunId = (upstream && previous?.upstream_run_day === today && previous?.upstream_rebuild_run_id)
    ? previous.upstream_rebuild_run_id
    : null;
  let upstreamRebuild = null;
  // On the first soaking DEGRADED_UPSTREAM hit of the day (with no rebuild already
  // running), trigger ONE delivery-free POST /admin/digest-shadow rebuild so the
  // delayed re-probe observes a fresh attempt instead of re-reading the same stale
  // morning SODA timeout. Strictly bounded to once per run_day and fail-safe if
  // POST is rejected (e.g. read-only SHADOW_STATUS_KEY).
  if (upstreamWithinSoak && !deliveryFault && !upstreamRebuildTriggeredAt) {
    if (report?.current_rebuild_owner) {
      upstreamRebuildTriggeredAt = context.now.toISOString();
      upstreamRebuildRunId = typeof report.current_rebuild_owner === "object"
        ? (report.current_rebuild_owner.run_id || null)
        : null;
      upstreamRebuild = {
        triggered: false,
        skipped_reason: "rebuild-already-running",
        run_id: upstreamRebuildRunId,
      };
    } else {
      upstreamRebuild = await triggerDigestShadowRebuild({ url, key, fetchImpl });
      upstreamRebuildTriggeredAt = context.now.toISOString();
      upstreamRebuildRunId = upstreamRebuild.run_id || null;
    }
  }
  const degradedReason = deliveryFault
    ? "delivery-receipt-fault"
    : recoveryBlock && rehearsalReady
      ? "recovery-hold-blocks-delivery"
      : buildClear || healthy
        ? null
      : withinGrace
        ? "rehearsal-started-within-grace"
        : upstreamWithinSoak
          ? "upstream-source-unavailable-soaking"
          : upstream
            ? "upstream-source-unavailable"
            : unreachable
              ? unreachable.reason
              : response.status === 401 || response.status === 403
                ? "admin-credential-rejected"
                : startedOverdue
                  ? "rehearsal-started-not-finished"
                  : "rehearsal-not-ready";
  const faultDomain = classifyDigestShadowFaultDomain({
    healthy: buildClear || healthy,
    upstream,
    unreachable,
    withinGrace: (withinGrace || upstreamWithinSoak) && !deliveryFault,
    summary,
    report,
    findings,
  });
  const fingerprint = digestShadowObservationFingerprint(summary, {
    degraded_reason: degradedReason,
    fault_domain: faultDomain,
    findings,
  });
  const observationMark = observationMarker(fingerprint);
  // In-grace STARTED or soaking DEGRADED_UPSTREAM (without a delivery finding) is
  // watched before opening an issue. Delivery faults stay open immediately.
  const opening = deliveryFault
    ? true
    : recoveryBlock
      ? true
      : !(buildClear || healthy || upstream || withinGrace);
  const unchanged = Boolean(previous?.fingerprint && previous.fingerprint === fingerprint);
  const commentWritten = opening && !unchanged;
  const commentSuppressed = opening && unchanged ? UNCHANGED_OBSERVATION : null;
  const status = (withinGrace || upstreamWithinSoak) && !deliveryFault && !recoveryBlock
    ? "watching"
    : deliveryFault
      ? "degraded"
      : (buildClear || healthy || (recoveryBlock && rehearsalReady))
        ? "healthy"
        : "degraded";
  const severity = findingSeverity({
    healthy: (buildClear || healthy || withinGrace || upstreamWithinSoak) && !deliveryFault && !recoveryBlock,
    summary,
    opening,
  });
  const recoveryBody = digestShadowEffectiveDeliveryBody(recoveryBlock);
  const deliveryBody = deliveryFault
    ? `The digest shadow rehearsal is READY, but the delivery ledger still reports a fault. This is a delivery incident, not a digest-build failure.\n\n${JSON.stringify({ findings: sanitize(findings), fault_domain: "digest_delivery" }, null, 2)}`
    : null;
  const result = {
    observed_at: context.now.toISOString(),
    status,
    http_status: response.status,
    degraded_reason: degradedReason,
    fault_domain: faultDomain,
    findings: sanitize(findings),
    summary: sanitize(summary),
    finding_severity: severity,
    comment_written: commentWritten,
    comment_suppressed: commentSuppressed,
    ...(upstreamRebuild ? { upstream_rebuild: sanitize(upstreamRebuild) } : {}),
    body: withinGrace && !deliveryFault && !recoveryBlock
      ? `The digest shadow rehearsal is still STARTED inside the ${DIGEST_SHADOW_STARTED_GRACE_MS / 60000}-minute grace window. No attention issue is opened until grace expires or the run finalizes.\n\n${JSON.stringify({ status: observed, run_day: summary.run_day, progress_at: summary.progress_at || summary.ran_at || null }, null, 2)}`
      : upstreamWithinSoak && !deliveryFault && !recoveryBlock
        ? `The digest shadow rehearsal reported a transient upstream source timeout inside the ${Math.round(upstreamSoakMs / 60000)}-minute soak window (first seen ${upstreamFirstSeenAt}). Watching for autonomous recovery before opening an issue.\n\n${JSON.stringify({ upstream_incidents: sanitize(incidents) }, null, 2).slice(0, 16000)}`
        : [recoveryBody, deliveryBody].filter(Boolean).join("\n\n") || digestShadowIssueBody({
          healthy: buildClear || healthy,
          upstream,
          unreachable,
          observed,
          redlines,
          incidents,
          report,
        }),
  };
  const digestFinding = {
    ...result,
    body: upstream
      ? "The digest shadow rehearsal found no fault in the digest. This finding is closed; the source that did not answer is reported separately."
      : (deliveryFault && rehearsalReady
        ? "The digest shadow rehearsal is READY. The build/STARTED attention issue is closed; delivery ledger findings are tracked separately."
        : result.body),
  };
  const intents = [];
  // In-grace STARTED without delivery findings: record only. Do not open or close
  // an unrelated open issue that shares the monitor title.
  if (!withinGrace || deliveryFault || recoveryBlock) {
    // Build/STARTED attention closes on verified READY even when delivery is degraded.
    // A recovery hold keeps the issue open so the effective block is what a reader sees.
    const closeBuild = !recoveryBlock && (rehearsalReady || buildClear || healthy || upstream);
    intents.push({
      result: digestFinding,
      issue: issueIntent(job, digestFinding, closeBuild ? "close" : "open", {
        observation_marker: observationMark,
      }),
    });
    if (deliveryFault) {
      const deliveryFinding = {
        ...result,
        body: deliveryBody,
      };
      intents.push({
        result: deliveryFinding,
        issue: issueIntent(job, deliveryFinding, "open", {
          title: DIGEST_SHADOW_DELIVERY_ISSUE_TITLE,
          observation_marker: observationMark,
        }),
      });
    } else if (
      (rehearsalReady || buildClear || healthy)
      && isDigestDeliveryTerminalForToday(report, today)
    ) {
      // Close only when the report itself shows today's TERMINAL delivery receipt.
      // Missing findings before the 14:00 UTC deadline are not proof of a terminal send.
      const clearedDelivery = {
        ...result,
        body: "The digest delivery receipt is present and terminal for today.",
      };
      intents.push({
        result: clearedDelivery,
        issue: issueIntent(job, clearedDelivery, "close", {
          title: DIGEST_SHADOW_DELIVERY_ISSUE_TITLE,
        }),
      });
    }
    if (upstream && !upstreamWithinSoak) {
      intents.push({
        result,
        issue: issueIntent(job, result, "open", { title: DIGEST_SHADOW_UPSTREAM_ISSUE_TITLE }),
      });
    } else if (!upstream && !unreachable) {
      const clearedSource = {
        ...result,
        body: "Every source the digest shadow rehearsal reads answered on this run.",
      };
      intents.push({
        result: clearedSource,
        issue: issueIntent(job, clearedSource, "close", { title: DIGEST_SHADOW_UPSTREAM_ISSUE_TITLE }),
      });
    }
  }
  await recordDigestShadowCycle(job, context, {
    result: digestFinding,
    fingerprint,
    marker: observationMark,
    commentWritten,
    commentSuppressed,
    upstreamFirstSeenAt: upstream ? upstreamFirstSeenAt : null,
    upstreamRunDay: upstream ? today : null,
    upstreamReprobeAttempted: upstream ? Boolean(previous?.upstream_run_day === today && previous?.upstream_reprobe_attempted) : false,
    upstreamRebuildTriggeredAt: upstream ? upstreamRebuildTriggeredAt : null,
    upstreamRebuildRunId: upstream ? upstreamRebuildRunId : null,
  });
  return { result, intents };
}
