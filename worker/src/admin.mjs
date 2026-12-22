import { readMailProbes } from "./lib/mail_probe_state.mjs";
import { providerDailyQuota, readProviderDailyQuota } from "./lib/provider_quota.mjs";
import { deliverWelcomeOnce } from "./subscribe.mjs";
import { OPS_NOTIFICATION_POLICY } from "./lib/ops_notification_policy.mjs";
import { projectEmergencyAlertHistory } from "./lib/emergency_outbox.mjs";
// GET /admin/subs?key=… — operator signup-lifecycle roster from the worker's OWN SUBS
// binding (recovered / pending-enrollment / enrolled / confirmed / test). This answers
// "what does the worker actually see" independent of any external CLI/dashboard view.
// JSON by default; ?view=html (or Accept: text/html) renders the same categories.
// FAIL CLOSED: 404 until ADMIN_KEY is set. Read-only.
//
// GET /admin/digest-rollup?key=…&email=… — dry-run account rollup for one email (no Resend send).

import {
  isValidEmail,
  redactEmail,
  isTopiclessIntent,
  isTestSubscriber,
  signupLifecycleFromRecord,
  signupChannelFromRecord,
  summarizeSignupLifecycle,
  SIGNUP_CHANNELS,
  SIGNUP_LIFECYCLE,
  ensureSubscriptionIdentity,
} from "./lib/subscriptions.mjs";
import {
  classifyDeskHoldFact,
  deliveryHoldForRecipient,
  evaluateSuppressionFreshness,
  providerSuppressionAuthority,
  runProviderSuppressionReconcile,
} from "./lib/recipient_suppression.mjs";
import { correctnessCheck, digestDayLogKey } from "./lib/digest_ops.mjs";
import { RECOVERY_EXPLANATION, recoverDeprecatedDoubleOptIn } from "./recovered_signups.mjs";
import {
  WATCHLOG_LATEST_KEY,
  enrichWatchLogEvents,
  maskKey as watchLogMaskKey,
  readWatchLog,
} from "./lib/watchlog.mjs";
import {
  dryRunRollupForEmail,
  digestSendTestForEmail,
  previewNextDigestForSubscriber,
  runCatchUpDigests,
} from "./alerts.mjs";
import {
  digestWatchdogSnapshot,
  emitMailExceptionAlerts,
  emitRecipientSuppressionFreshnessAlert,
  emitOpsAlertOnce,
  EVIDENCE_REQUIRED_GUARDS,
  opsAlertEvidenceFindings,
  mailWatchdogHasMailFindings,
  mailWatchdogSnapshot,
  recordSchedulerHeartbeat,
  recordDeskPublicationHeartbeat,
  schedulerWatchdogSnapshot,
  applyMonitorFindings,
  dispatchRepairQueue,
  reportRepairResults,
  OPS_ALERT_HISTORY_KEY,
} from "./reliability_watchdogs.mjs";
import { readRepairQueue } from "./lib/repair_queue.mjs";
import {
  INVESTIGATION_WORKSPACE_VERSION,
  buildInvestigationWorkspace,
  activeReviewItems,
  toReviewItems,
} from "../../entity_resolution/review/index.mjs";
import { readPossiblySamePairs } from "./lib/possibly_same.mjs";
import {
  FALSE_SPLIT_EVIDENCE_VERSION,
  readFalseSplitDispositions,
} from "./lib/false_split_evidence.mjs";
import { commitCurationReviewCommand } from "./lib/curation_review_command.mjs";
import { appendActionLog, reviewActionFromDisposition } from "./lib/action_log.mjs";
import {
  appendPinFamilyVerdict,
  findReviewPair,
  loadPinFamilyReview,
  pinFamilyReviewPayload,
  readPinFamilyVerdicts,
  renderPinFamilyVerifyPage,
} from "./lib/pin_family_verify.mjs";
import { buildOpsContract } from "./lib/ops_contract.mjs";
import { HEARINGS_KV_KEY } from "./hearings.mjs";
import { UPCOMING_COUNCIL_MEETINGS_KV_KEY } from "./lib/upcoming_council_meetings.mjs";
import { councilDiscoveryHealth } from "./lib/council_discovery_health.mjs";
import boardResolutionReviewQueue from "./data/community_board_resolution_review_queue.json" with { type: "json" };
import { PerformanceQueryError } from "./lib/performance_query.mjs";
import {
  ADMIN_PERFORMANCE_SCHEMA,
  readAdminPerformance,
} from "./admin_performance.mjs";
import { projectFeedbackDeskItem } from "./lib/feedback_desk.mjs";
import {
  SEARCH_ACTIVITY_DEFAULT_READ_LIMIT,
  SEARCH_ACTIVITY_DEVELOPER_KEY_PREFIX,
  SEARCH_ACTIVITY_KEY_PREFIX,
  SEARCH_ACTIVITY_MAX_READ_LIMIT,
  WCW_SEARCH_EXPORT_DEFAULT_LIMIT,
  WCW_SEARCH_EXPORT_MAX_LIMIT,
  WCW_SEARCH_SESSION_DEFAULT_LIMIT,
  WCW_SEARCH_SESSION_MAX_LIMIT,
  isMissingWcwTelemetryTable,
  readWcwExecutionReceivedAt,
  readWcwSearchExportPage,
  readWcwSearchSessionPage,
  readWcwSearchSummary,
} from "./lib/search_activity.mjs";
import {
  SEARCH_ACTIVITY_ADMIN_PATH,
  SEARCH_ACTIVITY_FAMILIES,
  SEARCH_ACTIVITY_OUTCOME_STATES,
} from "../../capabilities/search_activity.mjs";
import {
  SEARCH_ACTIVITY_FILTERS,
  SEARCH_ACTIVITY_FILTER_KEYS,
  SEARCH_ACTIVITY_MAX_FILTER_SCAN,
  SEARCH_ACTIVITY_SOURCES,
  SEARCH_SESSION_FILTERS,
  SEARCH_SESSION_FILTER_KEYS,
  SEARCH_SESSION_SURFACES,
  SEARCH_SESSION_TRAFFIC_CLASSES,
  buildSearchActivityDeskModel,
  buildSearchActivityExportLines,
  buildSearchSessionTimelineModel,
  matchesSearchActivityFilters,
  parseSearchActivityExportRequest,
  parseSearchActivityFilters,
  parseSearchSessionRequest,
} from "./lib/search_activity_view.mjs";
import {
  loadReportAdjudication,
  listReportAdjudications,
  persistReportAdjudication,
} from "./lib/report_adjudication_store.mjs";
import { timingSafeEqualString } from "./lib/secret_compare.mjs";
import { readDeskReleaseTeamSummary, recordLegacyTestDenial } from "./lib/desk_release_authorization.mjs";
import { ingestPassportPublic, readPassportIngestMeta } from "./passport.mjs";
import {
  listSourceAcquisitionReceipts,
  passportReceiptsFromMeta,
} from "./lib/source_acquisition_receipt.mjs";
import { readDigestShadow } from "./digest_shadow.mjs";
import {
  createDigestShadowRebuild,
  normalizeDigestShadowRebuildScope,
  normalizeRebuildRunDay,
  projectCurrentRebuildOwner,
  projectStartedRecoveryView,
  readDigestShadowRebuildStatus,
  readStartedRecoveryReceipt,
} from "./digest_shadow_rebuild.mjs";
import { handlePrivateStats, readStoredSearchUsageLineage } from "./stats.mjs";
import { classifyBacklogHold, readDeliveryHoldMaps, readOwedBacklog, scanSubscriberMetadata, scheduledTimes } from "./owed_backlog.mjs";
import {
  cancelOwedItems,
  countOwedCancelCandidates,
  normalizeOwedCancelScope,
} from "./lib/digest_outbox.mjs";
import {
  BackfillCoverageError,
  BackfillInputError,
  FIRST_PAYLOAD_ID,
  readBackfillSubscriptions,
  runFirstPayloadBackfill,
} from "./digest_backfill.mjs";
import {
  DigestShadowHoldInputError,
  overrideDigestShadowHold,
  readDigestShadowDegradedReceipt,
  projectDigestShadowDegradedReceipt,
  resolveDigestShadowHold,
} from "./digest_shadow_hold.mjs";
import {
  WATCH_SEEN_MEMBERSHIP_SCHEMA,
  parseSeenSet,
  parseWatchQueries,
  seenMembership,
  internalWatchReference,
} from "./lib/watch_seen_membership.mjs";

// Store digests rather than publishing the desk's private recipient addresses in this repo.
const DIGEST_TEST_SEND_ALLOWLIST = new Set([
  "a17c00b69ea8339da4543a92b20605a87efbd45067ebb8bce88fbe3e29368e03",
  "ba4676e7d45accb8101c2cc1acdd8e5681319413608bd723e44b4081b19c9bec",
  "aa0b61da59b2ad5210a4f4e425534b7437e6a0b8d0a388d82d660b60be1693e2",
  "7878af20a7538ed0a03e11f6b0f67f9ad8cc29b7116da0b10d7a7fc078d503fe",
]);

async function isAllowedDigestTestRecipient(email) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
  const digest = [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return DIGEST_TEST_SEND_ALLOWLIST.has(digest);
}

// Routes that serve a raw operational receipt, and so may be cited as the
// dereferenceable evidence link on an alert.
const ADMIN_RECEIPT_ROUTES = Object.freeze(["/admin/reliability/scheduler"]);

// Shared auth gate for every /admin/* route: key via ?key= or an Authorization: Bearer header.
// FAIL CLOSED — 404 (not 401) until ADMIN_KEY is configured, so an unconfigured deploy doesn't
// even reveal the route exists. Returns { ok:true } or { ok:false, res:<Response to return> }.
export function checkAdminKey(req, env) {
  if (!env.ADMIN_KEY) return { ok: false, res: json({ error: "not found" }, 404) };
  const url = new URL(req.url);
  const key = url.searchParams.get("key") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!timingSafeEqualString(key, env.ADMIN_KEY)) return { ok: false, res: json({ error: "unauthorized" }, 401) };
  return { ok: true };
}

// The digest test-send probe also accepts the analytics developer-exclusion credential. It is
// an operator probe key, not a Cloudflare-issued administrator credential.
export function checkOperatorProbeKey(req, env) {
  if (!env.ADMIN_KEY && !env.ANALYTICS_DEV_KEY) return { ok: false, res: json({ error: "not found" }, 404) };
  const url = new URL(req.url);
  const key = url.searchParams.get("key") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!timingSafeEqualString(key, env.ADMIN_KEY) && !timingSafeEqualString(key, env.ANALYTICS_DEV_KEY)) return { ok: false, res: json({ error: "unauthorized" }, 401) };
  return { ok: true };
}

export async function handleAdminOpsAlert(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: "invalid-json" }, 400); }
  const validRunUrl = (value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.hostname === "github.com"
        && /^\/cityscroll\/cityscroll-app\/actions\/runs\/\d+\/?$/.test(url.pathname);
    } catch { return false; }
  };
  const validReceiptUrl = (value) => {
    try {
      const url = new URL(value);
      // Either a retained workflow artifact, or the admin route that serves the
      // raw receipt itself. Both dereference to the evidence behind the finding.
      if (url.origin === new URL(req.url).origin && ADMIN_RECEIPT_ROUTES.includes(url.pathname)) return true;
      return validRunUrl(`${url.origin}${url.pathname}`) && (!url.hash || url.hash === "#artifacts");
    } catch { return false; }
  };
  if (!body?.guard || !body?.stage || !Array.isArray(body?.findings) || !body.findings.length) {
    return json({ error: "guard-stage-findings-required" }, 400);
  }
  // Guards that alarm on release and scheduler state must name the workflow and
  // source revision behind the finding; the relay refuses an unattributable one.
  if (EVIDENCE_REQUIRED_GUARDS.includes(body.guard)) {
    const missing = opsAlertEvidenceFindings(body);
    if (missing.length) return json({ error: "alert-evidence-required", findings: missing }, 400);
  }
  if (!body.first_seen || !body.last_seen || !Number.isFinite(Date.parse(body.first_seen)) || !Number.isFinite(Date.parse(body.last_seen))) {
    return json({ error: "first-last-seen-required" }, 400);
  }
  if (!validRunUrl(body.workflow_run_url) || !validReceiptUrl(body.receipt_url)) {
    return json({ error: "validated-run-and-receipt-links-required" }, 400);
  }
  const alert = await emitOpsAlertOnce(env, body);
  if (body.guard === "served-artifact-freshness" && env?.ALERT_STATE?.put) {
    let prior = null;
    try { prior = JSON.parse(await env.ALERT_STATE.get("ops:freshness:history:v1") || "null"); } catch {}
    const receipt = {
      stage: body.stage,
      status: "FAIL",
      observed_at: body.last_seen,
      workflow_run_url: body.workflow_run_url,
      receipt_url: body.receipt_url,
      signature: alert.signature,
    };
    const receipts = [receipt, ...(Array.isArray(prior?.receipts) ? prior.receipts : [])].slice(0, 30);
    await env.ALERT_STATE.put("ops:freshness:history:v1", JSON.stringify({
      schema: "cityscroll.freshness-history.v1", status: "FAIL", observed_at: body.last_seen, receipts,
    }));
  }
  return json({ ok: true, ...alert }, 200);
}

export async function handleAdminDigestWatchdog(req, env, { now = new Date() } = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method" }, 405);
  const snapshot = await digestWatchdogSnapshot(env, { now });
  const repair = await applyMonitorFindings(env, {
    findings: snapshot.repair_findings,
    recovered: snapshot.repair_recovered,
    now,
  });
  // A dead mail rail must alarm through HTTP/GitHub-red, not through itself.
  if (!snapshot.ok && !mailWatchdogHasMailFindings(snapshot.findings)) {
    await emitOpsAlertOnce(env, {
      guard: "digest-dead-mans-switch",
      fingerprint: snapshot.findings.map((finding) =>
        `${finding.startsWith("shadow ") ? snapshot.shadow_day : snapshot.day}:${finding}`).join("|"),
      subject: "Digest dead-man switch failed",
      text: snapshot.findings.join("; "),
    });
  }
  let emergency = null;
  if (snapshot.emergency) {
    emergency = await emitOpsAlertOnce(env, {
      guard: "production-emergency",
      stage: "recovery-hold",
      fingerprint: snapshot.repair_findings[0]?.signature || "digest-recovery-hold",
      subject: "Digest recovery hold stopped subscriber mail",
      findings: snapshot.repair_findings[0]?.findings || snapshot.findings,
      emergency: { ...snapshot.emergency, verified_at: now.toISOString() },
      now,
    });
  }
  return json({ ...snapshot, repair_queue: repair, emergency_alert: emergency }, snapshot.ok ? 200 : 503);
}

// The raw scheduler receipt is readable at this route, so an alert about it can
// always name somewhere to look. Alerts stay same-origin and admin-authenticated.
export function schedulerReceiptUrl(req) {
  return `${new URL(req.url).origin}/admin/reliability/scheduler`;
}

export async function handleAdminSchedulerHeartbeat(req, env, { now = new Date() } = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid-json" }, 400); }
    // Acceptance is explicit in both directions: an unattributable heartbeat is
    // rejected and never stored, so the watchdog cannot read a false liveness.
    if (body?.cycle === "desk-publication") {
      const write = await recordDeskPublicationHeartbeat(env, body, now);
      if (!write.accepted) {
        return json({ ok: false, accepted: false, error: "heartbeat-evidence-required", rejected: write.rejected }, 400);
      }
      return json({ ok: true, accepted: true, heartbeat: write.heartbeat, cycle: "desk-publication" }, 200);
    }
    const write = await recordSchedulerHeartbeat(env, body, now);
    if (!write.accepted) {
      return json({ ok: false, accepted: false, error: "heartbeat-evidence-required", rejected: write.rejected }, 400);
    }
    // rel-12: the cycle that proves liveness is also the cycle that repairs.
    // It reports what its last bounded repair task did, then leases the next
    // items on this same heartbeat — no second endpoint and no second schedule.
    const reported = await reportRepairResults(env, body.repair_results, { now });
    // The same cycle also folds in what its monitors just observed. Order
    // matters: last cycle's outcomes close first, then this cycle's findings
    // open or advance items, and only then does anything get leased — so a
    // finding observed in this run is eligible for pickup in this run.
    const observed = await applyMonitorFindings(env, {
      findings: body.repair_findings,
      recovered: body.repair_recovered,
      now,
      heartbeat: write.heartbeat,
    });
    const dispatch = await dispatchRepairQueue(env, { now, runId: write.heartbeat.run_id });
    return json({
      ok: true,
      accepted: true,
      heartbeat: write.heartbeat,
      repair_queue: {
        reported: reported.applied,
        queued: observed.queued,
        // Two different words on purpose. `recovered` is a condition a monitor
        // no longer sees; `reconciled` is an item rebuilt after a failed queue
        // write. Folding them together would hide which one happened.
        recovered: observed.recovered,
        rejected: observed.rejected,
        reconciled: dispatch.recovered,
        items: dispatch.items,
      },
    }, 200);
  }
  if (req.method !== "GET") return json({ error: "method" }, 405);
  const snapshot = await schedulerWatchdogSnapshot(env, { now });
  let alert = null;
  // rel-09: a dead mail rail alarms through HTTP/GitHub-red, never through
  // itself. Scheduler findings are now their own leg, so a healthy mail rail
  // still delivers scheduler alerts and a broken one stays red on the response.
  const params = new URL(req.url).searchParams;
  if (!snapshot.publication_ok && snapshot.mail.ok) {
    alert = await emitOpsAlertOnce(env, {
      guard: "desk-publication-liveness",
      stage: snapshot.failing_stage || "frozen-publication",
      fingerprint: (snapshot.publication_findings || []).join("|") || snapshot.failing_stage || "frozen-publication",
      subject: "Desk evidence publication cycle missed",
      findings: snapshot.publication_findings,
      workflow: params.get("observer_workflow") || snapshot.publication_heartbeat?.workflow || null,
      workflow_run_url: params.get("observer_run_url") || null,
      source_revision: params.get("observer_revision") || snapshot.publication_heartbeat?.source_revision || null,
      receipt_url: schedulerReceiptUrl(req),
      first_seen: now.toISOString(),
      last_seen: now.toISOString(),
      now,
    });
  }
  if (!snapshot.scheduler_ok && snapshot.mail.ok) {
    alert = await emitOpsAlertOnce(env, {
      guard: "scheduler-heartbeat",
      stage: "scheduler",
      fingerprint: snapshot.scheduler_findings.join("|"),
      subject: "External scheduler heartbeat failed",
      findings: snapshot.scheduler_findings,
      // The observing watchdog run is the concrete run evidence when the
      // scheduled cycle itself left nothing behind to cite.
      workflow: params.get("observer_workflow") || snapshot.heartbeat?.workflow || null,
      workflow_run_url: params.get("observer_run_url") || null,
      source_revision: params.get("observer_revision") || snapshot.heartbeat?.source_revision || null,
      receipt_url: schedulerReceiptUrl(req),
      first_seen: now.toISOString(),
      last_seen: now.toISOString(),
      now,
    });
  }
  return json({
    ...snapshot,
    alert: alert ? { sent: alert.sent, reason: alert.reason, signature: alert.signature } : null,
  }, snapshot.ok ? 200 : 503);
}

