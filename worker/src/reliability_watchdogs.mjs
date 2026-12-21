import { mailDeliverySnapshot } from "./lib/mail_probe_state.mjs";
import { readPendingDarkHold } from "./digest_shadow_hold.mjs";
import { opsNotificationDecision } from "./lib/ops_notification_policy.mjs";
import { evaluateSuppressionFreshness, suppressionReconcileMaxAgeMs } from "./lib/recipient_suppression.mjs";
import { digestDayLogKey, sentWatchKeysFromDayLog } from "./lib/digest_ops.mjs";
import { claimEmergencyDelivery, completeEmergencyDelivery, emergencyDeliveryProjection } from "./lib/emergency_outbox.mjs";
import {
  REPAIR_QUEUE_EXCLUDED_GUARDS,
  completeRepairItem,
  leaseRepairItems,
  reconcileRepairQueue,
  recoverRepairScope,
  repairQueueSentence,
  upsertRepairItem,
} from "./lib/repair_queue.mjs";

export const DIGEST_SHADOW_LEDGER_PREFIX = "ops:digest:shadow:";
// Bounded so one pathological rehearsal cannot grow the receipt without limit.
export const DIGEST_SHADOW_REASON_CODE_LIMIT = 3;
export const DIGEST_DELIVERY_LEDGER_PREFIX = "ops:digest:delivery:";
export const SCHEDULER_HEARTBEAT_KEY = "ops:scheduler:heartbeat";
export const DESK_PUBLICATION_HEARTBEAT_KEY = "ops:desk-publication:heartbeat";
// How long a heartbeat stands before the watchdog calls the scheduler dead.
// The trigger that runs the cycle has to publish well inside this window, so
// the producer's interval is checked against this number rather than a copy.
export const SCHEDULER_HEARTBEAT_MAX_AGE_MS = 90 * 60 * 1000;
export const SCHEDULER_HEARTBEAT_SCHEMA = "cityscroll.external-scheduler-heartbeat.v1";
export const DESK_PUBLICATION_HEARTBEAT_SCHEMA = "cityscroll.desk-publication-heartbeat.v1";
export const DESK_PUBLICATION_MONITOR_MS = 24 * 60 * 60 * 1000;
export const DESK_PUBLICATION_GRACE_MS = 2 * 60 * 60 * 1000;
export const DESK_PUBLICATION_TARGET_MS = 2 * 60 * 60 * 1000;
export const DESK_PUBLICATION_OVERDUE_MS = DESK_PUBLICATION_MONITOR_MS + DESK_PUBLICATION_GRACE_MS;
// The scheduled cycle proves itself by naming these fields; the store stamps
// observed_at on acceptance. Liveness is a property of the run that wrote the
// receipt, never of a downstream digest or shadow rehearsal.
export const SCHEDULER_HEARTBEAT_EVIDENCE_FIELDS = Object.freeze([
  "workflow", "run_id", "source_revision", "result",
]);
export const SCHEDULER_HEARTBEAT_RESULTS = Object.freeze(["succeeded", "degraded", "failed"]);
const GENERIC_EVIDENCE = new Set(["", "null", "none", "unknown", "n/a", "na", "-", "scheduler", "workflow"]);
export const MAIL_INBOUND_LATEST_KEY = "ops:mail:inbound:latest";
export const MAIL_OUTBOUND_LATEST_KEY = "ops:mail:outbound:latest";
export const MAIL_FINDINGS_HISTORY_KEY = "ops:mail:findings:history";
export const MAIL_FINDINGS_HISTORY_LIMIT = 30;
export const OPS_ALERT_HISTORY_KEY = "ops:alert:history:v1";
export const OPS_ALERT_HISTORY_LIMIT = 50;
/** A recovery hold older than this many UTC days is subscriber mail fully stopped. */
export const RECOVERY_HOLD_ESCALATE_AFTER_DAYS = 2;
export const RECOVERY_HOLD_MONITOR = "digest";
export const RECOVERY_HOLD_FAILURE_CLASS = "recovery-hold";
const RECOVERY_HOLD_EVIDENCE_URL = "https://api.cityscroll.org/admin/reliability/digest";

const day = (value) => new Date(value).toISOString().slice(0, 10);
const key = (prefix, value) => `${prefix}${day(value)}`;
const shadowOwner = (summary) => summary?.rebuild_finalization_id || summary?.invocation_id || null;
const shadowRevision = (summary) => summary?.result_revision || shadowOwner(summary);
const shadowRevisionKey = (value, revision) => `${DIGEST_SHADOW_LEDGER_PREFIX}${day(value)}:${revision}`;

async function readJson(kv, name) {
  if (!kv?.get) return null;
  try { return JSON.parse(await kv.get(name) || "null"); } catch { return null; }
}

async function putJson(kv, name, value) {
  if (!kv?.put) return false;
  await kv.put(name, JSON.stringify(value));
  return true;
}

/**
 * A DEGRADED receipt that records only a redline count sends the reader back to
 * a rehearsal that may already have been rerun, so the receipt carries its own
 * reason. Codes and prose are the stable half of a redline; the day's counts
 * are kept out of the reason so an alert signature does not change daily.
 */
export async function recordDigestShadowReceipt(env, summary, now = new Date(), error = null) {
  const redlines = Array.isArray(summary?.redlines) ? summary.redlines : [];
  const codes = [...new Set(redlines.map((item) => trimmed(item?.code, 60)).filter(Boolean))];
  const complete = summary?.rebuild_complete !== false;
  const failed = error != null;
  const started = !failed && (summary?.status === "STARTED" || summary?.phase === "started");
  const status = failed
    ? "FAILED"
    : started
      ? "STARTED"
      : !complete
        ? "PARTIAL"
        : (summary?.ok === true && summary?.status !== "DEGRADED_UPSTREAM" ? "READY" : "DEGRADED");
  // observed_at keeps the caller's clock (often run start). finalized_at is wall-clock
  // completion so monitors never infer readiness from observed_at alone.
  const wallClock = new Date().toISOString();
  const receipt = {
    schema: "cityscroll.digest-shadow-ready-receipt.v1",
    day: day(now),
    observed_at: now.toISOString(),
    ...(failed || started ? {} : { finalized_at: wallClock }),
    status,
    complete: failed || started ? false : complete,
    redlines: redlines.length,
    redline_codes: codes.slice(0, DIGEST_SHADOW_REASON_CODE_LIMIT),
    reason: trimmed(redlines[0]?.reason, 200)
      || (failed ? trimmed(String(error?.message || error), 200) : null)
      || (started ? "rehearsal started; final status pending" : null),
    // A rehearsal that built nothing is indistinguishable from a healthy quiet
    // day in a count of redlines alone, so the build shape is recorded too.
    digest_count: Number(summary?.digest_count) || 0,
    evaluated_count: Number(summary?.evaluated_count) || 0,
    total_items: Number(summary?.total_items) || 0,
    // The narrowing step the candidates did not survive, so an operator reading the
    // reliability snapshot alone can tell an empty source from an exhausted watermark.
    // A stage name is a bounded label, not a daily count, so it stays alert-signature safe.
    collapse_stage: summary?.collapse_stage || null,
    selection_funnel: summary?.selection_funnel || null,
    error: failed ? String(error?.message || error) : null,
    ...(summary?.rebuild_run_id ? { rebuild_run_id: summary.rebuild_run_id } : {}),
    ...(shadowOwner(summary) ? { owner: shadowOwner(summary) } : {}),
    ...(shadowRevision(summary) ? { result_revision: shadowRevision(summary) } : {}),
  };
  const revision = shadowRevision(summary);
  if (revision) await putJson(env?.ALERT_STATE, shadowRevisionKey(now, revision), receipt);
  await putJson(env?.ALERT_STATE, key(DIGEST_SHADOW_LEDGER_PREFIX, now), receipt);
  return receipt;
}

async function readCurrentDigestShadowReceipt(env, today) {
  let revision = null;
  if (env?.DB?.prepare) {
    try {
      const row = await env.DB.prepare(
        "SELECT summary_json FROM digest_shadow_runs WHERE run_day = ?",
      ).bind(today).first();
      revision = shadowRevision(row?.summary_json ? JSON.parse(row.summary_json) : null);
    } catch {
      revision = null;
    }
  }
  if (revision) {
    const receipt = await readJson(env?.ALERT_STATE, `${DIGEST_SHADOW_LEDGER_PREFIX}${today}:${revision}`);
    return receipt?.result_revision === revision ? receipt : null;
  }
  const legacy = await readJson(env?.ALERT_STATE, `${DIGEST_SHADOW_LEDGER_PREFIX}${today}`);
  // The mutable compatibility key cannot verify a versioned result when D1 did not
  // establish the current revision. Older unversioned receipts retain their contract.
  return legacy?.result_revision ? null : legacy;
}

