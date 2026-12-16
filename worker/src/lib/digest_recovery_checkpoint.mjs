// Checkpointed, evaluation-only review of a missed-digest recovery.
//
// A run fixes one Monday edition and one observation cutoff, then evaluates each account
// through the offline recovery preview. Progress is one row per account, so an interrupted
// run repeats only the accounts that did not finish and a repeated queue message does no
// second evaluation.
//
// What this module cannot do is the point of it:
//
//   - It imports only the offline preview. It has no mail transport, no key-value store and
//     no signed link, and it never reads or writes the delivery ledger or the owed outbox.
//   - It needs the recovery review hold to be pending before it starts, fans out or
//     evaluates. It receives the hold reading as data and has no way to change it.
//   - It has no operation that marks an edition sent, acknowledges a run or approves
//     delivery, and the checkpoint tables have no status that could record one.
//
// Retries are owned by the checkpoint, not by queue redelivery. A failed account stays
// failed until the next bounded fan-out picks it up; other accounts are never held behind it.
import { previewWeeklyRecovery } from "./digest_recovery_preview.mjs";

export const DIGEST_RECOVERY_CHECKPOINT_SCHEMA = "digest-recovery-checkpoint.v1";
export const DIGEST_RECOVERY_JOB_TYPE = "recovery-evaluate";
export const MAX_RUN_ACCOUNTS = 500;
export const MAX_FAN_OUT = 100;
export const MAX_ACCOUNT_ATTEMPTS = 3;
export const CLAIM_TTL_MS = 10 * 60 * 1000;
export const MAX_ACCOUNT_ITEMS = 500;
export const MAX_OPEN_NOTICES = 5000;

export const ACCOUNT_STATUSES = Object.freeze(["pending", "claimed", "evaluated", "failed", "poisoned"]);
export const FAILURE_CODES = Object.freeze([
  "partial-evaluation", "source-capped", "observation-undated", "evaluation-error",
]);

const QUEUE_BATCH = 25;
const INSERT_BATCH = 50;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const RUN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;

class EvaluationFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function instant(value, label) {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(time)) throw new TypeError(`digest recovery checkpoint requires ${label}`);
  return new Date(time).toISOString();
}

// The review hold is the interlock that keeps live delivery stopped. Evaluation runs only
// underneath it: an absent, malformed or unreadable hold refuses the work.
function holdIsPending(pendingHold) {
  return pendingHold?.status === "pending";
}

function requireDatabase(db) {
  if (typeof db?.prepare !== "function" || typeof db?.batch !== "function") {
    throw new TypeError("digest recovery checkpoint requires a database");
  }
}

async function readRun(db, runId) {
  return db.prepare(`SELECT run_id, edition_day, observation_cutoff, total_count, created_at
    FROM digest_recovery_runs WHERE run_id = ?`).bind(runId).first();
}

export function isDigestRecoveryJob(body) {
  return Boolean(body) && typeof body === "object" && body.type === DIGEST_RECOVERY_JOB_TYPE;
}

/**
 * Create a run, or return the run a repeated start already created. The edition and the
 * cutoff are fixed by the first start; a later start that disagrees is refused.
 */
