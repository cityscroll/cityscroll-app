import { OPS_ALERT_TO } from "./operator_notification.mjs";
import { opsNotificationDecision } from "./lib/ops_notification_policy.mjs";
// alerts — scheduled daily digest. The Worker's `scheduled` handler (cron in
// wrangler.toml: "0 13 * * *") calls runAlerts().
//
// It re-runs each saved query — both the legacy alerts.config.json watches AND every confirmed
// self-serve subscription in SUBS KV (compileSub maps {lens,filter} → a City Record / ZAP query)
// — diffs results against last run (Workers KV), and emails any NEW notices to the subscriber's
// OWN address via Resend (REST, no SDK), with a one-click unsubscribe.
//
// SAFETY: never sends mail "as James." The From is the app's own domain (ALERTS_FROM);
// the To is the subscriber's opted-in address from the config. DRY-RUN by default —
// only sends when env.ALERTS_LIVE === "true". Until then it just logs what it would send.
//
// SPEND GUARDS: MAX_PER_RUN + MAX_SENDS_PER_DAY (KV-counted) bound how much this can ever
// send, so a bug, a test, or a stuffed config can't run up a bill. A capped watch DEFERS to
// the next run (left unseen) rather than dropping its notices silently. The guard itself is
// the `sendcap` package (a pure "may I make one more paid action?" decision).

import cfg from "../alerts.config.json" with { type: "json" };
import { capDecision } from "@jimdc/sendcap";
import { signToken, listUnsubscribe } from "optin-token";
import { deliverMail, isMailConfigured } from "./lib/mail_transport.mjs";
import { issueEmailSessionToken } from "./session.mjs";
import { compileSub, ensureProcurementDigestSnapshot, getProcurementDigestSnapshot, mergeCompiledRows, rowsForCompiledQuery, vendorStem } from "./lib/compile.mjs";
import { mergeSolicitationCoverageRows, SOLICITATION_COVERAGE_CAP } from "./lib/solicitation_coverage.mjs";
import { evaluateAdmittedTextQueryWatch, TEXT_QUERY_EVAL_STATUS } from "./lib/evaluate_watch_text_query.mjs";
import { textQueryEvaluationSupported } from "../../site/watch_text_query.mjs";
import { decideProcurementTextQuery, projectProcurementNoticeFields } from "../../site/watch_text_query_eval.mjs";
import { closingWeekEndISO } from "../../site/closing_this_week.mjs";
import { moneyAgencyScope } from "../../site/institution_follow_scope.mjs";
import { queryOpenIntentNoticeRows } from "./open_solicitations.mjs";
import { LAND_GEOGRAPHY_ARTIFACT_UNAVAILABLE } from "../../site/land_nta_watch_scope.mjs";
import { compileSub_d1, toDigestRow, OFF_MIRROR_LENSES } from "./lib/compile_d1.mjs";
import {
  d1DispatchExactCouncilMatter,
  matterWatchDeliveryEnabled,
} from "./lib/council_matter_watch_activation.mjs";
import { buildNoticesQuery, searchNotices } from "./lib/notices.mjs";
import { describeFilter } from "./lib/confirm_email.mjs";
import { emailT } from "./lib/i18n.mjs";
import { digestDecision, digestCoversBacklogWindow, dedupeFreshByContent, shortDate, matchEvidence, matchEvidenceFromTextQuery } from "./lib/digest.mjs";
import { itemAwarenessHtml } from "./lib/digest_item_awareness.mjs";
import { emptyFunnel, mergeFunnels, normalizeFunnel } from "./lib/digest_funnel.mjs";
import { TRANSIENT_UPSTREAM_STATUSES, markUpstreamFailure, upstreamResultFields } from "./lib/upstream_failure.mjs";
import { buildProcurementAlertAtom, procurementAlertSubject } from "./lib/procurement_alert_atom.mjs";
import { digestDeadlineMetaLabel } from "../../site/procurement_deadline_projection.mjs";
import {
  groupDigestRowsByActionBand,
  rulesActionBandLabel,
} from "./lib/rules_action_bands.mjs";
import { encodeWatchFilter } from "./lib/filter.mjs";
import { judgeWatchRows } from "./lib/watch_row_judge.mjs";
import { runCheckbookPipeline } from "./checkbook.mjs";
import { runMocsPlanPipeline } from "./mocs_plan.mjs";
import { bumpStatAllTime, bumpCategoryStat, bumpHistDay } from "./lib/stats.mjs";
import { digestPermalinkUrl, digestRedirectUrl } from "./lib/digest_routes.mjs";
import { emitUsageEvent } from "./lib/analytics.mjs";
import { nextSearchHealth, searchHealthStatus, alertsFixUrl, searchHealthNoteHtml } from "./lib/search_health.mjs";
import { currentAwardCandidates } from "./external_award.mjs";
import {
  redactEmail,
  maskDigestResultForLog,
  maskKeyForLog,
  normalizeEmail,
  ensureSubscriptionIdentity,
  isTestSubscriber,
  rowAfterDeliveryNotBefore,
} from "./lib/subscriptions.mjs";
import { historicalDistrictOwedSections } from "./lib/district_owed_recovery.mjs";
import { deliveryHoldForSend } from "./lib/recipient_suppression.mjs";
import {
  digestDayLogKey,
  buildDayLog,
  classifyDigestDeliveryState,
  toDayLogEntry,
  mergeDayLogEntry,
} from "./lib/digest_ops.mjs";
import { normalizeTally, tally, verdictOf } from "./lib/watch_verdict.mjs";
import {
  groupSubsByEmail,
  shouldRollup,
  isWatchActive,
  rollupSendDecision,
  rollupSubject,
  rollupBodySections,
  digestCoverageSections,
  rollupTocEntries,
  rollupSectionAnchorId,
  isQuietRollupSection,
  quietRollupSectionLine,
  toRollupDayLogEntry,
  accountLogId,
  sectionWantsSend,
} from "./lib/rollup.mjs";
import { prefsLink } from "./prefs.mjs";
import { CUTOVER_COPY, UNSUB_IMMEDIATE_COPY } from "./lib/prefs.mjs";
import { RULES_KV_KEY } from "./rules.mjs";
import { buildHearingView, HEARINGS_KV_KEY } from "./hearings.mjs";
import { reconcileTemporalCandidates, seenIdsForDeliveredRows } from "./lib/alert_temporal.mjs";
import { evaluateProcurementProcessWatch } from "../../site/procurement_process_watch.mjs";
import { renderCivicOutcomeTransition } from "../../site/civic_outcome_transition.mjs";
import {
  SECTION_STATUS,
  enqueueEvaluatedSection,
  listAllOwedItems,
  reserveDeliveryOccasion,
  finalizeAcceptedDelivery,
  failDelivery,
  markDeliveryAttempt,
} from "./lib/digest_outbox.mjs";
import {
  applyPreparedDigestQueryRevisionCutoff,
  queryRevisionForFilter,
} from "./lib/watch_query_revision.mjs";
import {
  attachOwedRows,
  isAwardWatchSection,
  owedDrainCheck,
} from "./lib/owed_attach.mjs";
import { evaluatePropertyWatch, propertyWatchStageLabel } from "./lib/property_saved_watch.mjs";
import { groupDistrictDigestRows } from "../../site/district_weekly_digest.mjs";
import { landProjectDisplayTitle } from "../../site/display_title.mjs";
import { normalizeHearing } from "./lib/hearings.mjs";
import {
  forecastSentIdentity,
  forecastIsDeliverableOn,
} from "./lib/contract_forecast_predictions.mjs";
import {
  announceDigestShadowDegrade,
  readPendingDarkHold,
  digestShadowId,
  isDigestHeld,
  resolveDigestShadowHold,
} from "./digest_shadow_hold.mjs";
import { advanceDigestQueueFanout, isDigestFanoutChunk } from "./lib/digest_queue_fanout.mjs";

let alertHearingRefresh = null;

const DIGEST_QUEUE_BATCH_SIZE = 100;

function digestFanoutError(error, enqueued) {
  const count = Number.isFinite(Number(enqueued)) ? Math.max(0, Number(enqueued)) : 0;
  if (error && (typeof error === "object" || typeof error === "function")) {
    try {
      error.enqueued = Math.max(Number(error.enqueued) || 0, count);
      return error;
    } catch {
      // Some provider errors may be frozen; preserve the original message below.
    }
  }
  const wrapped = new Error(String(error?.message || error));
  wrapped.cause = error;
  wrapped.enqueued = count;
  return wrapped;
}

/**
 * Enqueue the prepared digest jobs in platform-sized batches. The scheduled
 * caller wraps this operation with its stall deadline; preparation and the
 * terminal receipt stay outside that fan-out deadline.
 */
export async function enqueueDigestJobs(env, jobs, { signal, onBatch } = {}) {
  const queue = env?.DIGEST_QUEUE;
  if (!queue) throw new Error("digest queue binding unavailable");
  const pending = jobs && (
    typeof jobs[Symbol.iterator] === "function"
    || typeof jobs[Symbol.asyncIterator] === "function"
  ) ? jobs : [];
  let enqueued = 0;
  if (typeof queue.sendBatch === "function") {
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      try {
        signal?.throwIfAborted?.();
        await queue.sendBatch(batch.map((body) => ({ body })));
        enqueued += batch.length;
        await onBatch?.({ enqueued, batch_size: batch.length });
      } catch (error) {
        throw digestFanoutError(error, enqueued);
      }
      batch = [];
    };
    for await (const job of pending) {
      signal?.throwIfAborted?.();
      batch.push(job);
      if (batch.length >= DIGEST_QUEUE_BATCH_SIZE) await flush();
    }
    await flush();
  } else {
    // Keep the local/test and older binding fallback exact: one job is only
    // counted after its write resolves.
    for await (const job of pending) {
      try {
        signal?.throwIfAborted?.();
        await queue.send(job);
        enqueued += 1;
        await onBatch?.({ enqueued, batch_size: 1 });
      } catch (error) {
        throw digestFanoutError(error, enqueued);
      }
    }
  }
  return enqueued;
}

/** Queue continuation: one more bounded slice, then the same account jobs. */
export async function continueDigestQueueFanout(env, body, options = {}) {
  if (!isDigestFanoutChunk(body)) return { continued: false, enqueued: 0, ignored: true };
  const day = body.day;
  const shadowHold = options.shadowHoldState || await resolveDigestShadowHold(env.DB, {
    now: options.now == null ? new Date() : new Date(options.now),
    persist: true,
    receiptStore: env.ALERT_STATE,
    darkDays: env.DIGEST_SHADOW_DARK_DAYS,
    alertEnv: env,
  });
  const held = [];
  const outcome = await advanceDigestQueueFanout(env, {
    day,
    readOnly: options.readOnly === true,
    readLimit: options.fanoutReadLimit,
    budgetMs: options.fanoutBudgetMs,
    shadowHold,
    nowMs: options.nowMs,
    onHeld: ({ job }) => {
      held.push(job);
    },
    enqueue: (jobs, enqueueOptions) => enqueueDigestJobs(env, jobs, enqueueOptions),
  });
  if (outcome.emitted) {
    await patchDigestFanoutReceipt(env, day, outcome.enqueued, held.length);
    for (const job of held) {
      await recordQueueJobOutcome(env, day, {
        sub: "digest:held",
        kind: job.type === "rollup" ? "rollup" : "subscription",
        skipped: "shadow-hold",
        action: "none",
        sent: false,
      });
    }
  }
  return outcome;
}

async function patchDigestFanoutReceipt(env, day, enqueued, heldCount) {
  const current = await readDigestRunReceiptForDay(env, day);
  if (!current) return;
  const next = {
    ...current,
    enqueued: Number(enqueued) || 0,
    tallies: { ...(current.tallies || {}), enqueued: Number(enqueued) || 0 },
  };
  if ((Number(enqueued) || 0) > 0 && !next.sent) next.skipped_reason = "queue_pending";
  else if ((Number(enqueued) || 0) === 0 && heldCount > 0 && !next.sent) next.skipped_reason = "shadow_hold";
  await writeDigestRunReceipt(env, next);
}

// A sent digest's category breakdown for the all-time stats: one bump per distinct City
// Record section_name it carried (falling back to the watch's lens for sections without
// one, e.g. land/ZAP notices). Counts topics touched per digest, not per notice row.
async function bumpDigestCategories(env, rows, fallbackCategory) {
  const cats = new Set(rows.map((r) => r.section_name || fallbackCategory).filter(Boolean));
  for (const c of cats) await bumpCategoryStat(env.ALERT_STATE, "digest", c);
}

// ---- durable per-run receipt (ALERT_STATE) ---------------------------------
// Digest operational keys live under sendcount:/seen:/lastsent:/sent:/digest:run:* /
// digest:daylog:* — deliberately disjoint from usage dual-write keys (stats:usage_*,
// stats:page_view, stats:catday:*, stats:alert_confirmed) so a list-prefix scan or
// exact get can never confuse a page-view counter with a send cap or last-sent clock.
export const DIGEST_RUN_LATEST_KEY = "digest:run:latest";
export { OPS_ALERT_TO } from "./operator_notification.mjs";

export function digestRunDayKey(day) {
  return `digest:run:${day}`;
}
export { digestDayLogKey };

/** District and mandate (obligations lens) presets are honest-absent: no all-empty weekly filler. */
export function subDigestDecision({ lens, freshCount, freq, lastSentDate, today, heartbeatDays } = {}) {
  if (lens === "district" || lens === "mandates" || lens === "obligations") {
    return { action: Number(freshCount) > 0 ? "match" : "none" };
  }
  return digestDecision({ freshCount, freq, lastSentDate, today, heartbeatDays });
}

/**
 * Canonical “Manage watches” destination: Following personal after session exchange.
 * Falls through to null so callers can use a prefs token link when no session token exists.
 */
export function followingManageUrl({ base = "https://api.cityscroll.org", sessionTok = null } = {}) {
  if (!sessionTok) return null;
  const next = "https://cityscroll.org/following/#your-following";
  const origin = String(base || "https://api.cityscroll.org").replace(/\/$/, "");
  return `${origin}/session?token=${encodeURIComponent(sessionTok)}&next=${encodeURIComponent(next)}`;
}

// Collapse one cron (or queue-consumer aggregate) into a public, low-cardinality receipt.
// A silent skip must leave a non-null skipped_reason — never an empty "looks like nothing ran."
export function summarizeDigestRun({ ranAt, day, live, mode, sentThisRun, sentToday, results = [], enqueued = 0 } = {}) {
  const tallies = {
    matched: 0,
    sent: 0,
    dry_run: 0,
    capped: 0,
    errors: 0,
    skipped_weekly: 0,
    skipped_quiet: 0,
    skipped_other: 0,
    enqueued: Number(enqueued) || 0,
  };
  // A config watch with no recipient can match rows but can never send, so its
  // match does not mean a send is still owed by this step.
  let sendableMatched = 0;
  for (const r of results) {
    if (!r || typeof r !== "object") continue;
    if (r.mode === "queue") {
      tallies.enqueued = Number(r.enqueued) || tallies.enqueued;
      continue;
    }
    if (r.error) { tallies.errors++; continue; }
    if (r.capped) tallies.capped++;
    const fresh = Number(r.new) || 0;
    const forecasts = Number(r.forecasts) || 0;
    if (fresh > 0 || forecasts > 0 || r.action === "match") {
      tallies.matched++;
      if (!("watch" in r) || r.email) sendableMatched++;
    }
    if (r.sent) tallies.sent++;
    else if (r.dryRun) tallies.dry_run++;
    else if (r.skipped === "weekly") tallies.skipped_weekly++;
    else if (r.action === "none") tallies.skipped_quiet++;
    else if (r.skipped || r.action === "weekly-empty" || r.action === "heartbeat") {
      // weekly-empty/heartbeat without send are counted above when dry/capped; remaining skips
      if (!r.capped && !r.dryRun) tallies.skipped_other++;
    } else if (!r.sent && !r.capped && underWantsSend(r)) {
      tallies.skipped_other++;
    }
  }
  // Prefer the live counters when present (inline path advances them); fall back to tallies.
  const sent = Number.isFinite(sentThisRun) ? sentThisRun : tallies.sent;
  const matched = tallies.matched;
  let skipped_reason = null;
  const fanoutContinued = results.some((result) => result?.continued === true);
  if (mode === "queue" && (tallies.enqueued > 0 || fanoutContinued) && sent === 0 && tallies.errors === 0 && sendableMatched === 0) {
    // Cron only enqueued, or handed the rest of the scan to a continuation —
    // consumers have not reported final outcomes yet. Matches on config
    // watches without a recipient do not end the wait.
    skipped_reason = "queue_pending";
  } else if (sent > 0) {
    skipped_reason = null;
  } else if (results.some((result) => result?.skipped === "shadow-hold")
    && results.every((result) => result?.mode === "queue" || result?.skipped === "shadow-hold")) {
    skipped_reason = "shadow_hold";
  } else if (tallies.errors > 0) {
    skipped_reason = "errors";
  } else if (tallies.capped > 0 && matched > 0) {
    skipped_reason = "capped";
  } else if (tallies.dry_run > 0) {
    skipped_reason = "dry_run";
  } else if (matched === 0 && tallies.skipped_quiet > 0) {
    skipped_reason = "all_quiet";
  } else if (matched === 0 && tallies.enqueued === 0 && results.length === 0) {
    skipped_reason = "no_subscriptions";
  } else if (matched === 0) {
    skipped_reason = "no_matches";
  } else {
    skipped_reason = "skipped";
  }
  return {
    ranAt: ranAt || new Date().toISOString(),
    day: day || null,
    live: !!live,
    mode: mode || "inline",
    matched,
    sent,
    sentToday: Number.isFinite(sentToday) ? sentToday : sent,
    enqueued: tallies.enqueued,
    skipped_reason,
    tallies,
    verdicts: tally(results.map((r) => verdictOf(r))),
  };
}

function underWantsSend(r) {
  return r.action === "match" || r.action === "heartbeat" || r.action === "weekly-empty" || (Number(r.new) || 0) > 0;
}

async function writeDigestRunReceipt(env, receipt) {
  if (!env?.ALERT_STATE || !receipt) return;
  try {
    const body = JSON.stringify(receipt);
    const puts = [env.ALERT_STATE.put(DIGEST_RUN_LATEST_KEY, body)];
    if (receipt.day) puts.push(env.ALERT_STATE.put(digestRunDayKey(receipt.day), body));
    await Promise.all(puts);
  } catch {
    // Receipt is observability, not load-bearing for delivery — never break the cron.
  }
}

// Per-subscription day log: which digests went out, which notices, and zero-match
// rows so quiet days stay visible. Fail-soft — never break the cron.
export async function writeDigestDayLog(env, dayLog) {
  if (!env?.ALERT_STATE || !dayLog?.day) return { ok: false, reason: "not-configured" };
  try {
    await env.ALERT_STATE.put(digestDayLogKey(dayLog.day), JSON.stringify(dayLog));
    return { ok: true };
  } catch {
    /* observability only */
    return { ok: false, reason: "write-failed" };
  }
}