/**
 * The watchdog finding for a shadow receipt that is not READY. It names the
 * fault, and deliberately carries no counts or timestamps: the finding text is
 * the alert's dedupe signature, so a varying number would re-alert every day.
 */
export function digestShadowFinding(shadow) {
  const base = `shadow receipt is ${shadow?.status}`;
  const codes = Array.isArray(shadow?.redline_codes)
    ? shadow.redline_codes.map((code) => trimmed(code, 60)).filter(Boolean)
    : [];
  const reason = trimmed(shadow?.reason, 200);
  // The collapsing selection stage is one of a small closed set of names, so it
  // qualifies the fault the way a code does without making the text vary daily.
  const stage = trimmed(shadow?.collapse_stage, 60);
  if (!codes.length && !reason && !stage) return base;
  const parts = [];
  if (codes.length) parts.push(codes.join(", "));
  if (stage) parts.push(`selection collapsed at ${stage}`);
  const label = parts.join("; ");
  return `${base} (${label && reason ? `${label}: ${reason}` : label || reason})`;
}

/**
 * Zero accepted sends is a symptom shared by a broken delivery leg and a
 * legitimately quiet day. The receipt already records which one, so the finding
 * names it rather than leaving the reader to guess between the two.
 */
export function digestZeroAcceptedSendsFinding(delivery) {
  const tallies = delivery?.consumer_tallies;
  const reason = Number(tallies?.errors) > 0
    ? "errors"
    : Number(tallies?.skipped_quiet) > 0
      ? "all_quiet"
      : Number(tallies?.skipped_weekly) > 0
        ? "weekly"
        : Number(tallies?.skipped_other) > 0
          ? "skipped"
          : trimmed(delivery?.skipped_reason, 60);
  return `enqueued digest has zero accepted sends (${reason || "no skip reason recorded"})`;
}

function digestConsumerTallies(value = {}) {
  return {
    sent: Number(value?.sent) || 0,
    errors: Number(value?.errors) || 0,
    skipped_weekly: Number(value?.skipped_weekly) || 0,
    skipped_quiet: Number(value?.skipped_quiet) || 0,
    skipped_other: Number(value?.skipped_other) || 0,
  };
}

function recordDigestConsumerOutcome(tallies, result) {
  if (result?.error) tallies.errors++;
  else if (result?.sent) tallies.sent++;
  else if (result?.skipped === "weekly") tallies.skipped_weekly++;
  else if (result?.action === "none") tallies.skipped_quiet++;
  else tallies.skipped_other++;
}

/**
 * Classify a day's delivery ledger for observability.
 * Absent ledger ≠ proven non-delivery; it only means no invocation receipt.
 * STARTED/PENDING after a cut-short run means incomplete execution.
 */
export function classifyDigestDeliveryLedger(delivery) {
  if (!delivery) return "missing-invocation";
  const status = String(delivery.status || "");
  if (status === "STARTED" || status === "PENDING") return "incomplete-execution";
  if (status === "TERMINAL" || status === "FAILED") return "terminal";
  return "unknown";
}

/**
 * Write STARTED before runAlerts so a cut-short cron leaves evidence.
 * Never regresses an already-terminal same-day receipt.
 */
export async function recordDigestDeliveryStarted(env, now = new Date()) {
  const name = key(DIGEST_DELIVERY_LEDGER_PREFIX, now);
  const current = await readJson(env?.ALERT_STATE, name);
  if (current?.status === "TERMINAL" || current?.status === "FAILED") return current;
  const at = now.toISOString();
  const result = {
    schema: "cityscroll.digest-terminal-delivery-receipt.v1",
    day: day(now),
    observed_at: at,
    started_at: current?.started_at || at,
    status: "STARTED",
    accepted_sends: Number(current?.accepted_sends) || 0,
    enqueued: Number(current?.enqueued) || 0,
    jobs_done: Number(current?.jobs_done) || 0,
    cron_skipped_reason: current?.cron_skipped_reason || current?.skipped_reason || null,
    consumer_tallies: digestConsumerTallies(current?.consumer_tallies),
    skipped_reason: current?.skipped_reason || null,
    error: null,
  };
  await putJson(env?.ALERT_STATE, name, result);
  return result;
}

export async function recordDigestDeliveryReceipt(env, receipt, now = new Date(), error = null) {
  const name = key(DIGEST_DELIVERY_LEDGER_PREFIX, now);
  const current = await readJson(env?.ALERT_STATE, name);
  const enqueued = Math.max(Number(current?.enqueued) || 0, Number(receipt?.enqueued) || 0);
  const at = now.toISOString();
  const status = error ? "FAILED" : (receipt?.skipped_reason === "queue_pending" ? "PENDING" : "TERMINAL");
  const result = {
    schema: "cityscroll.digest-terminal-delivery-receipt.v1",
    day: day(now),
    observed_at: at,
    started_at: current?.started_at || current?.observed_at || at,
    finalized_at: at,
    status,
    accepted_sends: Math.max(Number(current?.accepted_sends) || 0, Number(receipt?.sent) || 0),
    enqueued,
    jobs_done: Number(current?.jobs_done) || 0,
    cron_skipped_reason: receipt?.skipped_reason
      ?? current?.cron_skipped_reason
      ?? current?.skipped_reason
      ?? null,
    consumer_tallies: digestConsumerTallies(current?.consumer_tallies),
    skipped_reason: receipt?.skipped_reason || current?.skipped_reason || null,
    error: error ? String(error?.message || error) : null,
  };
  await putJson(env?.ALERT_STATE, name, result);
  return result;
}

export async function recordDigestQueueOutcome(env, result, now = new Date()) {
  const name = key(DIGEST_DELIVERY_LEDGER_PREFIX, now);
  const current = await readJson(env?.ALERT_STATE, name) || {
    schema: "cityscroll.digest-terminal-delivery-receipt.v1",
    day: day(now), observed_at: now.toISOString(), status: "PENDING", accepted_sends: 0, enqueued: 0, jobs_done: 0,
    cron_skipped_reason: null, consumer_tallies: digestConsumerTallies(), skipped_reason: null,
  };
  current.consumer_tallies = digestConsumerTallies(current.consumer_tallies);
  current.jobs_done = (Number(current.jobs_done) || 0) + 1;
  current.accepted_sends = (Number(current.accepted_sends) || 0) + (result?.sent ? 1 : 0);
  recordDigestConsumerOutcome(current.consumer_tallies, result);
  if (current.enqueued === 0 || current.jobs_done >= current.enqueued) {
    current.status = "TERMINAL";
    current.finalized_at = now.toISOString();
  } else if (current.status === "STARTED") {
    current.status = "PENDING";
  }
  if (!current.started_at) current.started_at = current.observed_at || now.toISOString();
  current.observed_at = now.toISOString();
  await putJson(env?.ALERT_STATE, name, current);
  return current;
}

export async function recordDigestQueueFailure(env, now = new Date()) {
  const name = `digest:dlq:${day(now)}`;
  const current = Number(await env?.ALERT_STATE?.get?.(name)) || 0;
  await env?.ALERT_STATE?.put?.(name, String(current + 1));
  return current + 1;
}

function trimmed(value, limit = 200) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, limit) : "";
}

/**
 * A heartbeat only proves liveness when it names the cycle that wrote it.
 * Anything absent, blank, or generic is rejected rather than stored, so a
 * completed scheduled job can never leave an unattributable receipt behind.
 */
export function schedulerHeartbeatEvidenceFindings(heartbeat = {}) {
  const findings = [];
  for (const field of SCHEDULER_HEARTBEAT_EVIDENCE_FIELDS) {
    if (!trimmed(heartbeat?.[field])) findings.push(`heartbeat evidence field ${field} is missing`);
  }
  const workflow = trimmed(heartbeat?.workflow);
  if (workflow && GENERIC_EVIDENCE.has(workflow.toLowerCase())) {
    findings.push("heartbeat evidence field workflow is generic");
  }
  const runId = trimmed(heartbeat?.run_id);
  if (runId && GENERIC_EVIDENCE.has(runId.toLowerCase())) {
    findings.push("heartbeat evidence field run_id is generic");
  }
  const revision = trimmed(heartbeat?.source_revision);
  if (revision && !/^[0-9a-f]{7,40}$/i.test(revision)) {
    findings.push("heartbeat evidence field source_revision is not a source revision");
  }
  const result = trimmed(heartbeat?.result);
  if (result && !SCHEDULER_HEARTBEAT_RESULTS.includes(result)) {
    findings.push(`heartbeat result ${result} is not a recognized cycle result`);
  }
  return findings;
}