export async function startRecoveryRun({ db, pendingHold, runId, edition, cutoff, subscriberIds, now } = {}) {
  requireDatabase(db);
  if (!holdIsPending(pendingHold)) throw new Error("digest recovery evaluation requires a pending review hold");
  // The preview path is the gate. It validates the edition, and a held account must come
  // back with nothing to show before any account is queued.
  const probe = previewWeeklyRecovery({ eligible: false, holds: [], items: [] }, [], edition);
  if (probe.reason !== "held" || probe.ids.length || "html" in probe) {
    throw new Error("digest recovery preview gate failed");
  }
  if (!RUN_PATTERN.test(String(runId ?? ""))) throw new TypeError("digest recovery checkpoint requires a run id");
  const at = instant(now, "the current time");
  const fixedCutoff = instant(cutoff, "an observation cutoff");
  if (fixedCutoff > at) throw new TypeError("digest recovery observation cutoff cannot be in the future");
  const ids = [...new Set((Array.isArray(subscriberIds) ? subscriberIds : []).map(String))].sort();
  if (!ids.length || ids.length > MAX_RUN_ACCOUNTS || ids.some((id) => !ID_PATTERN.test(id))) {
    throw new TypeError(`digest recovery checkpoint requires 1 to ${MAX_RUN_ACCOUNTS} account ids`);
  }

  await db.prepare(`INSERT INTO digest_recovery_runs
      (run_id, edition_day, observation_cutoff, total_count, created_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`)
    .bind(runId, edition, fixedCutoff, ids.length, at).run();
  const run = await readRun(db, runId);
  if (!run || run.edition_day !== edition || run.observation_cutoff !== fixedCutoff
      || Number(run.total_count) !== ids.length) {
    throw new Error("digest recovery run is already fixed with a different edition, cutoff or account set");
  }
  const mismatch = "digest recovery run is already fixed with a different edition, cutoff or account set";
  const existing = (await db.prepare("SELECT subscriber_id FROM digest_recovery_accounts WHERE run_id = ?")
    .bind(runId).all()).results || [];
  const wanted = new Set(ids);
  if (existing.some((row) => !wanted.has(row.subscriber_id))) throw new Error(mismatch);
  // A start interrupted between the run row and its accounts is finished by the next start.
  for (let i = 0; i < ids.length; i += INSERT_BATCH) {
    await db.batch(ids.slice(i, i + INSERT_BATCH).map((id) => db.prepare(`INSERT INTO digest_recovery_accounts
        (run_id, subscriber_id, status, updated_at) VALUES (?, ?, 'pending', ?)
      ON CONFLICT(run_id, subscriber_id) DO NOTHING`).bind(runId, id, at)));
  }
  return readRecoveryRun({ db, runId, now: at });
}

// An account that used its attempts and is no longer owned becomes poisoned, so it leaves
// the retry set instead of being claimed again.
async function retireExhaustedAccounts(db, runId, at) {
  await db.prepare(`UPDATE digest_recovery_accounts
       SET status = 'poisoned', error_code = COALESCE(error_code, 'evaluation-error'),
           claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
     WHERE run_id = ? AND attempt_count >= ?
       AND (status = 'failed' OR (status = 'claimed' AND claim_expires_at <= ?))`)
    .bind(at, runId, MAX_ACCOUNT_ATTEMPTS, at).run();
}

/**
 * Queue one evaluation job for each account that still has work: never evaluated, failed
 * with attempts left, or claimed by a consumer whose claim ran out. Finished and poisoned
 * accounts are not queued again.
 */