export async function readDigestDayLog(env, day) {
  if (!env?.ALERT_STATE || !day) return null;
  try {
    const raw = await env.ALERT_STATE.get(digestDayLogKey(day));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function appendQueueDayLogEntry(env, day, jobResult) {
  if (!env?.ALERT_STATE || !day || !jobResult) return { ok: false, reason: "not-configured" };
  try {
    const entry = jobResult.kind === "rollup"
      ? toRollupDayLogEntry(jobResult, { day })
      : toDayLogEntry(jobResult, { day });
    if (!entry) return { ok: false, reason: "no-entry" };
    const key = digestDayLogKey(day);
    let existing = null;
    try { existing = JSON.parse((await env.ALERT_STATE.get(key)) || "null"); } catch { existing = null; }
    const merged = mergeDayLogEntry(existing, entry, {
      day,
      ranAt: new Date().toISOString(),
      live: true,
      mode: "queue",
    });
    await env.ALERT_STATE.put(key, JSON.stringify(merged));
    return { ok: true, dayLog: merged };
  } catch {
    /* observability only */
    return { ok: false, reason: "write-failed" };
  }
}

export async function readDigestRunReceipt(env) {
  if (!env?.ALERT_STATE) return null;
  try {
    const raw = await env.ALERT_STATE.get(DIGEST_RUN_LATEST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function readDigestRunReceiptForDay(env, day) {
  if (!env?.ALERT_STATE || !day) return null;
  try {
    const raw = await env.ALERT_STATE.get(digestRunDayKey(day));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function readDigestSendCount(env, day) {
  if (!env?.ALERT_STATE || !day) return null;
  try { return Number(await env.ALERT_STATE.get(`sendcount:${day}`)) || 0; } catch { return null; }
}

function priorUtcDay(now) {
  const day = new Date(now);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

async function announceDeliveryDiagnostic(env, day, evidence) {
  const observation = classifyDigestDeliveryState(evidence);
  // A deliberately empty log is a valid zero-send record. Only alert on a
  // missing/unverifiable log or on positive send evidence without its log.
  if (observation === "DAYLOG_RECORDED"
    || observation === "DELIVERY_STATE_UNVERIFIABLE"
    || (observation === "CRON_FIRED_NO_SEND" && evidence.dayLog)) return null;
  return announceDigestShadowDegrade(env, {
    contract: "digest-delivery-observation.v1",
    decision_id: `${day}:DELIVERY_${observation}`,
    run_day: day,
    evaluated_at: new Date().toISOString(),
    source_status: "DELIVERY_OBSERVATION",
    delivery_policy: "OBSERVABILITY_ONLY",
    fail_policy: "not_applicable",
    decision: observation,
    signal: "desk_loud",
    attention_status: "open",
    last_ready_run_day: null,
    ready_age_days: null,
    retry_attempts: 0,
    observation: `run receipt=${evidence.receipt ? "present" : "absent"}; sendcount=${evidence.sendcount ?? "unknown"}; daylog=${evidence.dayLog ? "present" : "absent"}`,
  });
}

async function stampQueueDeliveryObservation(env, day, jobResult, daylogWrite) {
  const receipt = await readDigestRunReceiptForDay(env, day);
  if (!receipt) return;
  const observation = daylogWrite.ok
    ? "DAYLOG_RECORDED"
    : (jobResult?.sent ? "SENT_WITHOUT_DAYLOG" : "CRON_FIRED_NO_SEND");
  await writeDigestRunReceipt(env, {
    ...receipt,
    delivery_observation: observation,
    daylog_write: daylogWrite.ok ? "ok" : "failed",
  });
}

// Queue consumers merge their final outcome into the day's receipt so a silent zero after
// fan-out cannot hide behind "queue_pending" forever.
async function recordQueueJobOutcome(env, day, jobResult) {
  if (!env?.ALERT_STATE || !day || !jobResult) return;
  try {
    const key = digestRunDayKey(day);
    let base = null;
    try { base = JSON.parse((await env.ALERT_STATE.get(key)) || "null"); } catch { base = null; }
    if (!base || typeof base !== "object") {
      base = {
        ranAt: new Date().toISOString(),
        day,
        live: true,
        mode: "queue",
        matched: 0,
        sent: 0,
        sentToday: await getSendCount(env, day),
        enqueued: 0,
        skipped_reason: null,
        tallies: {
          matched: 0, sent: 0, dry_run: 0, capped: 0, errors: 0,
          skipped_weekly: 0, skipped_quiet: 0, skipped_other: 0, enqueued: 0,
          jobs_done: 0,
        },
        verdicts: tally([]),
      };
    }
    const t = base.tallies || (base.tallies = {});
    t.jobs_done = (Number(t.jobs_done) || 0) + 1;
    if (jobResult.error) t.errors = (Number(t.errors) || 0) + 1;
    else {
      const fresh = Number(jobResult.new) || 0;
      const forecasts = Number(jobResult.forecasts) || 0;
      if (fresh > 0 || forecasts > 0 || jobResult.action === "match") t.matched = (Number(t.matched) || 0) + 1;
      if (jobResult.capped) t.capped = (Number(t.capped) || 0) + 1;
      if (jobResult.sent) t.sent = (Number(t.sent) || 0) + 1;
      else if (jobResult.dryRun) t.dry_run = (Number(t.dry_run) || 0) + 1;
      else if (jobResult.skipped === "weekly") t.skipped_weekly = (Number(t.skipped_weekly) || 0) + 1;
      else if (jobResult.action === "none") t.skipped_quiet = (Number(t.skipped_quiet) || 0) + 1;
      else if (!jobResult.sent && !jobResult.skipped) t.skipped_other = (Number(t.skipped_other) || 0) + 1;
    }
    const verdicts = base.verdicts && typeof base.verdicts === "object"
      ? normalizeTally(base.verdicts)
      : tally([]);
    const verdict = verdictOf(jobResult);
    if (verdict) verdicts[verdict.class] = (Number(verdicts[verdict.class]) || 0) + 1;
    base.verdicts = verdicts;
    base.matched = Number(t.matched) || 0;
    base.sent = Number(t.sent) || 0;
    base.sentToday = await getSendCount(env, day);
    base.updatedAt = new Date().toISOString();
    // Re-derive skipped_reason from the aggregate so /stats always has an explicit reason.
    if (base.sent > 0) base.skipped_reason = null;
    else if ((Number(t.errors) || 0) > 0) base.skipped_reason = "errors";
    else if ((Number(t.capped) || 0) > 0 && base.matched > 0) base.skipped_reason = "capped";
    else if ((Number(t.dry_run) || 0) > 0) base.skipped_reason = "dry_run";
    else if (base.matched === 0 && (Number(t.skipped_quiet) || 0) > 0) base.skipped_reason = "all_quiet";
    else if (base.matched === 0) base.skipped_reason = "no_matches";
    else base.skipped_reason = "skipped";
    // Clear queue_pending once any job has finished reporting.
    if (base.skipped_reason === "queue_pending") base.skipped_reason = "no_matches";
    const body = JSON.stringify(base);
    await Promise.all([
      env.ALERT_STATE.put(key, body),
      env.ALERT_STATE.put(DIGEST_RUN_LATEST_KEY, body),
    ]);
  } catch {
    /* observability only */
  }
}

const SODA = "https://data.cityofnewyork.us/resource/dg92-zbpx.json";
const REQ_URL = (id) => `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}`;
// A gateway timeout at the source is ordinary weather, not a fault of ours. The read gets a
// budget rather than a single retry: three attempts with a widening pause, bounded by a wall
// clock so one unwell source can never stall the whole digest run behind it.
const RETRYABLE_SODA_STATUSES = TRANSIENT_UPSTREAM_STATUSES;
const SODA_RETRY_DELAYS_MS = Object.freeze([250, 1000]);
// Static source-wide watches can take tens of seconds even when the source is healthy.
// Keep their complete read bounded without treating the short retry backoff as a read limit.
const SODA_RETRY_BUDGET_MS = 60_000;

// A clean rehearsal describes today's sources. It cannot approve a backlog release.
// Queue retries can arrive independently of cron and must check the durable marker too.
async function requireRecoveryClear(env, hold, live) {
  if (!hold?.catch_up_required && !live && env.ALERTS_LIVE !== "true" && env.WRANGLER_ENV !== "production") return;
  const status = hold?.pending_catch_up_status;
  if (hold?.catch_up_required || (status != null && status !== "absent")
      || (await readPendingDarkHold(env.ALERT_STATE)).status !== "absent") {
    throw new Error("digest recovery requires review before delivery");
  }
}

export async function runAlerts(env, watches = cfg.watches || [], options = {}) {
  if (options.capturePreviews || options.previewOnly) {
    options = { ...options, live: false, previewOnly: true, capturePreviews: true,
      forceInline: true, persist: false, advanceState: false, skipForecastingPipelines: true,
      suppressDryRunLogs: true };
  }
  const throwIfAborted = () => options.signal?.throwIfAborted?.();
  const reportProgress = async (progress) => {
    throwIfAborted();
    return options.onProgress?.(progress);
  };
  throwIfAborted();
  const FROM = env.ALERTS_FROM || "CityScroll <alerts@cityscroll.org>";
  const LIVE = options.live == null ? env.ALERTS_LIVE === "true" : options.live === true;
  const maxPerRun = Number(env.MAX_PER_RUN) || 25;            // most emails one cron firing may send
  const maxPerDay = Number(env.MAX_SENDS_PER_DAY) || 50;      // daily ceiling, kept below Resend's free 100/day
  const heartbeatDays = Number(env.HEARTBEAT_DAYS) || 14;     // quiet days before a daily sub gets a liveness ping
  const now = options.now == null ? new Date() : new Date(options.now);
  const day = now.toISOString().slice(0, 10);
  const priorDay = priorUtcDay(now);
  if (options.capturePreviews !== true && options.persist !== false) {
    await announceDeliveryDiagnostic(env, priorDay, {
      receipt: await readDigestRunReceiptForDay(env, priorDay),
      sendcount: await readDigestSendCount(env, priorDay),
      dayLog: await readDigestDayLog(env, priorDay),
    });
  }
  const shadowHold = options.shadowHoldState || (options.capturePreviews
    ? null
    : await resolveDigestShadowHold(env.DB, {
      now,
      persist: true,
      receiptStore: env.ALERT_STATE,
      darkDays: env.DIGEST_SHADOW_DARK_DAYS,
      alertEnv: env,
    }));
  if (!options.capturePreviews) await requireRecoveryClear(env, shadowHold, LIVE);
  const heldDigestIds = new Set(shadowHold?.active_digest_ids || []);
  const holdAllDigests = shadowHold?.delivery_policy === "ALL_DIGESTS_HELD";
  let sentToday = await getSendCount(env, day);
  let sentThisRun = 0;
  const results = [];

  // Refresh Checkbook renewal estimates and purge disabled MOCS plan caches.
  if (!options.skipForecastingPipelines) {
    try {
      await runMocsPlanPipeline(env);
      await runCheckbookPipeline(env, watches, iterateDigestSubscriptions(env));
    } catch (e) {
      console.error("alerts: forecasting pipelines error:", e);
    }
  }


  await reportProgress({ phase: "static_watches", evaluated_count: 0 });
  for (const w of watches) {
    throwIfAborted();
    const watchDigestId = `watch:${w.id}`;
    if (isDigestHeld(shadowHold, watchDigestId)) {
      results.push({
        watch: w.id,
        kind: "config_watch",
        skipped: "shadow-hold",
        action: "none",
        sent: false,
        holdContract: shadowHold.contract,
      });
      await reportProgress({ phase: "static_watches", evaluated_count: results.length });
      continue;
    }
    try {
      const rows = await runWatch(w);
      const seen = await getSeen(env, w.id);
      const fresh = dedupeFreshByContent(rows.filter((r) => r.request_id && !seen.has(r.request_id)));

      const { allow: underCap, capped } = capDecision({
        want: fresh.length > 0 && !!w.email,
        counts: { "per-run": sentThisRun, daily: sentToday },
        caps: { "per-run": maxPerRun, daily: maxPerDay },
      });
      const send = underCap && LIVE;

      let preview = null;
      let suppressed = null;
      if (underCap) {
        const subject = `CityScroll: ${fresh.length} new for "${w.label}"`;
        const html = digestHtml(w, fresh);
        const listUnsub = listUnsubscribe(FROM, w.id);
        const payload = emailPayload(env, FROM, w.email, subject, html, listUnsub);
        if (options.capturePreviews) {
          preview = { subject, html, listUnsubscribe: listUnsub || null };
        }
        // Known-suppressed recipients get no digest attempt; the row stays visible below.
        const suppression = send ? await deliveryHoldForSend(env, w.email) : null;
        if (send && suppression) {
          suppressed = suppression;
        } else if (send) {
          const providerAccepted = await sendEmail(env, FROM, w.email, subject, html, listUnsub);
          if (providerAccepted && options.advanceState !== false) {
            await recordConfirmedWatchSend(env, {
              key: w.id,
              day,
              seenId: w.id,
              seenIds: rows.map((r) => r.request_id).filter(Boolean),
            });
          }
          sentThisRun++; sentToday++;
          await setSendCount(env, day, sentToday);
          await bumpStatAllTime(env.ALERT_STATE, "digest");
          await bumpHistDay(env.ALERT_STATE, "digest", now);
          await bumpDigestCategories(env, fresh, w.type);
          emitUsageEvent(env, { event: "digest_sent", lens: w.type, surface: "email" });
        } else {
          // ALERTS_LIVE dry-run: render full payload, never call Resend / never bump counters.
          if (!options.suppressDryRunLogs) logDryRunEmail(payload);
          if (options.simulateDryRunCounters) { sentThisRun++; sentToday++; }
        }
      }

      results.push({
        watch: w.id,
        ...(options.capturePreviews ? { previewId: `watch:${w.id}` } : {}),
        lens: w.type || null,
        queryLabel: w.label || w.id,
        email: w.email || null,
        emailRedacted: w.email ? redactEmail(w.email) : null,
        found: rows.length,
        new: fresh.length,
        noticeIds: fresh.map((r) => r.request_id).filter(Boolean).slice(0, 100),
        action: fresh.length > 0 ? "match" : "none",
        zeroMatch: fresh.length === 0,
        sent: send && !suppressed,
        capped,
        dryRun: underCap && !LIVE,
        ...(suppressed ? { skipped: "recipient-suppressed", suppression: suppressed } : {}),
        ...(preview ? { preview } : {}),
      });
    } catch (e) {
      results.push({
        watch: w.id,
        ...(options.capturePreviews ? { previewId: watchDigestId } : {}),
        error: String(e?.message || e),
        ...upstreamResultFields(e),
      });
    }
    await reportProgress({ phase: "static_watches", evaluated_count: results.length });
  }

  // ---- replay confirmed subscriptions from SUBS KV (the self-serve path) ----
  // Account-level rollup: when an email has >1 active watch, one consolidated email
  // (sections per watch). One rollup email = one send unit. Single-watch emails keep
  // the per-watch path. Paused watches are skipped for delivery (still listed in prefs).
  //
  // Two delivery modes:
  //   inline (default): group by email, process rollup or single per account.
  //   queue  (QUEUE_DIGESTS="true" + DIGEST_QUEUE bound): one job per account
  //   (type rollup | sub); the DAILY cap remains the hard spend ceiling.
  const today = day;
  const isMonday = now.getUTCDay() === 1;
  const ctx = {
    FROM, LIVE, heartbeatDays, today, isMonday, now,
    counts: () => ({ "per-run": options.queueCapSemantics ? 0 : sentThisRun, daily: sentToday }),
    caps: { "per-run": maxPerRun, daily: maxPerDay },
    onSent: async () => { sentThisRun++; sentToday++; await setSendCount(env, day, sentToday); },
    onDryRun: options.simulateDryRunCounters ? async () => { sentThisRun++; sentToday++; } : null,
    capturePreviews: options.capturePreviews === true,
    previewOnly: options.previewOnly === true,
    suppressDryRunLogs: options.suppressDryRunLogs === true,
    advanceState: options.advanceState,
    heldDigestIds,
    holdAllDigests,
    holdContract: shadowHold?.contract || null,
  };
  let mode = "inline";
  let enqueued = 0;
  await reportProgress({ phase: "subscription_inventory", evaluated_count: results.length });
  await reportProgress({ phase: "account_builds", evaluated_count: results.length });
  if (!options.skipSubscriptions && !options.forceInline && env.QUEUE_DIGESTS === "true" && env.DIGEST_QUEUE) {
    mode = "queue";
    const enqueue = options.enqueueJobs || ((eligible, enqueueOptions) => enqueueDigestJobs(env, eligible, {
      ...enqueueOptions,
      onBatch: (progress) => reportProgress({
        phase: "queue_fanout",
        evaluated_count: results.length,
        enqueued: progress.enqueued,
      }),
    }));
    // Subscription reads stay outside the queue-send deadline. A slice that
    // cannot finish the inventory queues one continuation instead of holding
    // the scheduled step open for every subscriber.
    const fanout = await advanceDigestQueueFanout(env, {
      day: today,
      readOnly: options.capturePreviews === true,
      readLimit: options.fanoutReadLimit,
      budgetMs: options.fanoutBudgetMs,
      shadowHold,
      signal: options.signal,
      nowMs: options.nowMs,
      onHeld: ({ job }) => {
        results.push({
          sub: "digest:held",
          kind: job.type === "rollup" ? "rollup" : "subscription",
          skipped: "shadow-hold",
          action: "none",
          sent: false,
          holdContract: shadowHold.contract,
        });
      },
      enqueue,
    });
    enqueued = fanout.enqueued;
    results.push({ mode: "queue", enqueued, ...(fanout.continued ? { continued: true } : {}) });
  } else {
    const allSubs = options.skipSubscriptions ? [] : await listDigestSubscriptions(env, { readOnly: options.capturePreviews === true });
    const byEmail = groupSubsByEmail(allSubs);
    for (const [, list] of byEmail) {
      throwIfAborted();
      const active = list.filter(isWatchActive);
      if (active.length === 0) continue;
      if (shouldRollup(list)) {
        results.push(await processAccountRollup(env, active, ctx));
      } else {
        results.push(await processOneSub(env, active[0], ctx));
      }
      if (results.length % 10 === 0) await reportProgress({ phase: "account_builds", evaluated_count: results.length });
    }
  }

  await reportProgress({ phase: "builders_complete", evaluated_count: results.length });
  const deferred = results.filter((r) => r.capped).length;
  if (deferred) console.warn(`alerts: ${deferred} watch(es) deferred by send caps (perRun=${maxPerRun}, perDay=${maxPerDay})`);
  const ranAt = now.toISOString();
  let receipt = summarizeDigestRun({
    ranAt, day, live: LIVE, mode, sentThisRun, sentToday, results, enqueued,
  });
  if (options.persist !== false) await writeDigestRunReceipt(env, receipt);
  // Day log carries per-sub notice ids + zero-match rows for the ops dashboard.
  // Queue mode only has the fan-out stub here; consumers append via mergeDayLogEntry.
  let dayLogWrite = { ok: false, reason: "not-persisted" };
  let dayLog = null;
  if (options.persist !== false) {
    if (mode !== "queue") {
      dayLog = buildDayLog({
        day,
        ranAt,
        live: LIVE,
        mode,
        results,
        shadowHoldDecision: shadowHold?.degraded_receipt || null,
      });
      dayLogWrite = await writeDigestDayLog(env, dayLog);
    } else {
      // Seed an empty/queue daylog so the day is present even before consumers finish.
      dayLog = buildDayLog({
        day,
        ranAt,
        live: LIVE,
        mode,
        results: [],
        shadowHoldDecision: shadowHold?.degraded_receipt || null,
      });
      dayLogWrite = await writeDigestDayLog(env, dayLog);
    }
    receipt = {
      ...receipt,
      delivery_observation: receipt.skipped_reason === "queue_pending"
        ? "QUEUE_PENDING"
        : classifyDigestDeliveryState({ receipt, sendcount: sentToday, dayLog: dayLogWrite.ok ? dayLog : null }),
      daylog_write: dayLogWrite.ok ? "ok" : "failed",
    };
    await writeDigestRunReceipt(env, receipt);
    await announceDeliveryDiagnostic(env, day, {
      receipt,
      sendcount: sentToday,
      dayLog: dayLogWrite.ok ? dayLog : null,
    });
  }
  const summary = {
    ranAt,
    live: LIVE,
    sentThisRun,
    sentToday,
    caps: { perRun: maxPerRun, perDay: maxPerDay },
    shadowHold: shadowHold ? {
      contract: shadowHold.contract,
      source_status: shadowHold.source_status,
      delivery_policy: shadowHold.delivery_policy,
      active_count: heldDigestIds.size,
      hold_all: holdAllDigests,
      expires_at: shadowHold.expires_at,
      degraded_receipt: shadowHold.degraded_receipt || null,
    } : null,
    shadowRecovery: null,
    receipt,
    results,
  };
  const logSummary = options.capturePreviews
    ? { ...summary, results: results.map(({ preview: _preview, ...result }) => result) }
    : summary;
  if (!options.suppressDryRunLogs) {
    console.log("alerts run:", JSON.stringify({
      ...logSummary,
      results: (logSummary.results || []).map(maskDigestResultForLog),
    }));
  }
  return summary;
}

// One subscription, end to end: compile → fetch → forecasts → confidence decision →
// cap check → send → bookkeeping. ctx supplies identity, caps, counters, and clock so
// the inline loop and the queue consumer share this logic exactly.
//
// For multi-watch accounts use processAccountRollup() instead — one email, one send unit.
async function normalizeWatchIdentity(s) {
  if (!s || typeof s !== "object") return s;
  const { record } = await ensureSubscriptionIdentity(s, s.key);
  return { ...s, ...record };
}

async function enqueueNormalSection(env, s, section, rows, ctx, kind) {
  if (ctx.previewOnly || !env.DB || !s?.watch_id || !s?.subscriber_id || section?.status !== SECTION_STATUS.SUCCESS) return null;
  try {
    return await enqueueEvaluatedSection(env.DB, {
      lens: s.lens,
      kind,
      status: SECTION_STATUS.SUCCESS,
      freshRows: rows,
      sourceObservedAt: ctx.now || ctx.today,
      owedOrigin: "normal-evaluation",
    }, {
      watchId: s.watch_id,
      subscriberId: s.subscriber_id,
      sourceObservedAt: ctx.now || ctx.today,
      now: ctx.now || ctx.today,
      queryRevision: s.query_revision || queryRevisionForFilter(s.filter),
    });
  } catch (error) {
    // The existing digest remains operational during a staged schema rollout or
    // a transient outbox write failure. The section result records the diagnostic;
    // it is never treated as a delivered watermark.
    return { status: SECTION_STATUS.FAILED, error: String(error?.message || error), enqueued: 0, attempted: 0, item_ids: [] };
  }
}

async function owedForSubscriber(env, subscriberId) {
  if (!env.DB || !subscriberId) return [];
  try { return await listAllOwedItems(env.DB, subscriberId); } catch { return []; }
}

function acceptedOutboxItems(sections) {
  return sections.flatMap((section) => sectionWantsSend(section) && !section.error && !section.skipped
    ? (Array.isArray(section.outboxItems) ? section.outboxItems : [])
    : []);
}

async function reserveOutboxForAccount(env, sections, subscriberId, ctx, wantSend) {
  if (!env.DB || !subscriberId || !wantSend || !ctx.LIVE) return null;
  try {
    const eligibleCount = acceptedOutboxItems(sections).length;
    return await reserveDeliveryOccasion(env.DB, subscriberId, ctx.today, ctx.now || ctx.today, null, eligibleCount);
  } catch { return null; }
}

async function finalizeOutboxDelivery(env, reservation, subscriberId, ctx, items, accepted, partialError) {
  if (!reservation || !env.DB) return null;
  try {
    if (!accepted) {
      await failDelivery(env.DB, {
        subscriberId, scheduledDay: ctx.today, deliveryId: reservation.deliveryId,
        error: partialError || { message: "provider rejected delivery" },
      });
      return { status: "failed", deliveredCount: 0 };
    }
    return await finalizeAcceptedDelivery(env.DB, {
      subscriberId,
      scheduledDay: ctx.today,
      deliveryId: reservation.deliveryId,
      items,
      acceptedAt: ctx.now || ctx.today,
      providerMessageId: accepted.id || accepted.message_id || null,
      status: partialError ? "partial_error" : "sent",
      error: partialError,
      eligibleCount: items.length,
    });
  } catch (error) {
    // Provider acceptance is still true, but a failed ledger commit must not
    // fabricate delivered rows. The reserved occasion prevents a duplicate
    // same-day send; the owed rows remain visible for reconciliation.
    return { status: "ledger_error", deliveredCount: 0, error: String(error?.message || error) };
  }
}

const INTENT_TO_AWARD_NOTICE_TYPE = "Intent to Award";
const INTENT_SECTION_HEADING = "Intent to award · Challenge window";

function isIntentNoticeRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.notice_role === "intent_to_award") return true;
  const type = String(row.type_of_notice_description || row.type_of_notice || "").trim();
  return type === INTENT_TO_AWARD_NOTICE_TYPE;
}

function isOpenIntentNoticeRow(row, today) {
  if (!isIntentNoticeRow(row)) return false;
  const due = String(row.due_date || "").trim();
  return Boolean(due) && due > String(today || "");
}

function formatIntentResponseDate(dueDate) {
  const raw = String(dueDate || "").trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
  if (!match) return "";
  const date = new Date(`${match[1]}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return match[1];
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "long",
    timeZone: "America/New_York",
  }).format(date);
}

function intentPlainSentence(dueDate) {
  const formatted = formatIntentResponseDate(dueDate);
  return formatted
    ? `The agency plans to award this without a bid, and you have until ${formatted} to tell the agency you can do the work.`
    : "The agency plans to award this without a bid; contact the agency buyer named on the notice to tell them you can do the work.";
}

function intentUpperDueDate(filter, todayISO) {
  if (filter?.closingWeek) return closingWeekEndISO(todayISO);
  if (filter?.months) {
    const base = new Date(`${String(todayISO || "").slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(base.getTime())) return null;
    base.setUTCMonth(base.getUTCMonth() + Number(filter.months));
    return base.toISOString().slice(0, 10);
  }
  return null;
}

function intentRowMatchesKeywords(row, keywords) {
  if (!keywords.length) return true;
  const hay = [
    row.short_title,
    row.agency_name,
    row.category_description,
    row.additional_description_1,
    row.vendor_name,
    row.pin,
    row.selection_method_description,
  ].filter(Boolean).join(" ").toLowerCase();
  return keywords.every((kw) => hay.includes(kw));
}

function matchOpenIntentRow(row, sub, todayISO) {
  if (!isOpenIntentNoticeRow(row, todayISO)) return null;
  const f = (sub && sub.filter) || {};
  if (f.category && String(row.category_description || "") !== String(f.category)) return null;
  const agencyScope = moneyAgencyScope(f);
  if (agencyScope.status === "unsupported") return null;
  if (agencyScope.status === "ok") {
    if (!agencyScope.matches({ agency_name: row.agency_name })) return null;
  } else if (f.agency) {
    if (!String(row.agency_name || "").toLowerCase().includes(String(f.agency).toLowerCase())) return null;
  }
  const upperDue = intentUpperDueDate(f, todayISO);
  if (upperDue && String(row.due_date || "").slice(0, 10) > upperDue) return null;
  if (f.text_query != null) {
    const decision = decideProcurementTextQuery(row, f.text_query, projectProcurementNoticeFields);
    if (!decision?.match) return null;
    return { ...row, text_query_evidence: decision.evidence, notice_role: "intent_to_award" };
  }
  const keywords = (Array.isArray(f.keywords) ? f.keywords : [])
    .map((kw) => String(kw || "").trim().toLowerCase())
    .filter(Boolean);
  if (!intentRowMatchesKeywords(row, keywords)) return null;
  return { ...row, notice_role: "intent_to_award" };
}

function mergeOpenIntentRows(baseRows, intentRows, { idField = "digest_id" } = {}) {
  const openIntent = (Array.isArray(intentRows) ? intentRows : [])
    .map((row) => {
      const id = row[idField] || row.request_id || row.digest_id || null;
      return {
        ...row,
        ...(id && !row[idField] ? { [idField]: id } : {}),
        notice_role: "intent_to_award",
      };
    });
  if (!openIntent.length) return baseRows;
  const base = Array.isArray(baseRows) ? baseRows : [];
  return mergeSolicitationCoverageRows(base, openIntent, {
    idField,
    cap: base.length + openIntent.length,
  });
}

function appendWatchTransitionRows(rows, fresh, idField) {
  const transitionRows = rows.filter(
    (row) => row.property_watch?.transition || row.procurement_process_watch?.transition,
  );
  if (!transitionRows.length) return fresh;
  return mergeSolicitationCoverageRows(fresh, transitionRows, {
    idField,
    cap: fresh.length + transitionRows.length,
  });
}

async function appendMatchingOpenIntentRows(env, s, ctx, q, loaded, { sodaLimit = null, warnLabel = "alerts" } = {}) {
  if (s.lens !== "money" || q?.kind !== "rfp" || s.filter?.procurement_id || s.filter?.geographies?.length) {
    return loaded;
  }
  if (loaded.evaluation?.status === TEXT_QUERY_EVAL_STATUS.unavailable) return loaded;

  let rawIntentRows = [];
  let queriedD1 = false;
  if (env.DB) {
    try {
      const fresh = s.filter?.text_query ? true : await isMirrorFresh(env.DB, ctx.today);
      if (fresh) {
        const d1Rows = await queryOpenIntentNoticeRows(env.DB, ctx.today);
        rawIntentRows = d1Rows.map(toDigestRow);
        queriedD1 = true;
      }
    } catch (intentError) {
      console.warn(`${warnLabel}: intent-to-award D1 read failed:`, String(intentError?.message || intentError));
    }
  }
  if (!queriedD1 && !s.filter?.text_query
    && typeof q.params?.["$where"] === "string"
    && q.params["$where"].includes("type_of_notice_description='Solicitation'")) {
    const compiled = sodaLimit != null ? {
      ...q,
      params: { ...q.params, "$limit": String(sodaLimit) },
    } : q;
    const intentQuery = {
      ...compiled,
      params: {
        ...compiled.params,
        "$where": compiled.params["$where"].replace(
          "type_of_notice_description='Solicitation'",
          "type_of_notice_description='Intent to Award'",
        ),
      },
      recentParams: null,
      mergeRows: null,
    };
    try {
      rawIntentRows = await rowsForCompiledQuery(intentQuery, env);
    } catch (intentError) {
      console.warn(`${warnLabel}: intent-to-award SODA fetch failed:`, String(intentError?.message || intentError));
    }
  }

  const matchedIntent = rawIntentRows
    .map((row) => matchOpenIntentRow(row, s, ctx.today))
    .filter(Boolean);
  if (!matchedIntent.length) return loaded;
  return {
    ...loaded,
    rows: mergeOpenIntentRows(loaded.rows || [], matchedIntent, { idField: q.idField }),
  };
}

async function loadWatchRows(env, s, ctx, q, { sodaLimit = null, warnLabel = "alerts" } = {}) {
  // Prefer the run's injected instant so calendar-day eligibility matches
  // preparation; fall back to the civic day string when no instant is set.
  const selectionClock = ctx.now || ctx.nowMs || ctx.today;
  if (s.filter?.text_query && textQueryEvaluationSupported(s.lens)) {
    const evaluation = await evaluateAdmittedTextQueryWatch({
      db: env.DB || null,
      snapshot: getProcurementDigestSnapshot(),
      env,
      sub: s,
      todayISO: ctx.today,
      limit: Number(sodaLimit) || 25,
      clock: selectionClock,
    });
    return {
      rows: evaluation.rows || [],
      usedD1: evaluation.retrieval === "legacy_like" || evaluation.retrieval === "legacy_like_fts_absent",
      evaluation,
    };
  }

  let rows;
  let usedD1 = false;
  if (env.DB && !OFF_MIRROR_LENSES.has(s.lens) && !s.filter?.geographies?.length) {
    try {
      const fresh = await isMirrorFresh(env.DB, ctx.today);
      if (fresh) {
        const d1 = compileSub_d1(s, ctx.today);
        if (d1?.opts && !d1.unsupported && !d1.nativeReader) {
          const { sql, params } = buildNoticesQuery(d1.opts);
          const res = await env.DB.prepare(sql).bind(...params).all();
          let mapped = (res.results ?? []).map(toDigestRow);
          if (d1.postFilter) mapped = mapped.filter(d1.postFilter);
          if (d1.coverageOpts) {
            const coverage = buildNoticesQuery(d1.coverageOpts);
            const coverageRes = await env.DB.prepare(coverage.sql).bind(...coverage.params).all();
            let recent = (coverageRes.results ?? []).map(toDigestRow);
            if (d1.postFilter) recent = recent.filter(d1.postFilter);
            mapped = mergeSolicitationCoverageRows(mapped, recent, {
              idField: q.idField,
              cap: Number(sodaLimit) > 0 ? Number(sodaLimit) * 2 : SOLICITATION_COVERAGE_CAP,
            });
          }
          rows = mergeCompiledRows(q, mapped);
          usedD1 = true;
        }
      }
    } catch (e) {
      console.warn(`${warnLabel}: D1 fast path failed, falling back to SODA:`, String(e?.message || e));
    }
  }
  if (!usedD1) {
    const compiled = sodaLimit != null ? {
      ...q,
      params: { ...q.params, "$limit": String(sodaLimit) },
      recentParams: q.recentParams ? { ...q.recentParams, "$limit": String(sodaLimit) } : q.recentParams,
      coverageCap: Number(sodaLimit) * 2,
    } : q;
    try {
      rows = await rowsForCompiledQuery(compiled, env);
    } catch (error) {
      if (error?.code === LAND_GEOGRAPHY_ARTIFACT_UNAVAILABLE
        || error?.name === "RouteReadModelUnavailable"
        || /land geography artifact unavailable/i.test(String(error?.message || error))) {
        return {
          rows: [],
          usedD1: false,
          evaluation: {
            status: "unavailable",
            code: LAND_GEOGRAPHY_ARTIFACT_UNAVAILABLE,
            reason: String(error?.message || error),
          },
        };
      }
      throw error;
    }
    if (q.postFilter && s.lens !== "property") rows = rows.filter(q.postFilter);
  }
  return { rows, usedD1, evaluation: null };
}

export async function processOneSub(env, s, ctx) {
  s = await normalizeWatchIdentity(s);
  const digestId = await digestShadowId("digest", s.key);
  const previewId = ctx.capturePreviews ? digestId : null;
  if (ctx.holdAllDigests || ctx.heldDigestIds?.has(digestId)) {
    return {
      sub: s.key,
      kind: "subscription",
      skipped: "shadow-hold",
      action: "none",
      sent: false,
      holdContract: ctx.holdContract,
    };
  }
  try {
    if (isTestSubscriber(s)) return { sub: s.key, skipped: "developer-test", kind: "subscription" };
    if (s.paused) return { sub: s.key, skipped: "paused", kind: "subscription" };
    if (s.freq === "weekly" && !ctx.isMonday) return { sub: s.key, skipped: "weekly", kind: "subscription" };
    // Award-arrival watches are one-notice, one-shot-per-award content, not a standing notices
    // query — they never run through compileSub()/digestDecision()'s heartbeat/weekly-empty
    // logic (a "still nothing" ping would contradict the whole point of a silent watch). See
    // processAwardSub() below.
    if (s.lens === "award") return processAwardSub(env, s, ctx);
    // Money/entity deliveries merge the procurement digest snapshot; load it
    // lazily (off the Worker startup path — error 10021) before compileSub reads
    // it. Other lenses never trigger the ~11MB parse into the request heap.
    if (s.lens === "money" || s.lens === "entity") await ensureProcurementDigestSnapshot();
    const q = compileSub(s, ctx.today);
    if (!q) return { sub: s.key, skipped: `lens:${s.lens}` };
    const matterDispatch = d1DispatchExactCouncilMatter(s);
    if (matterDispatch?.unsupported) return { sub: s.key, skipped: "unsupported-scope", kind: "subscription" };
    if (matterDispatch?.nativeReader && !matterWatchDeliveryEnabled(env)) {
      return { sub: s.key, skipped: "feature-gated", kind: "council-matter" };
    }

    const forecasts = Object.hasOwn(s.filter || {}, "judge") ? [] : await matchForecasts(env, s, ctx.today, ctx);

    // D1 fast path: use the notices mirror when DB is bound and its cursor is within 2 days
    // of today (mirror is fresh). Falls back to the live-SODA path on any failure or when the
    // mirror is stale — graceful degradation per the mission rule.
    // land/ZAP lenses are NOT in the D1 mirror and always use the SODA path (explicit, not accidental).
    const loaded = await appendMatchingOpenIntentRows(
      env,
      s,
      ctx,
      q,
      await loadWatchRows(env, s, ctx, q, { warnLabel: "alerts" }),
      { warnLabel: "alerts" },
    );
    if (loaded.evaluation?.status === TEXT_QUERY_EVAL_STATUS.unavailable) {
      return {
        sub: s.key,
        skipped: "text-query-unavailable",
        kind: "subscription",
        textQueryEvaluation: loaded.evaluation,
      };
    }
    if (loaded.evaluation?.code === LAND_GEOGRAPHY_ARTIFACT_UNAVAILABLE
      || (loaded.evaluation?.status === "unavailable" && q.landGeographyWatch)) {
      return {
        sub: s.key,
        skipped: "land-geography-artifact-unavailable",
        kind: "subscription",
        evaluation: loaded.evaluation,
      };
    }
    if (loaded.evaluation?.status === TEXT_QUERY_EVAL_STATUS.incomplete && !(loaded.rows || []).length) {
      return {
        sub: s.key,
        skipped: "text-query-incomplete",
        kind: "subscription",
        textQueryEvaluation: loaded.evaluation,
      };
    }
    let rows = loaded.rows;
    // Narrowing counts only — nothing below reads the funnel to decide anything.
    const funnel = emptyFunnel();
    funnel.source_candidates = rows.length;
    if (Object.hasOwn(s.filter || {}, "judge")) {
      rows = await judgeWatchRows(env.WATCH_ROW_JUDGE, s.filter.judge, rows);
      if (!rows) {
        funnel.judge_unavailable = 1;
        return {
          sub: s.key, ...(previewId ? { previewId } : {}), kind: "subscription",
          skipped: "judge-unavailable", freq: s.freq, selection_funnel: normalizeFunnel(funnel),
        };
      }
      funnel.judge_rejected = funnel.source_candidates - rows.length;
    }
    rows = rows.filter((row) => rowAfterDeliveryNotBefore(s, row));
    funnel.delivery_authorized = rows.length;
    const seen = await getSeen(env, s.key);
    let propertyStageSeenIds = [];
    if (s.lens === "property") {
      const evaluated = evaluatePropertyWatch(rows, s.filter, seen, ctx.today);
      rows = evaluated.rows;
      propertyStageSeenIds = evaluated.markSeenIds;
    }
    // Procurement process transitions are an additive decoration on the same money
    // delivery rows: a later source-backed observation that advances the object's
    // known state. Never a timer, an expiry, or an absent record.
    let procurementProcessSeenIds = [];
    if (s.lens === "money") {
      const evaluated = evaluateProcurementProcessWatch(rows, seen);
      rows = evaluated.rows;
      procurementProcessSeenIds = evaluated.markSeenIds;
    }
    const rulesView = s.lens === "rules" ? await readJsonKv(env.ALERT_STATE, RULES_KV_KEY) : null;
    if (s.lens === "rules") {
      const hearingView = await hearingViewForAlertRows(env, rows);
      rows = attachMaterializedHearing(rows, hearingView);
    }
    funnel.lens_evaluated = rows.length;
    const reconciled = reconcileTemporalCandidates({ lens: s.lens, rows, seen, rulesView, idField: q.idField });
    reconciled.markSeenIds.push(...propertyStageSeenIds, ...procurementProcessSeenIds);
    reconciled.fresh = appendWatchTransitionRows(rows, reconciled.fresh, q.idField);
    funnel.watermark_fresh = reconciled.fresh.length;
    let fresh = dedupeFreshByContent(reconciled.fresh);
    funnel.content_deduped = fresh.length;

    if (ctx.injectCrash === "before-enqueue") throw new Error("injected-crash-before-enqueue");
    const outboxSection = {
      sub: s.key,
      subKey: s.key,
      lens: s.lens,
      queryLabel: describeFilter(s.lens, s.filter),
      status: SECTION_STATUS.SUCCESS,
      watchId: s.watch_id,
      filter: s.filter || {},
      kind: q.kind,
      freshRows: fresh,
      sourceRows: rows,
      new: fresh.length,
    };
    const enqueueRows = (s.lens === "rules" || q.kind === "council-matter") ? fresh : rows;
    outboxSection.outboxEnqueue = await enqueueNormalSection(env, s, outboxSection, enqueueRows, ctx, q.kind);
    if (ctx.injectCrash === "after-enqueue") throw new Error("injected-crash-after-enqueue");
    const owedAttach = attachOwedRows([outboxSection], await owedForSubscriber(env, s.subscriber_id));
    const owedDrain = owedDrainCheck(owedAttach);
    // Provider-submit cutoff: re-read the current expression before composing
    // or submitting. A stale query revision rebuilds membership; after the
    // provider accepts, there is no recall.
    const cutoff = await applyPreparedDigestQueryRevisionCutoff(env, [s], [outboxSection], ctx);
    s = cutoff.watches[0] || s;
    if (s?.deleted) {
      return { sub: s.key, skipped: "deleted", kind: "subscription" };
    }
    if (outboxSection.skipped === "judge-changed") {
      return { sub: s.key, kind: "subscription", skipped: outboxSection.skipped };
    }
    fresh = outboxSection.freshRows || fresh;
    // Forecasts are digest content too, and the rollup path counts them the same way.
    funnel.owed_drained = fresh.length + forecasts.length;
    const includedOutboxItems = acceptedOutboxItems([outboxSection]);

    // Search health: has this watch matched anything new lately? Judged from `fresh` alone (not
    // forecasts — those are a different kind of content), and recorded on the sub's own SUBS
    // record regardless of the send decision below, so email caps/quiet-heartbeat pacing never
    // distort the underlying "is the query itself still finding anything" signal.
    const matched = fresh.length > 0;
    const health = nextSearchHealth(s.health, matched, ctx.today);
    const healthStatus = searchHealthStatus({ health, createdAt: s.createdAt, today: ctx.today });
    if (ctx.advanceState !== false) await saveSubHealth(env, s, health);

    // Confidence: decide whether to break silence (a weekly check-in or a daily heartbeat) even
    // with no fresh notices, so a quiet inbox never looks like a broken alert. `since` = when we
    // last emailed this sub (falls back to signup), rendered as "since <date>".
    const since = (await getLastSent(env, s.key)) || s.createdAt || null;
    const effectiveCount = fresh.length + forecasts.length;
    const decision = subDigestDecision({ lens: s.lens, freshCount: effectiveCount, freq: s.freq, lastSentDate: since, today: ctx.today, heartbeatDays: ctx.heartbeatDays });

    const { allow: underCap, capped } = capDecision({
      want: (decision.action !== "none" || forecasts.length > 0) && !!s.email,
      counts: ctx.counts(),
      caps: ctx.caps,
    });
    // A digest is only built when the run is under cap, so items outside that are zero.
    funnel.items = underCap ? fresh.length + forecasts.length : 0;
    let send = underCap && ctx.LIVE;
    let reservation = null;
    let occasionReserved = false;
    let providerAccepted = null;
    let delivery = null;

    // Known-suppressed recipients get no digest attempt. Owed rows stay owed
    // (no reservation, no delivery marker) so they remain visible for
    // reconciliation if the suppression is ever lifted.
    const recipientSuppression = send ? await deliveryHoldForSend(env, s.email) : null;
    if (recipientSuppression) {
      return {
        sub: s.key,
        ...(previewId ? { previewId } : {}),
        kind: "subscription",
        lens: s.lens,
        queryLabel: describeFilter(s.lens, s.filter),
        email: s.email || null,
        emailRedacted: redactEmail(s.email),
        found: rows.length,
        new: fresh.length,
        noticeIds: fresh.map((r) => r[q.idField]).filter(Boolean).slice(0, 100),
        forecasts: forecasts.length,
        action: decision.action,
        zeroMatch: fresh.length === 0 && forecasts.length === 0 && decision.action === "none",
        skipped: "recipient-suppressed",
        suppression: recipientSuppression,
        sent: false,
        providerAccepted: false,
        capped,
        sendUnits: 0,
        selection_funnel: normalizeFunnel(funnel),
        owed_attach: owedAttach,
        owed_drain_check: owedDrain,
      };
    }

    let manageUrlPresent = false;
    let preview = null;
    if (underCap) {
      const label = describeFilter(s.lens, s.filter);
      const unsubUrl = await unsubLink(env, s.key);
      let subject, html;

      const lang = s.lang || "en";
      const hasActivity = fresh.length > 0 || forecasts.length > 0;
      // Never its own email — it only ever rides a digest that's sending anyway — and never
      // shown alongside a real match (matched===true always resets healthStatus.quiet to false).
      const healthNote = healthStatus.quiet
        ? searchHealthNoteHtml({ lang, quietDays: healthStatus.quietDays, url: alertsFixUrl(s.lens, s.filter, s.freq) })
        : "";
      // Pins-scoped magic-link token: every notice link carries it so a click
      // quietly recognizes the browser (session cookie) without a login form.
      // Manage watches lands on Following personal (canonical); prefs remains
      // the account-level cadence/email surface for token-only entry.
      const sessionTok = await issueEmailSessionToken(env, s.email);
      const base = env.CONFIRM_BASE || "https://api.cityscroll.org";
      const manageUrl = followingManageUrl({ base, sessionTok }) || await prefsLink(env, s.email);
      manageUrlPresent = !!manageUrl;
      if (hasActivity) {
        const freshLabel = fresh.length > 0 ? `${fresh.length} new` : "";
        const forecastLabel = forecasts.length > 0 ? `${forecasts.length} forecast(s)` : "";
        const parts = [freshLabel, forecastLabel].filter(Boolean).join(" & ");
        const catchUp = digestCoversBacklogWindow({ lastSentDate: since, today: ctx.today, freq: s.freq });
        // Opportunity-first subject (procurement-pursuit-decision, Card 1): a
        // money-lens watch with fresh procurement/City Record matches leads the
        // subject with the opportunity itself instead of a bare count/label.
        // Catch-up and every other lens keep their existing subject shape.
        const procurementAtoms = (!catchUp && s.lens === "money")
          ? fresh.map((row) => buildProcurementAlertAtom(row))
          : [];
        subject = procurementAtoms.length
          ? procurementAlertSubject({ atoms: procurementAtoms })
          : catchUp
            ? emailT(lang, "catch_up_subject", { n: fresh.length, date: shortDate(since), label })
            : `CityScroll: ${parts} — ${label}`;
        const keywords = Array.isArray(s.filter && s.filter.keywords) ? s.filter.keywords : [];
        // w12-12: carry this watch's own {lens, filter} into every notice link so the site can
        // re-render the same Matched-evidence + interpretation-echo the subscriber would see
        // running the watch themselves. null for a watch with nothing worth carrying (e.g. a
        // bare amount-only bigaward watch's minAmount alone still round-trips — see
        // encodeWatchFilter()) or a lens deep-links don't cover (rezone links straight to ZAP
        // below, never through here).
        const w = encodeWatchFilter(s.lens, s.filter);
        html = subDigestHtml(label, q.kind, fresh, unsubUrl, since, base, forecasts, lang, keywords, w, healthNote, sessionTok, manageUrl, ctx.today, catchUp, s.filter?.judge?.floor);
      } else {
        subject = decision.action === "weekly-empty"
          ? `CityScroll: nothing new this week — ${label}`
          : `CityScroll: still watching — ${label}`;
        html = quietHtml(label, decision.action, since, unsubUrl, lang, healthNote, manageUrl, s.filter?.judge?.floor);
      }
      const payload = emailPayload(env, ctx.FROM, s.email, subject, html, `<${unsubUrl}>`, true);
      if (ctx.capturePreviews) preview = { subject, html, listUnsubscribe: `<${unsubUrl}>` };
      if (send) {
        reservation = await reserveOutboxForAccount(env, [outboxSection], s.subscriber_id, ctx, true);
        if (reservation && !reservation.reserved) {
          send = false;
          occasionReserved = true;
        } else {
          if (reservation) {
            try { await markDeliveryAttempt(env.DB, includedOutboxItems, ctx.now || ctx.today); } catch { /* receipt is best effort */ }
          }
          try {
            providerAccepted = await sendEmail(env, ctx.FROM, s.email, subject, html, `<${unsubUrl}>`, true, {
              idempotencyKey: reservation?.deliveryId || null,
            });
          } catch (error) {
            if (reservation?.reserved) {
              try {
                delivery = await finalizeOutboxDelivery(env, reservation, s.subscriber_id, ctx, [], false, { message: String(error?.message || error) });
              } catch { /* preserve the provider error for queue retry */ }
            }
            throw error;
          }
          if (ctx.injectCrash === "after-provider-accept") {
            throw new Error("injected-crash-after-provider-accept");
          }
          if (providerAccepted && ctx.advanceState !== false) {
            await recordConfirmedWatchSend(env, {
              key: s.key,
              day: ctx.today,
              seenId: s.key,
              seenIds: seenIdsForDeliveredRows({
                fresh,
                idField: q.idField,
                extraIds: [...propertyStageSeenIds, ...procurementProcessSeenIds],
                reconciledIds: reconciled.markSeenIds,
              }),
            });
          }
          if (ctx.injectCrash === "before-receipt") {
            throw new Error("injected-crash-before-receipt");
          }
          delivery = reservation?.reserved
            ? await finalizeOutboxDelivery(env, reservation, s.subscriber_id, ctx, includedOutboxItems, providerAccepted, null)
            : null;
          await ctx.onSent();
        }
        if (providerAccepted && ctx.advanceState !== false) {
          await bumpStatAllTime(env.ALERT_STATE, "digest");
          await bumpHistDay(env.ALERT_STATE, "digest", new Date());
          if (fresh.length) await bumpDigestCategories(env, fresh, s.lens);
          emitUsageEvent(env, { event: "digest_sent", lens: s.lens, surface: "email" });
        }
      } else {
        // ALERTS_LIVE dry-run: render full payload, never call Resend / never bump counters.
        if (!ctx.previewOnly && !ctx.suppressDryRunLogs) logDryRunEmail(payload, !!s.filter?.judge);
        if (ctx.onDryRun) await ctx.onDryRun();
      }
    }

    // Multi-day lag after a delivery outage: stamp traffic_class so desk ops can exempt
    // day-scoped phantom_send without treating a normal daily match as recovery.
    // Resident copy names the coverage range when lastsent is older than one period.
    const lagRecovery = isMultiDayLagRecovery(since, ctx.today, fresh.length);
    return {
      sub: s.key,
      ...(previewId ? { previewId } : {}),
      kind: "subscription",
      lens: s.lens,
      queryLabel: describeFilter(s.lens, s.filter),
      email: s.email || null,
      emailRedacted: redactEmail(s.email),
      found: rows.length,
      new: fresh.length,
      noticeIds: fresh.map((r) => r[q.idField]).filter(Boolean).slice(0, 100),
      forecasts: forecasts.length,
      action: decision.action,
      traffic_class: lagRecovery ? "catch_up" : null,
      zeroMatch: fresh.length === 0 && forecasts.length === 0 && decision.action === "none",
      sent: !!providerAccepted && delivery?.status !== "ledger_error",
      providerAccepted: !!providerAccepted,
      deliveryStatus: delivery?.status || (occasionReserved ? "reserved" : null),
      physicalSendAmbiguous: Boolean(providerAccepted && delivery?.status === "ledger_error"),
      occasionReserved,
      dryRun: underCap && !ctx.LIVE,
      manageUrlPresent,
      capped,
      sendUnits: send || (underCap && !ctx.LIVE) ? 1 : 0,
      selection_funnel: normalizeFunnel(funnel),
      owed_attach: owedAttach,
      owed_drain_check: owedDrain,
      ...(preview ? { preview } : {}),
    };
  } catch (e) {
    return { sub: s.key, ...(previewId ? { previewId } : {}), kind: "subscription", error: String(e?.message || e), ...upstreamResultFields(e) };
  }
}

/**
 * Account-level digest rollup: evaluate every active watch for one email, then
 * send at most one consolidated HTML email. Counts as one send unit.
 *
 * Preference-center edits (pause/freq/keywords) take effect next cron because
 * this always reads the current SUBS records.
 */
export async function processAccountRollup(env, subs, ctx) {
  subs = await Promise.all((Array.isArray(subs) ? subs : []).map(normalizeWatchIdentity));
  const email = normalizeEmail(subs?.[0]?.email || "");
  const subscriberId = subs?.[0]?.subscriber_id || null;
  const accountId = accountLogId(email);
  const digestId = await digestShadowId("digest", (subs || []).map((sub) => sub.key).sort().join("|"));
  const previewId = ctx.capturePreviews ? digestId : null;
  if (ctx.holdAllDigests || ctx.heldDigestIds?.has(digestId)) {
    return {
      sub: accountId,
      kind: "rollup",
      email: email || null,
      emailRedacted: redactEmail(email),
      skipped: "shadow-hold",
      action: "none",
      sent: false,
      holdContract: ctx.holdContract,
    };
  }
  if (!email || !subs?.length) {
    return { sub: accountId, ...(previewId ? { previewId } : {}), kind: "rollup", skipped: "empty", email: email || null, emailRedacted: redactEmail(email) };
  }

  try {
    const sections = [];
    let manageUrlPresent = false;
    let preview = null;
    for (const s of subs) {
      if (!isWatchActive(s)) {
        sections.push({
          sub: s.key,
          subKey: s.key,
          lens: s.lens,
          queryLabel: describeFilter(s.lens, s.filter),
          filter: s.filter || {},
          skipped: "paused",
          new: 0,
          forecasts: 0,
          action: "none",
        });
        continue;
      }
      sections.push(await evaluateSubSection(env, s, ctx));
    }

    const owed = await owedForSubscriber(env, subscriberId);
    for (const section of sections) {
      const watch = subs.find((s) => s.key === section.subKey);
      section.watchId = watch?.watch_id || null;
      section.filter = watch?.filter || section.filter || {};
    }
    sections.push(...await historicalDistrictOwedSections(owed, subs));
    const watchCount = sections.filter((section) => !section.historicalOwed).length;
    const owedAttach = attachOwedRows(sections, owed);
    const owedDrain = owedDrainCheck(owedAttach);
    // Provider-submit cutoff: last current-revision read after evaluation and
    // attach, immediately before composing the provider payload and reserving
    // the occasion. Stale content is rebuilt; accepted messages are not recalled.
    const cutoff = await applyPreparedDigestQueryRevisionCutoff(env, subs, sections, ctx);
    subs = cutoff.watches;
    const decision = rollupSendDecision(sections);
    const wanting = sections.filter(sectionWantsSend);
    const { allow: underCap, capped } = capDecision({
      want: decision.wantSend && !!email,
      counts: ctx.counts(),
      caps: ctx.caps,
    });
    // Narrowing counts only. The owed drain can raise a section above its watermark-fresh
    // count, which is exactly the distinction the receipt needs to be able to show.
    for (const section of sections) {
      if (!section?.funnel) continue;
      section.funnel.owed_drained = (Number(section.new) || 0) + (Number(section.forecasts) || 0);
      section.funnel.items = underCap && decision.wantSend && sectionWantsSend(section)
        ? section.funnel.owed_drained
        : 0;
    }
    let send = underCap && ctx.LIVE;
    const partialError = sections.some((section) => section.error
      || section.status === SECTION_STATUS.PARTIAL_ERROR
      || section.status === SECTION_STATUS.FAILED);
    const includedOutboxItems = acceptedOutboxItems(sections);
    let reservation = null;
    let occasionReserved = false;
    let providerAccepted = null;
    let delivery = null;

    const allNoticeIds = [];
    let totalFound = 0;
    for (const sec of sections) {
      totalFound += Number(sec.found) || 0;
      if (Array.isArray(sec.noticeIds)) allNoticeIds.push(...sec.noticeIds);
    }

    // Known-suppressed recipients get no rollup attempt. No occasion is reserved
    // and owed rows stay owed, so nothing is marked delivered that was not sent.
    const recipientSuppression = send ? await deliveryHoldForSend(env, email) : null;
    if (recipientSuppression) {
      return {
        sub: accountId,
        ...(previewId ? { previewId } : {}),
        kind: "rollup",
        email: email || null,
        emailRedacted: redactEmail(email),
        queryLabel: `${watchCount} watches`,
        found: totalFound,
        new: decision.totalNew,
        noticeIds: allNoticeIds.slice(0, 100),
        forecasts: decision.totalForecasts,
        action: "none",
        zeroMatch: !decision.wantSend,
        skipped: "recipient-suppressed",
        suppression: recipientSuppression,
        sent: false,
        providerAccepted: false,
        partialError,
        capped,
        sendUnits: 0,
        selection_funnel: mergeFunnels(sections.map((sec) => sec.funnel).filter(Boolean)),
        owed_attach: owedAttach,
        owed_drain_check: owedDrain,
      };
    }

    if (underCap && decision.wantSend) {
      const lang = (wanting[0] && wanting[0].lang) || (subs[0] && subs[0].lang) || "en";
      const unsubAllUrl = await unsubAllLink(env, email);
      const sessionTok = await issueEmailSessionToken(env, email);
      const base = env.CONFIRM_BASE || "https://api.cityscroll.org";
      // Canonical watch list: Following personal via session exchange; prefs is fallback.
      const manageUrl = followingManageUrl({ base, sessionTok }) || await prefsLink(env, email);
      manageUrlPresent = !!manageUrl;
      // Account watch count (all evaluated sections, including quiet/weekly) drives the
      // multi-watch subject form even when only one section wanted send.
      const bodySections = rollupBodySections(sections);
      const sinceDates = (bodySections.length ? bodySections : wanting)
        .map((sec) => sec.since)
        .filter((d) => /^\d{4}-\d{2}-\d{2}/.test(String(d || "")))
        .map((d) => String(d).slice(0, 10))
        .sort();
      const freqs = sections.map((sec) => sec.freq).filter(Boolean);
      const allWeekly = freqs.length > 0 && freqs.every((freq) => freq === "weekly");
      const catchUp = (decision.totalNew > 0 || decision.totalForecasts > 0)
        && digestCoversBacklogWindow({
          lastSentDate: sinceDates[0] || null,
          today: ctx.today,
          freq: allWeekly ? "weekly" : "daily",
        });
      const catchUpLabel = (Number.isFinite(Number(watchCount)) && Number(watchCount) > 1)
        ? `${watchCount} watches`
        : (decision.labels[0] || "your watches");
      // Opportunity-first subject (procurement-pursuit-decision, Card 1): when
      // every active watch on this account is money-lens (procurement), lead the
      // subject with the opportunity itself. A mixed-lens account keeps the
      // existing rollup subject; this only ever replaces `subject`, so the
      // section-per-watch body (every-watch honesty) below is unaffected.
      const allMoneyLens = sections.length > 0 && sections.every((s) => s.lens === "money");
      const procurementAtoms = (!catchUp && allMoneyLens)
        ? sections.flatMap((s) => (Array.isArray(s.freshRows) ? s.freshRows : []).map((row) => buildProcurementAlertAtom(row)))
        : [];
      const subject = procurementAtoms.length
        ? procurementAlertSubject({ atoms: procurementAtoms })
        : catchUp
          ? emailT(lang, "catch_up_subject", {
            n: decision.totalNew,
            date: shortDate(sinceDates[0]),
            label: catchUpLabel,
          })
          : rollupSubject({
            totalNew: decision.totalNew,
            totalForecasts: decision.totalForecasts,
            labels: decision.labels,
            quiet: decision.totalNew === 0 && decision.totalForecasts === 0,
            watchCount,
          });
      const html = rollupDigestHtml({
        sections: bodySections.length ? bodySections : wanting,
        wantingCount: wanting.length,
        watchCount,
        unsubAllUrl,
        manageUrl,
        lang,
        sessionTok,
        base,
        today: ctx.today,
        totalNew: decision.totalNew,
        since: sinceDates[0] || null,
        catchUp,
      });
      const payload = emailPayload(env, ctx.FROM, email, subject, html, `<${unsubAllUrl}>`, true);
      if (ctx.capturePreviews) preview = { subject, html, listUnsubscribe: `<${unsubAllUrl}>` };
      // List-Unsubscribe points at all-watches for rollup (account-level one-click).
      if (send) {
        reservation = await reserveOutboxForAccount(env, sections, subscriberId, ctx, decision.wantSend);
        if (reservation && !reservation.reserved) {
          send = false;
          occasionReserved = true;
        } else {
          if (reservation) {
            try { await markDeliveryAttempt(env.DB, includedOutboxItems, ctx.now || ctx.today); } catch { /* receipt is best effort */ }
          }
          try {
            providerAccepted = await sendEmail(env, ctx.FROM, email, subject, html, `<${unsubAllUrl}>`, true, {
              idempotencyKey: reservation?.deliveryId || null,
            });
          } catch (error) {
            if (reservation?.reserved) {
              try {
                delivery = await finalizeOutboxDelivery(env, reservation, subscriberId, ctx, [], false, { message: String(error?.message || error) });
              } catch { /* preserve the provider error for queue retry */ }
            }
            throw error;
          }
          if (providerAccepted && ctx.advanceState !== false) {
            for (const sec of digestCoverageSections(sections)) {
              const wantsSend = sectionWantsSend(sec);
              await recordConfirmedWatchSend(env, {
                key: sec.subKey || sec.sub,
                day: ctx.today,
                seenId: wantsSend ? sec.seenId : null,
                seenIds: wantsSend ? (sec.markSeenIds || []) : [],
              });
            }
          }
          delivery = reservation?.reserved
            ? await finalizeOutboxDelivery(env, reservation, subscriberId, ctx, includedOutboxItems, providerAccepted, partialError ? { message: "one or more digest sections failed" } : null)
            : null;
          await ctx.onSent();
        }
        if (providerAccepted && ctx.advanceState !== false) {
          await bumpStatAllTime(env.ALERT_STATE, "digest");
          await bumpHistDay(env.ALERT_STATE, "digest", new Date());
          for (const sec of sections) {
            if (sec.freshRows?.length) await bumpDigestCategories(env, sec.freshRows, sec.lens);
          }
          emitUsageEvent(env, { event: "digest_sent", lens: "account", surface: "email" });
        }
      } else {
        if (!ctx.previewOnly && !ctx.suppressDryRunLogs) {
          logDryRunEmail(payload, sections.some((sec) => sec.filter?.judge));
        }
        if (ctx.onDryRun) await ctx.onDryRun();
      }
    }

    // Stamp account rollup when any section with fresh notices lagged >1 day (same
    // desk-exemption path as single-sub lag recovery). Resident copy names the
    // coverage range when lastsent is older than one scheduled period.
    const lagRecovery = sections.some(
      (sec) => isMultiDayLagRecovery(sec.since, ctx.today, Number(sec.new) || 0),
    );
    const result = {
      sub: accountId,
      ...(previewId ? { previewId } : {}),
      kind: "rollup",
      email: email || null,
      emailRedacted: redactEmail(email),
      queryLabel: `${watchCount} watches`,
      found: totalFound,
      new: decision.totalNew,
      noticeIds: allNoticeIds.slice(0, 100),
      forecasts: decision.totalForecasts,
      action: decision.wantSend
        ? (decision.totalNew > 0 || decision.totalForecasts > 0 ? "match" : "quiet-rollup")
        : "none",
      traffic_class: lagRecovery ? "catch_up" : null,
      zeroMatch: !decision.wantSend,
      sent: !!providerAccepted && !partialError && delivery?.status !== "ledger_error",
      providerAccepted: !!providerAccepted,
      deliveryStatus: delivery?.status || (occasionReserved ? "reserved" : (partialError ? "partial_error" : null)),
      occasionReserved,
      partialError,
      dryRun: underCap && decision.wantSend && !ctx.LIVE,
      manageUrlPresent,
      capped,
      sendUnits: (send || (underCap && decision.wantSend && !ctx.LIVE)) ? 1 : 0,
      selection_funnel: mergeFunnels(sections.map((sec) => sec.funnel).filter(Boolean)),
      owed_attach: owedAttach,
      owed_drain_check: owedDrain,
      sections: sections.map((sec) => ({
        sub: sec.sub,
        ...(sec.previewId ? { previewId: sec.previewId } : {}),
        lens: sec.lens,
        queryLabel: sec.queryLabel,
        new: sec.new,
        found: sec.found,
        action: sec.action,
        skipped: sec.skipped || null,
        ...(sec.skipped === "judge-unavailable" ? { freq: sec.freq } : {}),
        error: sec.error || null,
        forecasts: sec.forecasts || 0,
        ...(sec.funnel ? { selection_funnel: normalizeFunnel(sec.funnel) } : {}),
      })),
      ...(preview ? { preview } : {}),
    };
    return result;
  } catch (e) {
    return { sub: accountId, ...(previewId ? { previewId } : {}), kind: "rollup", email: email || null, emailRedacted: redactEmail(email), error: String(e?.message || e), ...upstreamResultFields(e) };
  }
}

/**
 * Evaluate one watch for rollup without sending. Side effects: search-health write.
 * markSeen is deferred to the rollup caller so caps can defer the whole account.
 */
async function evaluateSubSection(env, s, ctx) {
  const base = {
    sub: s.key,
    ...((ctx.capturePreviews && s.key) ? { previewId: await digestShadowId("watch", s.key) } : {}),
    subKey: s.key,
    lens: s.lens,
    freq: s.freq || "daily",
    queryLabel: describeFilter(s.lens, s.filter),
    filter: s.filter || {},
    lang: s.lang || "en",
    email: s.email,
    new: 0,
    found: 0,
    forecasts: 0,
    noticeIds: [],
    action: "none",
  };
  try {
    if (s.freq === "weekly" && !ctx.isMonday) {
      const since = (await getLastSent(env, s.key)) || s.createdAt || null;
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "weekly", since };
    }
    if (s.lens === "award") {
      return evaluateAwardSection(env, s, ctx, base);
    }
    // Money/entity deliveries merge the procurement digest snapshot; load it
    // lazily (off the Worker startup path — error 10021) before compileSub reads
    // it. Other lenses never trigger the ~11MB parse into the request heap.
    if (s.lens === "money" || s.lens === "entity") await ensureProcurementDigestSnapshot();
    const q = compileSub(s, ctx.today);
    if (!q) return { ...base, status: SECTION_STATUS.SKIPPED, skipped: `lens:${s.lens}` };
    const matterDispatch = d1DispatchExactCouncilMatter(s);
    if (matterDispatch?.unsupported) {
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "unsupported-scope" };
    }
    if (matterDispatch?.nativeReader && !matterWatchDeliveryEnabled(env)) {
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "feature-gated" };
    }

    const forecasts = Object.hasOwn(s.filter || {}, "judge") ? [] : await matchForecasts(env, s, ctx.today, ctx);
    const loaded = await appendMatchingOpenIntentRows(
      env,
      s,
      ctx,
      q,
      await loadWatchRows(env, s, ctx, q, { warnLabel: "alerts (rollup)" }),
      { warnLabel: "alerts (rollup)" },
    );
    if (loaded.evaluation?.status === TEXT_QUERY_EVAL_STATUS.unavailable) {
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "text-query-unavailable", textQueryEvaluation: loaded.evaluation };
    }
    if (loaded.evaluation?.code === LAND_GEOGRAPHY_ARTIFACT_UNAVAILABLE
      || (loaded.evaluation?.status === "unavailable" && q.landGeographyWatch)) {
      return {
        ...base,
        status: SECTION_STATUS.SKIPPED,
        skipped: "land-geography-artifact-unavailable",
        evaluation: loaded.evaluation,
      };
    }
    if (loaded.evaluation?.status === TEXT_QUERY_EVAL_STATUS.incomplete && !(loaded.rows || []).length) {
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "text-query-incomplete", textQueryEvaluation: loaded.evaluation };
    }
    let rows = loaded.rows;
    // Narrowing counts only — nothing below reads the funnel to decide anything.
    const funnel = emptyFunnel();
    funnel.source_candidates = rows.length;
    if (Object.hasOwn(s.filter || {}, "judge")) {
      rows = await judgeWatchRows(env.WATCH_ROW_JUDGE, s.filter.judge, rows);
      if (!rows) {
        funnel.judge_unavailable = 1;
        return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "judge-unavailable", funnel };
      }
      funnel.judge_rejected = funnel.source_candidates - rows.length;
    }
    rows = rows.filter((row) => rowAfterDeliveryNotBefore(s, row));
    funnel.delivery_authorized = rows.length;
    const seen = await getSeen(env, s.key);
    let propertyStageSeenIds = [];
    if (s.lens === "property") {
      const evaluated = evaluatePropertyWatch(rows, s.filter, seen, ctx.today);
      rows = evaluated.rows;
      propertyStageSeenIds = evaluated.markSeenIds;
    }
    // Procurement process transitions are an additive decoration on the same money
    // delivery rows: a later source-backed observation that advances the object's
    // known state. Never a timer, an expiry, or an absent record.
    let procurementProcessSeenIds = [];
    if (s.lens === "money") {
      const evaluated = evaluateProcurementProcessWatch(rows, seen);
      rows = evaluated.rows;
      procurementProcessSeenIds = evaluated.markSeenIds;
    }
    const rulesView = s.lens === "rules" ? await readJsonKv(env.ALERT_STATE, RULES_KV_KEY) : null;
    funnel.lens_evaluated = rows.length;
    const reconciled = reconcileTemporalCandidates({ lens: s.lens, rows, seen, rulesView, idField: q.idField });
    reconciled.markSeenIds.push(...propertyStageSeenIds, ...procurementProcessSeenIds);
    reconciled.fresh = appendWatchTransitionRows(rows, reconciled.fresh, q.idField);
    funnel.watermark_fresh = reconciled.fresh.length;
    const fresh = dedupeFreshByContent(reconciled.fresh);
    funnel.content_deduped = fresh.length;

    const matched = fresh.length > 0;
    const health = nextSearchHealth(s.health, matched, ctx.today);
    const healthStatus = searchHealthStatus({ health, createdAt: s.createdAt, today: ctx.today });
    if (ctx.advanceState !== false) await saveSubHealth(env, s, health);

    const since = (await getLastSent(env, s.key)) || s.createdAt || null;
    const effectiveCount = fresh.length + forecasts.length;
    const decision = subDigestDecision({
      lens: s.lens,
      freshCount: effectiveCount,
      freq: s.freq,
      lastSentDate: since,
      today: ctx.today,
      heartbeatDays: ctx.heartbeatDays,
    });

    const keywords = Array.isArray(s.filter && s.filter.keywords) ? s.filter.keywords : [];
    const w = encodeWatchFilter(s.lens, s.filter);
    const healthNote = healthStatus.quiet
      ? searchHealthNoteHtml({ lang: s.lang || "en", quietDays: healthStatus.quietDays, url: alertsFixUrl(s.lens, s.filter, s.freq) })
      : "";

    const section = {
      ...base,
      status: SECTION_STATUS.SUCCESS,
      watchId: s.watch_id,
      found: rows.length,
      new: fresh.length,
      noticeIds: fresh.map((r) => r[q.idField]).filter(Boolean).slice(0, 100),
      forecasts: forecasts.length,
      action: decision.action,
      since,
      kind: q.kind,
      freshRows: fresh,
      sourceRows: rows,
      forecastRows: forecasts,
      keywords,
      w,
      healthNote,
      label: base.queryLabel,
      markSeenIds: seenIdsForDeliveredRows({
        fresh,
        idField: q.idField,
        extraIds: [...propertyStageSeenIds, ...procurementProcessSeenIds],
        reconciledIds: reconciled.markSeenIds,
      }),
      seenId: s.key,
      funnel,
    };
    // The selected rows come from either the fresh D1 mirror branch or the
    // SODA branch above. Both source paths enter the same identity adapter;
    // source dates never decide whether an owed item is eligible.
    section.outboxEnqueue = await enqueueNormalSection(
      env,
      s,
      section,
      (s.lens === "rules" || q.kind === "council-matter") ? fresh : rows,
      ctx,
      q.kind,
    );
    return section;
  } catch (e) {
    return { ...base, status: SECTION_STATUS.FAILED, error: String(e?.message || e) };
  }
}