export async function handleAdminOpsHealth(req, env, { now = new Date() } = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method" }, 405);
  const read = async (key) => {
    try { return JSON.parse(await env?.ALERT_STATE?.get?.(key) || "null"); } catch { return null; }
  };
  const [mail, scheduler, alerts, freshness, repairQueue] = await Promise.all([
    mailWatchdogSnapshot(env, { now }),
    schedulerWatchdogSnapshot(env, { now }),
    read(OPS_ALERT_HISTORY_KEY),
    read("ops:freshness:history:v1"),
    readRepairQueue(env, { now }),
  ]);
  const projectedAlerts = await projectEmergencyAlertHistory(env?.DB, alerts, { limit: 50 });
  return privateJson({
    schema: "cityscroll.ops-health-sanitized.v1",
    notification_policy: OPS_NOTIFICATION_POLICY,
    generated_at: now.toISOString(),
    watchdog: {
      scheduler: { ok: scheduler.ok, scheduler_ok: scheduler.scheduler_ok, publication_ok: scheduler.publication_ok, findings: scheduler.findings.slice(0, 20), heartbeat: scheduler.heartbeat },
      mail: { ok: mail.ok, delivery: mail.delivery, findings: mail.findings.slice(0, 20), history: mail.findings_history.slice(0, 30) },
    },
    freshness: freshness || { status: "unavailable", receipts: [] },
    alerts: projectedAlerts,
    // Queue lifecycle and retries are operator-visible here and nowhere else.
    // This route is admin-authenticated and private, no-store; no public health
    // surface carries a repair item.
    repair_queue: repairQueue,
  }, 200);
}

// An authenticated POST is a fixed, desk-only drill. It reads the production
// hold decision for a reserved identity and never invokes an email transport.
export async function handleAdminMailQuota(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (!["GET", "POST"].includes(req.method)) return privateJson({ error: "method" }, 405);
  const drill = req.method === "POST";
  const now = new Date();
  let quota;
  let welcome;
  if (drill) {
    let body;
    try { body = await req.json(); } catch { return privateJson({ error: "invalid-drill" }, 400); }
    if (body?.recipient !== undefined) {
      if (typeof body.recipient !== "string" || !body.recipient.endsWith(".invalid")
          || !isValidEmail(body.recipient)) return privateJson({ error: "reserved-recipient-required" }, 400);
      welcome = await deliverWelcomeOnce(env, body.recipient, null, { previewOnly: true });
    }
    quota = providerDailyQuota({ emails: { daily: {
      used: 80, limit: 100, resets_at: new Date(Date.UTC(now.getUTCFullYear(),
        now.getUTCMonth(), now.getUTCDate() + 1)).toISOString(),
    } } });
  } else {
    try { quota = await readProviderDailyQuota(env); }
    catch { quota = { status: "unavailable" }; }
  }
  let alert = null;
  if (["warning", "exhausted", "unavailable"].includes(quota.status)) {
    if (!env.ALERT_STATE?.put) return privateJson({ error: "alert-store-unavailable", quota }, 503);
    const guard = drill ? "provider-mail-quota-drill" : "provider-mail-quota";
    const finding = quota.status === "unavailable" ? "Resend daily usage could not be read"
      : `${drill ? "Test notification. " : ""}Resend daily email quota reached ${quota.used} of ${quota.limit}`;
    const result = await emitOpsAlertOnce(env, { guard, stage: quota.status, now,
      fingerprint: `${guard}:${quota.status}:${quota.resets_at || now.toISOString().slice(0, 10)}`,
      findings: [finding] });
    alert = { signature: result.signature, destination: result.reason };
  }
  return privateJson({ quota, drill, alert, ...(welcome ? { welcome } : {}) },
    quota.status === "unavailable" ? 503 : 200);
}

export async function handleAdminMailProbe(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return privateJson({ error: "method" }, 405);
  return privateJson({ messages: await readMailProbes(env) }, 200);
}

export async function handleAdminMailWatchdog(req, env, { now = new Date() } = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method" }, 405);
  let snapshot = await mailWatchdogSnapshot(env, { now });
  if (!snapshot.ok) await emitMailExceptionAlerts(env, snapshot, { now });
  snapshot = await mailWatchdogSnapshot(env, { now });
  // The provider-suppression freshness watchdog shares this operator surface: a
  // never-run or stale reconciliation is raised through the ops alert routing.
  const suppressionFreshness = await emitRecipientSuppressionFreshnessAlert(env, { now });
  return json({ ...snapshot, recipient_suppression_freshness: suppressionFreshness.freshness }, snapshot.ok ? 200 : 503);
}

// Extracts the operator key exactly the way the shared gates do: ?key= query param or an
// Authorization: Bearer header. Centralized so the scoped gate below stays in lockstep.
function requestKey(req) {
  const url = new URL(req.url);
  return url.searchParams.get("key") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
}

// Scoped gate for GET/POST /admin/digest-shadow. GET additionally accepts the read-only
// SHADOW_STATUS_KEY so an ops proxy can surface the rehearsal status without custody of the
// full ADMIN_KEY. POST (rerun / hold override) and every other /admin/* route still require
// ADMIN_KEY. Both secrets are compared in constant time and never logged. Fails closed
// (404, not 401) when no accepted secret is configured; the 401 shape matches checkAdminKey.
export function checkDigestShadowAuth(req, env) {
  const allowShadowStatus = req.method === "GET" && new URL(req.url).pathname === "/admin/digest-shadow";
  if (allowShadowStatus) {
    if (!env.ADMIN_KEY && !env.SHADOW_STATUS_KEY) return { ok: false, res: json({ error: "not found" }, 404) };
  } else if (!env.ADMIN_KEY) {
    return { ok: false, res: json({ error: "not found" }, 404) };
  }
  const key = requestKey(req);
  if (env.ADMIN_KEY && timingSafeEqualString(key, env.ADMIN_KEY)) return { ok: true };
  if (allowShadowStatus && env.SHADOW_STATUS_KEY && timingSafeEqualString(key, env.SHADOW_STATUS_KEY)) return { ok: true };
  return { ok: false, res: json({ error: "unauthorized" }, 401) };
}

export async function handleAdminSubs(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (!env.SUBS) return json({ error: "no-store" }, 503);

  const subs = [];
  const topiclessIntents = [];
  const developerTestAccounts = [];
  const machineAccounts = [];
  const recoveredPending = [];
  const enrolled = [];
  const sampleKeys = [];
  let cursor, totalKeys = 0;
  do {
    const res = await env.SUBS.list({ cursor });
    totalKeys += res.keys.length;
    for (const k of res.keys) {
      if (sampleKeys.length < 12) sampleKeys.push(k.name);
      if (k.name.startsWith("sub:")) {
        let v = null;
        try { v = JSON.parse(await env.SUBS.get(k.name)); } catch { /* skip */ }
        if (v) {
          const topicless = isTopiclessIntent(v);
          let lastSent = null;
          if (env.ALERT_STATE) {
            try { lastSent = await env.ALERT_STATE.get(`lastsent:${k.name}`); } catch { /* ignore */ }
          }
          const lifecycle = signupLifecycleFromRecord(v, { lastSent }) || {
            signup_lifecycle: SIGNUP_LIFECYCLE.ENROLLED,
            status: SIGNUP_LIFECYCLE.ENROLLED,
          };
          // In-memory only: GET /admin/subs never writes SUBS. The attach path
          // keys on watch_id, so the roster has to show the same identifier.
          const { record: resolved } = await ensureSubscriptionIdentity(v, k.name);
          const item = {
            key: k.name,
            email: resolved.email || v.email || null,
            lens: v.lens,
            filter: v.filter,
            freq: v.freq,
            paused: !!v.paused,
            createdAt: v.createdAt,
            subscriber_id: resolved.subscriber_id || null,
            watch_id: resolved.watch_id || null,
            no_topic: topicless || undefined,
            source: topicless ? v.source : (v.source || null),
            signup_channel: signupChannelFromRecord(v),
            status: lifecycle.status,
            signup_lifecycle: lifecycle.signup_lifecycle,
            intentState: topicless ? v.state : undefined,
            original_signup_at: v.original_signup_at,
            recovered_at: v.recovered_at,
            recovery_explanation: v.recovery_explanation,
            developer_test: isTestSubscriber(v) || undefined,
          };
          if (lifecycle.status === SIGNUP_LIFECYCLE.SELF_ORIGIN) {
            machineAccounts.push({
              key: item.key,
              email: item.email,
              status: SIGNUP_LIFECYCLE.SELF_ORIGIN,
              signup_lifecycle: SIGNUP_LIFECYCLE.SELF_ORIGIN,
              source: item.source,
              original_signup_at: v.original_signup_at,
              createdAt: v.createdAt,
              marked_at: v.recovered_at || v.createdAt,
              reason: v.reason || "sender on the product's own outbound domain (self-origin loop); excluded from real enrollment and digest delivery",
            });
            continue;
          }
          if (lifecycle.status === SIGNUP_LIFECYCLE.TEST) {
            developerTestAccounts.push({
              key: item.key,
              email: item.email,
              status: SIGNUP_LIFECYCLE.TEST,
              signup_lifecycle: SIGNUP_LIFECYCLE.TEST,
              source: item.source,
              original_signup_at: v.original_signup_at,
              marked_at: v.recovered_at || v.createdAt,
              reason: v.reason || "plus-tagged scope-watch/e2e account; excluded from real enrollment and digest delivery",
            });
            continue;
          }
          subs.push(item);
          if (topicless) {
            topiclessIntents.push({
              email: item.email,
              status: item.status,
              source: item.source,
              createdAt: item.createdAt,
              intentState: item.intentState,
            });
          }
          if (lifecycle.signup_lifecycle === SIGNUP_LIFECYCLE.RECOVERED) recoveredPending.push(item);
          if (lifecycle.status === SIGNUP_LIFECYCLE.ENROLLED) enrolled.push(item);
        }
      } else if (k.name.startsWith("developer-test-account:")) {
        let v = null;
        try { v = JSON.parse(await env.SUBS.get(k.name)); } catch { /* skip */ }
        if (v) developerTestAccounts.push({
          key: k.name,
          email: v.email || null,
          status: SIGNUP_LIFECYCLE.TEST,
          signup_lifecycle: SIGNUP_LIFECYCLE.TEST,
          source: v.source,
          original_signup_at: v.original_signup_at,
          marked_at: v.marked_at,
          reason: v.reason,
        });
      }
    }
    cursor = res.list_complete ? null : res.cursor;
  } while (cursor);

  const confirmedSubs = subs.filter((row) => row.status === SIGNUP_LIFECYCLE.CONFIRMED).length;
  const signupLifecycle = summarizeSignupLifecycle([...subs, ...developerTestAccounts, ...machineAccounts]);
  const channelCounts = {
    [SIGNUP_CHANNELS.CITYSCROLL]: { watches: 0, accounts: new Set() },
  };
  for (const row of subs) {
    if (row.paused) continue;
    const ch = row.signup_channel || SIGNUP_CHANNELS.CITYSCROLL;
    if (!Object.prototype.hasOwnProperty.call(channelCounts, ch)) {
      channelCounts[ch] = { watches: 0, accounts: new Set() };
    }
    channelCounts[ch].watches += 1;
    if (row.email) channelCounts[ch].accounts.add(String(row.email).trim().toLowerCase());
  }
  const by_channel = {};
  for (const [ch, stats] of Object.entries(channelCounts)) {
    by_channel[ch] = {
      active: stats.watches,
      accounts: stats.accounts.size,
    };
  }
  const body = {
    confirmedSubs,
    by_channel,
    recoveredPendingCount: recoveredPending.length,
    enrolledCount: enrolled.length,
    topiclessIntentCount: topiclessIntents.length,
    topiclessIntents,
    developerTestAccounts,
    machineAccounts,
    recoveredPending,
    enrolled,
    signup_lifecycle: {
      recovered_pending: signupLifecycle.recovered_pending,
      enrolled: signupLifecycle.enrolled,
      confirmed: signupLifecycle.confirmed,
      test: signupLifecycle.test,
      self_origin: signupLifecycle.self_origin,
      summary: signupLifecycle.summary,
      categories: signupLifecycle.categories.map((category) => ({
        id: category.id,
        label: category.label,
        count: category.count,
      })),
    },
    totalKeysInStore: totalKeys,
    subs,
    sampleKeys,
  };
  if (wantsHtml(req)) {
    return new Response(renderSignupLifecyclePage(body), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" },
    });
  }
  return json(body, 200);
}

const DESK_HOLD_QUERY = new Set(["key", "cursor", "limit", "day", "view"]);
const DESK_HOLD_SCHEMA = "cityscroll.desk-delivery-holds.v1";

/**
 * GET /admin/delivery-holds — authenticated read of the same hold facts the send
 * boundary uses. Roster addresses stay in this private no-store response.
 * The handler never writes SUBS or D1 and never sends mail.
 */
export async function handleAdminDeliveryHolds(req, env, { now = new Date() } = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return privateJson({ error: "method not allowed" }, 405);
  const url = new URL(req.url);
  for (const name of url.searchParams.keys()) {
    if (!DESK_HOLD_QUERY.has(name)) return privateJson({ error: "unsupported-query" }, 400);
  }
  if (!env.SUBS?.list || !env.DB?.prepare) return privateJson({ error: "no-store" }, 503);

  const view = url.searchParams.get("view") || "roster";
  if (view !== "roster" && view !== "summary") return privateJson({ error: "invalid-view" }, 400);
  const day = url.searchParams.get("day");
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return privateJson({ error: "invalid-day" }, 400);
  const requested = Number(url.searchParams.get("limit") || "25");
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(100, Math.floor(requested))) : 25;
  const cursor = url.searchParams.get("cursor") || undefined;

  let page;
  try {
    page = await env.SUBS.list({ prefix: "sub:", cursor, limit });
  } catch {
    return privateJson({ error: "no-store" }, 503);
  }

  const freshness = await evaluateSuppressionFreshness(env.DB, { now });
  const byEmail = new Map();
  for (const key of page.keys || []) {
    let record = null;
    try { record = JSON.parse(await env.SUBS.get(key.name)); } catch { record = null; }
    if (!record) continue;
    const { record: resolved } = await ensureSubscriptionIdentity(record, key.name);
    const email = resolved.email || record.email || "";
    if (!email) continue;
    const groupKey = String(email).trim().toLowerCase();
    let lastSent = null;
    if (env.ALERT_STATE?.get) {
      try { lastSent = await env.ALERT_STATE.get(`lastsent:${key.name}`); } catch { lastSent = null; }
    }
    const lifecycle = signupLifecycleFromRecord(resolved, { lastSent }) || {
      signup_lifecycle: SIGNUP_LIFECYCLE.ENROLLED,
      status: SIGNUP_LIFECYCLE.ENROLLED,
    };
    const subscription = {
      key: key.name,
      lens: record.lens || null,
      paused: !!record.paused,
      last_sent: lastSent || null,
      signup_lifecycle: lifecycle.signup_lifecycle,
      status: lifecycle.status,
    };
    const group = byEmail.get(groupKey) || { email, subscriptions: [] };
    group.subscriptions.push(subscription);
    byEmail.set(groupKey, group);
  }

  const recipients = [];
  for (const group of byEmail.values()) {
    let hold = null;
    let lookupFailed = false;
    try {
      hold = await deliveryHoldForRecipient(env.DB, group.email, true);
    } catch {
      lookupFailed = true;
    }
    const fact = classifyDeskHoldFact({ hold, lookupFailed, freshness, now });
    recipients.push({
      ...(view === "roster" ? { email: group.email, subscriptions: group.subscriptions } : {
        subscription_count: group.subscriptions.length,
      }),
      ...fact,
    });
  }

  const counts = {};
  const lifecycle = {};
  for (const row of recipients) {
    counts[row.classification] = (counts[row.classification] || 0) + 1;
    if (view === "roster") {
      for (const sub of row.subscriptions) {
        lifecycle[sub.signup_lifecycle] = (lifecycle[sub.signup_lifecycle] || 0) + 1;
      }
    }
  }

  let correctness = null;
  let sendHistory = [];
  if (day && env.ALERT_STATE?.get) {
    let dayLog = null;
    try {
      const raw = await env.ALERT_STATE.get(digestDayLogKey(day));
      dayLog = raw ? JSON.parse(raw) : null;
    } catch {
      dayLog = null;
    }
    correctness = correctnessCheck({ day, dayLog, recounts: {} });
    const keys = new Set(recipients.flatMap((row) => (row.subscriptions || []).map((sub) => sub.key)));
    sendHistory = (Array.isArray(dayLog?.entries) ? dayLog.entries : [])
      .filter((entry) => entry && keys.has(entry.id))
      .map((entry) => ({
        id: entry.id,
        action: entry.action || null,
        sent: entry.sent === true,
        notice_count: entry.noticeCount ?? null,
        found: entry.found ?? null,
      }));
  }

  const nextCursor = page.list_complete ? null : (page.cursor || null);
  return privateJson({
    schema: DESK_HOLD_SCHEMA,
    generated_at: now.toISOString(),
    view,
    eligible_rule: "eligible only when both authorities were read, neither hold is active, and provider reconciliation is fresh",
    authority: {
      status: freshness.status,
      fresh: freshness.fresh === true,
      age_ms: Number.isFinite(freshness.age_ms) ? freshness.age_ms : null,
      applied_at: freshness.applied_at || null,
      last_reconciliation_id: freshness.last_reconciliation_id || null,
    },
    pagination: {
      limit,
      next_cursor: nextCursor,
      complete: !!page.list_complete,
    },
    counts,
    ...(view === "roster" ? { lifecycle, recipients, send_history: sendHistory } : {}),
    ...(correctness ? { correctness } : {}),
  }, 200);
}

/**
 * GET/POST /admin/watch-seen-membership?key=…
 *
 * Read-only membership probe: seen-set size plus which of the supplied ids are
 * members. Does not dump the stored set, subscriber addresses, or watch filters.
 * GET takes one watch_key and optional comma-separated ids; POST takes
 * `{ watches: [{ watch_key, ids }] }`. Never writes KV/D1.
 */
export async function handleAdminWatchSeenMembership(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET" && req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!env.ALERT_STATE) return json({ error: "no-store" }, 503);

  let body = null;
  if (req.method === "POST") {
    try { body = await req.json(); } catch { return json({ error: "invalid-json" }, 400); }
  }
  const url = new URL(req.url);
  const parsed = parseWatchQueries(body, {
    watchKeyParam: url.searchParams.get("watch_key"),
    idsParam: url.searchParams.get("ids"),
  });
  if (!parsed.ok) return json({ error: parsed.error }, 400);

  const watches = [];
  for (const query of parsed.watches) {
    if (env.SUBS) {
      let record = null;
      try { record = await env.SUBS.get(query.watch_key); } catch { /* treat as missing */ }
      if (!record) {
        watches.push({
          internal_reference: await internalWatchReference(query.watch_key),
          error: "watch-not-found",
        });
        continue;
      }
    }
    let seenRaw = null;
    let lastSent = null;
    try { seenRaw = await env.ALERT_STATE.get(`seen:${query.watch_key}`); } catch { /* unreadable */ }
    try { lastSent = await env.ALERT_STATE.get(`lastsent:${query.watch_key}`); } catch { /* ignore */ }
    const stored = parseSeenSet(seenRaw);
    const membership = stored.ok
      ? seenMembership(stored.ids, query.ids)
      : {
        seen_set_size: null,
        supplied_id_count: query.ids.length,
        seen_member_count: null,
        unseen_member_count: null,
        seen_member_ids: [],
        unseen_member_ids: [],
      };
    watches.push({
      internal_reference: await internalWatchReference(query.watch_key),
      last_sent_on: lastSent || null,
      ...(stored.ok ? {} : { error: stored.error }),
      ...membership,
    });
  }

  return json({
    schema: WATCH_SEEN_MEMBERSHIP_SCHEMA,
    taken_at: new Date().toISOString(),
    watches,
  }, 200);
}