// A cycle either loaded a delivery credential or it did not. Neither value
// claims the issue loop works; that is what the pending count and the replay
// outcomes are for.
export const SCHEDULER_OUTBOX_DELIVERY_STATES = ["credentialed", "offline"];

// Which of the two configured delivery identities the cycle used. A GitHub App
// installed on this repository alone is the intended one; the file-backed token
// remains for a workstation rehearsal. Both report "credentialed" when they
// load, so the kind is what tells them apart.
export const SCHEDULER_OUTBOX_DELIVERY_IDENTITIES = ["app", "file"];

export async function recordSchedulerHeartbeat(env, heartbeat = {}, now = new Date()) {
  const rejected = schedulerHeartbeatEvidenceFindings(heartbeat);
  if (rejected.length) return { accepted: false, rejected, heartbeat: null };
  const result = {
    schema: SCHEDULER_HEARTBEAT_SCHEMA,
    workflow: trimmed(heartbeat.workflow),
    run_id: trimmed(heartbeat.run_id),
    source_revision: trimmed(heartbeat.source_revision).toLowerCase(),
    // Refresh refusal is configuration evidence, delivered through the issue
    // outbox. It does not change the heartbeat result or mail findings.
    checkout_refresh: heartbeat.checkout_refresh && typeof heartbeat.checkout_refresh === "object" ? {
      status: ["updated", "current", "refused"].includes(heartbeat.checkout_refresh.status) ? heartbeat.checkout_refresh.status : null,
      revision_before: /^[0-9a-f]{40}$/.test(heartbeat.checkout_refresh.revision_before) ? heartbeat.checkout_refresh.revision_before : null,
      revision_after: /^[0-9a-f]{40}$/.test(heartbeat.checkout_refresh.revision_after) ? heartbeat.checkout_refresh.revision_after : null,
      reason: /^[a-z-]{1,64}$/.test(heartbeat.checkout_refresh.reason) ? heartbeat.checkout_refresh.reason : null,
      consecutive_refusals: Number.isSafeInteger(heartbeat.checkout_refresh.consecutive_refusals)
        ? Math.max(0, heartbeat.checkout_refresh.consecutive_refusals) : 0,
    } : null,
    result: trimmed(heartbeat.result),
    observed_at: now.toISOString(),
    pending_outbox: Number(heartbeat.pending_outbox) || 0,
    // Whether the cycle held a delivery identity at all. A pending intent with a
    // cycle that could not deliver is a configuration gap, not a flaky API.
    // "credentialed" is deliberately not "operational": it records that a
    // credential was loaded, never that the account is the intended one or that
    // GitHub accepts it. Only a delivery attempt can say that.
    outbox_delivery: SCHEDULER_OUTBOX_DELIVERY_STATES.includes(heartbeat.outbox_delivery)
      ? heartbeat.outbox_delivery
      : null,
    // Which configured credential variable failed and how, when the cycle had
    // no identity. The scheduler sends a variable name and a failure class, so
    // this stays readable without carrying a path or a secret.
    outbox_delivery_reason: trimmed(heartbeat.outbox_delivery_reason).slice(0, 120) || null,
    // Which identity, and when its credential stops being usable. An App
    // installation token lasts about an hour, so an expiry that stops moving is
    // a cycle that stopped refreshing; a file token has none to report.
    outbox_delivery_identity: SCHEDULER_OUTBOX_DELIVERY_IDENTITIES.includes(heartbeat.outbox_delivery_identity)
      ? heartbeat.outbox_delivery_identity
      : null,
    outbox_delivery_token_expires_at: trimmed(heartbeat.outbox_delivery_token_expires_at).slice(0, 40) || null,
    due_jobs: Array.isArray(heartbeat.due_jobs) ? heartbeat.due_jobs.slice(0, 30) : [],
    // Slots the cycle settled without running. A daily job that quietly misses
    // a day used to leave nothing behind at all, so an operator reading this
    // endpoint could not distinguish "nothing was due" from "something was due
    // and never happened". Each entry names the job, the slot and the reason.
    missed_slots: Array.isArray(heartbeat.missed_slots)
      ? heartbeat.missed_slots.slice(0, 30).map((row) => ({
        id: trimmed(row?.id).slice(0, 80) || null,
        slot: trimmed(row?.slot).slice(0, 20) || null,
        reason: trimmed(row?.reason).slice(0, 60) || null,
      }))
      : [],
    run_key: heartbeat.run_key || null,
    // rel-12: whether this cycle can actually run a bounded repair task. A
    // cycle with no dispatcher still proves liveness, but the queue must not
    // promise a pickup time it cannot keep.
    repair_dispatch: heartbeat.repair_dispatch === true,
  };
  const stored = await putJson(env?.ALERT_STATE, SCHEDULER_HEARTBEAT_KEY, result);
  if (!stored) return { accepted: false, rejected: ["scheduler heartbeat store is unavailable"], heartbeat: null };
  return { accepted: true, rejected: [], heartbeat: result };
}

export function deskPublicationHeartbeatFindings(heartbeat = {}) {
  return schedulerHeartbeatEvidenceFindings(heartbeat);
}

export async function recordDeskPublicationHeartbeat(env, heartbeat = {}, now = new Date()) {
  const rejected = deskPublicationHeartbeatFindings(heartbeat);
  if (rejected.length) return { accepted: false, rejected, heartbeat: null };
  const prior = await readJson(env?.ALERT_STATE, DESK_PUBLICATION_HEARTBEAT_KEY);
  const resultStatus = trimmed(heartbeat.result);
  const succeeded = resultStatus === "succeeded";
  const result = {
    schema: DESK_PUBLICATION_HEARTBEAT_SCHEMA,
    workflow: trimmed(heartbeat.workflow),
    run_id: trimmed(heartbeat.run_id),
    source_revision: trimmed(heartbeat.source_revision).toLowerCase(),
    result: resultStatus,
    observed_at: now.toISOString(),
    destination: trimmed(heartbeat.destination) || "https://desk.cityscroll.org/data-sources",
    evidence_revision: trimmed(heartbeat.evidence_revision) || null,
    last_successful_observation_at: succeeded
      ? (validDeskInstant(heartbeat.last_successful_observation_at) || now.toISOString())
      : (prior?.last_successful_observation_at || null),
    last_successful_publication_at: succeeded
      ? now.toISOString()
      : (prior?.last_successful_publication_at || null),
    failing_stage: succeeded ? null : (trimmed(heartbeat.failing_stage) || "frozen-publication"),
  };
  const stored = await putJson(env?.ALERT_STATE, DESK_PUBLICATION_HEARTBEAT_KEY, result);
  if (!stored) return { accepted: false, rejected: ["desk publication heartbeat store is unavailable"], heartbeat: null };
  return { accepted: true, rejected: [], heartbeat: result };
}

function validDeskInstant(value) {
  if (typeof value !== "string") return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
}

export function deskPublicationWatchdogFindings(heartbeat, { now = new Date() } = {}) {
  const findings = [];
  const observed = Date.parse(heartbeat?.observed_at || "");
  if (!heartbeat) {
    findings.push("desk publication heartbeat missing");
    return { ok: false, failing_stage: "missing-trigger", findings };
  }
  if (heartbeat.schema !== DESK_PUBLICATION_HEARTBEAT_SCHEMA) {
    findings.push(`desk publication heartbeat has an unrecognized schema ${heartbeat.schema || "(absent)"}`);
    return { ok: false, failing_stage: "rejected-heartbeat", findings };
  }
  findings.push(...deskPublicationHeartbeatFindings(heartbeat).map((item) => `desk publication ${item}`));
  if (!Number.isFinite(observed)) {
    findings.push("desk publication observed_at is missing or unparseable");
  } else if (now.getTime() - observed > DESK_PUBLICATION_OVERDUE_MS) {
    findings.push("desk publication cycle missed");
  }
  if (heartbeat.result && heartbeat.result !== "succeeded") {
    findings.push(`desk publication cycle ${heartbeat.run_id} reported result ${heartbeat.result}`);
  }
  const observation = Date.parse(heartbeat.last_successful_observation_at || "");
  const publication = Date.parse(heartbeat.last_successful_publication_at || "");
  if (Number.isFinite(observation) && !Number.isFinite(publication) && now.getTime() - observation > DESK_PUBLICATION_TARGET_MS) {
    findings.push("publication overdue after a completed evidence cycle");
  }
  const failingStage = heartbeat.failing_stage
    || (findings.some((item) => /overdue/.test(item)) ? "frozen-publication"
      : findings.some((item) => /missed|missing/.test(item)) ? "missing-trigger"
        : findings.length ? "frozen-publication" : null);
  return {
    ok: findings.length === 0,
    failing_stage: findings.length ? failingStage : null,
    findings,
  };
}