async function evaluateAwardSection(env, s, ctx, base) {
  const filter = s.filter || {};
  if (typeof filter.requestId !== "string" || !filter.requestId) {
    return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "malformed-award-watch" };
  }
  const { ok, candidates } = await currentAwardCandidates(env, filter.requestId, filter.agency, ctx.nowMs);
  if (!ok) return { ...base, status: SECTION_STATUS.FAILED, error: "award-lookup-failed" };
  const seenId = `award:${s.key}`;
  const seen = await getSeen(env, seenId);
  const fresh = candidates.filter((c) => c.key && !seen.has(c.key));
  const since = (await getLastSent(env, s.key)) || s.createdAt || null;
  const section = {
    ...base,
    status: SECTION_STATUS.SUCCESS,
    watchId: s.watch_id,
    found: candidates.length,
    new: fresh.length,
    noticeIds: fresh.length ? [filter.requestId].filter(Boolean) : [],
    action: fresh.length > 0 ? "match" : "none",
    since,
    freq: s.freq || "daily",
    kind: "award",
    awardCandidates: fresh,
    awardFilter: filter,
    label: base.queryLabel,
    markSeenIds: candidates.map((c) => c.key).filter(Boolean),
    seenId,
  };
  section.outboxEnqueue = await enqueueNormalSection(env, s, section, candidates, ctx, "award");
  return section;
}