function wantsHtml(req) {
  const url = new URL(req.url);
  return url.searchParams.get("view") === "html"
    || (req.headers.get("accept") || "").includes("text/html");
}

export function renderSignupLifecyclePage(body = {}) {
  const lifecycle = body.signup_lifecycle || {};
  const summary = lifecycle.summary || "No signups";
  const categories = [
    {
      id: "recovered_pending",
      label: "recovered / pending-enrollment",
      count: lifecycle.recovered_pending ?? body.recoveredPendingCount ?? 0,
      rows: body.recoveredPending || [],
    },
    {
      id: "enrolled",
      label: "enrolled",
      count: lifecycle.enrolled ?? body.enrolledCount ?? 0,
      rows: body.enrolled || [],
    },
    {
      id: "confirmed",
      label: "confirmed",
      count: lifecycle.confirmed ?? body.confirmedSubs ?? 0,
      rows: (body.subs || []).filter((row) => row.status === SIGNUP_LIFECYCLE.CONFIRMED),
    },
    {
      id: "test",
      label: "test",
      count: lifecycle.test ?? (body.developerTestAccounts || []).length,
      rows: body.developerTestAccounts || [],
    },
    {
      id: "self_origin",
      label: "machine / self-origin",
      count: lifecycle.self_origin ?? (body.machineAccounts || []).length,
      rows: body.machineAccounts || [],
    },
  ];
  const sections = categories.map((category) => {
    const rows = category.rows;
    const table = rows.length
      ? `<table><thead><tr><th>Address</th><th>Key</th><th>Watch</th><th>Lifecycle</th><th>Status</th><th>Source</th><th>Original signup</th></tr></thead><tbody>${
        rows.map((row) => `<tr><th scope="row">${escapeHtml(row.email || "—")}</th><td><code>${escapeHtml(row.key || "—")}</code></td><td><code>${escapeHtml(row.watch_id || "—")}</code></td><td>${escapeHtml(row.signup_lifecycle || category.id)}</td><td>${escapeHtml(row.status || "—")}</td><td>${escapeHtml(row.source || "—")}</td><td>${escapeHtml(row.original_signup_at || row.createdAt || "—")}</td></tr>`).join("")
      }</tbody></table>`
      : "";
    return `<article class="panel" data-signup-category="${escapeHtml(category.id)}"><h2>${escapeHtml(category.label)}</h2><p class="count">${deskNumber(category.count)}</p>${table}</article>`;
  }).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Signup lifecycle · CityScroll desk</title><style>
  :root{color-scheme:light;--ink:#172031;--muted:#5f6875;--paper:#f2f0e9;--card:#fffdf7;--rule:#cbc6b8;--green:#1f6b4f}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,sans-serif}.wrap{max-width:1080px;margin:auto;padding:28px 20px 64px}header{border-bottom:3px solid var(--ink);padding-bottom:18px}.eyebrow{margin:0 0 6px;color:var(--green);font-weight:800;letter-spacing:.13em;text-transform:uppercase;font-size:.75rem}h1{font:700 clamp(2rem,5vw,3.6rem)/1.02 ui-serif,Georgia,serif;margin:0}.lede,.count{color:var(--muted)}.count{font:750 2rem/1 ui-serif,Georgia,serif;margin:0 0 12px}.panels{display:grid;gap:14px;margin:24px 0}.panel{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:16px}h2{margin:0 0 8px;font:700 1.15rem ui-serif,Georgia,serif}table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{padding:8px;border-bottom:1px solid var(--rule);text-align:left}.stamp{color:var(--muted);font-size:.82rem}
  </style></head><body><main class="wrap"><header><p class="eyebrow">Authenticated desk · signup lifecycle</p><h1>Signup lifecycle</h1><p class="lede">${escapeHtml(summary)}</p></header><section class="panels">${sections}</section><p class="stamp">Private response: no-store. Recovered signups stay pending-enrollment until a digest day after the recovery watermark.</p></main></body></html>`;
}

// POST /admin/recover-deprecated-opt-in?key=… — bounded, idempotent recovery. Always applies
// the committed four-row vetted reconstruction manifest. Caller rows cannot shrink the set
// and the endpoint never sends email itself.
export async function handleAdminDeprecatedOptInRecovery(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  try {
    const result = await recoverDeprecatedDoubleOptIn(env);
    return json({ ...result, explanation: RECOVERY_EXPLANATION }, 200);
  } catch (error) {
    return json({ error: "invalid-recovery", detail: String(error?.message || error) }, 400);
  }
}

// GET /admin/watch-log?key=…&days=7 — operator read of watch lifecycle changes.
export async function handleAdminWatchLog(req, env, { now = new Date() } = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const days = new URL(req.url).searchParams.get("days") || "7";
  const events = await readWatchLog(env, days, now);
  return json({ days: Math.max(1, Math.min(31, Number(days) || 7)), events }, 200);
}

// POST /admin/watch-log/enrich?key=… — retrofit thin stored lifecycle events from live SUBS.
// JSON: { days?: 1..31, date?: "YYYY-MM-DD", overrides?: [{ at?, subKeyMasked?, action?, label, freq?, detail? }] }
// `date` selects the newest UTC day and is intended for bounded historical repairs.
export async function handleAdminWatchLogEnrich(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!env.ALERT_STATE || !env.SUBS) return json({ error: "no-store" }, 503);

  let body = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid-json" }, 400);
  }
  const days = Math.max(1, Math.min(31, Number(body.days) || 7));
  const hasDate = body.date != null;
  const endDate = hasDate && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
    ? new Date(`${body.date}T00:00:00.000Z`)
    : new Date();
  if (hasDate && (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)
      || Number.isNaN(endDate.valueOf()) || endDate.toISOString().slice(0, 10) !== body.date)) {
    return json({ error: "invalid-date" }, 400);
  }
  const overrides = Array.isArray(body.overrides) ? body.overrides : [];
  const liveSubsByMask = await liveWatchRecordsByMask(env.SUBS);
  const keys = [WATCHLOG_LATEST_KEY];
  const cursor = new Date(endDate);
  cursor.setUTCHours(0, 0, 0, 0);
  for (let i = 0; i < days; i++) {
    keys.push(`watchlog:${cursor.toISOString().slice(0, 10)}`);
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  let scanned = 0;
  let enriched = 0;
  let unchanged = 0;
  for (const key of keys) {
    let raw;
    try { raw = await env.ALERT_STATE.get(key); } catch { continue; }
    if (!raw) continue;
    let events;
    try { events = JSON.parse(raw); } catch { continue; }
    if (!Array.isArray(events)) continue;
    const result = enrichWatchLogEvents(events, liveSubsByMask, overrides);
    if (result.enriched) {
      try {
        await env.ALERT_STATE.put(key, JSON.stringify(result.events));
      } catch {
        return json({ error: "write-failed", scanned, enriched, unchanged }, 503);
      }
    }
    scanned += events.length;
    enriched += result.enriched;
    unchanged += result.unchanged;
  }
  return json({ scanned, enriched, unchanged }, 200);
}

async function liveWatchRecordsByMask(store) {
  const records = new Map();
  let cursor;
  try {
    do {
      const page = await store.list({ prefix: "sub:", cursor });
      for (const key of page.keys) {
        let record;
        try { record = JSON.parse(await store.get(key.name)); } catch { continue; }
        if (!record) continue;
        records.set(key.name, record);
        const masked = watchLogMaskKey(key.name);
        // Historical watchlog rows still carry the 2-hex mask. Join those when unique;
        // colliding masks stay null so we never guess across two live watches.
        if (masked && masked !== key.name) {
          if (records.has(masked)) records.set(masked, null);
          else records.set(masked, record);
        }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  } catch { /* return the records collected so far */ }
  return records;
}

// GET /admin/feedback?key=… — operator read of stored feedback rows, straight from the worker's
// OWN FEEDBACK binding. FAIL CLOSED: 404 until ADMIN_KEY is set. Read-only. Newest first. The
// desk projection round-trips stored report target/evidence/provenance and keeps missing
// context explicit. Reporter email, IP, and user-agent stay in the durable row and
// notification mail; they are not returned here. Only `fb:` rows are read, so rate-limit
// counters (rl:*) in the same namespace stay out of the listing.
export async function handleAdminFeedback(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (!env.FEEDBACK) return json({ error: "no-store" }, 503);

  const items = [];
  let cursor, totalKeys = 0;
  do {
    const res = await env.FEEDBACK.list({ prefix: "fb:", cursor });
    totalKeys += res.keys.length;
    for (const k of res.keys) {
      let v = null;
      try { v = JSON.parse(await env.FEEDBACK.get(k.name)); } catch { /* skip */ }
      if (v) items.push(projectFeedbackDeskItem(k.name, v));
    }
    cursor = res.list_complete ? null : res.cursor;
  } while (cursor);

  items.sort((a, b) => (String(a.at) < String(b.at) ? 1 : -1)); // newest first
  return json({ feedbackCount: items.length, totalFbKeys: totalKeys, items }, 200);
}

// GET/POST /admin/report-adjudication?key=… — private, evidence-bearing
// adjudication loop over stored contextual reports. GET is read-only. POST
// records a bounded verdict with actor, time, evidence, and scope; civic
// reprojection happens only when a named source change is explicitly requested.
export async function handleAdminReportAdjudication(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (!new Set(["GET", "POST"]).has(req.method)) return json({ error: "method not allowed" }, 405);
  if (!env.FEEDBACK) return json({ error: "no-store" }, 503);

  if (req.method === "GET") {
    const reportId = new URL(req.url).searchParams.get("report_id");
    if (reportId) {
      const state = await loadReportAdjudication(env.FEEDBACK, reportId);
      if (!state) return privateJson({ error: "not-found" }, 404);
      return privateJson({ item: state }, 200);
    }
    const items = await listReportAdjudications(env.FEEDBACK);
    return privateJson({ count: items.length, items }, 200);
  }

  let body;
  try {
    body = (req.headers.get("content-type") || "").includes("application/json")
      ? await req.json()
      : Object.fromEntries(await req.formData());
  } catch {
    return json({ error: "invalid-body" }, 400);
  }
  const reportId = String(body?.report_id || "").trim();
  if (!reportId) return json({ error: "report_id_required" }, 400);
  let stored = null;
  try { stored = JSON.parse(await env.FEEDBACK.get(reportId)); } catch { stored = null; }
  if (!stored) return json({ error: "report-not-found" }, 404);

  let result;
  try {
    result = await persistReportAdjudication(env.FEEDBACK, {
      ...body,
      report: { ...stored, id: reportId },
      report_id: reportId,
    });
  } catch {
    return json({ error: "adjudication-write-failed" }, 503);
  }
  if (!result.ok) {
    const status = result.error === "idempotency-key-conflict"
      ? 409
      : result.error === "no-store" || result.error === "write-failed"
        ? 503
        : 400;
    return json({ error: result.error }, status);
  }
  return privateJson({ ok: true, replayed: result.replayed, item: result.state }, result.replayed ? 200 : 201);
}

// GET/POST /admin/possibly-same?key=… — desk evidence for candidate vendor pairs.
// POST commits one idempotent disposition + verdict command; it never mutates
// source records or entity links.
export async function handleAdminPossiblySame(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (!new Set(["GET", "POST"]).has(req.method)) return json({ error: "method not allowed" }, 405);
  if (!env.DB) return json({ error: "no-store" }, 503);

  let pairs = [];
  try {
    pairs = await readPossiblySamePairs(env.DB);
  } catch {
    return json({ error: "review-data-unavailable" }, 503);
  }
  if (req.method === "POST") {
    const requestUrl = new URL(req.url);
    let body;
    try {
      body = (req.headers.get("content-type") || "").includes("application/json")
        ? await req.json()
        : Object.fromEntries(await req.formData());
    } catch {
      return json({ error: "invalid-body" }, 400);
    }
    body.review_session ||= requestUrl.searchParams.get("review_session")
      || req.headers.get("X-Review-Session") || "";
    body.command_id ||= req.headers.get("Idempotency-Key") || "";
    const pair = pairs.find((candidate) => candidate.id === String(body?.pair_id || ""));
    let result;
    try {
      result = await commitCurationReviewCommand(env.DB, pair, body);
    } catch {
      return json({ error: "curation-command-write-failed" }, 503);
    }
    if (result.error) {
      const status = result.error === "pair-not-found"
        ? 404
        : result.error === "idempotency-key-conflict"
          ? 409
          : result.error === "atomic-batch-required"
            ? 503
            : 400;
      return json({ error: result.error }, status);
    }
    // The privacy-safe log is a fail-soft projection of the committed command,
    // never a peer authority whose failure can split the curation result.
    const reviewAction = reviewActionFromDisposition(result.event);
    if (reviewAction) await appendActionLog(env, reviewAction, { id: result.event.id });
    if ((req.headers.get("accept") || "").includes("application/json")) {
      return json(result, result.command.replayed ? 200 : 201);
    }
    const target = new URL(req.url);
    target.searchParams.set("saved", result.event.id);
    return new Response(null, { status: 303, headers: { Location: target.toString(), "Cache-Control": "no-store" } });
  }

  const items = activeReviewItems(toReviewItems(pairs));
  let events;
  try {
    events = await readFalseSplitDispositions(env.DB, items.map((item) => item.id));
  } catch {
    return json({ error: "review-data-unavailable" }, 503);
  }
  const eventsByPair = Object.groupBy(events, (event) => event.pair_id);
  const selectedPairId = new URL(req.url).searchParams.get("pair") || "";
  if (selectedPairId) {
    const workspace = buildInvestigationWorkspace(selectedPairId, items);
    if (!workspace) return json({ error: "pair-not-found" }, 404);
    const workspaceEvents = Object.fromEntries(workspace.comparisons.map((comparison) => [
      comparison.id,
      eventsByPair[comparison.id] || [],
    ]));
    if ((req.headers.get("accept") || "").includes("application/json")) {
      return json({ workspace, dispositions: workspaceEvents }, 200);
    }
    return new Response(renderInvestigationWorkspacePage(workspace, workspaceEvents, req.url), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  if ((req.headers.get("accept") || "").includes("application/json")) {
    const labelsPerSession = {};
    const labelsPerHour = {};
    for (const event of events) {
      const hour = String(event.created_at || "").slice(0, 13);
      if (hour) labelsPerHour[hour] = (labelsPerHour[hour] || 0) + 1;
      let snapshot = {};
      try { snapshot = JSON.parse(event.evidence_json || "{}"); } catch { /* old event */ }
      const session = String(snapshot.review_session || "").trim();
      if (session) labelsPerSession[session] = (labelsPerSession[session] || 0) + 1;
    }
    return json({
      reviewVersion: FALSE_SPLIT_EVIDENCE_VERSION,
      source: "live_dual_write",
      count: items.length,
      measured: {
        candidates: items.length,
        disposition_events: events.length,
        ordering: {
          strategy: "active_information_gain_v1",
          baseline: "existing_shared_keys_then_observed_at_order",
          labels_per_hour: labelsPerHour,
          labels_per_session: labelsPerSession,
        },
      },
      items: items.map((item) => ({ ...item, dispositions: eventsByPair[item.id] || [] })),
    }, 200);
  }
  return new Response(renderPossiblySamePage(items, eventsByPair, req.url), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// GET/POST /admin/pin-family-verify?key=… — desk evidence for PIN-family
// Checkbook ↔ PASSPort contract-id mismatches. POST writes an append-only
// same-contract / related-instrument verdict; it never rewrites the crosswalk.
export async function handleAdminPinFamilyVerify(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (!new Set(["GET", "POST"]).has(req.method)) return json({ error: "method not allowed" }, 405);
  const review = loadPinFamilyReview();
  const includeAuto = new URL(req.url).searchParams.get("view") === "auto";
  if (req.method === "POST") {
    if (!env.DB) return json({ error: "no-store" }, 503);
    let body;
    try {
      body = (req.headers.get("content-type") || "").includes("application/json")
        ? await req.json()
        : Object.fromEntries(await req.formData());
    } catch {
      return json({ error: "invalid-body" }, 400);
    }
    const pair = findReviewPair(review, body?.pair_id);
    if (!pair) return json({ error: "pair-not-found" }, 404);
    let result;
    try {
      result = await appendPinFamilyVerdict(env.DB, pair, body);
    } catch {
      return json({ error: "pin-family-verdict-write-failed" }, 503);
    }
    if (result.error) {
      const status = result.error === "pair-not-found" ? 404 : 400;
      return json({ error: result.error }, status);
    }
    if ((req.headers.get("accept") || "").includes("application/json")) {
      return json(result, 201);
    }
    const target = new URL(req.url);
    target.searchParams.set("saved", result.id);
    return new Response(null, { status: 303, headers: { Location: target.toString(), "Cache-Control": "no-store" } });
  }

  let events = [];
  if (env.DB) {
    try {
      const ids = reviewQueuePairsForRead(review, includeAuto).map((pair) => pair.pair_id);
      events = await readPinFamilyVerdicts(env.DB, ids);
    } catch {
      return json({ error: "review-data-unavailable" }, 503);
    }
  }
  if ((req.headers.get("accept") || "").includes("application/json")) {
    return json(pinFamilyReviewPayload(review, events, { includeAuto }), 200);
  }
  const eventsByPair = Object.groupBy(events, (event) => event.pair_id);
  return new Response(renderPinFamilyVerifyPage(review, eventsByPair, req.url), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function reviewQueuePairsForRead(review, includeAuto) {
  return (review?.pairs || []).filter((pair) => includeAuto || pair.identity_class === "needs_review");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>\"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  }[char]));
}

function confidenceLabel(value) {
  return value == null ? "Score unavailable" : `${Math.round(value * 100)}% candidate score`;
}

function candidateBasis(evidence = {}) {
  const keys = Array.isArray(evidence.shared_keys) ? evidence.shared_keys : [];
  if (!keys.length) return "Blocking overlap";
  return keys.map((key) => {
    if (key.startsWith("stem:")) return `same normalized stem: ${key.slice(5)}`;
    if (key.startsWith("tok:")) return `shared token: ${key.slice(4)}`;
    return `shared key: ${key}`;
  }).join(" · ");
}

function observedFieldsHtml(side) {
  const rows = Object.entries(side.observed_fields || {}).map(([field, value]) =>
    `<tr><th scope="row">${escapeHtml(field)}</th><td>${escapeHtml(value)}</td></tr>`).join("");
  return rows || '<tr><td colspan="2">No normalized fields recorded.</td></tr>';
}

function sourceRecordHtml(side, label) {
  const source = side.source_url
    ? `<a href="${escapeHtml(side.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(side.source || "Open source")}</a>`
    : escapeHtml(side.source || "Source unavailable");
  return `<section class="record"><h3>${escapeHtml(label)} · ${escapeHtml(side.name)}</h3>
    <dl><div><dt>Source</dt><dd>${source}</dd></div>
      <div><dt>Source-record key</dt><dd>${escapeHtml(side.source_record_key || "Not supplied")}</dd></div>
      <div><dt>Snapshot ID</dt><dd>${escapeHtml(side.id || "Not supplied")}</dd></div>
      <div><dt>Observed</dt><dd>${escapeHtml(side.observed_at || "Not supplied")}</dd></div></dl>
    <table><caption>Observed fields</caption><tbody>${observedFieldsHtml(side)}</tbody></table></section>`;
}

function comparisonFeaturesHtml(evidence = {}) {
  const features = evidence.comparison_features || {};
  const rows = Object.entries(features).map(([field, value]) =>
    `<tr><th scope="row">${escapeHtml(field)}</th><td>${escapeHtml(Array.isArray(value) ? value.join(", ") || "—" : value)}</td></tr>`).join("");
  return `<details><summary>Comparison features</summary><table><tbody>${rows || '<tr><td>No comparison features recorded.</td></tr>'}</tbody></table></details>`;
}

function assertionSourceHtml(assertion = {}) {
  const sourceLabel = assertion.source_system || "Source";
  const source = assertion.source_url
    ? `<a href="${escapeHtml(assertion.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(sourceLabel)}</a>`
    : escapeHtml(sourceLabel);
  return `<li class="assertion"><span class="evidence-label assertion-label">Source assertion</span>
    <strong>${source}</strong>
    <span class="assertion-value">${escapeHtml(assertion.value)}</span>
    <small>${escapeHtml(assertion.source_field)} · record ${escapeHtml(assertion.source_system_id || assertion.source_record_id || "not supplied")}</small></li>`;
}

function assertionInterpretationHtml(evidence = {}) {
  const rail = evidence.assertion_interpretation;
  if (!rail?.conflicts?.length) return "";
  return `<section class="evidence-rail"><h3>Assertion vs interpretation</h3>
    <p>Publisher values are shown as assertions. CityScroll's comparison is labeled separately and does not replace either source.</p>
    ${rail.conflicts.map((conflict) => `<article class="field-conflict">
      <h4>${escapeHtml(conflict.label)}</h4>
      <ul class="assertions">${conflict.assertions.map(assertionSourceHtml).join("")}</ul>
      <div class="interpretation"><span class="evidence-label interpretation-label">CityScroll interpretation</span>
        <strong>Conflict · unresolved</strong><p>${escapeHtml(conflict.interpretation?.summary)}</p></div>
    </article>`).join("")}
  </section>`;
}

function dispositionHistoryHtml(events = []) {
  if (!events.length) return '<p class="empty-history">No dispositions recorded.</p>';
  return `<ol class="history">${events.map((event) => `<li><strong>${escapeHtml(event.decision)}</strong> by ${escapeHtml(event.actor)}
    <time datetime="${escapeHtml(event.created_at)}">${escapeHtml(event.created_at)}</time>
    ${event.note ? `<p>${escapeHtml(event.note)}</p>` : ""}
    <small>${escapeHtml(event.evidence_version)} · event ${escapeHtml(event.id)}</small></li>`).join("")}</ol>`;
}

export function renderPossiblySamePage(items = [], eventsByPair = {}, currentUrl = "https://desk.invalid/admin/possibly-same") {
  const workspaceHref = (pairId) => {
    const url = new URL(currentUrl);
    url.searchParams.delete("saved");
    url.searchParams.set("pair", pairId);
    return `${url.pathname}${url.search}`;
  };
  const session = new URL(currentUrl).searchParams.get("review_session") || "";
  const cards = items.map((item) => {
    const commandId = crypto.randomUUID();
    return `<article class="pair" data-pair-id="${escapeHtml(item.id)}">
    <p class="eyebrow">${escapeHtml(item.label)}</p>
    <h2>${escapeHtml(item.left.name)} <span aria-hidden="true">↔</span> ${escapeHtml(item.right.name)}</h2>
    <p class="score">${escapeHtml(confidenceLabel(item.confidence))} · ${escapeHtml(item.method)} · information gain ${escapeHtml(item.review_priority?.information_gain ?? "—")}</p>
    <p><strong>Candidate basis:</strong> ${escapeHtml(candidateBasis(item.evidence))}</p>
    <p><a class="workspace-link" href="${escapeHtml(workspaceHref(item.id))}">Open private evidence workspace</a></p>
    <div class="records">${sourceRecordHtml(item.left, "Record A")}${sourceRecordHtml(item.right, "Record B")}</div>
    ${assertionInterpretationHtml(item.evidence)}
    ${comparisonFeaturesHtml(item.evidence)}
    <p class="note">This is a review lead, not a finding. Confirm identity from the underlying records before taking action.</p>
    <section><h3>Disposition history</h3>${dispositionHistoryHtml(eventsByPair[item.id] || [])}</section>
    <form method="post"><input type="hidden" name="command_id" value="${escapeHtml(commandId)}"><input type="hidden" name="pair_id" value="${escapeHtml(item.id)}"><input type="hidden" name="review_session" value="${escapeHtml(session)}">
      <label>Operator <input name="actor" required maxlength="120" autocomplete="username"></label>
      <label>Evidence note <textarea name="note" maxlength="2000" aria-label="Evidence note for ${escapeHtml(item.id)}"></textarea></label>
      <fieldset><legend>Append disposition</legend>
        <button name="decision" value="same">Same</button>
        <button name="decision" value="different">Different</button>
        <button name="decision" value="defer">Defer</button></fieldset>
      <small>Saving atomically appends immutable disposition and verdict receipts. It does not change entity links.</small>
    </form>
  </article>`;
  }).join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Possibly same vendors</title>
    <style>body{font:16px system-ui,sans-serif;max-width:1120px;margin:40px auto;padding:0 20px;color:#17202a;background:#f6f3ed}.pair{background:white;border:1px solid #d8d2c8;border-radius:12px;padding:22px;margin:18px 0;box-shadow:0 2px 8px #0000000d}.eyebrow{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#795548;font-weight:700}.pair h2{font-size:22px;margin:8px 0}.score{color:#40566a;font-family:ui-monospace,monospace}.records{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px}.record{min-width:0;background:#f5f7f8;padding:14px;border-radius:8px}.pair dl{display:grid;grid-template-columns:1fr 1fr;gap:8px}.pair dl div{min-width:0}.pair dt{font-size:12px;color:#687783}.pair dd{margin:4px 0 0;overflow-wrap:anywhere}.pair table{width:100%;border-collapse:collapse;font-size:13px}.pair th,.pair td{text-align:left;vertical-align:top;border-top:1px solid #d8dfe3;padding:6px;overflow-wrap:anywhere}.pair th{width:35%}.evidence-rail{margin:18px 0;padding:16px;border:1px solid #d8b36a;border-radius:10px;background:#fffaf0}.field-conflict{padding:12px 0;border-top:1px solid #ead8b6}.field-conflict h4{margin:0 0 8px}.assertions{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;list-style:none;padding:0}.assertion,.interpretation{min-width:0;padding:12px;border-radius:7px}.assertion{background:#fff;border:1px solid #ded7ca}.assertion strong,.assertion-value,.assertion small,.interpretation strong{display:block;overflow-wrap:anywhere}.assertion-value{margin:6px 0;font:600 15px ui-monospace,monospace}.assertion small{color:#687783}.interpretation{margin-top:10px;background:#eaf3f7;border-left:4px solid #39788f}.evidence-label{display:inline-block;margin-bottom:6px;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:800;letter-spacing:.05em;text-transform:uppercase}.assertion-label{background:#f1e9d9;color:#604a25}.interpretation-label{background:#cfe5ee;color:#194f64}.interpretation p{margin-bottom:0}.note{border-left:3px solid #d39b36;padding-left:10px}.pair input,.pair textarea{display:block;width:100%;padding:8px;margin:6px 0 12px;box-sizing:border-box}.pair textarea{min-height:70px}.pair fieldset{border:0;padding:0;margin:8px 0}.pair button{padding:8px 14px;margin:4px 6px 4px 0}.history time,.history small{display:block;color:#687783}.empty,.empty-history{padding:18px;background:#fff;border-radius:12px}@media(max-width:720px){.records,.pair dl,.assertions{grid-template-columns:1fr}}</style></head><body>
    <header><p class="eyebrow">Authenticated desk review</p><h1>Possibly same vendors</h1><p>These candidate pairs are surfaced for human review. Dispositions are an append-only evidence trail; records are not combined or exposed in the public site.</p></header>
    ${cards || '<p class="empty">No candidate pairs are currently surfaced from recent dual-write observations.</p>'}
  </body></html>`;
}

function workspaceAssertionRailHtml(rail = {}) {
  const assertions = (rail.assertions || []).map(assertionSourceHtml).join("");
  const interpretations = (rail.interpretations || []).map((interpretation) =>
    `<li><span class="evidence-label interpretation-label">CityScroll interpretation</span>
      <strong>${escapeHtml(interpretedStatus(interpretedStatusValue(interpretation)))}</strong>
      <p>${escapeHtml(interpretation.summary || "No comparison summary recorded.")}</p>
      <small>Comparison ${escapeHtml(interpretation.pair_id)}</small></li>`).join("");
  return `<article class="workspace-assertion"><h3>${escapeHtml(rail.label)}</h3>
    <ul class="assertions">${assertions || '<li>No publisher assertions recorded.</li>'}</ul>
    <ol class="interpretations">${interpretations || '<li>No interpretation recorded.</li>'}</ol></article>`;
}

function interpretedStatusValue(interpretation = {}) {
  return [interpretation.status, interpretation.resolution].filter(Boolean).join(" · ") || "unresolved";
}

function interpretedStatus(value) {
  const text = String(value || "unresolved");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sourceDisplayName(value) {
  return String(value || "Source")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function workspaceSourceRailHtml(rail = {}) {
  return `<section class="source-rail"><h2>${escapeHtml(sourceDisplayName(rail.source))}</h2>
    <p>${rail.records.length} immutable source snapshot${rail.records.length === 1 ? "" : "s"}</p>
    ${rail.records.map((record) => sourceRecordHtml(record, "Source record")).join("")}</section>`;
}

function workspaceDispositionHtml(comparison, events = []) {
  return `<article class="comparison"><h3>Candidate comparison</h3>
    <dl><div><dt>Pair ID</dt><dd>${escapeHtml(comparison.id)}</dd></div>
      <div><dt>Method</dt><dd>${escapeHtml(comparison.method)}</dd></div>
      <div><dt>Shared keys</dt><dd>${escapeHtml((comparison.shared_keys || []).join(", ") || "None recorded")}</dd></div></dl>
    <h4>Disposition history</h4>${dispositionHistoryHtml(events)}</article>`;
}

export function renderInvestigationWorkspacePage(workspace, eventsByPair = {}, currentUrl = "https://desk.invalid/admin/possibly-same") {
  const backUrl = new URL(currentUrl);
  backUrl.searchParams.delete("pair");
  backUrl.searchParams.delete("saved");
  const selectedEvents = eventsByPair[workspace.id] || [];
  const commandId = crypto.randomUUID();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private evidence workspace</title>
    <style>body{font:16px system-ui,sans-serif;max-width:1220px;margin:36px auto;padding:0 20px;color:#17202a;background:#f2eee6}a{color:#175f78}.eyebrow{font-size:12px;text-transform:uppercase;letter-spacing:.09em;color:#795548;font-weight:750}.scope{max-width:760px}.summary{display:flex;gap:10px;flex-wrap:wrap;margin:18px 0}.summary span{background:#e3ddd1;border-radius:999px;padding:7px 11px;font:600 13px ui-monospace,monospace}.source-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:16px;align-items:start}.source-rail{min-width:0;background:#fff;border-top:5px solid #8c6a3e;border-radius:10px;padding:18px;box-shadow:0 2px 8px #0000000d}.source-rail>h2{text-transform:capitalize;margin-top:0}.record{min-width:0;background:#f6f7f7;padding:14px;border-radius:8px;margin-top:12px}.record h3{font-size:16px}.record dl,.comparison dl{display:grid;grid-template-columns:1fr 1fr;gap:8px}.record dl div,.comparison dl div{min-width:0}.record dt,.comparison dt{font-size:12px;color:#687783}.record dd,.comparison dd{margin:4px 0 0;overflow-wrap:anywhere}.record table{width:100%;border-collapse:collapse;font-size:13px}.record th,.record td{text-align:left;vertical-align:top;border-top:1px solid #d8dfe3;padding:6px;overflow-wrap:anywhere}.record th{width:35%}.assertion-section,.comparison-section,.decision{margin-top:24px}.workspace-assertion,.comparison,.decision{background:#fff;border:1px solid #d8d2c8;border-radius:10px;padding:18px;margin:12px 0}.assertions{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:10px;list-style:none;padding:0}.assertion{min-width:0;padding:12px;border:1px solid #ded7ca;border-radius:7px}.assertion strong,.assertion-value,.assertion small{display:block;overflow-wrap:anywhere}.assertion-value{margin:6px 0;font:600 15px ui-monospace,monospace}.assertion small{color:#687783}.interpretations{background:#eaf3f7;border-left:4px solid #39788f;padding:12px 12px 12px 34px}.evidence-label{display:inline-block;margin-bottom:6px;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:800;letter-spacing:.05em;text-transform:uppercase}.assertion-label{background:#f1e9d9;color:#604a25}.interpretation-label{background:#cfe5ee;color:#194f64}.history time,.history small{display:block;color:#687783}.decision input,.decision textarea{display:block;width:100%;padding:8px;margin:6px 0 12px;box-sizing:border-box}.decision textarea{min-height:80px}.decision fieldset{border:0;padding:0}.decision button{padding:8px 14px;margin-right:6px}@media(max-width:620px){.record dl,.comparison dl{grid-template-columns:1fr}}</style></head><body>
    <nav><a href="${escapeHtml(`${backUrl.pathname}${backUrl.search}`)}">← Candidate tray</a></nav>
    <header><p class="eyebrow">Authenticated desk · ${escapeHtml(INVESTIGATION_WORKSPACE_VERSION)}</p><h1>Private evidence workspace</h1>
      <p class="scope">${escapeHtml(workspace.scope.note)}</p>
      <div class="summary"><span>${workspace.scope.source_rails} source rails</span><span>${workspace.scope.source_records} source records</span><span>${workspace.scope.candidate_pairs} candidate comparisons</span></div></header>
    <main><section aria-labelledby="source-rails"><h2 id="source-rails">Publisher evidence rails</h2><div class="source-grid">${workspace.sources.map(workspaceSourceRailHtml).join("")}</div></section>
      <section class="assertion-section" aria-labelledby="assertion-rails"><h2 id="assertion-rails">Assertion and interpretation rails</h2>
        <p>Publisher assertions remain separate from CityScroll interpretations. Conflicts are left unresolved.</p>
        ${workspace.assertions.map(workspaceAssertionRailHtml).join("") || '<p>No cross-source assertion conflicts are recorded for this case.</p>'}</section>
      <section class="comparison-section" aria-labelledby="comparisons"><h2 id="comparisons">Candidate comparisons</h2>
        ${workspace.comparisons.map((comparison) => workspaceDispositionHtml(comparison, eventsByPair[comparison.id] || [])).join("")}</section>
      <form class="decision" method="post"><h2>Append a disposition for the selected pair</h2><input type="hidden" name="command_id" value="${escapeHtml(commandId)}"><input type="hidden" name="pair_id" value="${escapeHtml(workspace.id)}">
        <label>Operator <input name="actor" required maxlength="120" autocomplete="username"></label>
        <label>Evidence note <textarea name="note" maxlength="2000"></textarea></label>
        <fieldset><legend>Disposition</legend><button name="decision" value="same">Same</button><button name="decision" value="different">Different</button><button name="decision" value="defer">Defer</button></fieldset>
        <small>Saving atomically appends immutable disposition and verdict receipts. It does not change entity links or source assertions.</small>
        ${selectedEvents.length ? `<p>${selectedEvents.length} prior event${selectedEvents.length === 1 ? "" : "s"} for this pair.</p>` : ""}</form>
    </main></body></html>`;
}

/**
 * GET /admin/ops-contract?key=…
 * Versioned machine-readable ops contract for desk panels (no secrets).
 * FAIL CLOSED: same ADMIN_KEY gate as other /admin/* routes. Never on public /stats.
 */
export async function handleAdminOpsContract(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  return json(buildOpsContract(), 200);
}

/**
 * GET /admin/performance?key=…
 * Dedicated private field-performance read model. Query grammar is bounded in
 * admin_performance.mjs; Analytics Engine credentials and SQL never enter the response.
 */
export async function handleAdminPerformance(req, env, options = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return privateJson({ error: "method not allowed" }, 405);
  try {
    return privateJson(await readAdminPerformance(env, req, options), 200);
  } catch (error) {
    if (error instanceof PerformanceQueryError) {
      return privateJson({
        schema: ADMIN_PERFORMANCE_SCHEMA,
        status: "invalid_request",
        error: error.message,
      }, 400);
    }
    throw error;
  }
}

/** GET /admin/owed-backlog?key=… — read-only D1 delivery obligations for the desk. */
export async function handleAdminOwedBacklog(req, env, options = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const backlog = await readOwedBacklog(env, options);
  if (!backlog.available) return json({ error: backlog.error || "no-store" }, 503);
  return json(backlog, 200);
}

/**
 * POST /admin/owed-cancel?key=… — reverse an over-scoped owed set before it sends.
 *
 * The route is a bounded writer, not a queue drain: it refuses a request that
 * does not name the subscribers and the first_owed_at floor to act on, so it can
 * never cancel the whole backlog, and it defaults to a dry run so the count is
 * read before anything moves. Delivered rows are never touched.
 */
export async function handleAdminOwedCancel(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!env.DB) return json({ error: "no-store" }, 503);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid-json" }, 400);
  }
  const requestedDryRun = body?.dryRun;
  // Absent means dry run. A non-boolean is refused rather than coerced: a string
  // "false" that silently read as a dry run would look like a completed reversal.
  if (requestedDryRun != null && typeof requestedDryRun !== "boolean") {
    return json({ error: "invalid-dry-run" }, 400);
  }
  const dryRun = requestedDryRun == null ? true : requestedDryRun;

  let scope;
  try {
    scope = normalizeOwedCancelScope(body || {});
  } catch (error) {
    return json({ error: error?.code || "invalid-request", detail: String(error?.message || error) }, 400);
  }

  const result = dryRun
    ? await countOwedCancelCandidates(env.DB, scope)
    : await cancelOwedItems(env.DB, scope);
  return json({
    mode: "owed_cancel",
    dryRun,
    matched: result.matched,
    cancelled: result.cancelled,
    perSubscriber: result.perSubscriber,
  }, 200);
}