function recoveryHoldToken(value, fallback) {
  const token = String(value ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return token || fallback;
}

function recoveryHoldAgeDays(pending, today) {
  const fromDecision = String(pending?.decision_id || "").slice(0, 10);
  const runDay = /^\d{4}-\d{2}-\d{2}$/.test(pending?.run_day || "")
    ? pending.run_day
    : (/^\d{4}-\d{2}-\d{2}$/.test(fromDecision) ? fromDecision : "");
  if (!runDay || !today) return null;
  const start = Date.parse(`${runDay}T00:00:00.000Z`);
  const end = Date.parse(`${today}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.floor((end - start) / 86_400_000));
}

/**
 * One signature per hold. The decision id is the subject, with the day it was
 * opened folded into that id, so a later hour does not open a second repair item.
 */
export function recoveryHoldSignature(decisionId, fallback = "pending") {
  const subject = recoveryHoldToken(decisionId, fallback);
  return `monitor:${RECOVERY_HOLD_MONITOR}:${RECOVERY_HOLD_FAILURE_CLASS}:${subject}`;
}

export function recoveryHoldScopePrefix() {
  return `monitor:${RECOVERY_HOLD_MONITOR}:${RECOVERY_HOLD_FAILURE_CLASS}`;
}

/**
 * Pending, malformed, and unreadable recovery markers are findings at every hour.
 * The prose names the decision id and its age so a reader does not have to open the marker.
 */
export function recoveryHoldWatch({ lookup, today }) {
  const status = lookup?.status;
  if (status !== "pending" && status !== "malformed" && status !== "unavailable") {
    return { finding: null, repair: null, emergency: null, decision_id: null, age_days: null };
  }
  const pending = lookup?.pending && typeof lookup.pending === "object" ? lookup.pending : null;
  const decisionId = typeof pending?.decision_id === "string" && pending.decision_id.trim()
    ? pending.decision_id.trim().slice(0, 120)
    : null;
  const age = recoveryHoldAgeDays(pending, today);
  const ageText = age == null ? "unknown" : String(age);
  const named = decisionId || "unknown";
  const finding = status === "pending"
    ? `recovery hold pending ${named} (${ageText} days)`
    : `recovery hold ${status} ${named} (${ageText} days)`;
  const signature = recoveryHoldSignature(decisionId, status);
  const repair = {
    signature,
    guard: RECOVERY_HOLD_MONITOR,
    stage: RECOVERY_HOLD_FAILURE_CLASS,
    findings: [finding],
    subject: signature.split(":").at(-1),
  };
  const emergency = status === "pending" && age != null && age > RECOVERY_HOLD_ESCALATE_AFTER_DAYS
    ? {
      confirmed: true,
      impact: "service-unavailable",
      human_action_required: true,
      automatic_remedy: "unavailable",
      action: "Clear the digest recovery hold so subscriber mail can leave the queue",
      evidence_url: RECOVERY_HOLD_EVIDENCE_URL,
    }
    : null;
  return { finding, repair, emergency, decision_id: decisionId, age_days: age, status };
}

function priorDeliveryFinding(delivery) {
  if (!delivery || typeof delivery !== "object") return null;
  if (delivery.status === "FAILED") return "prior delivery receipt is FAILED";
  if (delivery.status === "STARTED") return "prior delivery receipt is STARTED";
  return null;
}

function priorUtcDay(value) {
  const stamp = day(value);
  const ms = Date.parse(`${stamp}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms - 86400000).toISOString().slice(0, 10);
}

/**
 * Consecutive deliveries that still report an older lastsent.
 * A delivery receipt for day N plus lastsent before day N-1 means two sends
 * shared a watermark. Missing receipts skip this check; other findings cover those.
 */
export function evaluateWatermarkStaleness({
  day: today,
  priorDay,
  delivery = null,
  lastsentByWatch = {},
  sentWatchKeysToday = [],
  sentWatchKeysYesterday = [],
} = {}) {
  const findings = [];
  const stuck = [];
  if (!today || !priorDay || !delivery) return { ok: true, findings, stuck };
  if (delivery.status === "FAILED") return { ok: true, findings, stuck };
  const accepted = Number(delivery.accepted_sends) || 0;
  if (accepted <= 0) return { ok: true, findings, stuck };

  const yesterday = new Set((sentWatchKeysYesterday || []).map(String));
  for (const key of sentWatchKeysToday || []) {
    if (!yesterday.has(String(key))) continue;
    const lastsent = lastsentByWatch?.[key];
    const stamp = lastsent == null || lastsent === "" ? "" : String(lastsent).slice(0, 10);
    if (!stamp || stamp < priorDay) {
      stuck.push({ lastsent: stamp || null });
    }
  }
  if (stuck.length) {
    const oldest = stuck.map((row) => row.lastsent).filter(Boolean).sort()[0] || "missing";
    findings.push(
      `${stuck.length} delivered watch watermark(s) stuck after consecutive sends (oldest ${oldest})`,
    );
  }
  return { ok: findings.length === 0, findings, stuck };
}

async function watermarkStalenessFromStore(env, today, priorDay, delivery) {
  const todayLog = await readJson(env?.ALERT_STATE, digestDayLogKey(today));
  const yesterdayLog = await readJson(env?.ALERT_STATE, digestDayLogKey(priorDay));
  const sentWatchKeysToday = sentWatchKeysFromDayLog(todayLog);
  const sentWatchKeysYesterday = sentWatchKeysFromDayLog(yesterdayLog);
  const lastsentByWatch = {};
  for (const key of sentWatchKeysToday) {
    if (!sentWatchKeysYesterday.includes(key)) continue;
    try { lastsentByWatch[key] = (await env?.ALERT_STATE?.get?.(`lastsent:${key}`)) || null; }
    catch { lastsentByWatch[key] = null; }
  }
  return evaluateWatermarkStaleness({
    day: today,
    priorDay,
    delivery,
    lastsentByWatch,
    sentWatchKeysToday,
    sentWatchKeysYesterday,
  });
}

export function mailFindingKind(text) {
  const value = String(text || "");
  if (value === "mail probe storage unavailable") return "mail-probe-storage";
  const probe = /^mail probe (welcome|digest) (missed|failed)/.exec(value);
  if (probe) return `mail-probe-${probe[1]}-${probe[2]}`;
  if (/human operations mailbox/i.test(value)) return "human-target";
  if (/canary send was not accepted/i.test(value)) return "canary-send-rejected";
  if (/was not received/i.test(value)) return "canary-missing";
  if (/canary is stale/i.test(value)) return "canary-stale";
  if (/ops mailbox send was not accepted/i.test(value)) return "ops-send-rejected";
  return "mail-finding";
}

export function mailFindingShouldAlert(kind) {
  return kind !== "ops-send-rejected";
}

export function mailLegFindings(state = {}) {
  const findings = state.outbound_ops?.accepted === false ? ["ops mailbox send was not accepted"] : [];
  return findings.concat(state.delivery?.findings ?? []);
}

export function mailWatchdogHasMailFindings(findings = []) {
  return findings.some((item) => String(item).startsWith("mail: ") || /canary|ops mailbox send|mail-leg|mail probe/i.test(item));
}

export async function recordInboundEmailReceipt(env, message, now = new Date()) {
  const receipt = {
    schema: "cityscroll.mail-inbound-receipt.v1",
    observed_at: now.toISOString(),
    to: String(message?.to || "").toLowerCase(),
    disposition: "retired",
  };
  await putJson(env?.ALERT_STATE, MAIL_INBOUND_LATEST_KEY, receipt);
  return receipt;
}

export async function recordOutboundOpsSendReceipt(env, result = {}, now = new Date()) {
  const receipt = {
    schema: "cityscroll.mail-outbound-ops-receipt.v1",
    observed_at: now.toISOString(),
    accepted: result.accepted === true,
    reason: result.reason || null,
    provider_id: result.provider?.id || null,
  };
  await putJson(env?.ALERT_STATE, MAIL_OUTBOUND_LATEST_KEY, receipt);
  return receipt;
}

export async function mailWatchdogSnapshot(env, { now = new Date() } = {}) {
  const inbound = await readJson(env?.ALERT_STATE, MAIL_INBOUND_LATEST_KEY);
  const outboundOps = await readJson(env?.ALERT_STATE, MAIL_OUTBOUND_LATEST_KEY);
  const history = await readJson(env?.ALERT_STATE, MAIL_FINDINGS_HISTORY_KEY);
  const delivery = await mailDeliverySnapshot(env, now);
  const findings = mailLegFindings({ outbound_ops: outboundOps, delivery });
  return {
    ok: findings.length === 0,
    findings,
    as_of: now.toISOString(),
    delivery,
    inbound_status: "retired",
    retired_at: "2026-09-08",
    inbound,
    outbound_ops: outboundOps,
    findings_history: Array.isArray(history?.items) ? history.items : [],
    gmail_forward: { status: "unprobed", reason: "dashboard-gated" },
  };
}

export async function digestWatchdogSnapshot(env, { now = new Date(), deadlineHour = 14 } = {}) {
  const today = day(now);
  const shadowDay = now.getUTCHours() < 10 ? priorUtcDay(now) : today;
  const shadow = await readCurrentDigestShadowReceipt(env, shadowDay);
  const delivery = await readJson(env?.ALERT_STATE, `${DIGEST_DELIVERY_LEDGER_PREFIX}${today}`);
  const priorDay = priorUtcDay(now);
  const priorDelivery = priorDay
    ? await readJson(env?.ALERT_STATE, `${DIGEST_DELIVERY_LEDGER_PREFIX}${priorDay}`)
    : null;
  const holdLookup = await readPendingDarkHold(env?.ALERT_STATE);
  const holdWatch = recoveryHoldWatch({ lookup: holdLookup, today });
  const dlq = Number(await env?.ALERT_STATE?.get?.(`digest:dlq:${today}`)) || 0;
  const mail = await mailWatchdogSnapshot(env, { now });
  const findings = [];
  let watermark = { ok: true, findings: [], stuck: [] };
  if (!shadow) findings.push("shadow READY receipt missing");
  else if (shadow.status !== "READY") findings.push(digestShadowFinding(shadow));
  if (holdWatch.finding) findings.push(holdWatch.finding);
  // Yesterday's unfinished or failed send is visible before today's 14:00Z deadline.
  const priorFinding = priorDeliveryFinding(priorDelivery);
  if (priorFinding) findings.push(priorFinding);
  if (now.getUTCHours() >= deadlineHour) {
    if (!delivery) findings.push("terminal delivery receipt missing");
    else if (delivery.status !== "TERMINAL") findings.push(`delivery receipt is ${delivery.status}`);
    else if (delivery.enqueued > 0 && delivery.accepted_sends === 0) findings.push(digestZeroAcceptedSendsFinding(delivery));
    if (priorDay) {
      watermark = await watermarkStalenessFromStore(env, today, priorDay, delivery);
      findings.push(...watermark.findings);
    }
  }
  if (dlq > 0) findings.push(`digest DLQ is non-empty (${dlq})`);
  for (const item of mail.findings) findings.push(`mail: ${item}`);
  return {
    ok: findings.length === 0,
    day: today,
    findings,
    shadow_day: shadowDay,
    shadow,
    delivery,
    dlq,
    watermark_stuck: watermark.stuck?.length || 0,
    mail,
    recovery_hold: {
      status: holdLookup?.status || "unavailable",
      decision_id: holdWatch.decision_id,
      age_days: holdWatch.age_days,
    },
    repair_findings: holdWatch.repair ? [holdWatch.repair] : [],
    repair_recovered: holdWatch.repair ? [] : [{
      prefix: recoveryHoldScopePrefix(),
      still_failing: [],
    }],
    emergency: holdWatch.emergency,
    prior_delivery: priorDelivery,
  };
}

/**
 * Scheduler liveness reads only the heartbeat the scheduled cycle wrote.
 * Absent, unparseable, malformed, stale, or non-succeeding state all fail
 * closed, and mail findings stay a separate leg so neither can clear the other.
 */
export async function schedulerWatchdogSnapshot(env, { now = new Date(), maxAgeMs = SCHEDULER_HEARTBEAT_MAX_AGE_MS } = {}) {
  const heartbeat = await readJson(env?.ALERT_STATE, SCHEDULER_HEARTBEAT_KEY);
  const publicationHeartbeat = await readJson(env?.ALERT_STATE, DESK_PUBLICATION_HEARTBEAT_KEY);
  const mail = await mailWatchdogSnapshot(env, { now });
  const schedulerFindings = [];
  const observed = Date.parse(heartbeat?.observed_at || "");
  if (!heartbeat) {
    schedulerFindings.push("scheduler heartbeat missing");
  } else if (heartbeat.schema !== SCHEDULER_HEARTBEAT_SCHEMA) {
    schedulerFindings.push(`scheduler heartbeat has an unrecognized schema ${heartbeat.schema || "(absent)"}`);
  } else if (!Number.isFinite(observed)) {
    schedulerFindings.push("scheduler heartbeat observed_at is missing or unparseable");
  } else {
    schedulerFindings.push(...schedulerHeartbeatEvidenceFindings(heartbeat).map((item) => `scheduler ${item}`));
    if (now.getTime() - observed > maxAgeMs) schedulerFindings.push("scheduler heartbeat expired");
    if (heartbeat.result && heartbeat.result !== "succeeded") {
      schedulerFindings.push(`scheduler cycle ${heartbeat.run_id} reported result ${heartbeat.result}`);
    }
  }
  if (heartbeat?.pending_outbox > 0) {
    const offlineDetail = heartbeat.outbox_delivery_reason ? ` (${heartbeat.outbox_delivery_reason})` : "";
    schedulerFindings.push(heartbeat.outbox_delivery === "offline"
      ? `scheduler outbox has ${heartbeat.pending_outbox} pending item(s) and delivery is offline for lack of a usable token${offlineDetail}`
      : `scheduler outbox has ${heartbeat.pending_outbox} pending item(s)`);
  }
  const publication = deskPublicationWatchdogFindings(publicationHeartbeat, { now });
  const findings = [
    ...schedulerFindings,
    ...publication.findings.map((item) => `desk publication: ${item}`),
    ...mail.findings.map((item) => `mail: ${item}`),
  ];
  return {
    ok: findings.length === 0,
    scheduler_ok: schedulerFindings.length === 0,
    publication_ok: publication.ok,
    findings,
    scheduler_findings: schedulerFindings,
    publication_findings: publication.findings,
    failing_stage: publication.failing_stage,
    heartbeat,
    publication_heartbeat: publicationHeartbeat,
    mail,
  };
}

function normalizedFinding(value) {
  return String(value || "")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, "<timestamp>")
    .replace(/\b(?:run|request|deployment)[-_ ]?id[=: ]+[A-Za-z0-9_-]+\b/gi, (match) => match.replace(/[=: ].*$/, "=<id>"))
    .replace(/\s+/g, " ").trim();
}

