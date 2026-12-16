// Read-only reconciliation of scheduled digest attempts.
//
// For each account and scheduled day this module answers one question from the delivery
// ledger and whatever provider evidence the caller already holds: was the edition accepted,
// is it uncertain, or was it missed. It is a diagnostic and nothing else.
//
//   - It imports nothing, so it cannot reach a mail transport, a queue or a key-value store.
//   - Its only database statement is one bounded SELECT over digest_outbox_deliveries.
//   - Provider evidence, pause state, hold state and the delivery watermark arrive as plain
//     data. Nothing here looks them up, and nothing here is called by a Worker route, a
//     scheduled handler or the digest sender.
//
// Three rules shape every transition:
//
//   1. Acceptance needs a receipt or positive provider evidence. A delivery watermark proves
//      only that a cursor moved, so it never yields `accepted`; on a day with no ledger row
//      it yields `uncertain`.
//   2. An ambiguous reservation is blocked. A reserved occasion with no receipt may or may
//      not have reached the provider, so it stays `uncertain` until evidence settles it.
//      Absent provider evidence is never read as proof that nothing was sent.
//   3. A missing receipt, a missing provider identifier, a bounce, a pause, a hold and a
//      quiet day are different facts and keep different states or reason codes.

export const DELIVERY_RECONCILIATION_SCHEMA = "delivery-reconciliation.v1";

export const ATTEMPT_STATES = Object.freeze([
  "accepted", "uncertain", "missed", "bounced", "paused", "held", "quiet",
]);

export const REASON_CODES = Object.freeze([
  // accepted
  "provider-confirmed",
  "ledger-receipt-with-provider-identifier",
  "provider-evidence-ledger-receipt-missing",
  // bounced
  "provider-bounced",
  // uncertain (blocked)
  "reservation-without-receipt",
  "missing-receipt",
  "missing-provider-identifier",
  "failure-indeterminate",
  "ledger-failed-provider-accepted",
  "provider-evidence-conflict",
  "unknown-ledger-status",
  "watermark-without-receipt",
  "hold-authority-unavailable",
  // missed
  "provider-rejected",
  "eligible-without-reservation",
  "no-attempt-recorded",
  // paused, held, quiet
  "subscriber-paused",
  "operator-quarantine",
  "provider-suppression",
  "operator-quarantine-and-provider-suppression",
  "nothing-eligible",
]);

export const MAX_SCHEDULED_DAYS = 90;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ACCEPTING_OUTCOMES = new Set(["accepted", "delivered"]);
const COMPLETED_STATUSES = new Set(["sent", "partial_error"]);
const HOLD_AUTHORITIES = Object.freeze(["operator-quarantine", "provider-suppression"]);

function text(value) {
  return value == null ? "" : String(value).trim();
}

function scheduledDays(days) {
  const list = Array.isArray(days) ? days.map(text) : [];
  if (!list.length || list.length > MAX_SCHEDULED_DAYS || list.some((day) => !DAY_PATTERN.test(day))) {
    throw new TypeError(`delivery reconciliation requires 1 to ${MAX_SCHEDULED_DAYS} scheduled day values as YYYY-MM-DD`);
  }
  return [...new Set(list)].sort();
}

/** The one statement this module issues: a bounded, parameterized read of the ledger. */
export function deliveryLedgerWindowQuery(dayCount) {
  const count = Number(dayCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_SCHEDULED_DAYS) {
    throw new TypeError(`delivery reconciliation requires 1 to ${MAX_SCHEDULED_DAYS} scheduled day values as YYYY-MM-DD`);
  }
  return `SELECT subscriber_id, scheduled_day, delivery_id, status, reserved_at, sent_at,
       provider_message_id, eligible_count, delivered_count, error_json
  FROM digest_outbox_deliveries
 WHERE scheduled_day IN (${Array.from({ length: count }, () => "?").join(", ")})
 ORDER BY subscriber_id ASC, scheduled_day ASC`;
}

/** Read the ledger rows for the given scheduled days. This function never writes. */
export async function readDeliveryLedgerWindow(db, days) {
  const window = scheduledDays(days);
  if (typeof db?.prepare !== "function") throw new TypeError("delivery reconciliation requires a database to read");
  const result = await db.prepare(deliveryLedgerWindowQuery(window.length)).bind(...window).all();
  return Array.isArray(result?.results) ? result.results : [];
}