function digestHtmlToText(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|li|h[1-6]|section|div|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function previewSubscribers(backlog, metadata, holdMaps) {
  const byId = new Map((backlog.subscribers || []).map((row) => [row.subscriber_id, { ...row }]));
  for (const [subscriberId, details] of metadata.bySubscriber) {
    const current = byId.get(subscriberId) || {
      subscriber_id: subscriberId,
      owed_count: 0,
      next_scheduled_at: backlog.next_scheduled_at,
    };
    const label = details.subscriber_label || current.subscriber_label || subscriberId;
    const hold = current.hold_classification
      ? {
        quarantined: Boolean(current.quarantined),
        hold_classification: current.hold_classification,
        hold_reason: current.hold_reason || null,
      }
      : await classifyBacklogHold(label, holdMaps);
    byId.set(subscriberId, {
      ...current,
      subscriber_label: label,
      active_watch_count: details.active_watch_count ?? current.active_watch_count ?? 0,
      ...hold,
    });
  }
  return [...byId.values()].sort((a, b) => String(a.subscriber_id).localeCompare(String(b.subscriber_id)));
}

function previewLink(req, subscriberId = null) {
  const url = new URL(req.url);
  url.pathname = "/admin/next-digest-preview";
  url.searchParams.delete("view");
  if (subscriberId) url.searchParams.set("subscriber", subscriberId);
  else url.searchParams.delete("subscriber");
  return `${url.pathname}${url.search}`;
}

function renderNextDigestPreviewPage(body) {
  const heading = body.index ? "Next scheduled digest previews" : "Next scheduled digest preview";
  const summaryNote = body.index && body.summary
    ? `<p class="lede">${deskNumber(body.summary.eligible_subscriber_count)} eligible · ${deskNumber(body.summary.quarantined_subscriber_count)} quarantined</p>`
    : "";
  const content = body.index
    ? (body.subscribers.length
      ? `${summaryNote}<table><thead><tr><th>Subscriber</th><th>Status</th><th>Owed</th><th>Preview</th></tr></thead><tbody>${body.subscribers.map((row) => `<tr${row.quarantined ? ' class="quarantined-row"' : ""}><th scope="row">${escapeHtml(row.subscriber_label)}<br><small>${escapeHtml(row.subscriber_id)}</small></th><td>${row.quarantined ? `<strong class="quarantined-badge">QUARANTINED</strong>${row.hold_reason ? `<br><small>${escapeHtml(row.hold_reason)}</small>` : ""}` : "Eligible"}</td><td>${deskNumber(row.owed_count)}</td><td><a href="${escapeHtml(row.preview_url)}">Open preview</a></td></tr>`).join("")}</tbody></table>`
      : "<p>No subscribers are configured.</p>")
    : `<dl class="ops"><dt>Subscriber</dt><dd>${escapeHtml(body.subscriber_label)}<br><small>${escapeHtml(body.subscriber_id)}</small></dd><dt>Next scheduled at</dt><dd>${escapeHtml(deskDate(body.next_scheduled_at))}</dd><dt>Owed items</dt><dd>${deskNumber(body.owed_item_count)}</dd></dl>${body.empty ? "<p class=\"empty\">No owed delivery items. The next scheduled digest has nothing to preview.</p>" : `<h2>Digest body</h2><p><strong>${escapeHtml(body.subject)}</strong></p><div class="digest-body">${body.digest_html}</div>`}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading} · CityScroll desk</title><style>:root{color-scheme:light;--ink:#172031;--muted:#5f6875;--paper:#f2f0e9;--card:#fffdf7;--rule:#cbc6b8}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,sans-serif}.wrap{max-width:900px;margin:auto;padding:28px 20px 64px}.card{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:20px}header{border-bottom:3px solid var(--ink);padding-bottom:18px;margin-bottom:20px}.eyebrow{margin:0 0 6px;color:#1f6b4f;font-weight:800;letter-spacing:.13em;text-transform:uppercase;font-size:.75rem}h1,h2{font-family:ui-serif,Georgia,serif}h1{margin:0;font-size:clamp(2rem,5vw,3.4rem);line-height:1.05}.lede,.empty{color:var(--muted)}.ops{display:grid;grid-template-columns:1fr auto;gap:8px 14px;margin:0 0 20px}.ops dt{color:var(--muted)}.ops dd{margin:0;text-align:right;overflow-wrap:anywhere}table{width:100%;border-collapse:collapse}th,td{padding:9px 6px;border-bottom:1px solid var(--rule);text-align:right}th:first-child{text-align:left}small{color:var(--muted);font-weight:400}.quarantined-row{background:#f7f4ec;color:var(--muted)}.quarantined-badge{display:inline-block;color:#fff;background:#6d5a3b;border-radius:4px;padding:1px 5px;font-size:.68rem;letter-spacing:.04em}.digest-body{border-top:1px solid var(--rule);padding-top:18px;overflow-wrap:anywhere}@media(max-width:600px){.wrap{padding-inline:14px}.ops{grid-template-columns:1fr}.ops dd{text-align:left}}</style></head><body><main class="wrap"><header><p class="eyebrow">Authenticated desk · read-only preview</p><h1>${heading}</h1><p class="lede">A dry-run of the body the next scheduled drain would send. This surface sends nothing and advances no delivery state.</p></header><section class="card">${content}</section></main></body></html>`;
}

/** GET /admin/next-digest-preview?key=…[&subscriber=<opaque id|address>] — read-only. */
export async function handleAdminNextDigestPreview(req, env, options = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (!env.DB) return json({ error: "no-store" }, 503);

  const url = new URL(req.url);
  const metadata = await scanSubscriberMetadata(env.SUBS);
  const holdMaps = await readDeliveryHoldMaps(env.DB);
  const backlog = await readOwedBacklog(env, { ...options, subscriberMetadata: metadata, holdMaps });
  if (!backlog.available) return json({ error: backlog.error || "no-store" }, 503);
  const subscribers = await previewSubscribers(backlog, metadata, holdMaps);
  const requested = url.searchParams.get("subscriber");
  if (!requested) {
    const quarantinedCount = subscribers.filter((row) => row.quarantined).length;
    const body = {
      schema: "next-digest-preview.v1",
      index: true,
      generated_at: backlog.generated_at,
      next_scheduled_at: backlog.next_scheduled_at,
      summary: {
        subscriber_count: subscribers.length,
        eligible_subscriber_count: subscribers.length - quarantinedCount,
        quarantined_subscriber_count: quarantinedCount,
      },
      subscribers: subscribers.map((row) => ({
        subscriber_id: row.subscriber_id,
        subscriber_label: row.subscriber_label || row.subscriber_id,
        owed_count: Number(row.owed_count) || 0,
        quarantined: Boolean(row.quarantined),
        hold_classification: row.hold_classification || "eligible",
        hold_reason: row.hold_reason || null,
        preview_url: previewLink(req, row.subscriber_id),
      })),
    };
    if (url.searchParams.get("view") === "html" || (req.headers.get("accept") || "").includes("text/html")) {
      return new Response(renderNextDigestPreviewPage(body), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
    }
    return json(body, 200);
  }

  const matches = subscribers.filter((row) => row.subscriber_id === requested || row.subscriber_label === requested);
  if (matches.length > 1) return json({ error: "subscriber-ambiguous" }, 409);
  if (!matches.length) return json({ error: "subscriber-not-found" }, 404);
  const row = matches[0];
  const timing = scheduledTimes(options.now || new Date());
  const result = await previewNextDigestForSubscriber(env, row.subscriber_id, { day: timing.nextScheduledAt.slice(0, 10), now: timing.now });
  if (!result.ok) return json({ error: result.reason || "subscriber-not-found" }, 404);
  if (result.result?.error) return json({ error: "preview-unavailable" }, 503);
  const digest = result.result?.preview || null;
  const body = {
    schema: "next-digest-preview.v1",
    index: false,
    generated_at: timing.now.toISOString(),
    next_scheduled_at: timing.nextScheduledAt,
    subscriber_id: row.subscriber_id,
    subscriber_label: row.subscriber_label || row.subscriber_id,
    owed_item_count: Number(row.owed_count) || 0,
    mode: result.mode,
    owed_attach: result.result?.owed_attach || null,
    owed_drain_check: result.result?.owed_drain_check || null,
    empty: !digest?.html,
    subject: digest?.subject || null,
    digest_html: digest?.html || null,
    digest_text: digest?.html ? digestHtmlToText(digest.html) : null,
  };
  if (url.searchParams.get("view") === "html" || (req.headers.get("accept") || "").includes("text/html")) {
    return new Response(renderNextDigestPreviewPage(body), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
  }
  return json(body, 200);
}

/**
 * POST /admin/digest-backfill?key=… — enqueue the exact first carry-forward
 * payload. This is a no-send path: it reads SUBS, writes D1 outbox rows, and
 * never evaluates a watch or invokes a provider.
 */
export async function handleAdminDigestBackfill(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!env.DB || !env.SUBS) return json({ error: "no-store" }, 503);
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid-json" }, 400);
  }
  if (body?.payload_id !== FIRST_PAYLOAD_ID) return json({ error: "unsupported-backfill-payload" }, 400);
  try {
    const subscriptions = await readBackfillSubscriptions(env.SUBS);
    const result = await runFirstPayloadBackfill({
      db: env.DB,
      subscriptions,
      ownerEmail: body?.owner_email,
      sourceSnapshots: body?.source_snapshots,
      deliveryEvidence: body?.delivery_evidence,
      firstOwedAt: body?.first_owed_at,
      payloadId: body?.payload_id,
    });
    return json(result, 200);
  } catch (error) {
    const status = error instanceof BackfillCoverageError || error instanceof BackfillInputError
      ? error.status
      : 503;
    return json({ error: error instanceof Error ? error.message : "backfill failed" }, status);
  }
}

function deskNumber(value) {
  return Number(value || 0).toLocaleString("en-US");
}

function deskDate(value) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? escapeHtml(value)
    : date.toLocaleString("en-US", { timeZone: "UTC" }) + " UTC";
}