export async function canonicalOpsFailureSignature({ guard, stage = "unknown", findings = [], fingerprint } = {}) {
  if (fingerprint) return String(fingerprint).slice(0, 128);
  const material = JSON.stringify({
    guard: String(guard || ""),
    stage: String(stage || "unknown"),
    findings: [...new Set((Array.isArray(findings) ? findings : [findings]).map(normalizedFinding).filter(Boolean))].sort(),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function alertParagraph(record, { rollup = false, queue = null } = {}) {
  const what = record.findings[0] || `${record.guard} failed`;
  const prefix = rollup ? `${record.guard} repeated ${record.count} times` : `${record.guard} broke`;
  const workflow = record.workflow ? ` Workflow: ${record.workflow}.` : "";
  const revision = record.source_revision ? ` Source revision: ${record.source_revision}.` : "";
  return `${prefix}: ${what}. First seen ${record.first_seen}; last seen ${record.last_seen}.${workflow}${revision}`
    + ` Workflow run: ${record.latest_run_url}. Raw receipt: ${record.latest_receipt_url}.`
    + repairQueueSentence(queue);
}

/**
 * The decision the owner has to make when automatic repair could not finish.
 * It names what failed, since when, the run and receipt to look at, and what is
 * being asked — no queue mechanics and no raw payload.
 */
export function repairJudgmentParagraph(judgment) {
  const attempts = `${judgment.attempts} automatic repair attempt(s)`;
  const run = judgment.run_url ? ` Workflow run: ${judgment.run_url}.` : "";
  const receipt = judgment.receipt_url ? ` Raw receipt: ${judgment.receipt_url}.` : "";
  const detail = judgment.result_summary ? ` The attempt reported: ${judgment.result_summary}.` : "";
  return `Automatic repair needs your decision for ${judgment.guard}: ${judgment.finding}.`
    + ` Failing since ${judgment.first_seen}; last seen ${judgment.last_seen}.`
    + ` ${attempts} did not fix it: ${judgment.reason}.${detail}${run}${receipt}`
    + ` Decide whether to repair it by hand or change what the guard expects.`
    + ` The queue has parked it and will not keep retrying it today.`;
}

/** How many subjects a grouped judgment names before it counts the rest. */
export const REPAIR_JUDGMENT_SUBJECT_LIMIT = 8;

/**
 * The guard and failure class a judgment belongs to — the Desk record's group.
 *
 * A monitor finding's signature is `monitor:<monitor>:<class>[:<subject>]`, so
 * the class comes from the signature where there is one and from the item's own
 * stage otherwise. Grouping on the class rather than the subject is the whole
 * point: one condition affecting seven sources is one decision for the owner,
 * not seven identical questions three minutes apart.
 */
export function repairJudgmentGroupKey(judgment) {
  const guard = String(judgment?.guard || "reliability").slice(0, 80);
  const parts = String(judgment?.signature || "").split(":");
  const fromSignature = parts[0] === "monitor" && parts.length >= 3 ? parts[2] : "";
  const failureClass = String(fromSignature || judgment?.stage || "unknown").slice(0, 64);
  return { guard, failure_class: failureClass, key: `${guard}:${failureClass}` };
}

/** The subject a judgment is about, where its signature names one. */
export function repairJudgmentSubject(judgment) {
  const parts = String(judgment?.signature || "").split(":");
  if (parts[0] === "monitor" && parts.length === 4) return parts[3];
  return null;
}

function subjectList(subjects) {
  const shown = subjects.slice(0, REPAIR_JUDGMENT_SUBJECT_LIMIT);
  const rest = subjects.length - shown.length;
  return `${shown.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`;
}

function earliest(values) {
  return values.filter(Boolean).sort()[0] || null;
}

function latest(values) {
  return values.filter(Boolean).sort().at(-1) || null;
}

/**
 * The decision the owner has to make when one condition parked several subjects.
 * It names the class once, lists what it affected, and asks the single question
 * that covers all of them.
 */
export function repairJudgmentGroupParagraph(group, judgments) {
  const subjects = [...new Set(judgments.map(repairJudgmentSubject).filter(Boolean))].sort();
  const first = judgments[0];
  const affected = subjects.length
    ? `${subjects.length} subject(s): ${subjectList(subjects)}`
    : `${judgments.length} finding(s)`;
  const run = first.run_url ? ` Workflow run: ${first.run_url}.` : "";
  const receipt = first.receipt_url ? ` Raw receipt: ${first.receipt_url}.` : "";
  const detail = first.result_summary ? ` The attempt reported: ${first.result_summary}.` : "";
  return `Automatic repair needs your decision for ${group.guard} (${group.failure_class}), affecting ${affected}.`
    + ` Failing since ${earliest(judgments.map((row) => row.first_seen)) || "an unrecorded time"};`
    + ` last seen ${latest(judgments.map((row) => row.last_seen)) || "an unrecorded time"}.`
    + ` Automatic repair did not fix them: ${first.reason}.${detail}${run}${receipt}`
    + ` Decide whether to repair them by hand or change what the guard expects.`
    + ` The queue has parked them and will not keep retrying them today.`;
}

/**
 * One readable Desk record per guard and failure class that reached the judgment
 * boundary in this cycle. It is a distinct signature from the findings it came
 * from, and its own guard is excluded from the queue, so a failed fix can never
 * queue a repair for its own failure notice.
 *
 * The grouping is the Desk record's alone. Each subject keeps its own repair item, its
 * own receipts, and its own recovery, so nothing about what the rail tracks or
 * closes changes — one condition across many subjects is presented as one
 * decision instead of one per subject, every day it lasts.
 */
export async function emitRepairJudgmentAlerts(env, judgments = [], { now = new Date() } = {}) {
  const groups = new Map();
  for (const judgment of Array.isArray(judgments) ? judgments : []) {
    if (!judgment) continue;
    const group = repairJudgmentGroupKey(judgment);
    if (!groups.has(group.key)) groups.set(group.key, { group, members: [] });
    groups.get(group.key).members.push(judgment);
  }
  const emitted = [];
  for (const { group, members } of groups.values()) {
    const first = members[0];
    const single = members.length === 1;
    const alert = await emitOpsAlertOnce(env, {
      guard: REPAIR_JUDGMENT_GUARD,
      stage: first.stage,
      fingerprint: `repair-judgment:${group.guard}:${group.failure_class}`,
      subject: `CityScroll automatic repair needs a decision: ${group.guard}`,
      findings: [single
        ? `automatic repair could not fix ${group.guard}: ${first.finding}`
        : `automatic repair could not fix ${members.length} ${group.failure_class} finding(s) for ${group.guard}`],
      paragraph: single ? repairJudgmentParagraph(first) : repairJudgmentGroupParagraph(group, members),
      workflow: first.workflow,
      source_revision: first.source_revision,
      workflow_run_url: first.run_url,
      receipt_url: first.receipt_url,
      first_seen: earliest(members.map((row) => row.first_seen)) || first.first_seen,
      last_seen: now.toISOString(),
      now,
    });
    emitted.push({
      guard: group.guard,
      failure_class: group.failure_class,
      signatures: members.map((row) => row.signature),
      sent: alert.sent,
      reason: alert.reason,
    });
  }
  return emitted;
}

// Guards whose findings are only actionable with run and receipt evidence in
// hand. A caller cannot opt out: a record with nothing to dereference is held
// back and marked as an evidence failure in Desk.
export const EVIDENCE_REQUIRED_GUARDS = Object.freeze([
  "scheduler-heartbeat",
  "served-artifact-freshness",
  "desk-publication-liveness",
]);

// The one guard that reports on the repair loop itself. rel-12 keeps it out of
// the queue so a failed fix cannot enqueue a repair for its own failure notice.
export const REPAIR_JUDGMENT_GUARD = REPAIR_QUEUE_EXCLUDED_GUARDS[0];

export function opsAlertEvidenceFindings(input = {}) {
  const findings = [];
  const concrete = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    return text && !GENERIC_EVIDENCE.has(text.toLowerCase()) ? text : "";
  };
  if (!concrete(input.workflow)) findings.push("alert evidence field workflow is missing or generic");
  if (!concrete(input.workflow_run_url)) findings.push("alert evidence field workflow_run_url is missing or generic");
  if (!concrete(input.receipt_url)) findings.push("alert evidence field receipt_url is missing or generic");
  const revision = concrete(input.source_revision);
  if (!revision) findings.push("alert evidence field source_revision is missing or generic");
  else if (!/^[0-9a-f]{7,40}$/i.test(revision)) findings.push("alert evidence field source_revision is not a source revision");
  if (!Number.isFinite(Date.parse(input.last_seen || ""))) findings.push("alert evidence field last_seen is missing or unparseable");
  return findings;
}

async function updateAlertHistory(kv, record) {
  const history = await readJson(kv, OPS_ALERT_HISTORY_KEY);
  const items = [record, ...(Array.isArray(history?.items) ? history.items : []).filter((row) => row.signature !== record.signature)]
    .slice(0, OPS_ALERT_HISTORY_LIMIT);
  await putJson(kv, OPS_ALERT_HISTORY_KEY, {
    schema: "cityscroll.ops-alert-history.v1",
    observed_at: record.last_seen,
    items,
  });
}

export async function emitOpsAlertOnce(env, input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const guard = String(input.guard || "reliability").slice(0, 80);
  const findings = (Array.isArray(input.findings) ? input.findings : [input.text]).map(normalizedFinding).filter(Boolean).slice(0, 20);
  const signature = await canonicalOpsFailureSignature({ ...input, guard, findings });
  const alertKey = `ops:alert:signature:${signature}`;
  const prior = await readJson(env?.ALERT_STATE, alertKey);
  const firstSeen = prior?.first_seen || input.first_seen || now.toISOString();
  const lastSeen = input.last_seen || now.toISOString();
  const notification = opsNotificationDecision(input, now);
  const eligibleEmergency = notification.email ? {
    impact: notification.impact,
    action: notification.action,
    evidence_url: notification.evidence_url,
    verified_at: notification.verified_at,
  } : null;
  const priorDelivery = prior?.emergency_delivery || null;
  const priorUncertain = priorDelivery?.state === "in-flight" || priorDelivery?.state === "indeterminate";
  const freezeEmergency = Boolean(prior?.emergency_sent_at) || priorUncertain;
  const record = {
    schema: "cityscroll.ops-alert-signature.v1",
    signature,
    guard,
    stage: String(input.stage || prior?.stage || "unknown").slice(0, 80),
    findings,
    first_seen: firstSeen,
    last_seen: lastSeen,
    count: (Number(prior?.count) || 0) + 1,
    workflow: trimmed(input.workflow) || prior?.workflow || null,
    source_revision: trimmed(input.source_revision).toLowerCase() || prior?.source_revision || null,
    latest_run_url: input.workflow_run_url || prior?.latest_run_url || null,
    latest_receipt_url: input.receipt_url || prior?.latest_receipt_url || null,
    sent_at: prior?.sent_at || null,
    emergency_sent_at: prior?.emergency_sent_at || null,
    rollup_day: prior?.rollup_day || null,
    delivery_finding: prior?.delivery_finding || null,
    notification,
    confirmed_emergency: freezeEmergency && prior?.confirmed_emergency
      ? prior.confirmed_emergency
      : eligibleEmergency || prior?.confirmed_emergency || null,
    emergency_delivery: priorDelivery,
    decision_context: guard === REPAIR_JUDGMENT_GUARD ? String(input.paragraph || "").slice(0, 2500) : null,
  };
  if (EVIDENCE_REQUIRED_GUARDS.includes(guard)) {
    const missing = opsAlertEvidenceFindings({ ...input, last_seen: lastSeen });
    if (missing.length) {
      record.delivery_finding = { observed_at: lastSeen, reason: "evidence-required", findings: missing };
      await putJson(env?.ALERT_STATE, alertKey, record);
      await updateAlertHistory(env?.ALERT_STATE, record);
      return { sent: false, reason: "evidence-required", evidence_findings: missing, signature, record };
    }
  }
  // rel-12: the repair item is written before the operational record is composed,
  // because the record has to name the pickup time the queue actually holds. A
  // repeat lands here too, so the counter advances without sending routine mail.
  const heartbeat = await readJson(env?.ALERT_STATE, SCHEDULER_HEARTBEAT_KEY);
  const queue = await upsertRepairItem(env, {
    signature,
    guard,
    stage: record.stage,
    findings,
    first_seen: firstSeen,
    last_seen: lastSeen,
    workflow: record.workflow,
    source_revision: record.source_revision,
    workflow_run_url: record.latest_run_url,
    receipt_url: record.latest_receipt_url,
  }, { now, heartbeat });
  // A queue write that did not land is a durable operational finding carried on
  // the alert record and the private projection. It never alerts through the
  // same store that just refused the write.
  record.queue = queue.skipped ? null : {
    queued: queue.ok,
    state: queue.item?.state || null,
    repeat_count: queue.item?.repeat_count || null,
    next_pickup_at: queue.item?.next_pickup_at || null,
    finding: queue.ok ? null : { observed_at: lastSeen, reason: queue.reason, detail: queue.detail || null },
  };

  // No daily reminder mail. An emergency can escalate an existing silent
  // incident; a rejected send can retry until the provider accepts it.
  const shouldSend = record.notification.email && !prior?.emergency_sent_at;
  if (!shouldSend) {
    if (!priorUncertain) {
      await putJson(env?.ALERT_STATE, alertKey, record);
      await updateAlertHistory(env?.ALERT_STATE, record);
    }
    const reason = record.notification.email && priorUncertain ? "delivery-indeterminate"
      : record.notification.email ? "already-alerted" : "desk-only";
    return { sent: false, reason, signature, record, queue };
  }
  const subject = `CityScroll emergency: ${record.notification.impact}`;
  const text = `${alertParagraph(record, { rollup: false, queue })} Action needed now: ${record.notification.action}. Evidence: ${record.notification.evidence_url}.`;
  const candidatePayload = priorUncertain ? {
    subject: priorDelivery.subject,
    text: priorDelivery.text,
    evidence: priorDelivery.evidence,
  } : { subject, text, evidence: eligibleEmergency };
  const claim = await claimEmergencyDelivery(env?.DB, {
    signature,
    payload: candidatePayload,
    now,
    attemptedAt: priorUncertain ? priorDelivery.attempted_at : null,
    retryUntil: priorUncertain ? priorDelivery.retry_until : null,
  });
  if (!claim.ok) {
    record.delivery_finding = { observed_at: record.last_seen, reason: claim.reason };
    await putJson(env?.ALERT_STATE, alertKey, record);
    await updateAlertHistory(env?.ALERT_STATE, record);
    return { sent: false, reason: claim.reason, signature, record, queue };
  }
  const delivery = emergencyDeliveryProjection(claim.row);
  record.confirmed_emergency = delivery.evidence;
  record.emergency_delivery = delivery;
  if (!claim.owned) {
    if (delivery.state === "accepted") {
      record.sent_at = delivery.resolved_at;
      record.emergency_sent_at = delivery.resolved_at;
      record.delivery_finding = null;
      await putJson(env?.ALERT_STATE, alertKey, record);
      await updateAlertHistory(env?.ALERT_STATE, record);
    }
    const reason = delivery.state === "accepted" ? "already-alerted"
      : delivery.state === "indeterminate" ? "delivery-indeterminate" : "delivery-in-flight";
    return { sent: false, reason, signature, record, queue };
  }
  await putJson(env?.ALERT_STATE, alertKey, record);
  await updateAlertHistory(env?.ALERT_STATE, record);
  const { sendOpsAlert } = await import("./alerts.mjs");
  let result;
  try {
    result = await sendOpsAlert(env, {
      guard,
      signature,
      subject: delivery.subject,
      emergency: input.emergency,
      now,
      text: delivery.text,
      observedAt: record.last_seen,
    });
  } catch (error) {
    result = { accepted: false, reason: "delivery-indeterminate", error: String(error?.message || error) };
  }
  const completed = await completeEmergencyDelivery(env.DB, {
    signature,
    claimToken: claim.claimToken,
    state: result.accepted ? "accepted" : result.reason === "delivery-indeterminate" ? "indeterminate" : "rejected",
    now,
    providerId: typeof result.provider?.id === "string" ? result.provider.id.slice(0, 128) : null,
    errorReason: result.accepted ? null : result.reason || "rejected",
  });
  const authoritative = emergencyDeliveryProjection(completed.row);
  record.confirmed_emergency = authoritative.evidence;
  record.emergency_delivery = authoritative;
  if (authoritative.state === "accepted") {
    record.sent_at = authoritative.resolved_at;
    record.emergency_sent_at = authoritative.resolved_at;
    record.delivery_finding = null;
  } else {
    record.delivery_finding = { observed_at: record.last_seen, reason: authoritative.error_reason || result.reason || "rejected" };
  }
  await putJson(env?.ALERT_STATE, alertKey, record);
  await updateAlertHistory(env?.ALERT_STATE, record);
  return { sent: authoritative.state === "accepted", result, reason: authoritative.state === "accepted" ? null : (authoritative.error_reason || result.reason || "rejected"), signature, record, queue };
}

/**
 * Pickup on the cycle's existing heartbeat: reconcile anything the queue lost to
 * a failed write, hand out bounded leases, and turn any item that reached the
 * judgment boundary into a grouped Desk record. Pickup itself is silent.
 */
export async function dispatchRepairQueue(env, { now = new Date(), runId = null, limit } = {}) {
  const heartbeat = await readJson(env?.ALERT_STATE, SCHEDULER_HEARTBEAT_KEY);
  const history = await readJson(env?.ALERT_STATE, OPS_ALERT_HISTORY_KEY);
  const recovered = await reconcileRepairQueue(env, { now, heartbeat, history });
  // A cycle that cannot dispatch does not take leases. Spending attempts on
  // work nothing will run would exhaust the queue into false judgment records.
  if (heartbeat?.repair_dispatch !== true) {
    return { recovered: recovered.restored, items: [], judgment_alerts: [], dispatch: false };
  }
  const lease = await leaseRepairItems(env, { runId, now, heartbeat, ...(limit ? { limit } : {}) });
  const alerts = await emitRepairJudgmentAlerts(env, lease.judgment, { now });
  return { recovered: recovered.restored, items: lease.items, judgment_alerts: alerts, dispatch: true };
}

/**
 * A monitor finding's signature, in the one form the repair rail keys on:
 * `monitor:<monitor id>:<failure class>[:<subject>]`. It is validated rather
 * than trusted, because it becomes a stored key and a dispatcher's playbook
 * selector — the two places a malformed identity would do real damage.
 */
export const MONITOR_FINDING_SIGNATURE = /^monitor:[A-Za-z0-9._-]{1,64}:[a-z][a-z-]{1,63}(?::[A-Za-z0-9._-]{1,64})?$/;
export const MONITOR_FINDING_LIMIT = 25;
export const MONITOR_RECOVERY_SCOPE_LIMIT = 25;

/**
 * Fold one cycle's monitor observations into the repair queue.
 *
 * This is the step that closes the gap the rail was missing: a degraded monitor
 * run already produced an operational finding and a GitHub issue, and now it
 * also produces a queue item a playbook can pick up. Upsert semantics do the
 * deduplication, so a condition on its fifth day advances a repeat counter
 * rather than opening a fifth item.
 *
 * It is deliberately SILENT. Queueing has never been a notification, and these
 * findings already reached their reader through the monitor's own issue. A
 * judgment adds decision context to Desk without sending mail.
 */
export async function applyMonitorFindings(env, { findings = [], recovered = [], now = new Date(), heartbeat = null } = {}) {
  const queued = [];
  const rejected = [];
  for (const row of (Array.isArray(findings) ? findings : []).slice(0, MONITOR_FINDING_LIMIT)) {
    const signature = typeof row?.signature === "string" ? row.signature : "";
    if (!MONITOR_FINDING_SIGNATURE.test(signature)) {
      rejected.push({ signature: signature.slice(0, 128) || null, reason: "signature-malformed" });
      continue;
    }
    const write = await upsertRepairItem(env, {
      signature,
      guard: row.guard,
      stage: row.stage,
      findings: Array.isArray(row.findings) ? row.findings : [],
      first_seen: row.first_seen,
      last_seen: row.last_seen,
      workflow: heartbeat?.workflow || null,
      source_revision: row.source_revision || heartbeat?.source_revision || null,
      workflow_run_url: row.workflow_run_url || null,
      receipt_url: row.receipt_url || null,
    }, { now, heartbeat });
    if (write.ok) queued.push({ signature, state: write.item.state, repeat_count: write.item.repeat_count });
    else rejected.push({ signature, reason: write.reason });
  }

  const closed = [];
  for (const scope of (Array.isArray(recovered) ? recovered : []).slice(0, MONITOR_RECOVERY_SCOPE_LIMIT)) {
    const prefix = typeof scope?.prefix === "string" ? scope.prefix : "";
    if (!MONITOR_FINDING_SIGNATURE.test(prefix)) {
      rejected.push({ signature: prefix.slice(0, 128) || null, reason: "scope-malformed" });
      continue;
    }
    const result = await recoverRepairScope(env, {
      prefix,
      still_failing: Array.isArray(scope.still_failing) ? scope.still_failing : [],
    }, { now });
    closed.push(...result.recovered);
  }
  return { queued, recovered: closed, rejected };
}

/**
 * The cycle reporting what its bounded repair task did. A repaired item retires
 * silently; a retryable failure returns to the queue silently; a terminal
 * failure, persistent upstream outage, or explicit decision request is recorded
 * for review in Desk.
 */
export async function reportRepairResults(env, reports = [], { now = new Date() } = {}) {
  const applied = [];
  const judgments = [];
  for (const report of Array.isArray(reports) ? reports.slice(0, 20) : []) {
    const outcome = await completeRepairItem(env, report, { now });
    applied.push({
      signature: report?.signature || null,
      accepted: outcome.ok,
      reason: outcome.reason,
      state: outcome.item?.state || null,
      outcome: outcome.item?.result?.outcome || null,
      first_deferred_at: outcome.item?.first_deferred_at || null,
      consecutive_deferrals: outcome.item?.consecutive_deferrals || 0,
    });
    if (outcome.judgment) judgments.push(outcome.judgment);
  }
  const alerts = await emitRepairJudgmentAlerts(env, judgments, { now });
  return { applied, judgment_alerts: alerts };
}

async function appendMailFindingsHistory(env, records, now = new Date()) {
  const rows = Array.isArray(records) ? records.filter(Boolean) : [];
  if (!rows.length) return [];
  const current = await readJson(env?.ALERT_STATE, MAIL_FINDINGS_HISTORY_KEY);
  const items = [...rows, ...(Array.isArray(current?.items) ? current.items : [])]
    .slice(0, MAIL_FINDINGS_HISTORY_LIMIT);
  await putJson(env?.ALERT_STATE, MAIL_FINDINGS_HISTORY_KEY, {
    schema: "cityscroll.mail-findings-history.v1",
    observed_at: now.toISOString(),
    items,
  });
  return items;
}

/**
 * Freshness watchdog for the provider-suppression reconciliation. A reconciliation
 * that has never run, or whose last successful run is older than the declared
 * maximum, is an operational finding routed through the same ops alert path (desk
 * by default — not an emergency). A fresh authority raises nothing. The receipt and
 * the alert name only counts and timestamps, never a recipient.
 */
export async function emitRecipientSuppressionFreshnessAlert(env, { now = new Date() } = {}) {
  const freshness = await evaluateSuppressionFreshness(env?.DB, {
    now,
    maxAgeMs: suppressionReconcileMaxAgeMs(env),
  });
  if (freshness.fresh) return { freshness, alert: null };
  const finding = freshness.status === "never-reconciled"
    ? "provider suppression list has never been reconciled against the mail provider"
    : freshness.status === "stale"
      ? `provider suppression reconciliation is stale: last successful run ${freshness.applied_at} is older than the declared maximum of ${freshness.max_age_ms}ms`
      : `provider suppression freshness is unknown: ${freshness.reason}`;
  const alert = await emitOpsAlertOnce(env, {
    guard: "recipient-suppression-freshness",
    stage: freshness.status,
    fingerprint: `recipient-suppression-freshness:${freshness.status}`,
    subject: "CityScroll provider suppression reconciliation is not fresh",
    findings: [finding],
    first_seen: now.toISOString(),
    last_seen: now.toISOString(),
    now,
  });
  return { freshness, alert };
}

export async function emitMailExceptionAlerts(env, snapshot, { now = new Date() } = {}) {
  const findings = Array.isArray(snapshot?.findings) ? snapshot.findings : [];
  const records = [];
  for (const text of findings) {
    const kind = mailFindingKind(text);
    const fingerprint = `${kind}:${day(now)}`;
    let deliveryStatus = "http-fallback";
    let reason = "skipped-dead-rail";
    if (mailFindingShouldAlert(kind)) {
      const alert = await emitOpsAlertOnce(env, {
        guard: "mail-leg-exception",
        fingerprint,
        subject: `CityScroll mail-leg exception: ${kind}`,
        text,
        persistAttempt: true,
      });
      reason = alert.reason || (alert.sent ? null : "rejected");
      deliveryStatus = alert.sent ? "sent"
        : alert.reason === "already-alerted" || (alert.reason === "desk-only" && alert.record?.count > 1) ? "deduped"
          : alert.reason === "desk-only" ? "desk-only" : "rejected";
    }
    if (deliveryStatus === "deduped") continue;
    records.push({
      observed_at: now.toISOString(),
      type: kind,
      fingerprint,
      text,
      delivery_status: deliveryStatus,
      reason,
      source_receipt: kind.startsWith("mail-probe-") ? "/admin/reliability/mail" : MAIL_OUTBOUND_LATEST_KEY,
    });
  }
  if (records.length) await appendMailFindingsHistory(env, records, now);
  return records;
}