function normalizeProviderEvidence(providerEvidence) {
  if (providerEvidence == null) return { status: "unavailable", events: [] };
  // Evidence is data the caller already holds. A callable is refused so this module can never
  // be handed a provider client to invoke.
  if (typeof providerEvidence !== "object" || Array.isArray(providerEvidence)) {
    throw new TypeError("provider evidence must be a plain record of already-collected events");
  }
  const available = providerEvidence.status === "available" && Array.isArray(providerEvidence.events);
  return { status: available ? "available" : "unavailable", events: available ? providerEvidence.events : [] };
}

// A provider event belongs to a ledger row when it carries the row's provider identifier or
// was submitted under the row's reservation key (the delivery id is the idempotency key).
function eventsForDelivery(delivery, evidence) {
  const deliveryId = text(delivery.delivery_id);
  const providerId = text(delivery.provider_message_id);
  return evidence.events.filter((item) => item && typeof item === "object" && (
    (providerId && text(item.provider_message_id) === providerId)
    || (deliveryId && text(item.idempotency_key) === deliveryId)
  ));
}

function evidenceReading(delivery, evidence) {
  if (evidence.status !== "available") return { reading: "unavailable" };
  const events = eventsForDelivery(delivery, evidence);
  if (!events.length) return { reading: "none" };
  const providerId = text(delivery.provider_message_id);
  const messageIds = new Set(events.map((item) => text(item.provider_message_id)).filter(Boolean));
  if (providerId) messageIds.add(providerId);
  if (messageIds.size > 1) return { reading: "conflict" };
  if (events.some((item) => item.outcome === "bounced")) return { reading: "bounced" };
  if (events.some((item) => ACCEPTING_OUTCOMES.has(item.outcome))) return { reading: "accepted" };
  return { reading: "none" };
}