// One award-arrival watch: diff the notice's current award candidates (currentAwardCandidates,
// external_award.mjs — the SAME precomputed state the notice page itself reads) against what
// this sub has already been told about, and notify only on genuinely new ones.
//
// Deliberately NOT digestDecision()-shaped: a one-notice watch has no "still nothing" heartbeat
// or weekly-empty check-in to send — "when nothing new appears, then silence" (see AGENTS.md).
// Reuses the exact same getSeen/markSeen KV mechanism every other lens's fresh/seen diff uses,
// just under a distinct key namespace (`award:<sub key>`) so it can never collide with a notices
// "seen" set even if a (email,lens,filter) hash were ever reused across lenses.
export async function processAwardSub(env, s, ctx) {
  const previewId = ctx.capturePreviews ? await digestShadowId("digest", s.key) : null;
  try {
    const filter = s.filter || {};
    if (typeof filter.requestId !== "string" || !filter.requestId) {
      return { sub: s.key, skipped: "malformed-award-watch" };
    }

    const { ok, candidates } = await currentAwardCandidates(env, filter.requestId, filter.agency, ctx.nowMs);
    if (!ok) return { sub: s.key, skipped: "award-lookup-failed" };

    const seenId = `award:${s.key}`;
    const seen = await getSeen(env, seenId);
    const fresh = candidates.filter((c) => c.key && !seen.has(c.key));

    const { allow: underCap, capped } = capDecision({
      want: fresh.length > 0 && !!s.email,
      counts: ctx.counts(),
      caps: ctx.caps,
    });
    const send = underCap && ctx.LIVE;

    let preview = null;
    let suppressed = null;
    if (underCap) {
      const lang = s.lang || "en";
      const unsubUrl = await unsubLink(env, s.key);
      const subject = emailT(lang, "award_watch_subject", { agency: filter.agency || "" });
      const sessionTok = await issueEmailSessionToken(env, s.email);
      const html = awardWatchDigestHtml(fresh, filter, unsubUrl, lang, sessionTok);
      const payload = emailPayload(env, ctx.FROM, s.email, subject, html, `<${unsubUrl}>`, true);
      if (ctx.capturePreviews) preview = { subject, html, listUnsubscribe: `<${unsubUrl}>` };
      // Known-suppressed recipients get no digest attempt.
      const suppression = send ? await deliveryHoldForSend(env, s.email) : null;
      if (send && suppression) {
        suppressed = suppression;
      } else if (send) {
        const providerAccepted = await sendEmail(env, ctx.FROM, s.email, subject, html, `<${unsubUrl}>`, true);
        if (providerAccepted && ctx.advanceState !== false) {
          await recordConfirmedWatchSend(env, {
            key: s.key,
            day: ctx.today,
            seenId,
            seenIds: candidates.map((c) => c.key).filter(Boolean),
          });
        }
        await ctx.onSent();
        await bumpStatAllTime(env.ALERT_STATE, "digest");
        await bumpHistDay(env.ALERT_STATE, "digest", new Date());
        await bumpCategoryStat(env.ALERT_STATE, "digest", "award-watch");
        emitUsageEvent(env, { event: "digest_sent", surface: "email" });
      } else {
        if (!ctx.previewOnly && !ctx.suppressDryRunLogs) logDryRunEmail(payload);
        if (ctx.onDryRun) await ctx.onDryRun();
      }
    }

    return {
      sub: s.key,
      ...(previewId ? { previewId } : {}),
      lens: "award",
      queryLabel: describeFilter("award", filter),
      email: s.email || null,
      emailRedacted: redactEmail(s.email),
      found: candidates.length,
      new: fresh.length,
      noticeIds: fresh.length ? [filter.requestId].filter(Boolean) : [],
      action: fresh.length > 0 ? "match" : "none",
      zeroMatch: fresh.length === 0,
      sent: send && !suppressed,
      dryRun: underCap && !ctx.LIVE,
      capped,
      ...(suppressed ? { skipped: "recipient-suppressed", suppression: suppressed } : {}),
      ...(preview ? { preview } : {}),
    };
  } catch (e) {
    return { sub: s.key, ...(previewId ? { previewId } : {}), error: String(e?.message || e), ...upstreamResultFields(e) };
  }
}