export async function fanOutRecoveryRun({ db, queue, pendingHold, runId, now, limit = MAX_FAN_OUT } = {}) {
  requireDatabase(db);
  if (!holdIsPending(pendingHold)) throw new Error("digest recovery evaluation requires a pending review hold");
  if (typeof queue?.sendBatch !== "function") throw new Error("digest queue binding unavailable");
  const bound = Number(limit);
  if (!Number.isInteger(bound) || bound < 1 || bound > MAX_FAN_OUT) {
    throw new TypeError(`digest recovery fan-out is limited to 1 to ${MAX_FAN_OUT} accounts`);
  }
  const at = instant(now, "the current time");
  if (!await readRun(db, runId)) throw new Error("digest recovery run not found");
  await retireExhaustedAccounts(db, runId, at);
  const outstanding = `run_id = ? AND attempt_count < ?
       AND (status IN ('pending', 'failed') OR (status = 'claimed' AND claim_expires_at <= ?))`;
  const rows = (await db.prepare(`SELECT subscriber_id FROM digest_recovery_accounts
     WHERE ${outstanding} ORDER BY subscriber_id ASC LIMIT ?`)
    .bind(runId, MAX_ACCOUNT_ATTEMPTS, at, bound).all()).results || [];
  let enqueued = 0;
  for (let i = 0; i < rows.length; i += QUEUE_BATCH) {
    const batch = rows.slice(i, i + QUEUE_BATCH);
    await queue.sendBatch(batch.map((row) => ({
      body: { type: DIGEST_RECOVERY_JOB_TYPE, run_id: runId, subscriber_id: row.subscriber_id },
    })));
    enqueued += batch.length;
  }
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM digest_recovery_accounts WHERE ${outstanding}`)
    .bind(runId, MAX_ACCOUNT_ATTEMPTS, at).first();
  return { enqueued, remaining: Math.max(0, Number(total?.n || 0) - enqueued) };
}

/** Take ownership of one account's evaluation. Returns false when there is nothing to own. */
export async function claimRecoveryAccount({ db, runId, subscriberId, owner, now } = {}) {
  const at = instant(now, "the current time");
  const expires = new Date(Date.parse(at) + CLAIM_TTL_MS).toISOString();
  const result = await db.prepare(`UPDATE digest_recovery_accounts
       SET status = 'claimed', claim_owner = ?, claim_expires_at = ?,
           attempt_count = attempt_count + 1, updated_at = ?
     WHERE run_id = ? AND subscriber_id = ? AND attempt_count < ?
       AND (status IN ('pending', 'failed') OR (status = 'claimed' AND claim_expires_at <= ?))`)
    .bind(owner, expires, at, runId, subscriberId, MAX_ACCOUNT_ATTEMPTS, at).run();
  return Number(result?.meta?.changes || 0) === 1;
}

async function resultDigest(reason, ids) {
  const bytes = new TextEncoder().encode(JSON.stringify([reason, ids]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Inputs are plain data from the caller's loader. Anything the loader could not read in
// full is a failure for this account, never a short edition.
async function evaluateAccount(loadInputs, { subscriberId, edition, cutoff }) {
  const inputs = await loadInputs({ subscriberId, edition, cutoff });
  const account = inputs?.account;
  if (!account || typeof account !== "object" || inputs.complete !== true
      || !Array.isArray(account.items) || !Array.isArray(inputs.notices)) {
    throw new EvaluationFailure("partial-evaluation");
  }
  if (inputs.capped === true || account.items.length > MAX_ACCOUNT_ITEMS
      || inputs.notices.length > MAX_OPEN_NOTICES) {
    throw new EvaluationFailure("source-capped");
  }
  // The cutoff is fixed for the run, so a repeat sees the same items however late it runs.
  const items = [];
  for (const item of account.items) {
    const observed = Date.parse(item?.observedAt);
    if (!Number.isFinite(observed)) throw new EvaluationFailure("observation-undated");
    if (new Date(observed).toISOString() <= cutoff) items.push(item);
  }
  const preview = previewWeeklyRecovery({ ...account, items }, inputs.notices, edition);
  return {
    reason: preview.reason,
    previewCount: preview.ids.length,
    omittedCount: preview.omitted,
    digest: await resultDigest(preview.reason, preview.ids),
  };
}

/**
 * Evaluate one queued account. It resolves for every outcome that the checkpoint has
 * recorded or safely refused, so the caller acknowledges the message; it throws only when
 * the checkpoint itself could not be read or written.
 */
export async function consumeRecoveryJob({ db, job, pendingHold, loadInputs, owner, now } = {}) {
  const runId = String(job?.run_id ?? "");
  const subscriberId = String(job?.subscriber_id ?? "");
  if (!isDigestRecoveryJob(job) || !RUN_PATTERN.test(runId) || !ID_PATTERN.test(subscriberId)) {
    return { outcome: "refused", reason: "malformed-job" };
  }
  if (!holdIsPending(pendingHold)) return { outcome: "refused", reason: "review-hold-not-pending" };
  if (typeof loadInputs !== "function") return { outcome: "refused", reason: "inputs-unavailable" };
  requireDatabase(db);
  const run = await readRun(db, runId);
  if (!run) return { outcome: "refused", reason: "unknown-run" };

  const at = instant(now ?? new Date(), "the current time");
  const claimant = String(owner || crypto.randomUUID());
  if (!await claimRecoveryAccount({ db, runId, subscriberId, owner: claimant, now: at })) {
    await retireExhaustedAccounts(db, runId, at);
    return { outcome: "duplicate" };
  }

  const owned = "run_id = ? AND subscriber_id = ? AND status = 'claimed' AND claim_owner = ?";
  let evaluated;
  try {
    evaluated = await evaluateAccount(loadInputs, {
      subscriberId, edition: run.edition_day, cutoff: run.observation_cutoff,
    });
  } catch (error) {
    // Only a fixed code is kept. The raw message can carry account detail.
    const code = error instanceof EvaluationFailure ? error.code : "evaluation-error";
    const failed = await db.prepare(`UPDATE digest_recovery_accounts
         SET status = CASE WHEN attempt_count >= ? THEN 'poisoned' ELSE 'failed' END,
             error_code = ?, claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
       WHERE ${owned}`).bind(MAX_ACCOUNT_ATTEMPTS, code, at, runId, subscriberId, claimant).run();
    return Number(failed?.meta?.changes || 0) === 1
      ? { outcome: "failed", error_code: code } : { outcome: "superseded" };
  }
  const stored = await db.prepare(`UPDATE digest_recovery_accounts
       SET status = 'evaluated', outcome_reason = ?, preview_count = ?, omitted_count = ?,
           result_digest = ?, error_code = NULL, claim_owner = NULL, claim_expires_at = NULL,
           updated_at = ?
     WHERE ${owned}`).bind(evaluated.reason, evaluated.previewCount, evaluated.omittedCount,
    evaluated.digest, at, runId, subscriberId, claimant).run();
  return Number(stored?.meta?.changes || 0) === 1
    ? { outcome: "evaluated", reason: evaluated.reason } : { outcome: "superseded" };
}

/**
 * Counts only: no account id, address or item id. `complete` is true when every account was
 * evaluated. It reports progress and decides nothing; delivery stays disabled either way.
 */
export async function readRecoveryRun({ db, runId, now } = {}) {
  requireDatabase(db);
  const run = await readRun(db, runId);
  if (!run) return null;
  const at = instant(now ?? new Date(), "the current time");
  const rows = (await db.prepare(`SELECT status, outcome_reason, error_code, attempt_count, claim_expires_at
      FROM digest_recovery_accounts WHERE run_id = ?`).bind(runId).all()).results || [];
  const counts = Object.fromEntries(ACCOUNT_STATUSES.map((status) => [status, 0]));
  const reasons = {};
  const errors = {};
  let retryable = 0;
  for (const row of rows) {
    counts[row.status] += 1;
    if (row.status === "evaluated") reasons[row.outcome_reason] = (reasons[row.outcome_reason] || 0) + 1;
    if (row.status === "failed" || row.status === "poisoned") {
      errors[row.error_code] = (errors[row.error_code] || 0) + 1;
    }
    const expired = row.status === "claimed" && String(row.claim_expires_at) <= at;
    if (Number(row.attempt_count) < MAX_ACCOUNT_ATTEMPTS
        && (row.status === "pending" || row.status === "failed" || expired)) retryable += 1;
  }
  const total = Number(run.total_count);
  return {
    schema: DIGEST_RECOVERY_CHECKPOINT_SCHEMA,
    edition_day: run.edition_day,
    observation_cutoff: run.observation_cutoff,
    total,
    counts,
    retryable,
    by_reason: reasons,
    by_error: errors,
    complete: total > 0 && rows.length === total && counts.evaluated === total,
    delivery: "disabled",
  };
}