// The sender records a refusal as `Resend <status>: <detail>`. Only a 4xx other than 408 and
// 409 is a definite refusal; a timeout, a conflict, a 5xx or an unreadable error may have
// followed provider acceptance.
function failureIsDefiniteRejection(errorJson) {
  let message = "";
  try { message = text(JSON.parse(errorJson)?.message); } catch { return false; }
  const match = message.match(/^Resend (\d{3}):/);
  if (!match) return false;
  const status = Number(match[1]);
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

function attempt(state, reasonCode, details = {}) {
  return {
    state,
    reason_code: reasonCode,
    blocked: state === "uncertain",
    ledger_status: details.ledgerStatus ?? "none",
    provider_identifier: details.providerIdentifier ?? "not-applicable",
    provider_evidence: details.providerEvidence ?? "not-applicable",
  };
}

function classifyLedgerRow(delivery, evidence) {
  const status = text(delivery.status);
  const { reading } = evidenceReading(delivery, evidence);
  const hasProviderId = Boolean(text(delivery.provider_message_id));
  const details = {
    ledgerStatus: status || "unknown",
    providerIdentifier: hasProviderId ? "present" : "missing",
    providerEvidence: reading,
  };
  const known = COMPLETED_STATUSES.has(status) || status === "reserved" || status === "failed";
  if (!known) return attempt("uncertain", "unknown-ledger-status", { ...details, ledgerStatus: "unknown" });
  if (reading === "conflict") return attempt("uncertain", "provider-evidence-conflict", details);
  if (reading === "bounced") return attempt("bounced", "provider-bounced", details);

  if (COMPLETED_STATUSES.has(status)) {
    if (reading === "accepted") {
      return attempt("accepted", hasProviderId ? "provider-confirmed" : "provider-evidence-ledger-receipt-missing", details);
    }
    if (!hasProviderId) return attempt("uncertain", "missing-provider-identifier", details);
    if (!text(delivery.sent_at)) return attempt("uncertain", "missing-receipt", details);
    return attempt("accepted", "ledger-receipt-with-provider-identifier", details);
  }

  if (status === "reserved") {
    if (reading === "accepted") return attempt("accepted", "provider-evidence-ledger-receipt-missing", details);
    return attempt("uncertain", "reservation-without-receipt", details);
  }

  // failed
  if (reading === "accepted") return attempt("uncertain", "ledger-failed-provider-accepted", details);
  if (failureIsDefiniteRejection(delivery.error_json)) return attempt("missed", "provider-rejected", details);
  return attempt("uncertain", "failure-indeterminate", details);
}

function classifyWithoutLedgerRow(scheduledDay, observation, watermarkDay) {
  const seen = observation && typeof observation === "object" ? observation : {};
  // Subscriber intent comes first: a paused account is never reported as a missed edition.
  if (seen.paused === true) return attempt("paused", "subscriber-paused");

  // Both hold authorities are read as separate facts; neither is collapsed into the other.
  if (seen.hold_lookup === "unavailable") return attempt("uncertain", "hold-authority-unavailable");
  const holds = HOLD_AUTHORITIES.filter((name) => Array.isArray(seen.holds) && seen.holds.includes(name));
  if (holds.length === 2) return attempt("held", "operator-quarantine-and-provider-suppression");
  if (holds.length === 1) return attempt("held", holds[0]);

  // Quiet is a recorded evaluation that found nothing to send, never an inference from absence.
  if (seen.evaluation === "quiet") return attempt("quiet", "nothing-eligible");

  // A watermark at or past the day says a cursor moved. With no ledger row there is no receipt,
  // so the edition is uncertain, not accepted.
  const mark = text(watermarkDay);
  if (DAY_PATTERN.test(mark) && mark >= scheduledDay) return attempt("uncertain", "watermark-without-receipt");

  if (seen.evaluation === "eligible") return attempt("missed", "eligible-without-reservation");
  return attempt("missed", "no-attempt-recorded");
}

/**
 * Classify one scheduled attempt for one account.
 *
 * `delivery` is the ledger row for that account and day, or null. `providerEvidence` is
 * `{ status: "available" | "unavailable", events: [{ provider_message_id, idempotency_key,
 * outcome: "accepted" | "delivered" | "bounced" }] }`. `observation` is what was recorded for
 * the day: `{ paused, holds, hold_lookup, evaluation: "quiet" | "eligible" }`.
 */
export function classifyScheduledAttempt({
  scheduledDay,
  delivery = null,
  providerEvidence = null,
  observation = null,
  watermarkDay = null,
} = {}) {
  const day = text(scheduledDay);
  if (!DAY_PATTERN.test(day)) throw new TypeError("delivery reconciliation requires a scheduled day as YYYY-MM-DD");
  // A ledger row outranks the day's observation and the watermark: once an occasion was
  // reserved, only a receipt or provider evidence can settle it.
  if (delivery) return classifyLedgerRow(delivery, normalizeProviderEvidence(providerEvidence));
  return classifyWithoutLedgerRow(day, observation, watermarkDay);
}

function emptyCounts(keys) {
  return Object.fromEntries(keys.map((key) => [key, 0]));
}

/** Build the per-account diagnostic from already-read ledger rows and supplied context. */
export function buildAccountDiagnostics({ days, accounts = [], deliveries = [], providerEvidence = null } = {}) {
  const window = scheduledDays(days);
  const evidence = normalizeProviderEvidence(providerEvidence);
  const wanted = new Set(window);

  const ledger = new Map();
  for (const row of Array.isArray(deliveries) ? deliveries : []) {
    const subscriberId = text(row?.subscriber_id);
    const day = text(row?.scheduled_day);
    if (!subscriberId || !wanted.has(day)) continue;
    if (!ledger.has(subscriberId)) ledger.set(subscriberId, new Map());
    ledger.get(subscriberId).set(day, row);
  }

  const context = new Map();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const subscriberId = text(account?.subscriber_id);
    if (subscriberId) context.set(subscriberId, account);
  }

  const subscriberIds = [...new Set([...context.keys(), ...ledger.keys()])].sort();
  const diagnosed = subscriberIds.map((subscriberId) => {
    const account = context.get(subscriberId) || {};
    const observations = account.observations && typeof account.observations === "object" ? account.observations : {};
    const attempts = window.map((day) => ({
      scheduled_day: day,
      ...classifyScheduledAttempt({
        scheduledDay: day,
        delivery: ledger.get(subscriberId)?.get(day) || null,
        providerEvidence: evidence,
        observation: observations[day] || null,
        watermarkDay: account.watermark_day ?? null,
      }),
    }));
    const counts = emptyCounts(ATTEMPT_STATES);
    for (const item of attempts) counts[item.state] += 1;
    return {
      subscriber_id: subscriberId,
      blocked: attempts.some((item) => item.blocked),
      counts,
      attempts,
    };
  });

  return {
    schema: DELIVERY_RECONCILIATION_SCHEMA,
    scheduled_days: window,
    provider_evidence: evidence.status,
    accounts: diagnosed,
  };
}

/**
 * The only projection meant for automation: counts and reason codes. It carries no account,
 * delivery or provider identifier, no address and no date.
 */