// award_watch email body — exact NYCHA matches render as a confident line, ABO fuzzy candidates
// as an explicitly-labeled "possible" one, mirroring the notice page's nychaAwardBoxHTML() /
// aboAwardsTimelineHTML() visual+verbal distinction (index.html).
function awardWatchDigestHtml(candidates, filter, unsubUrl, lang = "en", sessionTok = null) {
  const usd = (n) => (n == null || n === "" || !n ? "" : "$" + Number(n).toLocaleString("en-US"));
  const esc = (s) => String(s == null ? "" : s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  // Route award-watch notice clicks through /session so the device is recognized
  // (pins-scoped cookie) before landing on the notice permalink — token never stays in the URL.
  const dest = `https://cityscroll.org/notices/${encodeURIComponent(filter.requestId)}`;
  const base = "https://api.cityscroll.org";
  const noticeUrl = sessionTok
    ? `${base}/session?token=${encodeURIComponent(sessionTok)}&next=${encodeURIComponent(dest)}`
    : dest;
  const items = candidates.map((c) => {
    const vendorName = c.vendor || c.vendor_name;
    const vendor = vendorName ? esc(vendorName) : esc(emailT(lang, "award_watch_vendor_unlisted"));
    const meta = [vendor, usd(c.amount), c.date ? esc(String(c.date).slice(0, 10)) : ""].filter(Boolean).join(" · ");
    if (c.kind === "exact") {
      return `<li data-digest-item="1" style="margin:0 0 14px"><b>${esc(emailT(lang, "award_watch_exact_label"))}</b><br>
        <span style="color:#555;font-size:13px">${meta}</span></li>`;
    }
    return `<li data-digest-item="1" style="margin:0 0 14px;font-style:italic;color:#555"><b>${esc(emailT(lang, "award_watch_fuzzy_label"))}</b><br>
      <span style="font-size:13px">${meta}</span><br>
      <span style="font-size:12px">${esc(emailT(lang, "award_watch_fuzzy_note"))}</span></li>`;
  }).join("");
  return `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll — ${esc(emailT(lang, "award_watch_heading"))}</h2>
    <ul style="list-style:none;padding:0">${items}</ul>
    <p style="font-size:13px"><a href="${noticeUrl}">${esc(emailT(lang, "award_watch_view_notice"))}</a></p>
    <p style="color:#999;font-size:12px;margin-top:20px">${esc(emailT(lang, "digest_subscribed"))} <a href="${esc(unsubUrl)}">${esc(emailT(lang, "digest_unsubscribe"))}</a> (one-click).</p>
  </div>`;
}

// Queue consumer entry: one job = one account (single sub or rollup).
// Body shapes:
//   { type:"sub", key } | { key }           — legacy single-watch job
//   { type:"rollup", email, keys: [...] }   — multi-watch account rollup
//
// Reads the daily send count fresh per job (consumer max_concurrency=1 keeps the counter honest).
// Errors that prevented a real send are re-thrown so the queue retries (and eventually
// DLQs) instead of acking a silent failure.
export async function consumeDigestJob(env, jobOrKey, options = {}) {
  // Back-compat: tests and old queue messages may pass a bare key string.
  const job = typeof jobOrKey === "string"
    ? { type: "sub", key: jobOrKey }
    : (jobOrKey && typeof jobOrKey === "object" ? jobOrKey : {});
  const now = options.now == null ? new Date() : new Date(options.now);
  const day = now.toISOString().slice(0, 10);
  const shadowHold = options.shadowHoldState || await resolveDigestShadowHold(env.DB, {
    now,
    persist: true,
    receiptStore: env.ALERT_STATE,
    darkDays: env.DIGEST_SHADOW_DARK_DAYS,
    alertEnv: env,
  });
  await requireRecoveryClear(env, shadowHold);
  let daily = await getSendCount(env, day);
  const ctx = {
    FROM: env.ALERTS_FROM || "CityScroll <alerts@cityscroll.org>",
    LIVE: env.ALERTS_LIVE === "true",
    heartbeatDays: Number(env.HEARTBEAT_DAYS) || 14,
    today: day,
    now,
    isMonday: now.getUTCDay() === 1,
    // Per-run pacing is the queue's job now; the DAILY ceiling stays hard.
    counts: () => ({ "per-run": 0, daily }),
    caps: { "per-run": Number(env.MAX_PER_RUN) || 25, daily: Number(env.MAX_SENDS_PER_DAY) || 50 },
    onSent: async () => { daily++; await setSendCount(env, day, daily); },
    heldDigestIds: new Set(shadowHold.active_digest_ids || []),
    holdAllDigests: shadowHold.delivery_policy === "ALL_DIGESTS_HELD",
    holdContract: shadowHold.contract,
  };

  let r;
  if (job.type === "rollup" && Array.isArray(job.keys) && job.keys.length) {
    const subs = [];
    for (const k of job.keys) {
      const s = await loadDigestSubscription(env, k);
      if (s && isWatchActive(s)) subs.push(s);
    }
    if (!subs.length) {
      r = { sub: accountLogId(job.email), kind: "rollup", skipped: "gone" };
    } else {
      // Always the account rollup path for type:"rollup" jobs — even if only one key
      // still loads. Falling back to processOneSub made a multi-watch account emit a
      // single-watch subject/body when other watches were quiet, paused mid-queue, or
      // failed to load.
      r = await processAccountRollup(env, subs, ctx);
    }
  } else {
    const key = job.key;
    if (!key) {
      r = { sub: "?", skipped: "bad-job" };
    } else {
      const s = await loadDigestSubscription(env, key);
      if (!s) {
        r = { sub: key, kind: "subscription", skipped: "gone" };
      } else {
        r = await processOneSub(env, s, ctx);
      }
    }
  }

  console.log("digest job:", JSON.stringify(maskDigestResultForLog(r)));
  await recordQueueJobOutcome(env, day, r);
  const { recordDigestQueueOutcome } = await import("./reliability_watchdogs.mjs");
  await recordDigestQueueOutcome(env, r, now);
  const daylogWrite = await appendQueueDayLogEntry(env, day, r);
  await stampQueueDeliveryObservation(env, day, r, daylogWrite);
  if (!daylogWrite.ok) {
    await announceDeliveryDiagnostic(env, day, {
      receipt: await readDigestRunReceiptForDay(env, day),
      sendcount: await readDigestSendCount(env, day),
      dayLog: null,
    });
  }
  if (r?.error) {
    throw new Error(`digest job error for ${maskKeyForLog(r.sub) || "?"}: ${r.error}`);
  }
  return r;
}

// ---- catch-up evaluation (no-send outbox backfill) -------------------------
//
// The operator entry point remains named catch-up for compatibility, but its effect is
// now only: select the requested/lagging watches, evaluate their current source predicates,
// derive stable item identities, and enqueue owed rows. The D1 outbox—not lastsent or seen—
// is the recovery ledger. This path never sends, advances lastsent, or marks seen.

const CATCHUP_RUN_LATEST_KEY = "digest:catchup:run:latest";
function catchupRunDayKey(day) { return `digest:catchup:run:${day}`; }

function catchUpOutcome(result) {
  if (result?.status === SECTION_STATUS.PARTIAL_ERROR) return "partial_error";
  if (result?.status === SECTION_STATUS.FAILED || result?.error) return "failed";
  if (result?.enqueued > 0) return "enqueued";
  if (result?.skipped === "source-stale") return "source_stale";
  if (result?.skipped === "queue_pending") return "queue_pending";
  if (result?.zeroMatch || result?.skipped) return "no_matches";
  return "evaluated";
}

function catchUpOutcomeCounts(results) {
  const counts = {
    enqueued: 0,
    evaluated: 0,
    all_quiet: 0,
    no_matches: 0,
    partial_error: 0,
    failed: 0,
    // Keep the old receipt keys so desk consumers can read the shape during rollout.
    sent: 0,
    capped: 0,
    error: 0,
    queue_pending: 0,
    source_stale: 0,
  };
  for (const result of results) {
    const outcome = catchUpOutcome(result);
    if (outcome && counts[outcome] !== undefined) counts[outcome]++;
  }
  return counts;
}

function catchUpAggregateStatus(sections) {
  const statuses = sections.map((section) => section?.status).filter(Boolean);
  if (statuses.some((status) => status === SECTION_STATUS.FAILED)) {
    return statuses.every((status) => status === SECTION_STATUS.FAILED) ? SECTION_STATUS.FAILED : SECTION_STATUS.PARTIAL_ERROR;
  }
  if (statuses.some((status) => status === SECTION_STATUS.PARTIAL_ERROR)) return SECTION_STATUS.PARTIAL_ERROR;
  if (statuses.length && statuses.every((status) => status === SECTION_STATUS.SKIPPED)) return SECTION_STATUS.SKIPPED;
  return SECTION_STATUS.SUCCESS;
}

async function enqueueCatchUpRows(env, s, section, rows, ctx) {
  const result = {
    status: SECTION_STATUS.SUCCESS,
    section_status: SECTION_STATUS.SUCCESS,
    attempted: 0,
    enqueued: 0,
    duplicates: 0,
    item_ids: [],
  };
  if (!env.DB?.prepare) {
    return { ...result, status: SECTION_STATUS.FAILED, section_status: SECTION_STATUS.FAILED, error: "outbox-unavailable" };
  }

  const failures = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    try {
      const inserted = await enqueueEvaluatedSection(env.DB, {
        lens: s.lens,
        kind: section.kind,
        status: SECTION_STATUS.SUCCESS,
        freshRows: [row],
        sourceObservedAt: ctx.now || ctx.today,
        owedOrigin: "catch-up-evaluation",
      }, {
        watchId: s.watch_id,
        subscriberId: s.subscriber_id,
        sourceObservedAt: ctx.now || ctx.today,
        now: ctx.now || ctx.today,
      });
      result.attempted += inserted.attempted;
      result.enqueued += inserted.enqueued;
      result.duplicates += inserted.duplicates;
      result.item_ids.push(...inserted.item_ids);
    } catch (error) {
      failures.push(String(error?.message || error));
    }
  }
  if (failures.length) {
    result.status = result.enqueued || result.duplicates
      ? SECTION_STATUS.PARTIAL_ERROR
      : SECTION_STATUS.FAILED;
    result.section_status = result.status;
    result.error = failures.join("; ");
  }
  return result;
}

async function evaluateCatchUpSub(env, s, ctx) {
  const base = {
    sub: s.key,
    subKey: s.key,
    lens: s.lens,
    queryLabel: describeFilter(s.lens, s.filter),
    email: s.email || null,
    emailRedacted: redactEmail(s.email),
    action: "catch_up",
    sent: false,
    dryRun: false,
  };
  try {
    if (s.lens === "award") {
      const filter = s.filter || {};
      if (typeof filter.requestId !== "string" || !filter.requestId) {
        return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "malformed-award-watch", zeroMatch: true, new: 0, found: 0 };
      }
      const { ok, candidates } = await currentAwardCandidates(env, filter.requestId, filter.agency, ctx.nowMs);
      if (!ok) return { ...base, status: SECTION_STATUS.FAILED, error: "award-lookup-failed", new: 0, found: 0 };
      const section = {
        ...base,
        status: SECTION_STATUS.SUCCESS,
        kind: "award",
        found: candidates.length,
        new: candidates.length,
        zeroMatch: candidates.length === 0,
        noticeIds: candidates.length ? [filter.requestId] : [],
        awardCandidates: candidates,
        awardFilter: filter,
      };
      const outbox = await enqueueCatchUpRows(env, s, section, candidates, ctx);
      return { ...section, ...outbox, enqueued: outbox.enqueued };
    }

    // Money/entity deliveries merge the procurement digest snapshot; load it
    // lazily (off the Worker startup path — error 10021) before compileSub reads
    // it. Other lenses never trigger the ~11MB parse into the request heap.
    if (s.lens === "money" || s.lens === "entity") await ensureProcurementDigestSnapshot();
    const q = compileSub(s, ctx.today);
    if (!q) return { ...base, status: SECTION_STATUS.SKIPPED, skipped: `lens:${s.lens}`, zeroMatch: true, new: 0, found: 0 };
    const matterDispatch = d1DispatchExactCouncilMatter(s);
    if (matterDispatch?.unsupported) {
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "unsupported-scope", zeroMatch: true, new: 0, found: 0 };
    }
    if (matterDispatch?.nativeReader && !matterWatchDeliveryEnabled(env)) {
      return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "feature-gated", zeroMatch: true, new: 0, found: 0 };
    }
    let rows;
    try {
      const loaded = await appendMatchingOpenIntentRows(
        env,
        s,
        ctx,
        q,
        await loadWatchRows(env, s, ctx, q, { sodaLimit: 100, warnLabel: "catch-up evaluator" }),
        { sodaLimit: 100, warnLabel: "catch-up evaluator" },
      );
      if (loaded.evaluation?.status === TEXT_QUERY_EVAL_STATUS.unavailable) {
        return {
          ...base,
          status: SECTION_STATUS.SKIPPED,
          skipped: "text-query-unavailable",
          zeroMatch: true,
          new: 0,
          found: 0,
          textQueryEvaluation: loaded.evaluation,
        };
      }
      if (loaded.evaluation?.code === LAND_GEOGRAPHY_ARTIFACT_UNAVAILABLE
        || (loaded.evaluation?.status === "unavailable" && q.landGeographyWatch)) {
        return {
          ...base,
          status: SECTION_STATUS.SKIPPED,
          skipped: "land-geography-artifact-unavailable",
          zeroMatch: true,
          new: 0,
          found: 0,
          evaluation: loaded.evaluation,
        };
      }
      rows = loaded.rows;
      if (!rows) {
        return {
          ...base,
          status: SECTION_STATUS.FAILED,
          error: String(loaded.error?.message || loaded.error || "catch-up-source-unavailable"),
          found: 0,
          new: 0,
        };
      }
    } catch (error) {
      return {
        ...base,
        status: SECTION_STATUS.FAILED,
        error: String(error?.message || error),
        found: 0,
        new: 0,
      };
    }

    if (Object.hasOwn(s.filter || {}, "judge")) {
      rows = await judgeWatchRows(env.WATCH_ROW_JUDGE, s.filter.judge, rows);
      if (!rows) return { ...base, status: SECTION_STATUS.SKIPPED, skipped: "judge-unavailable", found: 0, new: 0 };
    }
    rows = rows.filter((row) => rowAfterDeliveryNotBefore(s, row));

    // Property stage evaluation needs a set argument, but it must not read the legacy
    // seen:<watch> state. The outbox identity/tombstone is the only recovery correctness
    // state in this path.
    if (s.lens === "property") rows = evaluatePropertyWatch(rows, s.filter, new Set(), ctx.today).rows;

    // Rules retain their semantic action identity when the materialized rules view supplies
    // it. An empty seen set intentionally means every currently entitled source identity is
    // evaluated; no legacy watermark is consulted.
    let evaluatedRows = rows;
    if (s.lens === "rules") {
      const rulesView = await readJsonKv(env.ALERT_STATE, RULES_KV_KEY);
      const hearingView = await hearingViewForAlertRows(env, rows);
      rows = attachMaterializedHearing(rows, hearingView);
      evaluatedRows = reconcileTemporalCandidates({
        lens: s.lens,
        rows,
        seen: new Set(),
        rulesView,
        idField: q.idField,
      }).fresh;
    }

    const section = {
      ...base,
      status: SECTION_STATUS.SUCCESS,
      kind: q.kind,
      found: rows.length,
      new: evaluatedRows.length,
      zeroMatch: evaluatedRows.length === 0,
      noticeIds: evaluatedRows.map((row) => row[q.idField]).filter(Boolean).slice(0, 100),
      freshRows: evaluatedRows,
    };
    const outbox = await enqueueCatchUpRows(env, s, section, evaluatedRows, ctx);
    return { ...section, ...outbox, enqueued: outbox.enqueued };
  } catch (error) {
    return { ...base, status: SECTION_STATUS.FAILED, error: String(error?.message || error), found: 0, new: 0 };
  }
}

export async function runCatchUpDigests(env, { minLagDays = 2, subKeys = null, now = new Date() } = {}) {
  const clock = new Date(now);
  const day = clock.toISOString().slice(0, 10);
  const sentToday = await getSendCount(env, day);
  const results = [];

  // Entitlement is the active-watch set used by the normal cron/queue path.
  // Paused watches remain in SUBS for preference management but must not receive
  // recovery delivery or consume a catch-up cap.
  const allSubs = (await listDigestSubscriptions(env)).filter(isWatchActive);
  const today = day;

  // lastsent is retained only as an operator-facing heartbeat selector. It is never passed
  // to a source query and never decides whether a source identity is owed.
  let selected = [];
  if (subKeys && subKeys.length) {
    const keySet = new Set(subKeys);
    selected = allSubs.filter((s) => keySet.has(s.key));
  } else {
    for (const s of allSubs) {
      const lastsent = await getLastSent(env, s.key);
      const lagDays = lastsent ? daysBetweenUTC(lastsent, today) : Infinity;
      if (lagDays >= minLagDays) selected.push(s);
    }
  }

  const selectedEmails = new Set(selected.map((s) => normalizeEmail(s.email)).filter(Boolean));
  const targetAccounts = [...groupSubsByEmail(allSubs).entries()]
    .filter(([email]) => selectedEmails.has(email))
    .map(([email, subs]) => ({ email, subs }));

  const ctx = { today: day, now: clock, nowMs: clock.getTime() };

  for (const { subs } of targetAccounts) {
    try {
      const sections = [];
      for (const s of subs) sections.push(await evaluateCatchUpSub(env, s, ctx));
      const status = catchUpAggregateStatus(sections);
      const enqueued = sections.reduce((sum, section) => sum + (Number(section.enqueued) || 0), 0);
      const found = sections.reduce((sum, section) => sum + (Number(section.found) || 0), 0);
      const matched = sections.reduce((sum, section) => sum + (Number(section.new) || 0), 0);
      results.push({
        sub: accountLogId(subs[0]?.email),
        kind: "rollup",
        email: normalizeEmail(subs[0]?.email || "") || null,
        emailRedacted: redactEmail(normalizeEmail(subs[0]?.email || "")),
        queryLabel: `${sections.length} watches`,
        found,
        new: matched,
        enqueued,
        noticeIds: sections.flatMap((section) => section.noticeIds || []).slice(0, 100),
        action: matched > 0 ? "catch_up" : "none",
        zeroMatch: matched === 0 && status === SECTION_STATUS.SUCCESS,
        sent: false,
        providerAccepted: false,
        dryRun: false,
        status,
        complete: status === SECTION_STATUS.SUCCESS,
        sections: sections.map((section) => ({
          sub: section.sub,
          lens: section.lens,
          queryLabel: section.queryLabel,
          new: section.new || 0,
          found: section.found || 0,
          enqueued: section.enqueued || 0,
          action: section.action,
          status: section.status,
          skipped: section.skipped || null,
          error: section.error || null,
        })),
      });
    } catch (e) {
      results.push({ sub: accountLogId(subs[0]?.email), error: String(e?.message || e), action: "catch_up", status: SECTION_STATUS.FAILED, complete: false, sent: false });
    }
  }

  const ranAt = clock.toISOString();
  const receipt = {
    ranAt, day, live: false, evaluation_only: true, mode: "catch_up",
    matched: results.filter((r) => !r.error && (Number(r.new) || 0) > 0).length,
    sent: 0,
    enqueued: results.reduce((sum, result) => sum + (Number(result.enqueued) || 0), 0),
    sentToday,
    candidates: targetAccounts.length,
    results,
    skipped_reason: targetAccounts.length === 0
      ? "no_lagging_subs"
      : (results.some((r) => r.status === SECTION_STATUS.FAILED) ? "failed"
        : (results.some((r) => r.status === SECTION_STATUS.PARTIAL_ERROR) ? "partial_error" : "no_matches")),
    status: targetAccounts.length === 0
      ? "no_matches"
      : (results.some((r) => r.status === SECTION_STATUS.FAILED) ? SECTION_STATUS.FAILED
        : (results.some((r) => r.status === SECTION_STATUS.PARTIAL_ERROR) ? SECTION_STATUS.PARTIAL_ERROR : "enqueued")),
    outcomes: catchUpOutcomeCounts(results),
  };
  await writeCatchUpReceipt(env, receipt);
  console.log("catch-up evaluation:", JSON.stringify({ ranAt, enqueued: receipt.enqueued, sentToday, candidates: targetAccounts.length }));
  return { ranAt, live: false, evaluation_only: true, status: receipt.status, sentThisRun: 0, sentToday, candidates: targetAccounts.length, receipt, results };
}

function daysBetweenUTC(fromDay, toDay) {
  const a = new Date(fromDay + "T00:00:00Z").getTime();
  const b = new Date(toDay + "T00:00:00Z").getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.round((b - a) / 86400000);
}

/**
 * Daily-path lag recovery: lastsent (or createdAt fallback) is more than one UTC day
 * behind today and this run has fresh notices. The stamp is for desk telemetry only.
 */
export function isMultiDayLagRecovery(lastSentOrCreated, today, freshCount) {
  if (!(Number(freshCount) > 0) || !lastSentOrCreated || !today) return false;
  const lag = daysBetweenUTC(String(lastSentOrCreated).slice(0, 10), String(today).slice(0, 10));
  return Number.isFinite(lag) && lag > 1;
}

async function writeCatchUpReceipt(env, receipt) {
  if (!env?.ALERT_STATE || !receipt) return;
  try {
    const body = JSON.stringify(receipt);
    const puts = [env.ALERT_STATE.put(CATCHUP_RUN_LATEST_KEY, body)];
    if (receipt.day) puts.push(env.ALERT_STATE.put(catchupRunDayKey(receipt.day), body));
    await Promise.all(puts);
  } catch { /* observability only */ }
}