const SEARCH_ACTIVITY_OUTCOME_COPY = Object.freeze({
  matched: "Matched",
  partial: "Partial coverage",
  empty: "No results",
  unavailable: "Unavailable",
});

/** Desk label for the front-door scope a stored execution actually requested. */
const SEARCH_ACTIVITY_FRONT_DOOR_SCOPE_COPY = Object.freeze({
  all: "All sources",
  contracts: "Contracts only",
});

/**
 * Coverage sentence for one execution. "Partial" and "no results" are different
 * facts about a reader's search and must never be rendered as the same state:
 * an honest zero says the corpus had nothing, a partial says a family was
 * missing from the page the reader actually saw.
 *
 * A narrowed front door only ever asked its own families, so "complete" here
 * means every REQUESTED family checked out — never a claim about the five
 * families a Contracts-only search never asked.
 */
function searchActivityCoverage(execution) {
  if (execution.incomplete_families.length) {
    return `Incomplete: ${execution.incomplete_families.join(", ")}`;
  }
  if (execution.outcome === "empty") return "Complete coverage, zero results";
  return execution.front_door_scope === "all"
    ? "All families complete"
    : `All requested families complete (${SEARCH_ACTIVITY_FRONT_DOOR_SCOPE_COPY[execution.front_door_scope] || execution.front_door_scope})`;
}

function searchActivityFilterField(filter, filters) {
  const value = filters[filter.key] == null ? "" : String(filters[filter.key]);
  const id = `sa-filter-${filter.key}`;
  const control = filter.input === "enum"
    ? `<select id="${id}" name="${escapeHtml(filter.key)}"><option value="">Any</option>${filter.options
      .map((option) => `<option value="${escapeHtml(option)}"${option === value ? " selected" : ""}>${escapeHtml(option)}</option>`)
      .join("")}</select>`
    : `<input id="${id}" type="${filter.input === "date" ? "date" : "search"}" name="${escapeHtml(filter.key)}" value="${escapeHtml(value)}"${filter.input === "date" ? "" : ' autocomplete="off" spellcheck="false"'}>`;
  return `<div class="filter-field"><label for="${id}">${escapeHtml(filter.label)}</label>${control}<small>${escapeHtml(filter.description)}</small></div>`;
}

function searchActivityResultRows(execution) {
  return execution.results.map((row) => {
    const link = row.canonical_url
      ? `<a href="${escapeHtml(row.canonical_url)}" rel="noreferrer">${escapeHtml(row.canonical_href)}</a>`
      : "No canonical link stored";
    return `<tr><th scope="row">${escapeHtml(row.rank)}</th><td>${escapeHtml(row.family)}</td><td class="result-title">${escapeHtml(row.title)}</td><td><code>${escapeHtml(row.reference)}</code><br><small>${escapeHtml(row.entity_type)} · ${escapeHtml(row.kind)}</small></td><td class="result-link">${link}</td></tr>`;
  }).join("");
}

function searchActivityExecutionCard(execution, visitorHref) {
  const identity = execution.recognition === "recognized"
    ? `Recognized · ${escapeHtml(execution.account_label || "account label unavailable")}<br><small>Subscriber ${escapeHtml(execution.subscriber_id || "not recorded")}</small>`
    : "Anonymous browser<br><small>No subscriber identity recorded</small>";
  const results = execution.results.length
    ? `<details class="results"><summary>${deskNumber(execution.results.length)} stored result${execution.results.length === 1 ? "" : "s"} as rendered</summary><table><thead><tr><th>Rank</th><th>Family</th><th>Title</th><th>Reference</th><th>Canonical link</th></tr></thead><tbody>${searchActivityResultRows(execution)}</tbody></table></details>`
    : `<p class="no-results">No result rows were stored for this execution.</p>`;
  return `<article class="execution"><div class="execution-head"><h3>${escapeHtml(execution.query_raw || "Query not recorded")}</h3><span class="outcome outcome-${escapeHtml(execution.outcome || "unknown")}">${escapeHtml(SEARCH_ACTIVITY_OUTCOME_COPY[execution.outcome] || execution.outcome || "Not recorded")}</span></div>
    <dl class="execution-facts">
      <dt>Searched</dt><dd>${escapeHtml(deskDate(execution.occurred_at))}<br><small>Recorded ${escapeHtml(deskDate(execution.received_at))}</small></dd>
      <dt>Reader</dt><dd>${identity}</dd>
      <dt>Visitor</dt><dd><code>${escapeHtml(execution.visitor_id || "not recorded")}</code><br><small><a href="${escapeHtml(visitorHref)}">All retained searches from this browser</a></small></dd>
      <dt>Browser</dt><dd>${escapeHtml(execution.browser_summary || "Not observed")}</dd>
      <dt>Scope</dt><dd>${escapeHtml(SEARCH_ACTIVITY_FRONT_DOOR_SCOPE_COPY[execution.front_door_scope] || execution.front_door_scope)}</dd>
      <dt>Rendered</dt><dd>${deskNumber(execution.rendered_count)} row${execution.rendered_count === 1 ? "" : "s"}<br><small>${escapeHtml(searchActivityCoverage(execution))}</small></dd>
      <dt>Execution</dt><dd><code>${escapeHtml(execution.execution_id || "not recorded")}</code></dd>
    </dl>${results}</article>`;
}

/**
 * Search activity inside Product Activity — a section of the existing operator
 * journey, not a second dashboard. Every row is painted from the receipt stored
 * when the reader's Search finished; this renderer never issues a query, so what
 * an operator reads here is what that reader saw, not what the query returns now.
 */
export function renderSearchActivityPanel(model, { formAction = "/admin/stats", hidden = {}, jsonHref = "/admin/search-activity", visitorHref = () => "#" } = {}) {
  const heading = `<h2 id="search-activity-heading">Search activity</h2>`;
  if (!model || model.available === false) {
    const reason = model?.unavailable_reason === "unsupported-filter"
      ? `Unsupported filter: ${[...(model.unsupported_filters || []), ...(model.invalid_filters || [])].map((name) => escapeHtml(name)).join(", ")}. Only stored receipt fields can be filtered.`
      : model?.unavailable_reason === "read-failed"
        ? "The receipt store could not be read. This is a read failure, not a configuration problem — retry."
        : "Search activity is unavailable until the receipt store is configured.";
    return `<section class="panel search-activity-panel" aria-labelledby="search-activity-heading"><div class="panel-heading"><div>${heading}<p class="panel-note">${reason}</p></div></div></section>`;
  }

  const hiddenFields = Object.entries(hidden)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("");
  const filterFields = SEARCH_ACTIVITY_FILTERS
    .map((filter) => searchActivityFilterField(filter, model.filters))
    .join("");
  const scanNote = model.scan_complete
    ? ""
    : ` Reading stopped at the ${deskNumber(model.scanned)}-receipt scan bound, so older matches may exist.`;
  const note = model.count === 0
    ? `No retained execution matches these filters.${scanNote}`
    : `${deskNumber(model.count)} retained execution${model.count === 1 ? "" : "s"}, newest first. Every row is the receipt stored at execution time; no query is re-run.${scanNote}`;
  const body = model.executions.length
    ? model.executions.map((execution) => searchActivityExecutionCard(execution, visitorHref(execution))).join("")
    : "";

  return `<section class="panel search-activity-panel" aria-labelledby="search-activity-heading">
    <div class="panel-heading"><div>${heading}<p class="panel-note">${note}</p></div><span class="panel-actions"><a href="${escapeHtml(jsonHref)}">Open JSON</a></span></div>
    <form class="search-activity-filters" method="get" action="${escapeHtml(formAction)}">${hiddenFields}${filterFields}<div class="filter-actions"><button type="submit">Apply filters</button></div></form>
    ${body}</section>`;
}

const SEARCH_SESSION_ACTION_COPY = Object.freeze({
  click_notice: "Opened notice",
  pogo_back: "Bounced back (pogo)",
  open_plain: "Opened plain view",
  pursue_bid: "Pursued bid",
  save_shortlist: "Saved to shortlist",
  alert_subscribe: "Subscribed to alert",
  zero_result_recovery_click: "Zero-result recovery click",
  adjacent_explore: "Explored adjacent",
  adjacent_dismiss: "Dismissed adjacent",
});

const SEARCH_SESSION_HIGHLIGHT_ACTIONS = new Set(["pogo_back", "pursue_bid", "alert_subscribe"]);

function searchSessionFilterField(filter, filters) {
  const id = `ss-filter-${filter.key}`;
  if (filter.input === "flag") {
    return `<div class="filter-field filter-flag"><label for="${id}"><input id="${id}" type="checkbox" name="${escapeHtml(filter.key)}" value="1"${filters[filter.key] ? " checked" : ""}> ${escapeHtml(filter.label)}</label><small>${escapeHtml(filter.description)}</small></div>`;
  }
  const value = filters[filter.key] == null ? "" : String(filters[filter.key]);
  const type = filter.input === "date" ? "date" : "search";
  return `<div class="filter-field"><label for="${id}">${escapeHtml(filter.label)}</label><input id="${id}" type="${type}" name="${escapeHtml(filter.key)}" value="${escapeHtml(value)}"${type === "date" ? "" : ' autocomplete="off" spellcheck="false"'}><small>${escapeHtml(filter.description)}</small></div>`;
}

function searchSessionScopeField(name, label, options, selected) {
  const id = `ss-scope-${name}`;
  return `<div class="filter-field"><label for="${id}">${escapeHtml(label)}</label><select id="${id}" name="${escapeHtml(name)}">${options
    .map((option) => `<option value="${escapeHtml(option)}"${option === selected ? " selected" : ""}>${escapeHtml(option)}</option>`)
    .join("")}</select></div>`;
}

function searchSessionTopResults(execution) {
  if (!execution.top_results.length) return "<small>No top results stored.</small>";
  return `<ol class="top-results">${execution.top_results.map((row) => `<li><code>${escapeHtml(row.notice_id)}</code>${row.match_tier ? ` <small>${escapeHtml(row.match_tier)}</small>` : ""}</li>`).join("")}</ol>`;
}