export function projectAutomationSummary(diagnostic) {
  const accounts = Array.isArray(diagnostic?.accounts) ? diagnostic.accounts : [];
  const byState = emptyCounts(ATTEMPT_STATES);
  const reasons = new Map();
  let total = 0;
  let blocked = 0;
  for (const account of accounts) {
    for (const item of Array.isArray(account.attempts) ? account.attempts : []) {
      if (!ATTEMPT_STATES.includes(item.state) || !REASON_CODES.includes(item.reason_code)) {
        throw new TypeError("delivery reconciliation summary accepts only known states and reason codes");
      }
      total += 1;
      if (item.blocked) blocked += 1;
      byState[item.state] += 1;
      reasons.set(item.reason_code, (reasons.get(item.reason_code) || 0) + 1);
    }
  }
  return {
    schema: DELIVERY_RECONCILIATION_SCHEMA,
    scheduled_days: Array.isArray(diagnostic?.scheduled_days) ? diagnostic.scheduled_days.length : 0,
    provider_evidence: diagnostic?.provider_evidence === "available" ? "available" : "unavailable",
    accounts: { total: accounts.length, blocked: accounts.filter((account) => account.blocked).length },
    attempts: {
      total,
      blocked,
      by_state: byState,
      by_reason: Object.fromEntries([...reasons.entries()].sort(([a], [b]) => a.localeCompare(b))),
    },
  };
}

/** Read the ledger window and build the per-account diagnostic. Read-only end to end. */
export async function diagnoseDeliveryReservations({ db, days, accounts = [], providerEvidence = null } = {}) {
  // Validate the supplied evidence before touching the database.
  normalizeProviderEvidence(providerEvidence);
  const deliveries = await readDeliveryLedgerWindow(db, days);
  return buildAccountDiagnostics({ days, accounts, deliveries, providerEvidence });
}

export const MAX_CHECKED_ACCOUNTS = 500;

// In order of precedence. `none` is reported only when every examined attempt is settled.
export const MISSED_RUN_STOP_CONDITIONS = Object.freeze([
  "recovery-hold-unreadable",
  "recovery-review-pending",
  "nothing-examined",
  "uncertain-attempts",
  "missed-runs",
  "none",
]);

/**
 * Read-only check of missed scheduled runs. A clean rehearsal describes today's sources and
 * says nothing about earlier editions, so the rehearsal status is echoed and never consulted:
 * a READY rehearsal with no recovery marker still reports every missed or uncertain attempt.
 *
 * The rehearsal status and the recovery hold reading arrive as plain data. The result holds
 * bounded counts, reason codes and one explicit stop condition; it carries no account,
 * delivery or provider identifier and it decides nothing. Delivery stays disabled either way.
 */
export async function checkMissedScheduledRuns({
  db, days, accounts = [], providerEvidence = null, rehearsalStatus = null, recoveryHoldStatus = null,
} = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (list.length > MAX_CHECKED_ACCOUNTS) {
    throw new TypeError(`missed-run check is limited to ${MAX_CHECKED_ACCOUNTS} accounts`);
  }
  const diagnostic = await diagnoseDeliveryReservations({ db, days, accounts: list, providerEvidence });
  if (diagnostic.accounts.length > MAX_CHECKED_ACCOUNTS) {
    throw new TypeError(`missed-run check is limited to ${MAX_CHECKED_ACCOUNTS} accounts`);
  }
  const summary = projectAutomationSummary(diagnostic);
  const hold = recoveryHoldStatus === "pending" || recoveryHoldStatus === "absent" ? recoveryHoldStatus : "unreadable";
  const found = new Set();
  if (hold === "unreadable") found.add("recovery-hold-unreadable");
  if (hold === "pending") found.add("recovery-review-pending");
  if (summary.attempts.total === 0) found.add("nothing-examined");
  if (summary.attempts.by_state.uncertain > 0) found.add("uncertain-attempts");
  if (summary.attempts.by_state.missed > 0) found.add("missed-runs");
  const conditions = MISSED_RUN_STOP_CONDITIONS.filter((condition) => found.has(condition));
  return {
    schema: DELIVERY_RECONCILIATION_SCHEMA,
    check: "missed-scheduled-runs",
    rehearsal: rehearsalStatus === "READY" ? "ready" : "not-ready",
    recovery_hold: hold,
    bounds: {
      scheduled_days: summary.scheduled_days,
      max_scheduled_days: MAX_SCHEDULED_DAYS,
      accounts: summary.accounts.total,
      max_accounts: MAX_CHECKED_ACCOUNTS,
    },
    provider_evidence: summary.provider_evidence,
    accounts: summary.accounts,
    attempts: summary.attempts,
    stop: {
      required: conditions.length > 0,
      condition: conditions[0] || "none",
      conditions,
    },
    delivery: "disabled",
  };
}