export async function readCatchUpReceipt(env) {
  if (!env?.ALERT_STATE) return null;
  try {
    const raw = await env.ALERT_STATE.get(CATCHUP_RUN_LATEST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch { return null; }
}

/**
 * Admin / dry-run: evaluate rollup for an email without sending or advancing caps.
 * LIVE is forced false so markSeen (send-gated) does not advance. Health writes may
 * still occur via evaluateWatchForRollup; prefer a dedicated operator env for deep probes.
 */
export async function dryRunRollupForEmail(env, email) {
  const want = normalizeEmail(email);
  if (!want) return { ok: false, reason: "bad-email" };
  const all = await listDigestSubscriptions(env);
  const list = all.filter((s) => normalizeEmail(s.email) === want);
  const active = list.filter(isWatchActive);
  if (!active.length) {
    return {
      ok: true,
      email: want,
      emailRedacted: redactEmail(want),
      watchCount: list.length,
      activeCount: 0,
      wouldSend: false,
      mode: list.length ? "all_paused" : "no_watches",
      manageUrlPresent: false,
      sections: list.map((s) => ({
        key: s.key,
        lens: s.lens,
        query: describeFilter(s.lens, s.filter),
        paused: !!s.paused,
      })),
    };
  }
  const day = new Date().toISOString().slice(0, 10);
  const ctx = {
    FROM: env.ALERTS_FROM || "CityScroll <alerts@cityscroll.org>",
    LIVE: false,
    heartbeatDays: Number(env.HEARTBEAT_DAYS) || 14,
    today: day,
    isMonday: new Date().getUTCDay() === 1,
    counts: () => ({ "per-run": 0, daily: 0 }),
    caps: { "per-run": 9999, daily: 9999 },
    onSent: async () => {},
    advanceState: true,
  };
  let result;
  if (active.length === 1) {
    result = await processOneSub(env, active[0], ctx);
  } else {
    result = await processAccountRollup(env, active, ctx);
  }
  return {
    ok: true,
    email: want,
    emailRedacted: redactEmail(want),
    watchCount: list.length,
    activeCount: active.length,
    rollup: active.length > 1,
    wouldSend: !!(result.dryRun || result.sent),
    mode: active.length > 1 ? "rollup" : "single",
    result,
    dayLogPreview: active.length > 1
      ? toRollupDayLogEntry(result, { day })
      : toDayLogEntry(result, { day }),
  };
}

/**
 * Render the next scheduled delivery for one subscriber without evaluating any
 * delivery-side writes. The returned preview is produced by the same single- or
 * account-level renderer used by the scheduled drain.
 */
export async function previewNextDigestForSubscriber(env, subscriberId, { day, now = new Date() } = {}) {
  const all = await listDigestSubscriptions(env, { readOnly: true });
  const list = all.filter((s) => s.subscriber_id === subscriberId);
  const active = list.filter(isWatchActive);
  if (!list.length) return { ok: false, reason: "subscriber-not-found" };

  const scheduledDay = day || new Date(now).toISOString().slice(0, 10);
  const ctx = {
    FROM: env.ALERTS_FROM || "CityScroll <alerts@cityscroll.org>",
    LIVE: false,
    previewOnly: true,
    capturePreviews: true,
    heartbeatDays: Number(env.HEARTBEAT_DAYS) || 14,
    today: scheduledDay,
    now,
    nowMs: new Date(now).getTime(),
    isMonday: new Date(`${scheduledDay}T00:00:00.000Z`).getUTCDay() === 1,
    counts: () => ({ "per-run": 0, daily: 0 }),
    caps: { "per-run": 9999, daily: 9999 },
    onSent: async () => {},
    advanceState: false,
  };
  if (!active.length) {
    return {
      ok: true,
      subscriberId,
      watchCount: list.length,
      activeCount: 0,
      mode: "empty",
      result: { kind: "empty", skipped: "all-paused", preview: null },
    };
  }
  const result = active.length === 1
    ? await processOneSub(env, active[0], ctx)
    : await processAccountRollup(env, active, ctx);
  return {
    ok: true,
    subscriberId,
    watchCount: list.length,
    activeCount: active.length,
    rollup: active.length > 1,
    mode: active.length > 1 ? "rollup" : "single",
    result,
  };
}

/**
 * Admin test-send: run the normal digest path with live delivery enabled for this request only.
 * State advancement is opt-in so a test message cannot consume tomorrow's notices by default.
 */
export async function digestSendTestForEmail(env, email, { live = false, advanceState = false } = {}) {
  const want = normalizeEmail(email);
  if (!want) return { ok: false, reason: "bad-email" };
  const all = await listDigestSubscriptions(env);
  const list = all.filter((s) => normalizeEmail(s.email) === want);
  const active = list.filter(isWatchActive);
  if (!active.length) {
    return {
      ok: true,
      email: want,
      emailRedacted: redactEmail(want),
      watchCount: list.length,
      activeCount: 0,
      wouldSend: false,
      mode: list.length ? "all_paused" : "no_watches",
      manageUrlPresent: false,
      sections: list.map((s) => ({ key: s.key, lens: s.lens, query: describeFilter(s.lens, s.filter), paused: !!s.paused })),
    };
  }
  const day = new Date().toISOString().slice(0, 10);
  const ctx = {
    FROM: env.ALERTS_FROM || "CityScroll <alerts@cityscroll.org>",
    LIVE: !!live,
    advanceState: !!advanceState,
    heartbeatDays: Number(env.HEARTBEAT_DAYS) || 14,
    today: day,
    isMonday: new Date().getUTCDay() === 1,
    counts: () => ({ "per-run": 0, daily: 0 }),
    caps: { "per-run": 9999, daily: 9999 },
    onSent: async () => {},
  };
  const result = active.length === 1
    ? await processOneSub(env, active[0], ctx)
    : await processAccountRollup(env, active, ctx);
  return {
    ok: true,
    live: !!live,
    advanceState: !!advanceState,
    email: want,
    emailRedacted: redactEmail(want),
    watchCount: list.length,
    activeCount: active.length,
    rollup: active.length > 1,
    wouldSend: !!(result.dryRun || result.sent),
    mode: active.length > 1 ? "rollup" : "single",
    manageUrlPresent: !!result.manageUrlPresent,
    sections: result.sections || [{ lens: result.lens, query: result.queryLabel, new: result.new, action: result.action }],
    result,
  };
}

export async function loadDigestSubscription(env, key) {
  if (!env.SUBS) return null;
  try {
    const v = JSON.parse(await env.SUBS.get(key));
    if (!v || !v.email) return null;
    const { record, changed } = await ensureSubscriptionIdentity(v, key);
    if (changed) {
      try { await env.SUBS.put(key, JSON.stringify(record)); } catch { /* queue can still evaluate the legacy record */ }
    }
    return { key, ...record };
  } catch {
    return null;
  }
}

// Persist the updated health record onto the subscription's own SUBS entry — no separate KV
// namespace, per the "no new per-user tracking beyond the already-stored subscription" rule.
// Fail-soft: a write failure here must never break digest compilation for this (or any other) sub.
async function saveSubHealth(env, s, health) {
  if (!env.SUBS) return;
  try {
    const { key, ...record } = s;
    await env.SUBS.put(s.key, JSON.stringify({ ...record, health }));
  } catch { /* ignore — health tracking is best-effort */ }
}

// ---- query a watch against the City Record -------------------------------

// Honest deadline label: due dates in year >= 2090 are rolling placeholders (EDA:
// pre-qualified-list entries), not real deadlines — never render them as dates.
// Prefer a row's transported response_deadline / bid_opening projection when
// present so timed precision and unconfirmed conflicts survive email prep.
export function dueLabel(dueDateOrRow, maybeRow = null) {
  const row = maybeRow && typeof maybeRow === "object"
    ? maybeRow
    : (dueDateOrRow && typeof dueDateOrRow === "object" && !Array.isArray(dueDateOrRow)
      ? dueDateOrRow
      : null);
  if (row && (row.response_deadline || row.bid_opening)) {
    return digestDeadlineMetaLabel(row) || "";
  }
  const dueDate = row ? row.due_date : dueDateOrRow;
  if (!dueDate) return "";
  const s = String(dueDate);
  const year = Number(s.slice(0, 4));
  if (Number.isFinite(year) && year >= 2090) return "no fixed deadline (rolling)";
  return "due " + s.slice(0, 10);
}

export async function fetchSodaRowsWithRetry(url, {
  fetchFn = fetch,
  waitFn = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  nowFn = () => Date.now(),
  budgetMs = SODA_RETRY_BUDGET_MS,
  delaysMs = SODA_RETRY_DELAYS_MS,
  candidatePage = null,
  hedgeDelayMs = 5000,
} = {}) {
  const attempts = delaysMs.length + 1;
  const startedAt = nowFn();
  const controller = new AbortController();
  let made = 0;
  let firstReadPending = true;
  let candidateTimer;
  let candidateRead;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = markUpstreamFailure(new Error("SODA read timed out at retry deadline"), {
        source: "soda", httpStatus: null, attempts: made,
      });
      controller.abort(error);
      reject(error);
    }, budgetMs);
  });
  try {
    // The deadline covers headers, body consumption and retry waits. A budget checked only
    // between attempts cannot interrupt the stalled read that needs it most.
    const ordered = read();
    if (!candidatePage) return await Promise.race([ordered, timeout]);
    // Keep the ordinary read alive for its entire deadline. Only a slow first
    // request can start a second query, charged to the same request allowance.
    const candidate = new Promise((resolve) => {
      candidateTimer = setTimeout(() => {
        if (!firstReadPending || made !== 1 || made >= attempts || controller.signal.aborted) return;
        made++;
        candidateRead = readCompletePage().catch(() => null);
        candidateRead.then((rows) => { if (rows) resolve(rows); });
      }, hedgeDelayMs);
    });
    const originalOrCandidate = ordered.catch(async (error) => {
      const rows = await candidateRead;
      if (rows) return rows;
      throw error;
    });
    return await Promise.race([originalOrCandidate, candidate, timeout]);
  } finally {
    clearTimeout(timer);
    clearTimeout(candidateTimer);
    if (candidatePage) controller.abort();
  }

  async function readCompletePage() {
    const response = await fetchFn(candidatePage.url, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return newestFromCompletePage(await response.json(), candidatePage.size, candidatePage.limit);
  }

  async function read() {
    let lastError = null;
    for (let attempt = 0; made < attempts; attempt++) {
      controller.signal.throwIfAborted();
      made++;
      let response;
      try {
        response = await fetchFn(url, { signal: controller.signal });
      } catch (error) {
        firstReadPending = false;
        lastError = markUpstreamFailure(error, { source: "soda", httpStatus: null, attempts: made });
        if (!(await pauseWithinBudget(attempt))) throw lastError;
        continue;
      }
      if (response.ok) return await response.json();
      firstReadPending = false;
      const transient = RETRYABLE_SODA_STATUSES.has(response.status);
      // Release the body before retrying rather than consuming another connection slot.
      await response.body?.cancel();
      lastError = new Error(transient
        ? `SODA ${response.status} (source unavailable after ${made} attempt${made === 1 ? "" : "s"})`
        : `SODA ${response.status}`);
      if (transient) markUpstreamFailure(lastError, { source: "soda", httpStatus: response.status, attempts: made });
      if (!transient || !(await pauseWithinBudget(attempt))) throw lastError;
    }
    throw lastError;
  }

  async function pauseWithinBudget(attempt) {
    if (controller.signal.aborted || made >= attempts) return false;
    const delay = delaysMs[attempt];
    if (delay == null || nowFn() - startedAt + delay >= budgetMs) return false;
    await waitFn(delay);
    return !controller.signal.aborted;
  }
}

// When the entire search fits on one unsorted publisher page, the newest
// records can be selected locally. Ask the publisher to resolve any date tie.
function newestFromCompletePage(rows, pageSize, limit) {
  if (!Array.isArray(rows) || rows.length >= pageSize ||
      rows.some((row) => !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/.test(row?.start_date))) return null;
  const sorted = [...rows].sort((a, b) => b.start_date.localeCompare(a.start_date));
  for (let i = 0; i < Math.min(limit, sorted.length - 1); i++) {
    if (sorted[i].start_date === sorted[i + 1].start_date) return null;
  }
  return sorted.slice(0, limit);
}

export async function runWatch(w, options = {}) {
  const params = new URLSearchParams();
  params.set("$select", "request_id,start_date,agency_name,short_title,pin,contract_amount,vendor_name,due_date,contact_name,contact_phone,email,street_address_1,section_name,type_of_notice_description,address_to_request,selection_method_description,additional_description_1");
  params.set("$limit", String(w.limit || 25));
  params.set("$order", "start_date DESC");

  if (w.type === "awards") {
    // Cap excludes data-entry errors (EDA: 3 rows >= $10B, max legit ≈ $6.68B) which
    // would otherwise dominate any amount-sorted digest.
    params.set("$where", `type_of_notice_description='Award' AND contract_amount >= ${Number(w.min) || 1000000} AND contract_amount < 10000000000`);
  } else if (w.where || w.q) {
    if (w.where) params.set("$where", w.where);
    if (w.q) params.set("$q", w.q);
  }

  const orderedUrl = `${SODA}?${params}`;
  const limit = Number(params.get("$limit"));
  const pageSize = 128;
  if (w.type !== "search" || !w.q || !Number.isInteger(limit) || limit < 1 || limit >= pageSize) {
    return fetchSodaRowsWithRetry(orderedUrl, options);
  }
  params.delete("$order");
  params.set("$limit", String(pageSize));
  return fetchSodaRowsWithRetry(orderedUrl, {
    ...options, candidatePage: { url: `${SODA}?${params}`, size: pageSize, limit },
  });
}

// ---- actionable digest (phone / email / links per item) ------------------

// ---- match-evidence rendering (shared by digestHtml + subDigestHtml) -----
// ev comes from matchEvidence() (lib/digest.mjs); esc is the caller's own HTML-escaper.
//
// titleHtml: the item's title, term <mark>-highlighted when the TITLE is what matched.
// ev.index is an offset into the unescaped title, so slicing happens before escaping --
// otherwise an escaped "&amp;" earlier in the string could shift the highlight off-target.
function titleHtml(title, ev, esc) {
  if (!ev || ev.field !== "title") return esc(title);
  const before = esc(title.slice(0, ev.index));
  const hit = esc(title.slice(ev.index, ev.index + ev.term.length));
  const after = esc(title.slice(ev.index + ev.term.length));
  return `${before}<mark style="background:#ffe58a;padding:0 1px">${hit}</mark>${after}`;
}
// evidenceLineHtml: a one-line "why this matched" note for a match NOT in the title -- a
// snippet from the description, or (last resort, ev.field==="unknown") just the term -- so
// an item never appears with nothing visible explaining the match.
// Skipped when the title itself already carries the hit (ev.field === "title").
// Placed under the title / before action chrome so scan order leads with match evidence.
function evidenceLineHtml(ev, esc, lang) {
  if (!ev || ev.field === "title") return "";
  const mark = (s) => `<mark style="background:#fbf1d8;color:inherit;padding:0 1px">${esc(s)}</mark>`;
  const html = ev.field === "description"
    ? emailT(lang, "digest_match_snippet", { snippet: `${esc(ev.before)}${mark(ev.hit)}${esc(ev.after)}` })
    : emailT(lang, "digest_match_unknown", { term: mark(ev.term) });
  // CityScroll brand: system-ui + blue rule (same accent as prefs / primary CTAs), not italic-muted.
  return `<div data-match-evidence="1" style="margin:5px 0 6px;padding:5px 8px;border-left:3px solid #1a44e0;background:#f4f6fb;color:#12181f;font:13px/1.45 system-ui,sans-serif">${html}</div>`;
}

// Time + action awareness (phase, open/closing-soon/closed, extracted next step).
// Pure render in digest_item_awareness.mjs — reuses site action_registry handoffs.
// opts.kind is the digest query kind (rfp/award/rules/meetings/property/rezone/…).
function temporalActionHtml(row, esc, lang = "en", opts = {}) {
  return itemAwarenessHtml(row, esc, lang, opts);
}

function digestMeetingDetailsHtml(row, esc, calendarBase = "https://api.cityscroll.org") {
  const isMeeting = row?.section_name === "Public Hearings and Meetings"
    || (row?.section_name === "Agency Rules" && row?.event_date);
  if (!isMeeting || !row?.event_date) return "";
  const normalized = normalizeHearing(row);
  const access = normalized.meeting_access || {};
  const mode = access.mode === "remote" ? "Online" : access.mode === "hybrid" ? "Hybrid" : access.mode === "in-person" ? "In person" : "Mode not stated";
  const facts = [`Mode: ${mode}`];
  if (access.in_person_location) facts.push(`Location: ${access.in_person_location}`);
  const join = access.remote_join_url;
  if (join) facts.push(`<a href="${esc(join)}">Join online</a>`);
  if (access.dial_in?.length) facts.push(`Dial-in: ${access.dial_in.join(", ")}`);
  const calendar = row.request_id
    ? `${calendarBase}/meeting.ics?id=${encodeURIComponent(row.request_id)}`
    : null;
  if (calendar) facts.push(`<a href="${esc(calendar)}">Add to calendar</a>`);
  return `<div data-meeting-access="1" style="color:#444;font-size:13px;margin:3px 0">${facts.map((fact) => fact.includes("<a ") ? fact : esc(fact)).join(" · ")}</div>`;
}

function attachMaterializedHearing(rows, hearingView) {
  const byId = new Map((hearingView?.hearings || []).map((hearing) => [String(hearing.request_id), hearing]));
  return (rows || []).map((row) => {
    const hearing = byId.get(String(row?.request_id || ""));
    if (!hearing) return row;
    return {
      ...row,
      event_date: row.event_date || hearing.event_date || null,
      venue: row.venue || hearing.venue || null,
      participation: row.participation || hearing.participation || null,
      meeting_access: row.meeting_access || hearing.meeting_access || null,
      hearing_record: hearing,
    };
  });
}

async function hearingViewForAlertRows(env, rows) {
  const cached = await readJsonKv(env.ALERT_STATE, HEARINGS_KV_KEY);
  const cachedIds = new Set((cached?.hearings || []).map((hearing) => String(hearing.request_id)));
  const missingRuleHearing = (rows || []).some((row) => (
    row?.section_name === "Agency Rules"
    && row?.event_date
    && !cachedIds.has(String(row.request_id))
  ));
  if (!missingRuleHearing) return cached;
  if (!alertHearingRefresh) {
    alertHearingRefresh = buildHearingView(globalThis.fetch, new Date()).catch(() => cached);
  }
  return alertHearingRefresh;
}