function searchSessionTimelineEntry(entry) {
  if (entry.type === "execution") {
    const counts = [
      entry.total_count == null ? "total not recorded" : `${deskNumber(entry.total_count)} total`,
      entry.open_cr_count == null ? null : `${deskNumber(entry.open_cr_count)} open CR`,
      entry.open_pp_count == null ? null : `${deskNumber(entry.open_pp_count)} open PASSPort`,
      entry.planned_count == null ? null : `${deskNumber(entry.planned_count)} planned`,
    ].filter(Boolean).join(" · ");
    const filtersText = Object.keys(entry.active_filters || {}).length ? JSON.stringify(entry.active_filters) : "none";
    return `<li class="timeline-execution${entry.matches_filters ? " matched" : ""}" data-seq="${escapeHtml(entry.seq_index)}"><div class="execution-head"><h4><span class="seq">#${escapeHtml(entry.seq_index)}</span> ${escapeHtml(entry.query_raw || "Query not recorded")}</h4><span class="outcome outcome-${escapeHtml(entry.outcome || "unknown")}">${escapeHtml(SEARCH_ACTIVITY_OUTCOME_COPY[entry.outcome] || entry.outcome || "Not recorded")}</span></div>
      <dl class="execution-facts"><dt>Searched</dt><dd>${escapeHtml(deskDate(entry.occurred_at))}${entry.ms_since_prev == null ? "" : `<br><small>${deskNumber(Math.round(entry.ms_since_prev / 1000))}s after the previous search</small>`}</dd>
      <dt>Results</dt><dd>${escapeHtml(counts)}</dd>
      <dt>Filters</dt><dd><code>${escapeHtml(filtersText)}</code>${entry.sort_mode ? `<br><small>Sort ${escapeHtml(entry.sort_mode)}</small>` : ""}</dd>
      <dt>Top results</dt><dd>${searchSessionTopResults(entry)}</dd>
      <dt>Execution</dt><dd><code>${escapeHtml(entry.execution_id)}</code> <small>${escapeHtml(entry.surface)} · ${escapeHtml(entry.traffic_class)}</small></dd></dl></li>`;
  }
  const highlight = SEARCH_SESSION_HIGHLIGHT_ACTIONS.has(entry.action) ? ` action-${escapeHtml(entry.action)}` : "";
  const detail = [
    entry.notice_id ? `notice <code>${escapeHtml(entry.notice_id)}</code>` : null,
    entry.rank_position == null ? null : `rank ${escapeHtml(entry.rank_position)}`,
    entry.dwell_ms == null ? null : `${deskNumber(Math.round(entry.dwell_ms / 1000))}s dwell`,
  ].filter(Boolean).join(" · ");
  return `<li class="timeline-interaction${highlight}"><span class="action">${escapeHtml(SEARCH_SESSION_ACTION_COPY[entry.action] || entry.action)}</span> ${detail}<br><small>${escapeHtml(deskDate(entry.occurred_at))}${entry.attached ? "" : " · its search is not on this page"}</small></li>`;
}

function searchSessionCard(session) {
  const reader = session.signed_in
    ? `${escapeHtml(session.account_label)}${session.account_labels.length > 1 ? ` <small>(also ${session.account_labels.slice(1).map((label) => escapeHtml(label)).join(", ")})</small>` : ""}`
    : "Anonymous reader";
  const chain = session.reformulation_chain.map((step) => escapeHtml(step.query_raw || "—")).join(" → ");
  const badges = [
    session.zero_result_count ? `${deskNumber(session.zero_result_count)} zero-result` : null,
    session.pogo_back_count ? `${deskNumber(session.pogo_back_count)} pogo` : null,
    session.converted ? "converted" : null,
  ].filter(Boolean).map((label) => `<span class="badge">${escapeHtml(label)}</span>`).join("");
  return `<details class="session"><summary><span class="session-reader">${reader}</span> <span class="session-chain">${chain}</span> ${badges}<br><small>${escapeHtml(session.surfaces.join(", "))} · ${deskNumber(session.execution_count)} search${session.execution_count === 1 ? "" : "es"} · ${deskNumber(session.interaction_count)} action${session.interaction_count === 1 ? "" : "s"} · started ${escapeHtml(deskDate(session.started_at))}</small></summary>
    <p class="session-ids"><small>Session <code>${escapeHtml(session.search_session_id)}</code>${session.subscriber_id ? ` · subscriber <code>${escapeHtml(session.subscriber_id)}</code>` : ""}</small></p>
    <ol class="timeline">${session.timeline.map(searchSessionTimelineEntry).join("")}</ol></details>`;
}

function searchSessionSummaryCard(title, rows, measure, empty) {
  const body = rows.length
    ? `<table><thead><tr><th>Query</th><th>${escapeHtml(measure.label)}</th><th>Sessions</th></tr></thead><tbody>${rows.map((row) => `<tr><th scope="row">${escapeHtml(row.query_normalized || "(empty query)")}</th><td>${deskNumber(row[measure.field])}</td><td>${deskNumber(row.sessions)}</td></tr>`).join("")}</tbody></table>`
    : `<p class="no-results">${escapeHtml(empty)}</p>`;
  return `<article class="summary-card"><h3>${escapeHtml(title)}</h3>${body}</article>`;
}

/**
 * Durable Search activity: the Session Timeline over private D1 telemetry. Each
 * session expands into its searches in sequence order, each followed by what the
 * reader did with that result list. The full account label is shown because this
 * panel exists only behind the operator key.
 */
export function renderSearchSessionTimelinePanel(model, { formAction = "/admin/stats", hidden = {}, jsonHref = "/admin/search-activity", exportHref = "/admin/search-activity/export.jsonl", receiptsHref = null } = {}) {
  const heading = `<h2 id="search-activity-heading">Search activity · session timeline</h2>`;
  const receiptsLink = receiptsHref ? `<a href="${escapeHtml(receiptsHref)}">Stored receipts view</a>` : "";
  if (!model || model.available === false) {
    const reason = model?.unavailable_reason === "unsupported-filter"
      ? `Unsupported filter: ${[...(model.unsupported_filters || []), ...(model.invalid_filters || [])].map((name) => escapeHtml(name)).join(", ")}. Only stored telemetry fields can be filtered.`
      : "The search telemetry store could not be read. This is a read failure, not a configuration problem — retry.";
    return `<section class="panel search-activity-panel" id="search-activity" aria-labelledby="search-activity-heading"><div class="panel-heading"><div>${heading}<p class="panel-note">${reason}</p></div><span class="panel-actions">${receiptsLink}</span></div></section>`;
  }
  const hiddenFields = Object.entries(hidden)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("");
  const fields = [
    searchSessionScopeField("traffic_class", "Traffic", SEARCH_SESSION_TRAFFIC_CLASSES, model.traffic_class),
    searchSessionScopeField("surface", "Surface", SEARCH_SESSION_SURFACES, model.surface),
    ...SEARCH_SESSION_FILTERS.map((filter) => searchSessionFilterField(filter, model.filters)),
  ].join("");
  const more = model.has_more ? " Older sessions match too; narrow the filters or raise the limit." : "";
  const note = model.session_count === 0
    ? `No stored search session matches these filters.${more}`
    : `${deskNumber(model.session_count)} session${model.session_count === 1 ? "" : "s"} (${deskNumber(model.execution_count)} search${model.execution_count === 1 ? "" : "es"}), newest first. Traffic: ${escapeHtml(model.traffic_class)}. Surface: ${escapeHtml(model.surface)}.${more}`;
  const summary = `<div class="summary-cards">${searchSessionSummaryCard("Top zero-result queries", model.summary.top_zero_result_queries, { field: "executions", label: "Searches" }, "No zero-result searches in this cut.")}${searchSessionSummaryCard("Top pogo-sticking queries", model.summary.top_pogo_queries, { field: "pogo_backs", label: "Pogo backs" }, "No pogo-back actions in this cut.")}</div>`;
  return `<section class="panel search-activity-panel" id="search-activity" aria-labelledby="search-activity-heading">
    <div class="panel-heading"><div>${heading}<p class="panel-note">${note}</p></div><span class="panel-actions"><a href="${escapeHtml(jsonHref)}">Open JSON</a><a href="${escapeHtml(exportHref)}">Export JSONL</a>${receiptsLink}</span></div>
    <form class="search-activity-filters" method="get" action="${escapeHtml(formAction)}">${hiddenFields}${fields}<div class="filter-actions"><button type="submit">Apply filters</button></div></form>
    ${summary}${model.sessions.map(searchSessionCard).join("")}</section>`;
}

/**
 * Completed searches on Product Activity: what readers actually finished, from the
 * accepted execution receipts, over the two established private windows.
 *
 * It sits beside the input counters rather than replacing them, and beside the Search
 * activity section that holds the individual executions. Every number here is a count;
 * a query, a result row, or an identifier only ever appears one panel down, on the
 * separately authenticated surface that already carries it.
 */
export function renderCompletedSearchesPanel(usage = null) {
  const heading = '<h2 id="completed-searches-heading">Completed searches</h2>';
  const open = '<section class="panel completed-searches-panel" aria-labelledby="completed-searches-heading">';
  if (!usage || usage.available === false) {
    const reason = usage?.unavailable_reason
      ? `Receipt-derived search statistics are unavailable (${escapeHtml(usage.unavailable_reason)}).`
      : "Receipt-derived search statistics are unavailable.";
    return `${open}${heading}<p class="panel-note">${reason}</p></section>`;
  }

  const windows = usage.windows || {};
  const week = windows.last7d || null;
  const month = windows.last30d || null;
  const cell = (cut, read) => `<td>${cut ? deskNumber(read(cut)) : "—"}</td>`;
  const row = (label, read, scope = false) =>
    `<tr>${scope ? `<th scope="row">${escapeHtml(label)}</th>` : `<td class="measure">${escapeHtml(label)}</td>`}${cell(week, read)}${cell(month, read)}</tr>`;
  // A group heading in the first column, so a family name is never read as a peer of
  // "Completed searches" and an appearance is never read as a row count.
  const group = (label) => `<tr class="group"><th scope="rowgroup" colspan="3">${escapeHtml(label)}</th></tr>`;

  const outcomeRows = SEARCH_ACTIVITY_OUTCOME_STATES
    .map((state) => row(SEARCH_ACTIVITY_OUTCOME_COPY[state] || state, (cut) => cut.outcomes?.[state]))
    .join("");
  const familyRows = SEARCH_ACTIVITY_FAMILIES
    .map((family) => row(family, (cut) => cut.family_appearances?.[family]))
    .join("");

  const optional = Object.entries(usage.optional_cuts || {}).map(([id, cut]) => cut?.available
    ? `<li><strong>${escapeHtml(cut.label || id)}</strong>: ${deskNumber(cut.last7d)} · 7 days, ${deskNumber(cut.last30d)} · 30 days.</li>`
    : `<li><strong>${escapeHtml(cut?.label || id)}</strong>: not measured (${escapeHtml(cut?.unavailable_reason || "unavailable")}). ${escapeHtml(cut?.requires || "Requires a landed signal.")}</li>`).join("");

  // The same measurement start the public summary is projected against, so the desk shows
  // the limitation the public page is describing rather than a wider-looking number.
  const clamped = [week, month].filter((cut) => cut && cut.measurement_complete === false);
  const measured = clamped.length
    ? ` Measurement is established from ${escapeHtml(String(clamped[0].covered_from))}, so ${clamped.length === 1 ? "one window covers" : "these windows cover"} a shorter span than the label.`
    : "";
  const truncated = usage.scan?.scan_complete === false
    ? ` Read bounded at ${deskNumber(usage.scan?.key_ceiling)} receipts, so these are a floor, not a total.`
    : "";
  const unclassified = usage.unclassified_receipts
    ? ` ${deskNumber(usage.unclassified_receipts)} retained receipt${usage.unclassified_receipts === 1 ? " could" : "s could"} not be classified and ${usage.unclassified_receipts === 1 ? "is" : "are"} counted nowhere.`
    : "";

  return `${open}<div class="panel-heading"><div>${heading}<p class="panel-note">One count per accepted production execution. A reload counts again; a duplicate intake of the same execution does not; developer, test, and rejected receipts never enter.${measured}${truncated}${unclassified}</p></div></div>
  <table><thead><tr><th>Measure</th><th>7 days</th><th>30 days</th></tr></thead><tbody>
  ${row("Completed searches", (cut) => cut.completed, true)}
  ${row("Searches returning records", (cut) => cut.returned_records, true)}
  ${group("Terminal state")}${outcomeRows}
  ${group("Recognition")}${row("Recognized", (cut) => cut.recognition?.recognized)}${row("Unrecognized", (cut) => cut.recognition?.unrecognized)}
  ${group("Distinct identities")}${row("Unique browsers", (cut) => cut.unique_visitors)}${row("Recognized accounts", (cut) => cut.recognized_accounts)}
  ${group("Result-family appearances")}${familyRows}
  </tbody></table>
  <p class="panel-note">Terminal states sum to completed searches; so do recognized and unrecognized. ${escapeHtml(usage.returned_records_semantics || "")} ${escapeHtml(usage.family_appearance_semantics || "")} ${escapeHtml(usage.identity_note || "")}</p>
  <ul class="optional-cuts">${optional}</ul></section>`;
}

export function renderAdminStatsPage(stats = {}, owedBacklog = null, owedBacklogHref = "/admin/owed-backlog", nextDigestPreviewHref = "/admin/next-digest-preview", searchActivity = null) {
  const usage = stats.usage || {};
  const daily = Object.entries(usage.growth?.by_day || {})
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 14);
  const dailyRows = daily.length
    ? daily.map(([day, row]) => `<tr><th scope="row">${escapeHtml(day)}</th><td>${deskNumber(row.page_views)}</td><td>${deskNumber(row.interactions)}</td></tr>`).join("")
    : '<tr><td colspan="3">No daily activity is recorded.</td></tr>';
  const lastRun = stats.digests?.last_run || {};
  const backlogRows = owedBacklog?.subscribers || [];
  const backlogTotal = owedBacklog?.summary?.owed_count || 0;
  const eligibleSubs = owedBacklog?.summary?.eligible_subscriber_count ?? backlogRows.filter((row) => !row.quarantined).length;
  const eligibleOwed = owedBacklog?.summary?.eligible_owed_count ?? backlogRows.filter((row) => !row.quarantined).reduce((sum, row) => sum + (Number(row.owed_count) || 0), 0);
  const quarantinedSubs = owedBacklog?.summary?.quarantined_subscriber_count ?? backlogRows.filter((row) => row.quarantined).length;
  const quarantinedOwed = owedBacklog?.summary?.quarantined_owed_count ?? backlogRows.filter((row) => row.quarantined).reduce((sum, row) => sum + (Number(row.owed_count) || 0), 0);
  const backlogUnavailable = owedBacklog && owedBacklog.available === false;
  const backlogContent = !owedBacklog || backlogUnavailable
    ? "<p>Owed backlog is unavailable until the D1 read model is configured.</p>"
    : backlogRows.length === 0
      ? "<p>No owed delivery items.</p>"
      : `<table><thead><tr><th>Subscriber</th><th>Owed</th><th>Oldest</th><th>Last delivery</th><th>Drill-in</th></tr></thead><tbody>${backlogRows.map((row) => `<tr class="${[row.overdue && !row.quarantined ? "overdue-row" : "", row.quarantined ? "quarantined-row" : ""].filter(Boolean).join(" ")}"><th scope="row">${escapeHtml(row.subscriber_label)}${row.quarantined ? ` <strong class="quarantined-badge">QUARANTINED</strong>${row.hold_reason ? ` <small>${escapeHtml(row.hold_reason)}</small>` : ""}` : ""}<br><small>${escapeHtml(row.subscriber_id)} · ${row.active_watch_count == null ? "watch count unavailable" : `${deskNumber(row.active_watch_count)} active watch${row.active_watch_count === 1 ? "" : "es"}`}</small></th><td>${deskNumber(row.owed_count)} ${row.overdue ? '<strong class="overdue-badge">OVERDUE</strong>' : ""}</td><td>${escapeHtml(row.oldest_age)}<br><small>${escapeHtml(deskDate(row.oldest_owed_at))}</small></td><td>${escapeHtml(row.last_delivery_status || "Not recorded")}<br><small>${escapeHtml(deskDate(row.last_sent_at))}</small></td><td>${escapeHtml(row.oldest_lens || "Not recorded")} / ${escapeHtml(row.oldest_item_id || "Not recorded")}${row.oldest_watch_id ? `<br><small>${escapeHtml(row.oldest_watch_id)}</small>` : ""}</td></tr>`).join("")}</tbody></table>`;
  const searchActivityPanel = !searchActivity?.model
    ? ""
    : searchActivity.model.source === "durable"
      ? renderSearchSessionTimelinePanel(searchActivity.model, searchActivity)
      : renderSearchActivityPanel(searchActivity.model, searchActivity);
  // Completed-search statistics travel inside the same private stats body the rest of
  // this page renders, so Desk and JSON cannot disagree about a window.
  const completedSearches = stats.search_executions || {};
  const completedSearchesPanel = renderCompletedSearchesPanel(stats.search_executions || null);
  const byChannel = stats.subscription_channels?.by_channel || {};
  const channelOrder = [
    SIGNUP_CHANNELS.CITYSCROLL,
    ...Object.keys(byChannel).filter((ch) => ch !== SIGNUP_CHANNELS.CITYSCROLL).sort(),
  ];
  const channelRows = channelOrder
    .map((ch) => {
      const label = ch === SIGNUP_CHANNELS.CITYSCROLL ? "CityScroll" : ch;
      const entry = byChannel[ch] || {};
      return `<tr><th scope="row">${escapeHtml(label)}</th><td>${deskNumber(entry.active ?? 0)}</td><td>${deskNumber(entry.accounts ?? 0)}</td></tr>`;
    })
    .join("\n    ");
  const bySourceRows = Object.entries(stats.subscription_channels?.by_source || {})
    .map(([src, count]) => `<tr><th scope="row">${escapeHtml(src)}</th><td>${deskNumber(count)}</td></tr>`)
    .join("");
  const channelPanel = `<article class="panel" aria-labelledby="subscriptions-by-channel-heading"><h2 id="subscriptions-by-channel-heading">Subscriptions by channel</h2><table><thead><tr><th>Channel</th><th>Active watches</th><th>Accounts</th></tr></thead><tbody>
    ${channelRows}
  </tbody></table>${bySourceRows ? `<details class="results"><summary>Breakdown by stored source</summary><table><thead><tr><th>Source</th><th>Active watches</th></tr></thead><tbody>${bySourceRows}</tbody></table></details>` : ""}</article>`;
  const backlogPanel = `<section class="panel backlog-panel" aria-labelledby="owed-backlog-heading"><div class="panel-heading"><div><h2 id="owed-backlog-heading">Owed delivery backlog</h2><p class="panel-note">${backlogUnavailable ? "D1 read model unavailable." : `${deskNumber(backlogTotal)} item${backlogTotal === 1 ? "" : "s"} owed across ${deskNumber(backlogRows.length)} subscriber${backlogRows.length === 1 ? "" : "s"} (${deskNumber(eligibleSubs)} eligible · ${deskNumber(eligibleOwed)} owed; ${deskNumber(quarantinedSubs)} quarantined · ${deskNumber(quarantinedOwed)} owed). Next scheduled digest: ${escapeHtml(deskDate(owedBacklog?.next_scheduled_at))}.`}</p></div><span class="panel-actions"><a href="${escapeHtml(owedBacklogHref)}">Open JSON</a><a href="${escapeHtml(nextDigestPreviewHref)}">Preview next digests</a></span></div>${backlogContent}</section>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Product activity · CityScroll desk</title><style>
  :root{color-scheme:light;--ink:#172031;--muted:#5f6875;--paper:#f2f0e9;--card:#fffdf7;--rule:#cbc6b8;--green:#1f6b4f;--red:#a52d25}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,sans-serif}.wrap{max-width:1080px;margin:auto;padding:28px 20px 64px}header{border-bottom:3px solid var(--ink);padding-bottom:18px}.eyebrow{margin:0 0 6px;color:var(--green);font-weight:800;letter-spacing:.13em;text-transform:uppercase;font-size:.75rem}h1{font:700 clamp(2rem,5vw,3.6rem)/1.02 ui-serif,Georgia,serif;margin:0}.lede{max-width:70ch;color:var(--muted)}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:24px 0}.card,.panel{min-width:0;background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:16px}.value{font:750 2rem/1 ui-serif,Georgia,serif}.label{margin-top:8px;color:var(--muted);font-size:.82rem;font-weight:750;text-transform:uppercase;letter-spacing:.05em}.panels{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.35fr);gap:14px}.backlog-panel{grid-column:1/-1}.panel-heading{display:flex;justify-content:space-between;gap:16px;align-items:start}.panel-actions{display:flex;gap:12px;flex-wrap:wrap;justify-content:flex-end}.panel-actions a{white-space:nowrap}.panel-note{color:var(--muted);margin:0 0 12px}.overdue-row{background:#fff0ed}.overdue-badge{display:inline-block;color:#fff;background:var(--red);border-radius:4px;padding:1px 5px;font-size:.68rem;letter-spacing:.04em;margin-left:4px}.quarantined-row{background:#f7f4ec;color:var(--muted)}.quarantined-badge{display:inline-block;color:#fff;background:#6d5a3b;border-radius:4px;padding:1px 5px;font-size:.68rem;letter-spacing:.04em;margin-left:4px}h2{margin:0 0 10px;font:700 1.25rem ui-serif,Georgia,serif}.ops{display:grid;grid-template-columns:1fr auto;gap:8px 14px;margin:0}.ops dt{color:var(--muted)}.ops dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{padding:8px;border-bottom:1px solid var(--rule);text-align:right;font-variant-numeric:tabular-nums}th:first-child{text-align:left}small{color:var(--muted);font-weight:400}.stamp{color:var(--muted);font-size:.82rem;margin-top:18px}.completed-searches-panel{grid-column:1/-1}.completed-searches-panel td.measure{text-align:left;padding-left:22px;color:var(--muted)}.completed-searches-panel tr.group th{text-align:left;padding-top:14px;font-size:.74rem;font-weight:750;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);border-bottom:none}.optional-cuts{margin:12px 0 0;padding-left:20px;color:var(--muted);font-size:.85rem}.optional-cuts li{margin-bottom:4px}.search-activity-panel{grid-column:1/-1}.search-activity-filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px 14px;align-items:end;margin:0 0 18px;padding:14px;border:1px solid var(--rule);border-radius:10px;background:#fbf9f2}.filter-field{display:flex;flex-direction:column;gap:4px;min-width:0}.filter-field label{font-size:.74rem;font-weight:750;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}.filter-field input,.filter-field select{min-width:0;width:100%;padding:6px 8px;border:1px solid var(--rule);border-radius:6px;background:var(--card);color:var(--ink);font:inherit;font-size:.9rem}.filter-field small{color:var(--muted);font-size:.72rem;line-height:1.35}.filter-actions{display:flex;align-items:end}.filter-actions button{padding:7px 16px;border:1px solid var(--ink);border-radius:6px;background:var(--ink);color:#fff;font:inherit;font-weight:700;cursor:pointer}.execution{border:1px solid var(--rule);border-radius:10px;padding:14px;margin-bottom:12px;background:#fbf9f2}.execution-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}.execution-head h3{margin:0;font:700 1.05rem ui-serif,Georgia,serif;overflow-wrap:anywhere}.outcome{flex:none;border-radius:4px;padding:2px 8px;font-size:.72rem;font-weight:750;letter-spacing:.04em;text-transform:uppercase;border:1px solid var(--rule);background:var(--card)}.outcome-matched{border-color:var(--green);color:var(--green)}.outcome-partial{border-color:#8a6100;color:#8a6100}.outcome-unavailable{border-color:var(--red);color:var(--red)}.execution-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 14px;margin:10px 0 0}.execution-facts dt{color:var(--muted);font-size:.8rem;font-weight:750;text-transform:uppercase;letter-spacing:.04em}.execution-facts dd{margin:0;min-width:0;text-align:left;font-size:.9rem;overflow-wrap:anywhere}.execution code{font-size:.8rem;overflow-wrap:anywhere}.results{margin-top:12px}.results summary{cursor:pointer;font-weight:700;font-size:.9rem}.results table{margin-top:10px;display:block;overflow-x:auto}.results th,.results td{text-align:left;vertical-align:top}.result-title{min-width:14ch;overflow-wrap:anywhere}.result-link{overflow-wrap:anywhere}.no-results{margin:10px 0 0;color:var(--muted);font-size:.9rem}.filter-flag label{display:flex;gap:6px;align-items:center;text-transform:none;letter-spacing:0;font-size:.88rem;color:var(--ink)}.summary-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin:0 0 16px}.summary-card{min-width:0;border:1px solid var(--rule);border-radius:10px;padding:12px;background:#fbf9f2}.summary-card h3{margin:0 0 6px;font:700 1rem ui-serif,Georgia,serif}.session{border:1px solid var(--rule);border-radius:10px;padding:10px 14px;margin-bottom:10px;background:#fbf9f2}.session summary{cursor:pointer;overflow-wrap:anywhere}.session-reader{font-weight:750}.session-chain{color:var(--muted)}.badge{display:inline-block;margin-left:6px;border:1px solid var(--rule);border-radius:4px;padding:0 6px;font-size:.72rem;font-weight:750;text-transform:uppercase;letter-spacing:.04em}.timeline{list-style:none;margin:8px 0 0;padding:0 0 0 12px;border-left:2px solid var(--rule)}.timeline li{margin:0 0 10px;padding-left:10px;min-width:0;overflow-wrap:anywhere}.timeline h4{margin:0;font:700 .98rem ui-serif,Georgia,serif}.timeline .seq{color:var(--muted)}.timeline-execution.matched h4{color:var(--green)}.timeline-interaction{font-size:.9rem}.timeline-interaction .action{font-weight:700}.action-pogo_back .action{color:var(--red)}.action-pursue_bid .action,.action-alert_subscribe .action{color:var(--green)}.top-results{margin:0;padding-left:18px}@media(max-width:760px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.panels{grid-template-columns:1fr}.backlog-panel{grid-column:auto}}@media(max-width:430px){.wrap{padding-inline:14px}.grid{grid-template-columns:1fr}.value{font-size:1.75rem}}
  </style></head><body><main class="wrap"><header><p class="eyebrow">Authenticated desk · private operations</p><h1>Product activity</h1><p class="lede">Usage, subscriptions, and delivery volumes live here because they describe product operations and people’s activity—not the public civic corpus.</p></header>
  <section class="grid" aria-label="Product activity summary">
    <article class="card"><div class="value">${deskNumber(stats.subscriptions?.accounts)}</div><div class="label">Accounts with watches</div></article>
    <article class="card"><div class="value">${deskNumber(stats.subscriptions?.active)}</div><div class="label">Active watches</div></article>
    <article class="card"><div class="value">${deskNumber(stats.digests?.sent_last7d)}</div><div class="label">Digests · 7 days</div></article>
    <article class="card"><div class="value">${deskNumber(usage.page_views?.last7d)}</div><div class="label">Page views · 7 days</div></article>
    <article class="card"><div class="value">${deskNumber(usage.searches?.last7d)}</div><div class="label">Searches · 7 days</div></article>
    <article class="card"><div class="value">${deskNumber(usage.deep_links?.last7d)}</div><div class="label">Deep links · 7 days</div></article>
    <article class="card"><div class="value">${deskNumber(usage.exports?.last7d)}</div><div class="label">Exports · 7 days</div></article>
    <article class="card"><div class="value">${deskNumber(usage.alerts?.confirmed_last7d)}</div><div class="label">Watches confirmed · 7 days</div></article>
    <article class="card"><div class="value">${completedSearches.windows?.last7d ? deskNumber(completedSearches.windows.last7d.completed) : "—"}</div><div class="label">Completed searches · 7 days</div></article>
  </section><section class="panels"><article class="panel"><h2>Delivery operations</h2><dl class="ops">
    <dt>Digests sent today</dt><dd>${deskNumber(stats.digests?.sent_today)}</dd><dt>Catch-up sends today</dt><dd>${deskNumber(stats.digests?.catch_up_sent_today)}</dd><dt>Lagging subscriptions</dt><dd>${deskNumber(stats.digests?.lagging_subs)}</dd><dt>Last run</dt><dd>${deskDate(lastRun.ran_at || lastRun.ranAt || lastRun.at)}</dd><dt>Last-run status</dt><dd>${escapeHtml(lastRun.skipped_reason || lastRun.status || "Not recorded")}</dd>
  </dl></article><article class="panel"><h2>Daily activity</h2><table><thead><tr><th>UTC day</th><th>Page views</th><th>Actions</th></tr></thead><tbody>${dailyRows}</tbody></table></article>${channelPanel}${backlogPanel}${completedSearchesPanel}${searchActivityPanel}</section><p class="stamp">Generated ${deskDate(stats.generated)}. Private response: no-store.</p></main></body></html>`;
}

/**
 * Assemble the Product Activity Search-activity context: the model plus the links
 * and form targets that keep an operator inside the ordinary journey.
 *
 * The filter form posts back to Product Activity itself and the JSON link carries
 * the identical filters, so a Desk view and its JSON representation are always the
 * same query against the same retained receipts.
 */
async function buildSearchActivityDeskContext(req, env) {
  const url = new URL(req.url);
  const readUrl = new URL(req.url);
  readUrl.pathname = SEARCH_ACTIVITY_ADMIN_PATH;
  readUrl.searchParams.delete("view");

  const durable = await readSearchActivityDurable(env, readUrl);
  if (durable) return searchSessionDeskContext(req, readUrl, durable);

  readUrl.searchParams.delete("source");
  const model = await readSearchActivityPage(env, readUrl);

  const jsonUrl = new URL(readUrl);
  const hidden = { key: url.searchParams.get("key") || "", view: "html" };
  const limit = url.searchParams.get("limit");
  if (limit) hidden.limit = limit;
  const trafficClass = url.searchParams.get("traffic_class");
  if (trafficClass) hidden.traffic_class = trafficClass;
  // An operator who chose the stored-receipt view beside the durable timeline
  // stays on it when applying a filter.
  if (url.searchParams.get("source") === "receipts") {
    hidden.source = "receipts";
    jsonUrl.searchParams.set("source", "receipts");
  }
  return {
    model,
    formAction: url.pathname,
    hidden,
    jsonHref: `${jsonUrl.pathname}${jsonUrl.search}`,
    // "Every retained search from this browser" is one filtered read away, which is
    // how a single execution becomes a continuity story without any join.
    visitorHref: (execution) => {
      const visitorUrl = new URL(req.url);
      for (const key of SEARCH_ACTIVITY_FILTER_KEYS) visitorUrl.searchParams.delete(key);
      visitorUrl.searchParams.set("view", "html");
      if (execution.visitor_id) visitorUrl.searchParams.set("visitor", execution.visitor_id);
      return `${visitorUrl.pathname}${visitorUrl.search}`;
    },
  };
}

/**
 * Desk context for the durable Session Timeline. The filter form, the JSON link
 * and the export link all carry the same scope, so the three surfaces describe
 * the same stored rows.
 */
function searchSessionDeskContext(req, readUrl, model) {
  const url = new URL(req.url);
  const hidden = { key: url.searchParams.get("key") || "", view: "html" };
  const limit = url.searchParams.get("limit");
  if (limit) hidden.limit = limit;

  const exportUrl = new URL(readUrl);
  exportUrl.pathname = SEARCH_ACTIVITY_EXPORT_PATH;
  exportUrl.search = "";
  if (hidden.key) exportUrl.searchParams.set("key", hidden.key);
  exportUrl.searchParams.set("traffic_class", model.traffic_class);
  exportUrl.searchParams.set("surface", model.surface);

  const receiptsUrl = new URL(req.url);
  receiptsUrl.search = "";
  if (hidden.key) receiptsUrl.searchParams.set("key", hidden.key);
  receiptsUrl.searchParams.set("view", "html");
  receiptsUrl.searchParams.set("source", "receipts");

  return {
    model,
    formAction: url.pathname,
    hidden,
    jsonHref: `${readUrl.pathname}${readUrl.search}`,
    exportHref: `${exportUrl.pathname}${exportUrl.search}`,
    receiptsHref: `${receiptsUrl.pathname}${receiptsUrl.search}#search-activity`,
  };
}

/** GET /admin/stats?key=… — private usage and delivery data formerly served on public /stats. */
export async function handleAdminStats(req, env, options = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  // The publication monitor needs the stored daily series, not subscriptions,
  // analytics, or a receipt scan. Those make the full desk fail while the
  // aggregates are already stored. The default desk is unchanged.
  if (new URL(req.url).searchParams.get("view") === "search-usage-lineage") {
    const now = options.now == null ? new Date() : new Date(options.now);
    const lineage = await readStoredSearchUsageLineage(env, now);
    return json({ search_usage_lineage: lineage }, 200);
  }
  const response = await handlePrivateStats(req, env, options);
  const stats = await response.json();
  if (new URL(req.url).searchParams.get("view") === "html") {
    const owedBacklog = await readOwedBacklog(env, options);
    const owedBacklogUrl = new URL(req.url);
    owedBacklogUrl.pathname = "/admin/owed-backlog";
    owedBacklogUrl.searchParams.delete("view");
    const nextDigestPreviewUrl = new URL(req.url);
    nextDigestPreviewUrl.pathname = "/admin/next-digest-preview";
    nextDigestPreviewUrl.searchParams.delete("view");
    // The Desk section and the authenticated JSON route read through the same
    // function with the same parameters, so "what Desk shows" and "what the JSON
    // returns" are the same page of receipts by construction, not by convention.
    const searchActivity = await buildSearchActivityDeskContext(req, env);
    return new Response(renderAdminStatsPage(
      stats,
      owedBacklog,
      `${owedBacklogUrl.pathname}${owedBacklogUrl.search}`,
      `${nextDigestPreviewUrl.pathname}${nextDigestPreviewUrl.search}`,
      searchActivity,
    ), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" },
    });
  }
  return json(stats, 200);
}

/**
 * GET /admin/digest-rollup?key=…&email=…
 * Dry-run the account digest (rollup when >1 active watch) without sending mail.
 * Forces ALERTS_LIVE-off evaluation; returns sections + day-log preview.
 */
export async function handleAdminDigestRollup(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method" }, 405);
  const email = new URL(req.url).searchParams.get("email") || "";
  if (!email) return json({ error: "email-required" }, 400);
  try {
    const out = await dryRunRollupForEmail(env, email);
    return json(out, 200);
  } catch (e) {
    return json({ error: String(e?.message || e) }, 500);
  }
}

/**
 * GET /admin/digest-shadow?key=…[&day=YYYY-MM-DD][&digest=<masked-id>]
 * Machine-readable 06:00 rehearsal summary. A redlined run deliberately returns 503 so
 * scheduled monitoring can wake on HTTP status while still consuming structured evidence.
 */
export async function handleAdminDigestShadow(req, env, {
  now = new Date(),
  enqueueRebuild = createDigestShadowRebuild,
} = {}) {
  const auth = checkDigestShadowAuth(req, env);
  if (!auth.ok) return auth.res;
  if (!new Set(["GET", "POST"]).has(req.method)) return json({ error: "method not allowed" }, 405);
  if (!env.DB) return json({ error: "no-store" }, 503);
  if (req.method === "POST") {
    try {
      let body = {};
      const raw = await req.text();
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return json({ error: "invalid-json" }, 400);
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return json({ error: "invalid-json" }, 400);
        }
      }
      if (body.action === "override-hold") {
        try {
          const hold = await overrideDigestShadowHold(env.DB, {
            day: body.day,
            digestIds: body.digest_ids,
            reason: body.reason,
            now,
          });
          return json({ hold }, 200);
        } catch (error) {
          const status = error instanceof DigestShadowHoldInputError ? 400 : 503;
          return json({ error: "hold-override-failed", detail: String(error?.message || error) }, status);
        }
      }
      if (body.action && body.action !== "rerun") return json({ error: "invalid-action" }, 400);
      let affectedDigestIds;
      try {
        affectedDigestIds = normalizeDigestShadowRebuildScope(body.affected_digest_ids);
      } catch (error) {
        return json({ error: "invalid-affected-digest-ids", detail: String(error?.message || error) }, 400);
      }
      let runDay;
      try {
        runDay = normalizeRebuildRunDay(body.day, now);
      } catch (error) {
        return json({ error: "invalid-day", detail: String(error?.message || error) }, 400);
      }
      const queued = await enqueueRebuild(env, { affectedDigestIds, now, runDay });
      const statusUrl = new URL(req.url);
      statusUrl.search = "";
      statusUrl.searchParams.set("run_id", queued.run_id);
      return json({ ...queued, status_url: `${statusUrl.pathname}${statusUrl.search}` }, 202);
    } catch (error) {
      return json({ error: "shadow-rerun-failed", detail: String(error?.message || error) }, 503);
    }
  }
  const url = new URL(req.url);
  const runId = url.searchParams.get("run_id");
  if (runId) {
    try {
      const status = await readDigestShadowRebuildStatus(env.DB, runId);
      return status ? json(status, 200) : json({ error: "rebuild-run-not-found" }, 404);
    } catch (error) {
      return json({ error: "rebuild-status-failed", detail: String(error?.message || error) }, 503);
    }
  }
  const day = url.searchParams.get("day");
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: "invalid-day" }, 400);
  const digestId = url.searchParams.get("digest");
  try {
    const out = await readDigestShadow(env.DB, { day, digestId });
    const statusDay = day || new Date(now).toISOString().slice(0, 10);
    const degradedReceipt = await readDigestShadowDegradedReceipt(env.ALERT_STATE, { day: statusDay });
    // Read-only STARTED-recovery receipt + current rebuild owner (no ALERT_STATE writes).
    const startedRecoveryRaw = await readStartedRecoveryReceipt(env.ALERT_STATE, statusDay);
    const startedRecovery = projectStartedRecoveryView(startedRecoveryRaw);
    if (!out) {
      return json({
        error: "not-run",
        degraded_receipt: degradedReceipt,
        started_recovery: startedRecovery,
        current_rebuild_owner: null,
      }, degradedReceipt?.attention_status === "open" ? 503 : 404);
    }
    if (digestId && !out.preview) {
      return json({
        ...out,
        error: "preview-not-found",
        started_recovery: startedRecovery,
        current_rebuild_owner: projectCurrentRebuildOwner(out.summary),
      }, 404);
    }
    const hold = day && day !== new Date(now).toISOString().slice(0, 10) ? null : await resolveDigestShadowHold(env.DB, {
      now,
      receiptStore: env.ALERT_STATE,
    });
    const receipt = projectDigestShadowDegradedReceipt(hold?.degraded_receipt || degradedReceipt, out.summary, hold);
    const attention = out.summary?.ok === false || receipt?.attention_status === "open"
      || (hold?.source_status === "READY" && hold.pending_catch_up_status !== "absent");
    return json({
      ...out,
      hold,
      degraded_receipt: receipt || null,
      started_recovery: startedRecovery,
      current_rebuild_owner: projectCurrentRebuildOwner(out.summary),
    }, attention ? 503 : 200);
  } catch (error) {
    return json({ error: "shadow-read-failed", detail: String(error?.message || error) }, 503);
  }
}

/**
 * POST /admin/digest-send-test?key=…
 * Evaluate the normal digest path for one email without delivering. `live: true` is refused:
 * a shared operator key cannot authorize an inbox test.
 */