function digestHtml(w, rows) {
  const money = (n) => (n == null || n === "" ? "" : "$" + Number(n).toLocaleString("en-US"));
  const esc = (s) => String(s == null ? "" : s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const keywords = w.q ? [String(w.q)] : [];
  const digestKind = w.type === "awards" ? "award" : "rfp";
  const today = new Date().toISOString().slice(0, 10);
  const items = rows
    .map((r) => {
      const titleText = r.short_title || r.section_name || "Notice";
      const ev = r.text_query_evidence
        ? matchEvidenceFromTextQuery(r)
        : matchEvidence(titleText, r.additional_description_1, keywords);
      const acts = [];
      if (r.email) acts.push(`<a href="mailto:${esc(r.email)}">✉ Email</a>`);
      if (r.contact_phone) acts.push(`<a href="tel:${esc(String(r.contact_phone).replace(/[^0-9+]/g, ""))}">☎ Call</a>`);
      acts.push(`<a href="${REQ_URL(r.request_id)}">↗ View in City Record</a>`);
      const sub = [r.agency_name, r.pin ? "PIN " + r.pin : "", money(r.contract_amount), dueLabel(r)]
        .filter(Boolean).map(esc).join(" · ");
      return `<li data-digest-item="1" style="margin:0 0 14px"><b><a href="${REQ_URL(r.request_id)}">${titleHtml(titleText, ev, esc)}</a></b>
        ${evidenceLineHtml(ev, esc, "en")}
        <span style="color:#555;font-size:13px">${sub}</span><br>
        ${temporalActionHtml(r, esc, "en", { kind: digestKind, today })}
        ${digestMeetingDetailsHtml(r, esc)}
        <span style="font-size:13px">${acts.join(" &nbsp; ")}</span></li>`;
    })
    .join("");
  return `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll — ${esc(w.label)}</h2>
    <p style="color:#555">${rows.length} new ${rows.length === 1 ? "notice" : "notices"} in The City Record.</p>
    <ul style="list-style:none;padding:0">${items}</ul>
    <p style="color:#999;font-size:12px">You subscribed to this slice on cityscroll.org. <a href="mailto:alerts@cityscroll.org?subject=unsubscribe">Unsubscribe</a>.</p>
  </div>`;
}

// Subscriber Reply-To retains its compatibility default independently of the operator
// notification recipient. Prefer ALERTS_REPLY_TO, then the established digest reply address.
function replyToAddress(env) {
  return env.ALERTS_REPLY_TO || "alerts@crol-list.org";
}

// Build the Resend payload shape used by both live sends and ALERTS_LIVE dry-run logging.
function emailPayload(env, from, to, subject, html, listUnsub, oneClick) {
  const body = { from, to, subject, html, reply_to: replyToAddress(env) };
  // List-Unsubscribe: clients render a native Unsubscribe button. mailto form (legacy config
  // watches) lands at the reply address; https form + List-Unsubscribe-Post = RFC 8058 one-click.
  if (listUnsub) {
    body.headers = { "List-Unsubscribe": listUnsub };
    if (oneClick) body.headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  return body;
}

function logDryRunEmail(payload, omitBody = false) {
  const safeUrl = (value) => String(value || "").replace(/([?&](?:token|s)=)[^&>\s]+/gi, "$1[redacted]");
  const safeHtml = payload.html ? payload.html.replace(/([?&](?:token|s)=)[^\"'&\s<]+/gi, "$1[redacted]") : payload.html;
  console.log("alerts dry-run (no send):", JSON.stringify({
    from: payload.from,
    reply_to: payload.reply_to,
    to: payload.to,
    subject: payload.subject,
    listUnsub: safeUrl(payload.headers?.["List-Unsubscribe"] || null),
    htmlBytes: payload.html ? payload.html.length : 0,
    ...(omitBody ? {} : { html: safeHtml }),
    headers: payload.headers ? { ...payload.headers, "List-Unsubscribe": safeUrl(payload.headers["List-Unsubscribe"]) } : null,
  }));
}

export async function sendOpsAlert(env, { guard, signature, subject, text, emergency, now = new Date(), observedAt = now.toISOString() } = {}) {
  if (!opsNotificationDecision({ guard, emergency }, now).email) return { accepted: false, reason: "desk-only" };
  const incidentSignature = typeof signature === "string" ? signature.trim().slice(0, 128) : "";
  if (!incidentSignature) return { accepted: false, reason: "incident-signature-required" };
  const { recordOutboundOpsSendReceipt } = await import("./reliability_watchdogs.mjs");
  if (!isMailConfigured(env)) {
    const result = { accepted: false, reason: "resend-not-configured" };
    await recordOutboundOpsSendReceipt(env, result, new Date(observedAt));
    return result;
  }
  const safeGuard = String(guard || "reliability").slice(0, 80);
  const body = `<p>${String(text || `${safeGuard} failed at ${observedAt}.`)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", " ")}</p>`;
  const configuredTimeout = Number(env.OPS_EMERGENCY_SEND_TIMEOUT_MS);
  const providerTimeoutMs = Number.isFinite(configuredTimeout)
    ? Math.max(1, Math.min(configuredTimeout, 30_000))
    : 10_000;
  try {
    const accepted = await sendEmail(env, env.ALERTS_FROM || "CityScroll <alerts@cityscroll.org>", OPS_ALERT_TO,
      subject || `CityScroll reliability alert: ${safeGuard}`, body, null, false, {
        kind: "operator",
        idempotencyKey: incidentSignature,
        timeoutMs: providerTimeoutMs,
      });
    const result = { accepted: true, provider: accepted };
    await recordOutboundOpsSendReceipt(env, result, new Date(observedAt));
    return result;
  } catch (error) {
    const reason = error?.deliveryStatus === "rejected" ? "resend-rejected" : "delivery-indeterminate";
    const result = { accepted: false, reason, error: String(error?.message || error) };
    await recordOutboundOpsSendReceipt(env, result, new Date(observedAt));
    return result;
  }
}

async function sendEmail(env, from, to, subject, html, listUnsub, oneClick, options = {}) {
  if (options.kind !== "operator") await requireRecoveryClear(env, null, true);
  const body = emailPayload(env, from, to, subject, html, listUnsub, oneClick);
  const timeoutMs = Number(options.timeoutMs);
  const controller = Number.isFinite(timeoutMs) && timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(new Error("Resend request timed out")), timeoutMs) : null;
  try {
    let r;
    try {
      r = await deliverMail(env, body, {
        kind: options.kind || "digest",
        idempotencyKey: options.idempotencyKey,
        signal: controller?.signal,
      });
    } catch (error) {
      error.deliveryStatus = "indeterminate";
      throw error;
    }
    if (!r.ok) {
      const detail = await r.text().catch(() => "unreadable response");
      const error = new Error(`Resend ${r.status}: ${detail}`);
      error.deliveryStatus = r.status === 408 || r.status === 409 || r.status >= 500 ? "indeterminate" : "rejected";
      throw error;
    }
    try {
      return await r.json();
    } catch (error) {
      error.deliveryStatus = "indeterminate";
      throw error;
    }
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

// ---- per-watch "already seen" state (Workers KV) -------------------------

async function getSeen(env, id) {
  if (!env.ALERT_STATE) return new Set();
  try {
    const raw = await env.ALERT_STATE.get(`seen:${id}`);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch { return new Set(); }
}

async function readJsonKv(namespace, key) {
  if (!namespace) return null;
  try {
    const raw = await namespace.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function markSeen(env, id, ids) {
  if (!env.ALERT_STATE) return;
  try {
    const prev = await getSeen(env, id);
    ids.forEach((x) => prev.add(x));
    // keep the last ~500 ids so the value doesn't grow without bound
    await env.ALERT_STATE.put(`seen:${id}`, JSON.stringify([...prev].slice(-500)));
  } catch { /* ignore */ }
}

// ---- daily send counter (the denial-of-wallet ceiling, Workers KV) -------

async function getSendCount(env, day) {
  if (!env.ALERT_STATE) return 0;
  try { return Number(await env.ALERT_STATE.get(`sendcount:${day}`)) || 0; } catch { return 0; }
}

async function setSendCount(env, day, n) {
  if (!env.ALERT_STATE) return;
  // expire after 2 days so per-day counter keys self-clean
  try { await env.ALERT_STATE.put(`sendcount:${day}`, String(n), { expirationTtl: 3456000 }); } catch { /* ignore */ } // 40d: /stats reads a 7-day window; cap logic only ever reads today
}

// ---- per-sub "last time we emailed them" (Workers KV) --------------------
// Drives the confidence feature: the "since <date>" window and the daily heartbeat cadence.
// Durable (no TTL); value is a date string like "2026-07-02".

async function getLastSent(env, id) {
  if (!env.ALERT_STATE) return null;
  try { return (await env.ALERT_STATE.get(`lastsent:${id}`)) || null; } catch { return null; }
}

async function setLastSent(env, id, date) {
  if (!env?.ALERT_STATE?.put) return false;
  await env.ALERT_STATE.put(`lastsent:${id}`, date);
  return true;
}

// Provider acceptance is the delivery commit point. Persist the per-watch watermark and seen
// identities before any later bookkeeping can fail; KV puts are idempotent, so retries of the
// same confirmed send converge on the same state without reopening the delivery window.
async function recordConfirmedWatchSend(env, { key, day, seenId = null, seenIds = [] } = {}) {
  if (!key || !day) return;
  await setLastSent(env, key, day);
  if (seenId && Array.isArray(seenIds) && seenIds.length) {
    await markSeen(env, seenId, seenIds);
  }
}

// ---- confirmed subscriptions (SUBS KV) -----------------------------------

export async function* iterateDigestSubscriptions(env, { readOnly = false } = {}) {
  if (!env.SUBS) return;
  let cursor;
  try {
    do {
      const res = await env.SUBS.list({ prefix: "sub:", cursor });
      for (const k of res.keys) {
        try {
          const parsed = JSON.parse(await env.SUBS.get(k.name));
          if (parsed && parsed.email) {
            const { record, changed } = await ensureSubscriptionIdentity(parsed, k.name);
            if (changed && !readOnly) {
              try { await env.SUBS.put(k.name, JSON.stringify(record)); } catch { /* read remains compatible with minimal KV fixtures */ }
            }
            yield { key: k.name, ...record };
          }
        } catch { /* skip a malformed record */ }
      }
      cursor = res.list_complete ? null : res.cursor;
    } while (cursor);
  } catch { /* SUBS unavailable → no self-serve sends this run */ }
}

export async function listDigestSubscriptions(env, options = {}) {
  const out = [];
  for await (const subscription of iterateDigestSubscriptions(env, options)) out.push(subscription);
  return out;
}

// Check whether the D1 notices mirror is fresh enough to trust for digest matching.
// "Fresh" = the ingest_cursor (max ingested start_date) is within 2 days of today.
// A stale or missing cursor means the mirror hasn't been updated recently; fall back to SODA.
async function isMirrorFresh(db, todayISO) {
  try {
    const row = await db.prepare("SELECT v FROM ingest_state WHERE k = ?").bind("ingest_cursor").first();
    if (!row || !row.v) return false;
    const cursor = String(row.v).slice(0, 10);
    const cursorMs = new Date(cursor + "T00:00:00Z").getTime();
    const todayMs  = new Date(todayISO  + "T00:00:00Z").getTime();
    return (todayMs - cursorMs) <= 2 * 86400_000; // within 2 days
  } catch {
    return false; // any error → treat as stale, use SODA
  }
}

// A one-click unsubscribe URL: a long-lived signed token carrying the sub's KV key.
async function unsubLink(env, subKey) {
  if (!env.TOKEN_SECRET) return "mailto:alerts@cityscroll.org?subject=unsubscribe";
  const base = env.CONFIRM_BASE || "https://api.cityscroll.org"; // branded custom domain covered by zone protections
  const token = await signToken(env.TOKEN_SECRET, { k: subKey }, { ttlSeconds: 60 * 24 * 3600 });
  return `${base}/unsubscribe?token=${encodeURIComponent(token)}`;
}

// Account-level unsubscribe: removes every watch for this email.
async function unsubAllLink(env, email) {
  if (!env.TOKEN_SECRET) return "mailto:alerts@cityscroll.org?subject=unsubscribe-all";
  const base = env.CONFIRM_BASE || "https://api.cityscroll.org";
  const token = await signToken(
    env.TOKEN_SECRET,
    { all: 1, e: normalizeEmail(email) },
    { ttlSeconds: 60 * 24 * 3600 },
  );
  return `${base}/unsubscribe?token=${encodeURIComponent(token)}`;
}

function districtGroupedListHtml(rows, renderItem, esc) {
  return groupDistrictDigestRows(rows).map((section) => (
    `<section class="district-action-section" data-district-section="${esc(section.id)}" style="margin:20px 0 0">`
      + `<h3 style="font-family:system-ui;margin:0 0 10px">${esc(section.label)}</h3>`
      + `<ul style="list-style:none;padding:0;margin:0">${section.items.map(renderItem).join("")}</ul>`
      + "</section>"
  )).join("");
}

function rulesGroupedListHtml(rows, renderItem, esc, today) {
  try {
    const groups = groupDigestRowsByActionBand(rows, { now: today });
    const bandEn = {
      rule_band_comment_open: "Comment window open",
      rule_band_comment_open_days: (v) => `Comment window open (${v?.n ?? "?"} days left)`,
      rule_band_hearing: "Hearing scheduled — attend",
      rule_band_hearing_dated: (v) => `Hearing scheduled — attend on ${v?.date || ""}`,
      rule_band_adopted: "Adopted",
      rule_band_adopted_effective: (v) => `Adopted — takes effect ${v?.date || ""}`,
      rule_band_other: "Other rule notices",
    };
    const renderEntry = (e) => {
      const row = { ...(e.primary || e) };
      if (e.action_band) row.action_band = e.action_band;
      return renderItem(row);
    };
    const renderBlock = (g) => {
      const labelText = rulesActionBandLabel({
        band_id: g.band_id,
        days_left: g.days_left,
        hearing_date: g.hearing_date,
        effective_date: g.effective_date,
      }, (key, vars) => {
        const v = bandEn[key];
        return typeof v === "function" ? v(vars) : (v || key);
      });
      return `<h3 style="margin:16px 0 8px;font-family:system-ui;font-size:14px;color:#1a1a1a;border-bottom:1px solid #ddd;padding-bottom:4px">${esc(labelText)}</h3>
          <ul style="list-style:none;padding:0">${g.entries.map(renderEntry).join("")}</ul>`;
    };
    return groups.map(renderBlock).join("") || `<ul style="list-style:none;padding:0">${rows.map(renderItem).join("")}</ul>`;
  } catch {
    return `<ul style="list-style:none;padding:0">${rows.map(renderItem).join("")}</ul>`;
  }
}

// Digest for a self-serve sub — award / rfp (City Record) or rezone (ZAP) items.
// keywords: the sub's filter.keywords (money/property/rules/meetings lenses only -- entity
// subs match by name, not keyword, so they pass none and get no evidence line, correctly).
// w: this watch's encodeWatchFilter() output (w12-12) — null for a rezone digest, which links
// straight to ZAP below and never touches CityScroll's own notice view.
function judgeCoverage(floor) {
  if (floor === "possible") return " Only strong and possible fits for your company.";
  if (floor === "strong") return " Only strong fits for your company.";
  return "";
}

function judgeNoteHtml(row, esc) {
  return row.watch_judge_note ? ` <span style="color:#555;font-size:13px">${esc(row.watch_judge_note)}</span>` : "";
}

export function subDigestHtml(label, kind, rows, unsubUrl, since, base = "https://api.cityscroll.org", forecasts = [], lang = "en", keywords = [], w = null, healthNote = "", sessionTok = null, manageUrl = null, todayOverride = null, catchUp = false, judgeFloor = null) {
  const usd = (n) => (n == null || n === "" ? "" : "$" + Number(n).toLocaleString("en-US"));
  const esc = (s) => String(s == null ? "" : s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const cr = (id) => `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}`;
  // Event-clock "today" for open / closing-soon / closed — render-only; does not affect send timing.
  // Prefer the digest run clock (ctx.today) so awareness matches the evaluated day and tests can pin it.
  const today = /^\d{4}-\d{2}-\d{2}/.test(String(todayOverride || ""))
    ? String(todayOverride).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const item = (r) => {
    const itemKind = kind === "district" ? r.district_kind : kind;
    const itemClass = kind === "district" ? ' class="district-item"' : "";
    if (itemKind === "council-matter" || r.matter_update_key || r.council_matter_watch?.update_key) {
      const link = r.href
        ? (String(r.href).startsWith("http") ? r.href : `https://cityscroll.org${r.href}`)
        : `https://cityscroll.org/matters/${encodeURIComponent(r.matter_id || "")}/`;
      const kind = r.kind || r.council_matter_watch?.kind || "occurred";
      const meta = [`Council matter ${r.matter_id || ""}`, kind].filter(Boolean).map(esc).join(" · ");
      return `<li data-digest-item="1" data-matter-update-kind="${esc(kind)}"${itemClass} style="margin:0 0 14px"><b><a href="${esc(link)}">${esc(r.short_title || "Council matter update")}</a></b><br>
        <span style="color:#555;font-size:13px">${meta}</span><br>
        <span style="font-size:13px"><a href="${esc(link)}">View matter history</a></span></li>`;
    }
    if (itemKind === "meetings" && r.meeting_id) {
      const meetingLink = `${digestPermalinkUrl("meetings", r.meeting_id)}/`;
      const institution = r.board_name || r.agency || r.agency_name || "";
      const committee = r.committee?.name || "";
      const venue = r.venue?.address || r.venue?.name || "";
      const materials = (r.meeting_documents || [])
        .filter((document) => document.attachment_status === "attached")
        .map((document) => document.title || document.role)
        .filter(Boolean);
      const meta = [institution, committee, r.event_date ? `event ${String(r.event_date).slice(0, 10)}` : "", venue]
        .filter(Boolean).map(esc).join(" · ");
      const records = materials.length ? `<br><span style="color:#555;font-size:13px">${esc(materials.join(" · "))}</span>` : "";
      const sourceActions = Array.isArray(r.official_source_actions) && r.official_source_actions.length
        ? r.official_source_actions
        : (r.source_url ? [{
          label: r.source_system === "nyc_legistar_events" || r.source_system === "legistar"
            ? "NYC Council Legistar"
            : "Official source",
          href: r.source_url,
        }] : []);
      const sourceLinks = sourceActions
        .filter((action) => action?.href)
        .map((action) => ` &nbsp; <a href="${esc(action.href)}">${esc(action.label || "Official source")}</a>`)
        .join("");
      return `<li data-digest-item="1"${itemClass} style="margin:0 0 14px"><b><a href="${meetingLink}">${esc(r.title || "Meeting")}</a></b><br>
        <span style="color:#555;font-size:13px">${meta}</span>${records}<br>
        <span style="font-size:13px"><a href="${meetingLink}">↗ View meeting details</a>${sourceLinks}</span></li>`;
    }
    if (itemKind === "exam") {
      const link = `https://cityscroll.org/exams/${encodeURIComponent(r.exam_number)}/`;
      const dates = r.application_start && r.application_end
        ? `${String(r.application_start).slice(0, 10)}–${String(r.application_end).slice(0, 10)}`
        : "";
      const meta = [`Exam ${r.exam_number}`, dates, r.open_window_band].filter(Boolean).map(esc).join(" · ");
      const noe = r.notice_url ? `<span style="color:#33691e;font-size:13px">NOE posted</span><br>` : "";
      return `<li data-digest-item="1"${itemClass} style="margin:0 0 14px"><b><a href="${link}">${esc(r.title || "Civil-service exam")}</a></b><br>
        <span style="color:#555;font-size:13px">${meta}</span><br>${noe}
        <span style="font-size:13px"><a href="${link}">↗ View exam on CityScroll</a>${r.notice_url ? ` &nbsp; <a href="${esc(r.notice_url)}">Official NOE</a>` : ""}</span></li>`;
    }
    if (itemKind === "obligation") {
      // Statutory mandate world-state: never assert compliance / non-compliance.
      // Prediction branch frames the expected public-record event + window plainly.
      const agencySlug = r.agency_id
        || String(r.agency_name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const agencyPath = agencySlug
        ? `https://cityscroll.org/agencies/${encodeURIComponent(agencySlug)}/`
        : "https://cityscroll.org/agencies/";
      const predictionsPath = agencySlug
        ? `https://cityscroll.org/agencies/${encodeURIComponent(agencySlug)}/#mandates-predictions`
        : agencyPath;
      const isPredicted = r.predicted_event === true || !!r.expected_event_kind;
      const deadline = r.deadline_date
        ? (isPredicted
          ? (Number.isFinite(r.days_to_deadline) && r.days_to_deadline >= 0
            ? `Expected by ${String(r.deadline_date).slice(0, 10)} · ${r.days_to_deadline} day${r.days_to_deadline === 1 ? "" : "s"}`
            : `Expected by ${String(r.deadline_date).slice(0, 10)}`)
          : `Statutory deadline ${String(r.deadline_date).slice(0, 10)}`)
        : (r.deadline_text ? `Deadline: ${r.deadline_text}` : "No computed deadline");
      const eventLine = isPredicted && r.expected_event_label
        ? r.expected_event_label
        : null;
      const band = isPredicted
        ? (r.prediction_band_label || r.prediction_band || null)
        : null;
      const meta = [r.agency_name, eventLine, r.deliverable_type, deadline, band, r.recurrence, r.citation]
        .filter(Boolean).map(esc).join(" · ");
      const source = r.legistar_url
        ? `<a href="${esc(r.legistar_url)}">Source law</a>`
        : "";
      const openLabel = isPredicted ? "↗ Expected mandate events" : "↗ Agency constellation";
      const openHref = isPredicted ? predictionsPath : agencyPath;
      return `<li data-digest-item="1"${itemClass}${isPredicted ? ' data-predicted-event="1"' : ""} style="margin:0 0 14px"><b>${esc(r.duty_text || r.short_title || "Statutory mandate")}</b><br>
        <span style="color:#555;font-size:13px">${meta}</span><br>
        <span style="font-size:13px"><a href="${openHref}">${openLabel}</a>${source ? ` &nbsp; ${source}` : ""}</span></li>`;
    }
    if (itemKind === "rezone") {
      // ZAP rows: project_name/public_status shape. Action rail uses zoningHandoff via
      // itemAwarenessHtml (View/comment on ZAP + phase status when published).
      const meta = [r.borough, r.community_district ? "CD " + r.community_district : "", r.public_status, r.primary_applicant, /^[ty1]/i.test(String(r.mih_flag || "")) ? "affordable housing" : ""]
        .filter(Boolean).map(esc).join(" · ");
      return `<li data-digest-item="1"${itemClass} style="margin:0 0 14px"><b><a href="https://zap.planning.nyc.gov/projects/${encodeURIComponent(r.project_id)}">${esc(landProjectDisplayTitle(r))}</a></b><br>
        <span style="color:#555;font-size:13px">${meta}</span><br>
        ${temporalActionHtml(r, esc, lang, { kind: "rezone", today })}
        <span style="font-size:13px"><a href="https://zap.planning.nyc.gov/projects/${encodeURIComponent(r.project_id)}">↗ View &amp; comment on ZAP</a></span></li>`;
    }
    if (r.procurement_id && !r.request_id) {
      const link = `https://cityscroll.org/procurements/${encodeURIComponent(r.procurement_id)}`;
      const stage = r.primary_stage || (Array.isArray(r.procurement_stages) ? r.procurement_stages.at(-1) : "");
      const meta = [
        r.agency_name,
        r.vendor_name,
        usd(r.contract_amount),
        stage ? String(stage).replaceAll("_", " ") : "",
        dueLabel(r),
      ]
        .filter(Boolean).map(esc).join(" · ");
      return `<li data-digest-item="1" data-procurement-id="${esc(r.procurement_id)}"${itemClass} style="margin:0 0 14px"><b><a href="${link}">${esc(r.short_title || "Contract")}</a></b><br>
        <span style="color:#555;font-size:13px">${meta}</span><br>
        <span style="font-size:13px"><a href="${link}">↗ View contract on CityScroll</a></span></li>`;
    }
    const titleText = r.short_title || "Notice";
    const ev = r.text_query_evidence
      ? matchEvidenceFromTextQuery(r)
      : matchEvidence(titleText, r.additional_description_1, keywords);
    const acts = [];
    if (r.email) acts.push(`<a href="mailto:${esc(r.email)}">✉ Email</a>`);
    const tel = String(r.contact_phone || "").replace(/[^0-9+]/g, "");
    if (tel.length >= 7) acts.push(`<a href="tel:${tel}">☎ Call</a>`);
    // Count-only click-through (R·B tier 3, team-approved 2026-07-02): /r bumps a per-day
    // counter and 302s to the permalink — no per-recipient tracking (see src/redirect.mjs).
    // The ?w= param (w12-12) rides along through the redirect unread and lands in the
    // permalink's own hash fragment — see src/redirect.mjs. `w` is already encodeWatchFilter()'s
    // own percent-encoded output, so it's placed directly, not re-encoded (that would double-encode).
    // Optional `s=` carries a pins-scoped magic-link token; /r exchanges it for a session
    // cookie and never forwards the token to the final cityscroll.org URL.
    const noticeLink = digestRedirectUrl(base, itemKind, r.request_id, {
      sessionToken: sessionTok,
      watchParam: w,
    });
    acts.push(`<a href="${noticeLink}">↗ View on CityScroll</a>`);
    acts.push(`<a href="${cr(r.request_id)}">City Record</a>`);
    if (kind === "rules" && r.action_band?.action_url) {
      const bandAct = r.action_band.band_id === "comment_open"
        ? "Comment on NYC Rules"
        : r.action_band.band_id === "hearing"
          ? "Hearing details"
          : "Official rule page";
      acts.unshift(`<a href="${esc(r.action_band.action_url)}">${esc(bandAct)}</a>`);
    }
    // Awards: show the published vendor when City Record provides it (same shape
    // as digItemHTML). "vendor unlisted" is reserved for award-arrival watches
    // that lack a counterparty, not money award notice digests.
    const meta = [r.agency_name,
      itemKind === "award" && r.vendor_name ? r.vendor_name : "",
      usd(r.contract_amount),
      dueLabel(r),
      r.event_date ? "event " + String(r.event_date).slice(0, 10) : ""]
      .filter(Boolean).map(esc).join(" · ");
    const propertyStage = itemKind === "property" && r.property_watch
      ? `<span style="color:#555;font-size:13px"><b>Matched at:</b> ${esc(propertyWatchStageLabel(r.property_watch.matched_at_stage))}${r.property_watch.transition ? ` · <b>${esc(r.property_watch.transition.label)}</b>` : ""}</span><br>`
      : "";
    const outcome = itemKind === "rules" ? renderCivicOutcomeTransition(r.post_event_outcome) : "";
    return `<li data-digest-item="1"${itemClass} style="margin:0 0 14px"><b><a href="${noticeLink}">${titleHtml(titleText, ev, esc)}</a></b>${judgeFloor ? judgeNoteHtml(r, esc) : ""}
      ${evidenceLineHtml(ev, esc, lang)}
      <span style="color:#555;font-size:13px">${meta}</span><br>
      ${propertyStage}
      ${outcome}
      ${temporalActionHtml(r, esc, lang, { kind: itemKind, today })}
      ${digestMeetingDetailsHtml(r, esc, base)}
      <span style="font-size:13px">${acts.join(" &nbsp; ")}</span></li>`;
  };

  let forecastsHtml = "";
  if (forecasts.length > 0) {
    const fItems = forecasts.map(f => (
      `<li data-digest-item="1" style="margin:0 0 14px"><b>Forecast renewal: ${esc(f.vendor_name || "Vendor")}</b><br>
        <span style="color:#555;font-size:13px">${esc(f.agency_name)} · Amount ${usd(f.amount)}</span><br>
        <span style="color:#a42;font-size:13px">Predicted Expiration: ${f.expiration_date} · 6-Month Warning: ${f.warning_date}</span></li>`
    )).join("");
    forecastsHtml = `<h3 style="margin-top:20px;border-top:1px solid #ddd;padding-top:15px;font-family:system-ui">Upcoming Procurement Forecasts (Early Warning)</h3>
      <p style="font-size:13px;color:#666;font-style:italic;margin-bottom:12px">These are estimated contract expirations, not active open solicitations.</p>
      <ul style="list-style:none;padding:0">${fItems}</ul>`;
  }

  const renderIntentItem = (r) => {
    const titleText = r.short_title || "Notice";
    const ev = r.text_query_evidence
      ? matchEvidenceFromTextQuery(r)
      : matchEvidence(titleText, r.additional_description_1, keywords);
    const acts = [];
    if (r.email) acts.push(`<a href="mailto:${esc(r.email)}">✉ Email</a>`);
    const tel = String(r.contact_phone || "").replace(/[^0-9+]/g, "");
    if (tel.length >= 7) acts.push(`<a href="tel:${tel}">☎ Call</a>`);
    const noticeLink = digestRedirectUrl(base, "rfp", r.request_id, {
      sessionToken: sessionTok,
      watchParam: w,
    });
    acts.push(`<a href="${noticeLink}">↗ View on CityScroll</a>`);
    acts.push(`<a href="${cr(r.request_id)}">City Record</a>`);
    const responseDate = formatIntentResponseDate(r.due_date);
    const meta = [
      r.agency_name,
      r.vendor_name,
      usd(r.contract_amount),
      responseDate ? `Response by ${responseDate}` : dueLabel(r),
    ].filter(Boolean).map(esc).join(" · ");
    return `<li data-digest-item="1" data-intent-notice="1" style="margin:0 0 14px"><b><a href="${noticeLink}">${titleHtml(titleText, ev, esc)}</a></b>
      ${evidenceLineHtml(ev, esc, lang)}
      <span style="color:#555;font-size:13px">${meta}</span><br>
      <p style="margin:6px 0 8px;font-size:13px;color:#12181f">${esc(intentPlainSentence(r.due_date))}</p>
      <span style="font-size:13px">${acts.join(" &nbsp; ")}</span></li>`;
  };

  // Rules digests: group by what you can do now (comment open / hearing / adopted / other).
  const intentRows = kind === "rfp" ? rows.filter(isIntentNoticeRow) : [];
  let listHtml;
  if (rows.length === 0) {
    listHtml = `<p style="color:#666;font-style:italic">No new active notices matching your criteria.</p>`;
  } else if (kind === "district") {
    listHtml = districtGroupedListHtml(rows, item, esc);
  } else if (kind === "rules") {
    listHtml = rulesGroupedListHtml(rows, item, esc, today);
  } else if (intentRows.length > 0) {
    const regularRows = rows.filter((r) => !isIntentNoticeRow(r));
    const regularHtml = regularRows.length
      ? `<ul style="list-style:none;padding:0">${regularRows.map(item).join("")}</ul>`
      : "";
    const intentHtml = `<section data-intent-section="1" style="margin-top:20px;border-top:1px solid #ddd;padding-top:15px"><h3 style="margin:0 0 10px;font-family:system-ui">${esc(INTENT_SECTION_HEADING)}</h3><ul style="list-style:none;padding:0">${intentRows.map(renderIntentItem).join("")}</ul></section>`;
    listHtml = `${regularHtml}${intentHtml}`;
  } else {
    listHtml = `<ul style="list-style:none;padding:0">${rows.map(item).join("")}</ul>`;
  }
  const itemWord = rows.length === 1
    ? emailT(lang, "digest_new_item_singular")
    : emailT(lang, "digest_new_item_plural");
  const gapFill = !!catchUp && !!since;
  const countLine = gapFill
    ? emailT(lang, "catch_up_intro", { n: rows.length, date: shortDate(since) })
    : since
      ? emailT(lang, "digest_new_items", { n: rows.length, item: itemWord, date: shortDate(since) })
      : emailT(lang, "digest_no_date", { n: rows.length, item: itemWord });

  const manageLine = manageUrl
    ? ` · <a href="${esc(manageUrl)}">${esc(emailT(lang, "digest_manage"))}</a>`
    : "";
  return `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll — ${esc(label)}</h2>
    <p data-digest-coverage="${gapFill ? "catch-up" : "current"}" style="color:#555">${esc(countLine + judgeCoverage(judgeFloor))}</p>
    ${listHtml}
    ${forecastsHtml}
    ${healthNote}
    <p style="color:#999;font-size:12px;margin-top:20px">${esc(emailT(lang, "digest_subscribed"))} <a href="${esc(unsubUrl)}">${esc(emailT(lang, "digest_unsubscribe"))}</a> (one-click — ${esc(emailT(lang, "digest_unsub_immediate"))})${manageLine}. ${esc(emailT(lang, "digest_prefs_cutover"))}</p>
  </div>`;
}

// The "no news" email — a weekly check-in or a daily heartbeat. Same house style as the digest so
// silence never reads as a malfunction: the subscriber hears from us on a predictable cadence.
// Explicit still-subscribed sentence so quiet is never confused with an outage.
export function quietHtml(label, action, since, unsubUrl, lang = "en", healthNote = "", manageUrl = null, judgeFloor = null) {
  const esc = (s) => String(s == null ? "" : s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const sinceStr = since ? `since ${shortDate(since)}` : "so far";
  const leadKey = action === "weekly-empty" ? "quiet_nothing_week" : "quiet_still_watching";
  const leadTpl = emailT(lang, leadKey, { label, since: sinceStr });
  // Replace the label placeholder with bold markup (emailT escapes nothing; we escape the label)
  const lead = leadTpl.replace(esc(label), `<b>${esc(label)}</b>`);
  const stillKey = action === "weekly-empty" ? "quiet_still_subscribed_week" : "quiet_still_subscribed";
  const stillTpl = emailT(lang, stillKey, { date: since ? shortDate(since) : "your last check-in" });
  const manageLine = manageUrl
    ? ` · <a href="${esc(manageUrl)}">${esc(emailT(lang, "digest_manage"))}</a>`
    : "";
  return `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll</h2>
    <p style="color:#333">${lead}</p>
    <p data-quiet-still-subscribed="1" style="color:#12181f;font-size:14px;margin:10px 0">${esc(stillTpl)}</p>
    <p style="color:#666;font-size:13px">${esc(emailT(lang, "quiet_working") + judgeCoverage(judgeFloor))}</p>
    ${healthNote}
    <p style="color:#999;font-size:12px">${esc(emailT(lang, "quiet_subscribed"))} <a href="${esc(unsubUrl)}">${esc(emailT(lang, "digest_unsubscribe"))}</a> (one-click — ${esc(emailT(lang, "digest_unsub_immediate"))})${manageLine}. ${esc(emailT(lang, "digest_prefs_cutover"))}</p>
  </div>`;
}

/**
 * Consolidated multi-watch digest HTML: TOC jump index + one section per evaluated
 * watch. Quiet sections are one-line (no full item chrome). Footer: manage prefs +
 * unsub all with latency honesty.
 */
export function rollupDigestHtml({
  sections = [],
  wantingCount = null,
  watchCount = null,
  unsubAllUrl,
  manageUrl,
  lang = "en",
  sessionTok = null,
  base = "https://api.cityscroll.org",
  today: todayOverride = null,
  totalNew: totalNewOverride = null,
  since = null,
  catchUp = false,
} = {}) {
  const esc = (s) => String(s == null ? "" : s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
  const usd = (n) => (n == null || n === "" ? "" : "$" + Number(n).toLocaleString("en-US"));
  const cr = (id) => `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}`;
  const nTotal = Number.isFinite(Number(watchCount)) ? Number(watchCount) : sections.length;
  const nWant = Number.isFinite(Number(wantingCount))
    ? Number(wantingCount)
    : sections.filter((s) => (Number(s.new) || 0) > 0 || (Number(s.forecasts) || 0) > 0 || s.action === "match" || s.action === "heartbeat" || s.action === "weekly-empty").length;
  const totalNew = Number.isFinite(Number(totalNewOverride))
    ? Number(totalNewOverride)
    : sections.reduce((n, s) => n + (Number(s.new) || (Array.isArray(s.freshRows) ? s.freshRows.length : 0)), 0);
  const gapFill = !!catchUp && !!since;
  const sinceBit = since ? ` · since ${shortDate(since)}` : "";
  const watchBit = nTotal > 1
    ? `${nWant} of ${nTotal} watches with updates`
    : `${nWant} watch${nWant === 1 ? "" : "es"} with updates`;
  const summaryLine = gapFill
    ? `${emailT(lang, "catch_up_intro", { n: totalNew, date: shortDate(since) })} · ${watchBit}`
    : `${totalNew} new · ${watchBit}${sinceBit}`;
  const judgedCoverage = sections.filter((sec) => !sec.skipped && sec.filter?.judge)
    .map((sec) => `${sections.length > 1 ? ` · ${sec.label || sec.queryLabel || "Watch"}:` : ""}${judgeCoverage(sec.filter.judge.floor)}`)
    .join("");
  const today = /^\d{4}-\d{2}-\d{2}/.test(String(todayOverride || ""))
    ? String(todayOverride).slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  const toc = rollupTocEntries(sections);
  // Jump index only when multi-watch — single section does not need a TOC.
  const tocHtml = toc.length > 1
    ? `<nav data-rollup-toc="1" aria-label="Watches in this digest" style="margin:0 0 18px;padding:10px 12px;background:#f4f6fb;border:1px solid #dde1e7;border-radius:8px;font:13px/1.5 system-ui,sans-serif">
        <div style="font-weight:600;color:#12181f;margin:0 0 6px">In this email</div>
        <ul style="list-style:none;padding:0;margin:0">${toc.map((entry) => {
          const status = entry.quiet
            ? `<span style="color:#5b6470">${esc(entry.statusLabel)}</span>`
            : `<span style="color:#1a44e0;font-weight:600">${esc(entry.statusLabel)}</span>`;
          return `<li style="margin:0 0 4px"><a href="#${esc(entry.id)}" style="color:#12181f;text-decoration:underline;text-underline-offset:2px">${esc(entry.label)}</a> — ${status}</li>`;
        }).join("")}</ul>
      </nav>`
    : "";

  const sectionHtml = sections.map((sec, index) => {
    const label = sec.label || sec.queryLabel || sec.lens || "Watch";
    const anchorId = rollupSectionAnchorId(label, index);
    const tocEntry = toc[index] || { statusLabel: "no new matches", quiet: true };

    // Quiet / skipped: one line only (progressive disclosure) — keeps multi-watch honesty
    // without full section chrome costing scan attention.
    if (sec.skipped || isQuietRollupSection(sec)) {
      const line = quietRollupSectionLine(label, tocEntry.statusLabel);
      return `<p id="${esc(anchorId)}" data-rollup-quiet="1" style="margin:0 0 10px;padding:6px 0;font:13px/1.45 system-ui,sans-serif;color:#5b6470;border-bottom:1px solid #e5dfd3">${esc(line)}</p>`;
    }

    // Award-arrival watches only (lens "award"). Money awards share query kind
    // "award" but must render as City Record notices with vendor_name.
    if (isAwardWatchSection(sec) && Array.isArray(sec.awardCandidates)) {
      const items = sec.awardCandidates.map((c) => {
        const vendorName = c.vendor || c.vendor_name;
        const vendor = vendorName ? esc(vendorName) : esc(emailT(lang, "award_watch_vendor_unlisted"));
        const meta = [vendor, usd(c.amount), c.date ? esc(String(c.date).slice(0, 10)) : ""].filter(Boolean).join(" · ");
        return `<li data-digest-item="1" style="margin:0 0 10px">${meta}</li>`;
      }).join("");
      const requestId = sec.awardFilter?.requestId;
      const contextLink = requestId
        ? `<p style="font-size:13px"><a href="https://cityscroll.org/notices/${encodeURIComponent(requestId)}">View the watched notice on CityScroll</a></p>`
        : "";
      return `<section id="${esc(anchorId)}" data-rollup-section="1" style="margin:0 0 22px;padding-bottom:14px;border-bottom:1px solid #e5dfd3">
        <h3 style="font-family:system-ui;font-size:15px;margin:0 0 8px;color:#12181f">${esc(label)} <span style="font-weight:500;color:#5b6470;font-size:13px">· ${esc(tocEntry.statusLabel)}</span></h3>
        <ul style="list-style:none;padding:0;margin:0">${items}</ul>
        ${contextLink}
      </section>`;
    }

    const rows = sec.freshRows || [];
    const forecasts = sec.forecastRows || [];
    const keywords = sec.keywords || [];
    const w = sec.w || null;
    const renderRow = (r) => {
      const itemKind = sec.kind === "district" ? r.district_kind : sec.kind;
      const itemClass = sec.kind === "district" ? ' class="district-item"' : "";
      if (itemKind === "council-matter" || r.matter_update_key || r.council_matter_watch?.update_key) {
        const link = r.href
          ? (String(r.href).startsWith("http") ? r.href : `https://cityscroll.org${r.href}`)
          : `https://cityscroll.org/matters/${encodeURIComponent(r.matter_id || "")}/`;
        const kind = r.kind || r.council_matter_watch?.kind || "occurred";
        const meta = [`Council matter ${r.matter_id || ""}`, kind].filter(Boolean).map(esc).join(" · ");
        return `<li data-digest-item="1" data-matter-update-kind="${esc(kind)}"${itemClass} style="margin:0 0 12px"><b><a href="${esc(link)}">${esc(r.short_title || "Council matter update")}</a></b><br>
          <span style="color:#555;font-size:13px">${meta}</span><br>
          <span style="font-size:13px"><a href="${esc(link)}">View matter history</a></span></li>`;
      }
      if (itemKind === "meetings" && r.meeting_id) {
        const meetingLink = `${digestPermalinkUrl("meetings", r.meeting_id)}/`;
        const institution = r.board_name || r.agency || r.agency_name || "";
        const committee = r.committee?.name || "";
        const venue = r.venue?.address || r.venue?.name || "";
        const materials = (r.meeting_documents || [])
          .filter((document) => document.attachment_status === "attached")
          .map((document) => document.title || document.role)
          .filter(Boolean);
        const meta = [institution, committee, r.event_date ? `event ${String(r.event_date).slice(0, 10)}` : "", venue]
          .filter(Boolean).map(esc).join(" · ");
        const records = materials.length ? `<br><span style="color:#555;font-size:13px">${esc(materials.join(" · "))}</span>` : "";
        const sourceActions = Array.isArray(r.official_source_actions) && r.official_source_actions.length
          ? r.official_source_actions
          : (r.source_url ? [{
            label: r.source_system === "nyc_legistar_events" || r.source_system === "legistar"
              ? "NYC Council Legistar"
              : "Official source",
            href: r.source_url,
          }] : []);
        const sourceLinks = sourceActions
          .filter((action) => action?.href)
          .map((action) => ` &nbsp; <a href="${esc(action.href)}">${esc(action.label || "Official source")}</a>`)
          .join("");
        return `<li data-digest-item="1"${itemClass} style="margin:0 0 12px"><b><a href="${meetingLink}">${esc(r.title || "Meeting")}</a></b><br>
          <span style="color:#555;font-size:13px">${meta}</span>${records}<br>
          <span style="font-size:13px"><a href="${meetingLink}">↗ View meeting details</a>${sourceLinks}</span></li>`;
      }
      if (itemKind === "exam") {
        const link = `https://cityscroll.org/exams/${encodeURIComponent(r.exam_number)}/`;
        const dates = r.application_start && r.application_end ? `${String(r.application_start).slice(0, 10)}–${String(r.application_end).slice(0, 10)}` : "";
        const meta = [`Exam ${r.exam_number}`, dates, r.open_window_band].filter(Boolean).map(esc).join(" · ");
        return `<li data-digest-item="1"${itemClass} style="margin:0 0 12px"><b><a href="${link}">${esc(r.title || "Civil-service exam")}</a></b><br>
          <span style="color:#555;font-size:13px">${meta}</span><br>
          ${r.notice_url ? `<span style="color:#33691e;font-size:13px">NOE posted</span><br>` : ""}
          <span style="font-size:13px"><a href="${link}">↗ View exam on CityScroll</a>${r.notice_url ? ` · <a href="${esc(r.notice_url)}">Official NOE</a>` : ""}</span></li>`;
      }
      if (itemKind === "rezone") {
        const meta = [r.borough, r.community_district ? "CD " + r.community_district : "", r.public_status]
          .filter(Boolean).map(esc).join(" · ");
        return `<li data-digest-item="1"${itemClass} style="margin:0 0 12px"><b><a href="https://zap.planning.nyc.gov/projects/${encodeURIComponent(r.project_id)}">${esc(landProjectDisplayTitle(r))}</a></b><br>
          <span style="color:#555;font-size:13px">${meta}</span><br>
          ${temporalActionHtml(r, esc, lang, { kind: "rezone", today })}</li>`;
      }
      if (r.procurement_id && !r.request_id) {
        const link = `https://cityscroll.org/procurements/${encodeURIComponent(r.procurement_id)}`;
        const stage = r.primary_stage || (Array.isArray(r.procurement_stages) ? r.procurement_stages.at(-1) : "");
        const meta = [
          r.agency_name,
          r.vendor_name,
          usd(r.contract_amount),
          stage ? String(stage).replaceAll("_", " ") : "",
          dueLabel(r),
        ]
          .filter(Boolean).map(esc).join(" · ");
        return `<li data-digest-item="1" data-procurement-id="${esc(r.procurement_id)}"${itemClass} style="margin:0 0 12px"><b><a href="${link}">${esc(r.short_title || "Contract")}</a></b><br>
          <span style="color:#555;font-size:13px">${meta}</span><br>
          <span style="font-size:13px"><a href="${link}">↗ View contract on CityScroll</a></span></li>`;
      }
      const titleText = r.short_title || "Notice";
      const ev = r.text_query_evidence
        ? matchEvidenceFromTextQuery(r)
        : matchEvidence(titleText, r.additional_description_1, keywords);
      const rowKind = itemKind || "rfp";
      const noticeLink = digestRedirectUrl(base, rowKind, r.request_id, {
        sessionToken: sessionTok,
        watchParam: w,
      });
      // Money awards share query kind "award" with award-arrival watches; still
      // render City Record vendor_name on the notice meta line.
      const meta = [r.agency_name,
        rowKind === "award" && r.vendor_name ? r.vendor_name : "",
        usd(r.contract_amount),
        dueLabel(r)].filter(Boolean).map(esc).join(" · ");
      const propertyStage = itemKind === "property" && r.property_watch
        ? `<span style="color:#555;font-size:13px"><b>Matched at:</b> ${esc(propertyWatchStageLabel(r.property_watch.matched_at_stage))}${r.property_watch.transition ? ` · <b>${esc(r.property_watch.transition.label)}</b>` : ""}</span><br>`
        : "";
      const outcome = itemKind === "rules" ? renderCivicOutcomeTransition(r.post_event_outcome) : "";
      return `<li data-digest-item="1"${itemClass} style="margin:0 0 12px"><b><a href="${noticeLink}">${titleHtml(titleText, ev, esc)}</a></b>${sec.filter?.judge ? judgeNoteHtml(r, esc) : ""}
        ${evidenceLineHtml(ev, esc, lang)}
        <span style="color:#555;font-size:13px">${meta}</span><br>
        ${propertyStage}
        ${outcome}
        ${temporalActionHtml(r, esc, lang, { kind: rowKind, today })}
        ${digestMeetingDetailsHtml(r, esc, base)}
        <span style="font-size:13px"><a href="${noticeLink}">↗ View on CityScroll</a> · <a href="${cr(r.request_id)}">City Record</a></span></li>`;
    };
    const renderIntentRow = (r) => {
      const titleText = r.short_title || "Notice";
      const ev = r.text_query_evidence
        ? matchEvidenceFromTextQuery(r)
        : matchEvidence(titleText, r.additional_description_1, keywords);
      const noticeLink = digestRedirectUrl(base, "rfp", r.request_id, {
        sessionToken: sessionTok,
        watchParam: w,
      });
      const responseDate = formatIntentResponseDate(r.due_date);
      const meta = [
        r.agency_name,
        r.vendor_name,
        usd(r.contract_amount),
        responseDate ? `Response by ${responseDate}` : dueLabel(r),
      ].filter(Boolean).map(esc).join(" · ");
      return `<li data-digest-item="1" data-intent-notice="1" style="margin:0 0 12px"><b><a href="${noticeLink}">${titleHtml(titleText, ev, esc)}</a></b>
        ${evidenceLineHtml(ev, esc, lang)}
        <span style="color:#555;font-size:13px">${meta}</span><br>
        <p style="margin:6px 0 8px;font-size:13px;color:#12181f">${esc(intentPlainSentence(r.due_date))}</p>
        <span style="font-size:13px"><a href="${noticeLink}">↗ View on CityScroll</a> · <a href="${cr(r.request_id)}">City Record</a></span></li>`;
    };
    const intentRows = sec.kind === "rfp" ? rows.filter(isIntentNoticeRow) : [];
    let rowsHtml;
    if (sec.kind === "district") {
      rowsHtml = districtGroupedListHtml(rows, renderRow, esc);
    } else if (intentRows.length > 0) {
      const regularRows = rows.filter((r) => !isIntentNoticeRow(r));
      const regularHtml = regularRows.length
        ? `<ul style="list-style:none;padding:0;margin:0">${regularRows.map(renderRow).join("")}</ul>`
        : "";
      const intentHtml = `<section data-intent-section="1" style="margin:14px 0 0;padding-top:10px;border-top:1px solid #e5dfd3"><h3 style="margin:0 0 8px;font-family:system-ui;font-size:14px;color:#12181f">${esc(INTENT_SECTION_HEADING)}</h3><ul style="list-style:none;padding:0;margin:0">${intentRows.map(renderIntentRow).join("")}</ul></section>`;
      rowsHtml = `${regularHtml}${intentHtml}`;
    } else {
      const items = rows.map(renderRow).join("");
      rowsHtml = `<ul style="list-style:none;padding:0;margin:0">${items}</ul>`;
    }

    let forecastsHtml = "";
    if (forecasts.length) {
      forecastsHtml = `<p style="font-size:13px;color:#666;margin:10px 0 6px">Forecasts</p><ul style="list-style:none;padding:0">${forecasts.map((f) =>
        `<li data-digest-item="1" style="margin:0 0 8px;font-size:13px">${esc(f.vendor_name || "Vendor")} · ${usd(f.amount)} · exp ${esc(f.expiration_date || "")}</li>`
      ).join("")}</ul>`;
    }

    const body = `${rowsHtml}${forecastsHtml}${sec.healthNote || ""}`;

    return `<section id="${esc(anchorId)}" data-rollup-section="1" style="margin:0 0 22px;padding-bottom:14px;border-bottom:1px solid #e5dfd3">
      <h3 style="font-family:system-ui;font-size:15px;margin:0 0 8px;color:#12181f">${esc(label)} <span style="font-weight:500;color:#5b6470;font-size:13px">· ${esc(tocEntry.statusLabel)}</span></h3>
      ${body}
    </section>`;
  }).join("");

  const manageLine = manageUrl
    ? `<a href="${esc(manageUrl)}">${esc(emailT(lang, "digest_manage"))}</a> · `
    : "";
  const cutover = emailT(lang, "digest_prefs_cutover") || CUTOVER_COPY;
  const unsubImmediate = emailT(lang, "digest_unsub_immediate") || UNSUB_IMMEDIATE_COPY;
  return `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll — your daily digest</h2>
    <p data-rollup-summary="1" data-digest-coverage="${gapFill ? "catch-up" : "current"}" style="color:#555;font-size:14px">${esc(summaryLine + judgedCoverage)}</p>
    ${tocHtml}
    ${sectionHtml}
    <p style="color:#999;font-size:12px;margin-top:20px">
      ${manageLine}<a href="${esc(unsubAllUrl)}">${esc(emailT(lang, "digest_unsubscribe_all"))}</a> (one-click — ${esc(unsubImmediate)}).
      ${esc(cutover)}
    </p>
  </div>`;
}

export async function matchForecasts(env, s, today, { previewOnly = false, advanceState = true } = {}) {
  const matched = [];
  if (!env.ALERT_STATE) return matched;

  const stems = [];
  if (s.lens === "entity" && s.filter && s.filter.name) {
    stems.push(vendorStem(s.filter.name));
  }
  if (s.lens === "money" && s.filter && s.filter.agency) {
    stems.push(vendorStem(s.filter.agency));
  }

  const LIVE = !previewOnly && advanceState && env.ALERTS_LIVE === "true";

  for (const stem of stems) {
    if (stem.length < 3) continue;

    // Checkbook expirations
    const fcRaw = await env.ALERT_STATE.get(`fc:${stem}`);
    if (fcRaw) {
      const list = JSON.parse(fcRaw);
      for (const fx of list) {
        // warning_date single-fire maps to the approaching band in the prediction
        // ontology; delivery identity stays the historical sent:fc:… key.
        if (forecastIsDeliverableOn(fx, today)) {
          const forecastId = forecastSentIdentity(fx.contract_id, s.key);
          const sent = await env.ALERT_STATE.get(`sent:${forecastId}`);
          if (!sent) {
            matched.push(fx);
            if (LIVE) {
              await env.ALERT_STATE.put(`sent:${forecastId}`, "1");
            }
          }
        }
      }
    }
  }

  return matched;
}