export async function handleAdminDigestSendTest(req, env) {
  const auth = checkOperatorProbeKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  let body = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid-json" }, 400);
  }
  // An operator key is a shared team credential and cannot authorize delivery. A live inbox
  // test is an owner decision made through the Desk release routes; this route only evaluates.
  if (body.live === true) {
    await recordLegacyTestDenial(env.DB);
    return json({ error: "owner-authorization-required" }, 403);
  }
  const email = typeof body.email === "string" ? body.email : "";
  if (!email) return json({ error: "email-required" }, 400);
  if (!await isAllowedDigestTestRecipient(email)) return json({ error: "recipient-not-allowed" }, 403);
  if (body.live !== undefined && typeof body.live !== "boolean") return json({ error: "live-must-be-boolean" }, 400);
  if (body.advanceState !== undefined && typeof body.advanceState !== "boolean") return json({ error: "advanceState-must-be-boolean" }, 400);
  try {
    const out = await digestSendTestForEmail(env, email, {
      live: false,
      advanceState: body.advanceState === true,
    });
    return json(out, 200);
  } catch (e) {
    return json({ error: String(e?.message || e) }, 500);
  }
}

// GET /admin/desk/release/summary — the team's read-only view of owner decisions: counts by
// action and outcome, review states and whether the audit chain is intact. The private log
// is a separate owner-only route.
export async function handleAdminDeskReleaseSummary(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return privateJson({ error: "method not allowed" }, 405);
  if (!env.DB?.prepare) return privateJson({ error: "no-store" }, 503);
  try {
    return privateJson(await readDeskReleaseTeamSummary(env.DB), 200);
  } catch {
    return privateJson({ error: "no-store" }, 503);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function privateJson(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
}

// How many receipt bodies are fetched concurrently while resolving a page. The
// list() call names every candidate key up front, so gets need not be serial.
const SEARCH_ACTIVITY_GET_BATCH = 10;

// A filtered read must reach every retained execution that matches, so it scans
// past non-matching receipts up to a hard bound and reports where it stopped.
// An unfiltered read still costs exactly one page.
async function readSearchActivityPage(env, url) {
  const requestedLimit = Number(url.searchParams.get("limit") || SEARCH_ACTIVITY_DEFAULT_READ_LIMIT);
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
    ? Math.min(requestedLimit, SEARCH_ACTIVITY_MAX_READ_LIMIT)
    : SEARCH_ACTIVITY_DEFAULT_READ_LIMIT;
  const trafficClass = url.searchParams.get("traffic_class") === "developer"
    ? "developer"
    : "production";
  const prefix = trafficClass === "developer"
    ? SEARCH_ACTIVITY_DEVELOPER_KEY_PREFIX
    : SEARCH_ACTIVITY_KEY_PREFIX;

  const { filters, active, unsupported, invalid } = parseSearchActivityFilters(url.searchParams);
  const base = { filters, unsupported, invalid, limit, trafficClass };

  if (!env.ALERT_STATE) {
    return buildSearchActivityDeskModel({ ...base, available: false, unavailableReason: "no-store" });
  }
  if (unsupported.length || invalid.length) {
    return buildSearchActivityDeskModel({ ...base, available: false, unavailableReason: "unsupported-filter" });
  }

  const scanCeiling = active ? SEARCH_ACTIVITY_MAX_FILTER_SCAN : limit;
  const items = [];
  let scanned = 0;
  let scanComplete = true;
  try {
    const listed = await env.ALERT_STATE.list({ prefix, limit: scanCeiling });
    const keys = (listed.keys || []).slice(0, scanCeiling);
    for (let start = 0; start < keys.length && items.length < limit; start += SEARCH_ACTIVITY_GET_BATCH) {
      const batch = keys.slice(start, start + SEARCH_ACTIVITY_GET_BATCH);
      const bodies = await Promise.all(batch.map((key) => env.ALERT_STATE.get(key.name)));
      for (const body of bodies) {
        if (items.length >= limit) break;
        scanned += 1;
        let value = null;
        try { value = JSON.parse(body); } catch { /* skip */ }
        if (!value) continue;
        if (!matchesSearchActivityFilters(value, filters)) continue;
        items.push(value);
      }
    }
    // Complete means the read ran out of receipts rather than out of budget: the
    // store reported no more keys, the page never filled, and the scan ceiling was
    // never reached. Anything else is reported as possibly-truncated, because an
    // operator filtering by visitor must not read a short list as the whole story.
    scanComplete = listed.list_complete !== false
      && items.length < limit
      && scanned < scanCeiling;
  } catch {
    return buildSearchActivityDeskModel({ ...base, available: false, unavailableReason: "read-failed" });
  }

  return buildSearchActivityDeskModel({ ...base, items, scanned, scanComplete });
}

export const SEARCH_ACTIVITY_EXPORT_PATH = `${SEARCH_ACTIVITY_ADMIN_PATH}/export.jsonl`;

/**
 * The durable Session Timeline read, or null when the durable store is absent
 * (no D1 binding, or the telemetry migration not applied yet) or the operator
 * asked for the stored-receipt view — in which case the caller falls back to the
 * KV receipts exactly as before. A real read failure is reported, not hidden
 * behind the fallback.
 */
async function readSearchActivityDurable(env, url) {
  if (url.searchParams.get("source") === "receipts") return null;
  if (!env?.DB?.prepare) return null;
  const parsed = parseSearchSessionRequest(url.searchParams, {
    defaultLimit: WCW_SEARCH_SESSION_DEFAULT_LIMIT,
    maxLimit: WCW_SEARCH_SESSION_MAX_LIMIT,
  });
  const source = url.searchParams.get("source");
  if (source && !SEARCH_ACTIVITY_SOURCES.includes(source)) parsed.invalid.push("source");
  const base = {
    filters: parsed.filters,
    scope: parsed.scope,
    limit: parsed.limit,
    unsupported: parsed.unsupported,
    invalid: parsed.invalid,
  };
  if (parsed.unsupported.length || parsed.invalid.length) {
    return buildSearchSessionTimelineModel({ ...base, available: false, unavailableReason: "unsupported-filter" });
  }
  try {
    const page = await readWcwSearchSessionPage(env.DB, { filters: parsed.filters, scope: parsed.scope, limit: parsed.limit });
    const summary = await readWcwSearchSummary(env.DB, { filters: parsed.filters, scope: parsed.scope });
    return buildSearchSessionTimelineModel({ ...base, ...page, summary });
  } catch (error) {
    if (isMissingWcwTelemetryTable(error)) return null;
    return buildSearchSessionTimelineModel({ ...base, available: false, unavailableReason: "read-failed" });
  }
}

function durableSearchActivityResponse(model) {
  if (!model.available) {
    if (model.unavailable_reason === "unsupported-filter") {
      return json({
        error: "unsupported-filter",
        source: "durable",
        unsupported_filters: model.unsupported_filters,
        invalid_filters: model.invalid_filters,
        offered_filters: SEARCH_SESSION_FILTER_KEYS,
      }, 400);
    }
    return json({ error: model.unavailable_reason, source: "durable" }, 503);
  }
  return privateJson({
    schema: model.schema,
    source: model.source,
    traffic_class: model.traffic_class,
    surface: model.surface,
    limit: model.limit,
    filters: model.filters,
    offered_filters: SEARCH_SESSION_FILTER_KEYS,
    session_count: model.session_count,
    execution_count: model.execution_count,
    has_more: model.has_more,
    summary: model.summary,
    sessions: model.sessions,
  }, 200);
}

/**
 * GET /admin/search-activity/export.jsonl?key=… — incremental, ordered export of
 * the durable execution rows, each line carrying its interactions.
 *
 * FAIL CLOSED: 404 until ADMIN_KEY is set, 401 on a wrong key. Lines are ordered
 * ascending by `(received_at, execution_id)`. A mirror reads forward by passing
 * the last line's `received_at` and `execution_id` back as `since` and `after_id`
 * (also returned in the X-Search-Activity-Next-* headers); pages never overlap.
 * Default scope is production traffic on every surface; `traffic_class=all`
 * widens it explicitly. There is no KV fallback: the export is durable-only.
 */
export async function handleAdminSearchActivityExport(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const parsed = parseSearchActivityExportRequest(new URL(req.url).searchParams, {
    defaultLimit: WCW_SEARCH_EXPORT_DEFAULT_LIMIT,
    maxLimit: WCW_SEARCH_EXPORT_MAX_LIMIT,
  });
  if (parsed.unsupported.length || parsed.invalid.length) {
    return json({
      error: "unsupported-filter",
      unsupported_filters: parsed.unsupported,
      invalid_filters: parsed.invalid,
    }, 400);
  }
  if (!env?.DB?.prepare) return json({ error: "no-durable-store" }, 503);

  let page;
  try {
    let sinceAt = parsed.sinceAt;
    if (parsed.afterId && !sinceAt) {
      sinceAt = await readWcwExecutionReceivedAt(env.DB, parsed.afterId);
      if (!sinceAt) return json({ error: "unknown-cursor", invalid_filters: ["after_id"] }, 400);
    }
    page = await readWcwSearchExportPage(env.DB, {
      scope: parsed.scope,
      sinceAt,
      afterId: parsed.afterId,
      limit: parsed.limit,
    });
  } catch (error) {
    if (isMissingWcwTelemetryTable(error)) return json({ error: "no-durable-store" }, 503);
    return json({ error: "read-failed" }, 503);
  }

  const hasMore = page.executionRows.length > parsed.limit;
  const rows = page.executionRows.slice(0, parsed.limit);
  const lines = buildSearchActivityExportLines(rows, page.interactionRows);
  const last = rows.at(-1);
  const headers = {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Search-Activity-Count": String(lines.length),
    "X-Search-Activity-Has-More": hasMore ? "true" : "false",
    "X-Search-Activity-Traffic-Class": parsed.scope.trafficClass,
    "X-Search-Activity-Surface": parsed.scope.surface,
  };
  if (last) {
    headers["X-Search-Activity-Next-Since"] = last.received_at;
    headers["X-Search-Activity-Next-After-Id"] = last.execution_id;
  }
  const body = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  return new Response(body, { status: 200, headers });
}

// GET /admin/search-activity?key=… — private read model over recent search-execution
// receipts. FAIL CLOSED: 404 until ADMIN_KEY is set. Read-only, newest first, and
// bounded: receipt keys sort descending by time, so an unfiltered read touches exactly
// one page instead of scanning the namespace. Production and developer receipts live
// under disjoint prefixes, so developer activity is inspectable without ever being
// mixed into a production cut. Nothing here is served publicly or on /stats.
//
// Filters are the closed, receipt-backed vocabulary Product Activity offers; a query
// parameter outside it is rejected rather than ignored, so a mistyped filter can never
// be mistaken for an honest empty result. This is the same read the Desk section uses,
// which is why Desk and JSON cannot disagree about an execution.
export async function handleAdminSearchActivity(req, env) {
  const requestUrl = new URL(req.url);
  if (requestUrl.pathname === SEARCH_ACTIVITY_EXPORT_PATH) return handleAdminSearchActivityExport(req, env);
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);

  // Durable telemetry is the default read when its store exists; the stored
  // receipts stay reachable with source=receipts and remain the fallback.
  const durable = await readSearchActivityDurable(env, requestUrl);
  if (durable) return durableSearchActivityResponse(durable);
  requestUrl.searchParams.delete("source");

  const model = await readSearchActivityPage(env, requestUrl);
  if (!model.available) {
    if (model.unavailable_reason === "unsupported-filter") {
      return json({
        error: "unsupported-filter",
        unsupported_filters: model.unsupported_filters,
        invalid_filters: model.invalid_filters,
        offered_filters: SEARCH_ACTIVITY_FILTER_KEYS,
      }, 400);
    }
    return json({ error: model.unavailable_reason }, 503);
  }

  return privateJson({
    traffic_class: model.traffic_class,
    limit: model.limit,
    filters: model.filters,
    offered_filters: SEARCH_ACTIVITY_FILTER_KEYS,
    scanned: model.scanned,
    scan_complete: model.scan_complete,
    count: model.count,
    items: model.receipts,
  }, 200);
}

// POST /admin/digest-catchup?key=… — operator-triggered catch-up evaluation. Selects subs
// whose lastsent heartbeat lags by >= minLagDays (default 2), then enqueues owed identities.
// This endpoint never sends email or runs the delivery drain.
// Optional body: { minLagDays?: number, subKeys?: string[] }. FAIL CLOSED until ADMIN_KEY set.
export async function handleAdminDigestCatchUp(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  let opts = {};
  try {
    const body = await req.text();
    if (body) opts = JSON.parse(body);
  } catch { /* empty body is fine */ }

  const minLagDays = Number(opts.minLagDays) || 2;
  const subKeys = Array.isArray(opts.subKeys) ? opts.subKeys.filter((k) => typeof k === "string") : null;

  const result = await runCatchUpDigests(env, { minLagDays, subKeys });
  return json({
    mode: "catch_up",
    live: result.live,
    candidates: result.candidates,
    sentThisRun: result.sentThisRun,
    sentToday: result.sentToday,
    results: result.results.map((r) => ({
      sub: r.sub, lens: r.lens, action: r.action,
      new: r.new || 0, found: r.found || 0, enqueued: r.enqueued || 0, sent: false,
      capped: !!r.capped, error: r.error || null, zeroMatch: !!r.zeroMatch,
      status: r.status || null, complete: r.complete === true, sections: r.sections || [],
    })),
  }, 200);
}

// POST /admin/passport-ingest?key=… — operator-triggered PASSPort Public rebuild
// (product tables + dual-write source_records when the flag is on). Same path as
// the daily cron. FAIL CLOSED until ADMIN_KEY is set.
export async function handleAdminPassportIngest(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const result = await ingestPassportPublic(env);
  return json({ mode: "passport_ingest", ...result }, result.ok ? 200 : 502);
}

// GET /admin/passport-ingest-meta?key=… — D1 ingest-meta receipts without a
// publisher fetch. CI must not use POST /admin/passport-ingest as health proof.
export async function handleAdminPassportIngestMeta(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const meta = await readPassportIngestMeta(env);
  if (!meta.ok) return json({ mode: "passport_ingest_meta", ...meta }, 502);
  const receipts = passportReceiptsFromMeta(meta, {
    run_id: `passport-d1:${meta.ingested_at || meta.last_attempt_at || "unknown"}`,
  });
  return json({
    mode: "passport_ingest_meta",
    producer: "worker-d1-passport-ingest-meta",
    meta,
    receipts,
  }, 200);
}

// GET /admin/source-health-receipts?key=… — latest KV acquisition receipts.
// GET /admin/board-resolution-review?key=… — the community-board decision candidates that
// were read but NOT published to residents, with the reason each was held: a document that
// states no meeting date, a passage not read to the reviewed standard, an amendment recorded
// after the passage, or an address the board's own agenda and resolution spell differently.
// These never appear in site/ at all, so this is the only read of them. Read-only; fails
// closed with the rest of /admin/*.
export async function handleAdminBoardResolutionReview(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const url = new URL(req.url);
  const board = (url.searchParams.get("board") || "").trim().toLowerCase();
  const reason = (url.searchParams.get("reason") || "").trim();
  const held = boardResolutionReviewQueue.held_candidates.filter((row) => (
    (!board || row.board_id === board) && (!reason || row.held_reason === reason)
  ));
  return json({
    schema: boardResolutionReviewQueue.schema,
    reviewed_on: boardResolutionReviewQueue.reviewed_on,
    selection: { board: board || null, held_reason: reason || null },
    coverage: boardResolutionReviewQueue.coverage,
    documents: boardResolutionReviewQueue.documents,
    held_candidates: held,
  }, 200);
}

export async function handleAdminSourceHealthReceipts(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const receipts = await listSourceAcquisitionReceipts(env);
  return json({
    schema: "cityscroll.source_acquisition_receipt_set.v1",
    observed_at: new Date().toISOString(),
    receipts,
  }, 200);
}

function parseKvJson(raw) {
  if (!raw) return null;
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

/** GET /admin/council-discovery-health — operator population health, never public /stats. */
export async function handleAdminCouncilDiscoveryHealth(req, env) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  let upcoming = null;
  let shared = null;
  try {
    upcoming = parseKvJson(env?.ALERT_STATE ? await env.ALERT_STATE.get(UPCOMING_COUNCIL_MEETINGS_KV_KEY) : null);
  } catch {
    upcoming = null;
  }
  try {
    shared = parseKvJson(env?.ALERT_STATE ? await env.ALERT_STATE.get(HEARINGS_KV_KEY) : null);
  } catch {
    shared = null;
  }
  return json(councilDiscoveryHealth({
    upcomingView: upcoming,
    sharedModel: shared?.read_model || shared,
    now: new Date(),
  }), 200);
}

/**
 * POST /admin/recipient-suppressions/reconcile?key=…
 *
 * Pull the provider's complete current suppression export and fold it into the
 * D1 recipient_suppressions authority. Body: `{ "mode": "dry-run" | "apply" }`.
 * Default mode is dry-run. Receipts carry counts only — never addresses.
 * FAIL CLOSED: 404 until ADMIN_KEY; 503 without DB or RESEND_API_KEY.
 */
export async function handleAdminRecipientSuppressionsReconcile(req, env, {
  fetchImpl = globalThis.fetch,
  now = new Date(),
} = {}) {
  const auth = checkAdminKey(req, env);
  if (!auth.ok) return auth.res;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!env.DB) return json({ error: "no-store" }, 503);
  if (!env.RESEND_API_KEY) return json({ error: "resend-not-configured" }, 503);

  let body = {};
  try {
    const text = await req.text();
    if (text) body = JSON.parse(text);
  } catch {
    return json({ error: "invalid-json" }, 400);
  }
  const mode = body?.mode === "apply" ? "apply" : "dry-run";
  const authority = typeof body?.authority === "string" && body.authority
    ? body.authority
    : providerSuppressionAuthority(now);

  let receipt;
  try {
    receipt = await runProviderSuppressionReconcile(env, { mode, authority, fetchImpl, now });
  } catch (error) {
    return json({
      schema: "cityscroll.recipient-suppression-reconciliation.v1",
      mode,
      authority,
      status: "provider-error",
      error: String(error?.message || error).slice(0, 200),
      applied: false,
    }, 502);
  }
  if (receipt.status === "resend-not-configured") return json({ error: "resend-not-configured" }, 503);
  if (receipt.status === "db-unavailable") return json({ error: "no-store" }, 503);

  // A reconciliation that failed to apply (provider error, db write/read failure,
  // or a rejected authority) is an operational finding — route it through the ops
  // alert path. An ok receipt raises nothing. Counts only; no recipient named.
  if (receipt.status !== "ok") {
    try {
      await emitOpsAlertOnce(env, {
        guard: "recipient-suppression-freshness",
        stage: `reconcile-${receipt.status}`,
        fingerprint: `recipient-suppression-reconcile:${receipt.status}:${receipt.authority || "none"}`,
        subject: "CityScroll provider suppression reconciliation failed",
        findings: [`provider suppression reconciliation returned status ${receipt.status} for authority ${receipt.authority || "none"} in mode ${receipt.mode}`],
        first_seen: now.toISOString(),
        last_seen: now.toISOString(),
        now,
      });
    } catch { /* alerting is best-effort; the receipt below is authoritative */ }
  }

  const status = receipt.status === "ok" ? 200
    : receipt.status === "provider-error" || receipt.status === "db-apply-failed" || receipt.status === "db-read-failed"
      ? 502
      : 409;
  return json(receipt, status);
}
