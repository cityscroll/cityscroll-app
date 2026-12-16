#!/usr/bin/env node

/**
 * Single-writer generation fencing for D1 read-model publication.
 *
 * The core only knows an injected state store. A store must provide read(),
 * compareAndSet(expectedGeneration, nextState), and appendAudit(receipt).
 * compareAndSet is the publication boundary: a publisher that read an older
 * generation can never replace a state written by a competing publisher.
 *
 * The Wrangler adapter is intentionally thin. KV has no native compare-and-set,
 * so it uses a read, conditional put, and a read-back check. KV is also
 * eventually consistent: a read moments after a put can still return the value
 * the put replaced, and a later get from another PoP can keep serving that
 * older value for tens of seconds after this process already read its own write
 * back (Deploy worker 36872149742: claim confirmed gen 22, then
 * checkGenerationCommit's compareAndSet precondition read of
 * d1-publication:state:v1 still saw gen 21). Three rules keep the protocol
 * correct on such a store.
 *
 *  1. compareAndSet is read-your-writes. It polls after the put until the value
 *     it wrote is actually readable, so the next command in the deploy cannot
 *     read-modify-write a pre-put state. When the precondition read returns a
 *     generation older than expected, it also polls: that is the cross-PoP
 *     stale-read shape after a reclaim, not a competing writer.
 *  2. A holder's own view of its generation is monotonic. Each command records
 *     the state it confirmed in a per-run ledger, and a later command that reads
 *     an older status for the same generation, holder, and fingerprint writes
 *     forward from the ledger instead of regressing the fence.
 *  3. When the ledger confirms this holder already wrote generation G, a fresh
 *     KV read that still shows generation < G is treated as lag and polled —
 *     not as a fence by the prior holder. A newer generation or a same-generation
 *     different holder still fences immediately.
 *
 * Neither rule loosens the fence: a state belonging to a different generation or
 * holder always wins, and `abandoned` is terminal.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { SNAPSHOT_SCHEMA, watermarksFromSnapshot } from "./d1_delta_plan.mjs";
import { D1_GENERATION_FENCE_SCHEMA, D1_PUBLICATION_STATE_SCHEMA } from "./d1_deploy_fingerprint.mjs";
import { createWranglerInvoker } from "./lib/wrangler_exec.mjs";

export { D1_GENERATION_FENCE_SCHEMA };

export const D1_GENERATION_FENCE_KEY = "d1-publication:state:v1";
export const D1_GENERATION_FENCE_AUDIT_KEY_PREFIX = "d1-publication:audit:v1:";
export const D1_GENERATION_FENCE_AUDIT_SCHEMA = "cityscroll.d1-publication-generation-fence-audit.v1";
export const D1_GENERATION_FENCE_OUTCOME_SCHEMA = "cityscroll.d1-publication-generation-fence-outcome.v1";
export const DEFAULT_LEASE_MS = 10 * 60 * 1000;
/** Bound for polling a KV get that still serves a pre-put generation. */
export const DEFAULT_STALE_READ_WAIT_MS = 90_000;
export const DEFAULT_STALE_READ_POLL_MS = 3_000;

const STATUSES = new Set(["claimed", "accepted", "published", "abandoned"]);

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// A holder only ever moves its own generation forward: claimed -> accepted ->
// published. `abandoned` is terminal and ranks above every live status, so a
// local ledger can never talk a remote abandonment back into a live claim.
const STATUS_RANK = { claimed: 1, accepted: 2, published: 3, abandoned: 4 };

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function fail(message) {
  throw new Error(`d1 generation fence: ${message}`);
}

function requireString(value, field) {
  if (typeof value !== "string" || value.trim() === "") fail(`${field} must be a non-empty string`);
  return value;
}

function timestampMs(value, field) {
  const parsed = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(parsed)) fail(`${field} must be an ISO timestamp or milliseconds`);
  return parsed;
}

function isoTimestamp(value) {
  return new Date(timestampMs(value, "timestamp")).toISOString();
}

function nowMs(now) {
  return timestampMs(now ?? Date.now(), "now");
}

function generationOf(state) {
  return state?.generation ?? null;
}

function validateWatermarks(watermarks) {
  if (!watermarks || typeof watermarks !== "object" || Array.isArray(watermarks)) {
    fail("watermarks must be an object");
  }
  for (const [modelId, partitions] of Object.entries(watermarks)) {
    if (!partitions || typeof partitions !== "object" || Array.isArray(partitions)) {
      fail(`watermarks.${modelId} must be an object`);
    }
    for (const [partition, watermark] of Object.entries(partitions)) {
      if (watermark !== null && typeof watermark !== "string") {
        fail(`watermarks.${modelId}.${partition} must be a string or null`);
      }
    }
  }
  return watermarks;
}

export function validateFenceState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) fail("state must be an object");
  if (state.schema !== D1_GENERATION_FENCE_SCHEMA) fail("state has the wrong schema");
  if (!Number.isInteger(state.generation) || state.generation < 1) fail("state.generation must be a positive integer");
  if (!STATUSES.has(state.status)) fail(`state.status must be one of ${[...STATUSES].join(", ")}`);
  requireString(state.holder, "state.holder");
  if (!/^[a-f0-9]{64}$/.test(state.fingerprint || "")) fail("state.fingerprint must be a sha256 fingerprint");
  validateWatermarks(state.watermarks);
  if (state.lease_until !== null) timestampMs(state.lease_until, "state.lease_until");
  if (state.accepted_at !== null) timestampMs(state.accepted_at, "state.accepted_at");
  // Present only when this claim superseded a published baseline and has not
  // itself been accepted. Absent on older fence rows.
  if (Object.hasOwn(state, "baseline_generation") && state.baseline_generation != null) {
    if (!Number.isInteger(state.baseline_generation) || state.baseline_generation < 1 || state.baseline_generation >= state.generation) {
      fail("state.baseline_generation must be a positive integer below state.generation");
    }
  }
  if (Object.hasOwn(state, "recovery_scope") && state.recovery_scope != null) {
    const scope = state.recovery_scope;
    if (!scope || typeof scope !== "object") fail("state.recovery_scope must be an object");
    if (!/^[a-f0-9]{64}$/.test(scope.manifest_fingerprint || "")) fail("state.recovery_scope.manifest_fingerprint must be a sha256");
    if (!/^[a-f0-9]{64}$/.test(scope.input_revision || "")) fail("state.recovery_scope.input_revision must be a sha256");
    if (typeof scope.preserved_snapshot_key !== "string" || scope.preserved_snapshot_key.length === 0) {
      fail("state.recovery_scope.preserved_snapshot_key is required");
    }
  }
  if (Object.hasOwn(state, "pending_transaction") && state.pending_transaction != null) {
    const pending = state.pending_transaction;
    if (typeof pending.batch_id !== "string" || typeof pending.checkpoint_id !== "string") {
      fail("state.pending_transaction needs batch_id and checkpoint_id");
    }
  }
  return state;
}

function readState(store) {
  return Promise.resolve(store.read()).then((state) => {
    if (state == null) return null;
    return clone(validateFenceState(state));
  });
}

function expectedGeneration(state) {
  return state?.generation ?? null;
}

function requireStore(store) {
  for (const method of ["read", "compareAndSet", "appendAudit"]) {
    if (!store || typeof store[method] !== "function") fail(`store must provide ${method}()`);
  }
}

function active(state, atMs) {
  return state && (state.status === "claimed" || state.status === "accepted")
    && state.lease_until !== null && timestampMs(state.lease_until, "state.lease_until") > atMs;
}

function identityMatches(state, { generation, holder, fingerprint }) {
  return state?.generation === generation
    && state?.holder === holder
    && (fingerprint == null || state?.fingerprint === fingerprint);
}

/** A per-run record of the last state this holder confirmed it wrote. */
export function createMemoryLedger(initial = null) {
  let confirmed = clone(initial);
  return {
    read() { return clone(confirmed); },
    write(state) { confirmed = clone(state); },
  };
}

export function createFileLedger(path) {
  return {
    read() {
      if (!existsSync(path)) return null;
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch {
        // A ledger is an optimisation over the remote state, never an authority
        // of its own. An unreadable one degrades to "no local view", not a failure.
        return null;
      }
    },
    write(state) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
    },
  };
}

async function readLedger(ledger) {
  if (!ledger || typeof ledger.read !== "function") return null;
  const state = await Promise.resolve(ledger.read());
  if (state == null) return null;
  try {
    return clone(validateFenceState(state));
  } catch {
    return null;
  }
}

async function writeLedger(ledger, state) {
  if (!ledger || typeof ledger.write !== "function") return;
  await Promise.resolve(ledger.write(clone(state)));
}

function leaseMsOf(state) {
  return state.lease_until === null ? Number.POSITIVE_INFINITY : timestampMs(state.lease_until, "state.lease_until");
}

/**
 * The prior state to write forward from. A remote read that lags this holder's
 * own confirmed write would otherwise regress the fence — that is exactly how an
 * accepted generation came back as claimed and blocked its own completion. Only
 * a remote state with the same generation, holder, and fingerprint is eligible
 * for that repair, so a competing generation still fences this holder outright.
 */
function monotonicPrior(remote, confirmed, identity) {
  if (!remote || !confirmed) return remote;
  if (!identityMatches(remote, identity) || !identityMatches(confirmed, identity)) return remote;
  const remoteRank = STATUS_RANK[remote.status] ?? 0;
  const confirmedRank = STATUS_RANK[confirmed.status] ?? 0;
  if (confirmedRank !== remoteRank) return confirmedRank > remoteRank ? confirmed : remote;
  return leaseMsOf(confirmed) > leaseMsOf(remote) ? confirmed : remote;
}

function isOlderGeneration(remote, generation) {
  if (!Number.isInteger(generation)) return false;
  if (remote == null) return true;
  return Number.isInteger(remote.generation) && remote.generation < generation;
}

function isCompetingRemote(remote, identity) {
  if (!remote || !Number.isInteger(identity.generation)) return false;
  if (remote.generation > identity.generation) return true;
  return remote.generation === identity.generation && remote.holder !== identity.holder;
}

/**
 * KV get of d1-publication:state:v1 after this holder already confirmed a write
 * in the run ledger. An older generation is lag, not a fence — poll until our
 * identity is visible or a true competitor appears. Without a confirming ledger
 * entry the first read stands: we cannot invent ownership from silence.
 */
async function readStateForConfirmedHolder({
  store,
  ledger,
  identity,
  waitMs = DEFAULT_STALE_READ_WAIT_MS,
  pollMs = DEFAULT_STALE_READ_POLL_MS,
  sleep = defaultSleep,
}) {
  const confirmed = await readLedger(ledger);
  let remote = await readState(store);
  if (identityMatches(remote, identity) || isCompetingRemote(remote, identity)) {
    return remote;
  }
  if (!confirmed || !identityMatches(confirmed, identity)) {
    return remote;
  }
  if (!isOlderGeneration(remote, identity.generation)) {
    return remote;
  }
  for (let waited = 0; waited < waitMs; waited += pollMs) {
    await sleep(pollMs);
    remote = await readState(store);
    if (identityMatches(remote, identity) || isCompetingRemote(remote, identity)) {
      return remote;
    }
    if (!isOlderGeneration(remote, identity.generation)) {
      return remote;
    }
  }
  return remote;
}

/**
 * The published generation a not-yet-accepted claim must fall back to.
 * An accepted claim may already have written, so it is not a safe baseline.
 */
function publishedBaselineGeneration(prior) {
  if (!prior) return null;
  if (prior.status === "published" && Number.isInteger(prior.generation) && prior.generation >= 1) {
    return prior.generation;
  }
  if (prior.accepted_at == null && Number.isInteger(prior.baseline_generation) && prior.baseline_generation >= 1) {
    return prior.baseline_generation;
  }
  return null;
}

function claimState({ generation, holder, fingerprint, watermarks, now, leaseMs, baselineGeneration = null }) {
  return {
    schema: D1_GENERATION_FENCE_SCHEMA,
    status: "claimed",
    generation,
    holder,
    lease_until: isoTimestamp(now + leaseMs),
    fingerprint,
    watermarks: clone(watermarks),
    accepted_at: null,
    ...(Number.isInteger(baselineGeneration) ? { baseline_generation: baselineGeneration } : {}),
  };
}

async function conditionalClaim({ store, ledger, prior, holder, fingerprint, watermarks, now, leaseMs, reclaim }) {
  const generation = (prior?.generation ?? 0) + 1;
  const next = claimState({
    generation, holder, fingerprint, watermarks, now, leaseMs,
    baselineGeneration: publishedBaselineGeneration(prior),
  });
  const won = await store.compareAndSet(expectedGeneration(prior), next);
  if (!won) {
    const observed = await readState(store);
    return {
      result: "lost-race",
      claimed: false,
      retry: true,
      generation: observed?.generation ?? null,
      state: observed,
    };
  }

  let audit = null;
  if (reclaim && prior) {
    audit = {
      schema: D1_GENERATION_FENCE_AUDIT_SCHEMA,
      event: "stale_claim_reclaimed",
      observed_at: isoTimestamp(now),
      abandoned_claim: {
        generation: prior.generation,
        holder: prior.holder,
        lease_until: prior.lease_until,
        fingerprint: prior.fingerprint,
        watermarks: clone(prior.watermarks),
        accepted_at: prior.accepted_at,
      },
      reclaimed_by: { generation, holder },
    };
    await store.appendAudit(audit);
  }
  await writeLedger(ledger, next);
  return { result: reclaim ? "reclaimed" : "claimed", claimed: true, retry: false, generation, state: next, audit };
}

// The recovery runner may disappear before it can check a D1 transaction
// marker. Elapsed time cannot prove that the write never reached D1. Only
// completion or explicit abandonment after reconciliation releases this hold.
function refuseUnresolvedRecovery(prior, atMs) {
  if (prior?.status === "accepted" && prior.recovery === true && !active(prior, atMs)) {
    fail("recovery reconciliation required before reclaiming this generation");
  }
}

function sameRecoveryScope(left, right) {
  return left?.manifest_fingerprint === right?.manifest_fingerprint
    && left?.input_revision === right?.input_revision
    && left?.preserved_snapshot_key === right?.preserved_snapshot_key;
}

function pendingIdentity(batch) {
  if (!batch?.batch_id || !batch?.checkpoint_id) fail("pending transaction needs batch_id and checkpoint_id");
  return {
    batch_id: batch.batch_id,
    checkpoint_id: batch.checkpoint_id,
    model_id: batch.model_id,
    partition: batch.partition,
    ordinal: batch.ordinal,
  };
}

/**
 * Record the single in-flight recovery transaction on the fence before its
 * remote command starts. Lease expiry alone cannot prove the command finished.
 */
export async function noteRecoveryPending({
  store, ledger = null, generation, holder, fingerprint, batch, now = Date.now(),
}) {
  requireStore(store);
  const atMs = nowMs(now);
  const identity = { generation, holder, fingerprint };
  const prior = await readState(store);
  if (!identityMatches(prior, identity) || prior.recovery !== true || !active(prior, atMs)) {
    return { noted: false, reason: "recovery lease is not held", state: prior };
  }
  const next = { ...prior, pending_transaction: pendingIdentity(batch) };
  const noted = await store.compareAndSet(prior.generation, next);
  if (!noted) return { noted: false, reason: "concurrent recovery claim", state: await readState(store) };
  await writeLedger(ledger, next);
  return { noted: true, state: next };
}

/** Clear the in-flight marker only after the matching durable checkpoint is proved. */
export async function clearRecoveryPending({
  store, ledger = null, generation, holder, fingerprint, batch, now = Date.now(),
}) {
  requireStore(store);
  const identity = { generation, holder, fingerprint };
  const prior = await readState(store);
  if (!identityMatches(prior, identity)) return { cleared: false, reason: "generation not held", state: prior };
  if (!prior.pending_transaction) return { cleared: true, state: prior };
  if (prior.pending_transaction.checkpoint_id !== batch?.checkpoint_id) {
    return { cleared: false, reason: "pending transaction does not match the proved marker", state: prior };
  }
  const next = { ...prior, pending_transaction: null };
  const cleared = await store.compareAndSet(prior.generation, next);
  if (!cleared) return { cleared: false, reason: "concurrent recovery claim", state: await readState(store) };
  await writeLedger(ledger, next);
  return { cleared: true, state: next };
}

/**
 * One serialized successor may continue an expired accepted recovery when the
 * manifest, input revision, and preserved snapshot all match and any in-flight
 * transaction is positively proved. Unknown outcomes stay fenced.
 */
export async function convergeRecoverySuccessor({
  store, ledger = null, holder, fingerprint, recoveryScope, now = Date.now(), leaseMs = DEFAULT_LEASE_MS,
  pendingResolved = false, disposition = null, requestedGeneration = null,
}) {
  requireStore(store);
  requireString(holder, "holder");
  if (!/^[a-f0-9]{64}$/.test(fingerprint || "")) fail("fingerprint must be a sha256 fingerprint");
  if (!recoveryScope || !sameRecoveryScope(recoveryScope, recoveryScope)) fail("missing recovery proof");
  if (!/^[a-f0-9]{64}$/.test(recoveryScope.manifest_fingerprint || "") || !/^[a-f0-9]{64}$/.test(recoveryScope.input_revision || "")) {
    fail("missing recovery proof");
  }
  if (typeof recoveryScope.preserved_snapshot_key !== "string" || recoveryScope.preserved_snapshot_key.length === 0) {
    fail("missing preserved snapshot");
  }
  const atMs = nowMs(now);
  const prior = await readState(store);
  if (!prior || prior.recovery !== true || prior.status !== "accepted") {
    fail("missing recovery proof");
  }
  if (Number.isInteger(requestedGeneration) && prior.generation !== requestedGeneration) {
    fail("stale generation");
  }
  if (prior.generation && Number.isInteger(requestedGeneration) && requestedGeneration > prior.generation) {
    fail("stale generation");
  }
  if (active(prior, atMs)) {
    if (prior.holder === holder) return { result: "held", claimed: true, resumed: false, generation: prior.generation, state: prior };
    fail("concurrent recovery claim");
  }
  if (prior.fingerprint !== fingerprint) fail("changed input revision");
  if (!prior.recovery_scope) fail("missing recovery proof");
  if (!sameRecoveryScope(prior.recovery_scope, recoveryScope)) fail("changed input revision");
  if (disposition === "killed" && !pendingResolved) fail("killed runner without proof of the in-flight transaction");
  if (prior.pending_transaction && !pendingResolved) fail("pending remote transaction");
  const next = {
    ...prior,
    holder,
    lease_until: isoTimestamp(atMs + leaseMs),
    pending_transaction: null,
    recovery_scope: prior.recovery_scope,
    successor_of: prior.holder,
  };
  const resumed = await store.compareAndSet(prior.generation, next);
  if (!resumed) fail("concurrent recovery claim");
  await writeLedger(ledger, next);
  await store.appendAudit({
    schema: D1_GENERATION_FENCE_AUDIT_SCHEMA,
    event: "recovery_successor",
    observed_at: isoTimestamp(atMs),
    generation: prior.generation,
    previous_holder: prior.holder,
    holder,
    preserved_snapshot_key: prior.recovery_scope.preserved_snapshot_key,
  });
  return { result: "resumed", claimed: true, resumed: true, generation: prior.generation, state: next };
}

/** Claim the next generation, or return a safe busy/lost-race result. */
export async function claimGeneration({
  store, ledger = null, holder, fingerprint, watermarks, now = Date.now(), leaseMs = DEFAULT_LEASE_MS,
  recoveryResume = false, recoveryScope = null, pendingResolved = false, disposition = null,
}) {
  requireStore(store);
  requireString(holder, "holder");
  if (!/^[a-f0-9]{64}$/.test(fingerprint || "")) fail("fingerprint must be a sha256 fingerprint");
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) fail("leaseMs must be a positive integer");
  validateWatermarks(watermarks);
  const atMs = nowMs(now);
  const prior = await readState(store);
  if (recoveryResume && prior?.status === "accepted" && prior.recovery === true && !active(prior, atMs)) {
    return convergeRecoverySuccessor({
      store, ledger, holder, fingerprint, recoveryScope, now: atMs, leaseMs,
      pendingResolved, disposition, requestedGeneration: prior.generation,
    });
  }
  refuseUnresolvedRecovery(prior, atMs);
  if (active(prior, atMs)) {
    return { result: "busy", claimed: false, retry: true, generation: prior.generation, state: prior };
  }
  return conditionalClaim({ store, ledger, prior, holder, fingerprint, watermarks, now: atMs, leaseMs, reclaim: prior?.status === "claimed" || prior?.status === "accepted" });
}

/** Reclaim only an expired claim; never removes or resets the fence state. */
export async function reclaimGeneration({ store, ledger = null, holder, fingerprint, watermarks, now = Date.now(), leaseMs = DEFAULT_LEASE_MS }) {
  requireStore(store);
  requireString(holder, "holder");
  if (!/^[a-f0-9]{64}$/.test(fingerprint || "")) fail("fingerprint must be a sha256 fingerprint");
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) fail("leaseMs must be a positive integer");
  validateWatermarks(watermarks);
  const atMs = nowMs(now);
  const prior = await readState(store);
  refuseUnresolvedRecovery(prior, atMs);
  if (!prior || !(prior.status === "claimed" || prior.status === "accepted") || active(prior, atMs)) {
    return { result: "not-reclaimable", claimed: false, retry: Boolean(active(prior, atMs)), generation: prior?.generation ?? null, state: prior };
  }
  return conditionalClaim({ store, ledger, prior, holder, fingerprint, watermarks, now: atMs, leaseMs, reclaim: true });
}

/** Renew a live lease without changing its generation identity. */
export async function renewGeneration({
  store, ledger = null, generation, holder, fingerprint, now = Date.now(), leaseMs = DEFAULT_LEASE_MS,
  staleReadWaitMs = DEFAULT_STALE_READ_WAIT_MS, staleReadPollMs = DEFAULT_STALE_READ_POLL_MS, sleep = defaultSleep,
}) {
  requireStore(store);
  requireString(holder, "holder");
  const atMs = nowMs(now);
  const identity = { generation, holder, fingerprint };
  const remote = await readStateForConfirmedHolder({
    store, ledger, identity, waitMs: staleReadWaitMs, pollMs: staleReadPollMs, sleep,
  });
  if (!identityMatches(remote, identity)) {
    return { result: "fenced", renewed: false, fenced: true, state: remote };
  }
  // A renewal extends a lease. It must never be the write that walks this
  // holder's own status back down the ladder.
  const prior = monotonicPrior(remote, await readLedger(ledger), identity);
  if (!active(prior, atMs)) return { result: "expired", renewed: false, fenced: true, state: prior };
  const next = { ...prior, lease_until: isoTimestamp(atMs + leaseMs) };
  const renewed = await store.compareAndSet(prior.generation, next);
  if (!renewed) return { result: "lost-race", renewed: false, fenced: true, state: await readState(store) };
  await writeLedger(ledger, next);
  return { result: "renewed", renewed: true, fenced: false, state: next };
}

/** Mark a failed holder abandoned, leaving the state and an audit receipt intact. */
export async function abandonGeneration({
  store, ledger = null, generation, holder, fingerprint, now = Date.now(),
  staleReadWaitMs = DEFAULT_STALE_READ_WAIT_MS, staleReadPollMs = DEFAULT_STALE_READ_POLL_MS, sleep = defaultSleep,
}) {
  requireStore(store);
  const atMs = nowMs(now);
  const identity = { generation, holder, fingerprint };
  const prior = await readStateForConfirmedHolder({
    store, ledger, identity, waitMs: staleReadWaitMs, pollMs: staleReadPollMs, sleep,
  });
  if (!identityMatches(prior, identity)) {
    return { result: "fenced", abandoned: false, fenced: true, state: prior };
  }
  const next = { ...prior, status: "abandoned", lease_until: isoTimestamp(atMs) };
  const abandoned = await store.compareAndSet(prior.generation, next);
  if (!abandoned) return { result: "lost-race", abandoned: false, fenced: true, state: await readState(store) };
  const audit = {
    schema: D1_GENERATION_FENCE_AUDIT_SCHEMA,
    event: "claim_abandoned",
    observed_at: isoTimestamp(atMs),
    abandoned_claim: {
      generation: prior.generation, holder: prior.holder, lease_until: prior.lease_until,
      fingerprint: prior.fingerprint, watermarks: clone(prior.watermarks), accepted_at: prior.accepted_at,
    },
  };
  await store.appendAudit(audit);
  await writeLedger(ledger, next);
  return { result: "abandoned", abandoned: true, fenced: false, state: next, audit };
}

/**
 * A durable, machine-readable record of one fence decision at a write boundary.
 *
 * A rejection names both generations: the one the caller carries and the one the
 * store already holds. That pair is the whole diagnosis of an out-of-order
 * publication, so it belongs in the receipt rather than only in a log line.
 */
export function fenceOutcome({ result, reason, generation = null, holder = null, state = null, observedAt = Date.now() }) {
  return {
    schema: D1_GENERATION_FENCE_OUTCOME_SCHEMA,
    result,
    reason,
    observed_at: isoTimestamp(observedAt),
    generation,
    holder,
    stale_generation: result === "rejected" ? generation : null,
    current_generation: state?.generation ?? null,
    current_holder: state?.holder ?? null,
    current_status: state?.status ?? null,
  };
}

/**
 * Re-check and accept the fence immediately before the first D1 SQL command.
 * The CAS changes claimed -> accepted, so a newer accepted generation fences
 * every older holder at this exact boundary.
 *
 * The fence is monotonic by generation number, not merely by identity. A caller
 * whose generation is below the one the store already holds is stale by
 * definition and is rejected outright: no local ledger, lease, or retry can talk
 * it back into a committable state. Every result carries an `outcome` record so
 * the decision — and, on a rejection, both generation numbers — survives in the
 * caller's receipt.
 */
export async function checkGenerationCommit({
  recovery = false,
  recoveryScope = null,
  store, ledger = null, generation, holder, fingerprint, now = Date.now(),
  staleReadWaitMs = DEFAULT_STALE_READ_WAIT_MS, staleReadPollMs = DEFAULT_STALE_READ_POLL_MS, sleep = defaultSleep,
}) {
  requireStore(store);
  const atMs = nowMs(now);
  const identity = { generation, holder, fingerprint };
  const remote = await readStateForConfirmedHolder({
    store, ledger, identity, waitMs: staleReadWaitMs, pollMs: staleReadPollMs, sleep,
  });
  const reject = (reason, state) => ({
    result: "fenced",
    committable: false,
    fenced: true,
    stale: reason === "stale_generation",
    current_generation: state?.generation ?? null,
    outcome: fenceOutcome({ result: "rejected", reason, generation, holder, state, observedAt: atMs }),
    state,
  });

  if (remote && Number.isInteger(generation) && remote.generation > generation) {
    return reject("stale_generation", remote);
  }
  if (!identityMatches(remote, identity)) {
    return reject("generation_not_held", remote);
  }
  const prior = monotonicPrior(remote, await readLedger(ledger), identity);
  if (!(prior.status === "claimed" || prior.status === "accepted") || !active(prior, atMs)) {
    return { ...reject("lease_expired", prior), result: "expired" };
  }
  const accept = (state) => ({
    result: "accepted",
    committable: true,
    fenced: false,
    stale: false,
    current_generation: state.generation,
    outcome: fenceOutcome({ result: "accepted", reason: "generation_held", generation, holder, state, observedAt: atMs }),
    state,
  });
  if (recovery && recoveryScope && prior.recovery_scope && !sameRecoveryScope(prior.recovery_scope, recoveryScope)) {
    return reject("recovery_input_changed", prior);
  }
  if (prior.status === "accepted" && (!recovery || prior.recovery === true)) {
    await writeLedger(ledger, prior);
    return accept(prior);
  }
  const next = {
    ...prior,
    status: "accepted",
    accepted_at: isoTimestamp(atMs),
    ...(recovery ? {
      recovery: true,
      ...(recoveryScope || prior.recovery_scope ? { recovery_scope: prior.recovery_scope || recoveryScope } : {}),
    } : {}),
  };
  const accepted = await store.compareAndSet(prior.generation, next);
  if (!accepted) return reject("lost_race", await readState(store));
  await writeLedger(ledger, next);
  return accept(next);
}

/** Record successful SQL publication while preserving the accepted generation. */
export async function completeGeneration({
  store, ledger = null, generation, holder, fingerprint, now = Date.now(),
  staleReadWaitMs = DEFAULT_STALE_READ_WAIT_MS, staleReadPollMs = DEFAULT_STALE_READ_POLL_MS, sleep = defaultSleep,
}) {
  requireStore(store);
  const identity = { generation, holder, fingerprint };
  const remote = await readStateForConfirmedHolder({
    store, ledger, identity, waitMs: staleReadWaitMs, pollMs: staleReadPollMs, sleep,
  });
  if (!identityMatches(remote, identity)) {
    return { result: "fenced", completed: false, fenced: true, state: remote };
  }
  // The acceptance this run confirmed for itself counts even if the remote read
  // has not caught up to it yet; a state owned by anyone else never does.
  const prior = monotonicPrior(remote, await readLedger(ledger), identity);
  if (prior.status !== "accepted") {
    return { result: "fenced", completed: false, fenced: true, state: prior };
  }
  const next = { ...prior, status: "published", lease_until: null, accepted_at: prior.accepted_at || isoTimestamp(now) };
  const completed = await store.compareAndSet(prior.generation, next);
  if (!completed) return { result: "fenced", completed: false, fenced: true, state: await readState(store) };
  await writeLedger(ledger, next);
  return { result: "published", completed: true, fenced: false, state: next };
}

/** Small deterministic fixture store used by tests and local rehearsals. */
export function createMemoryStateStore(initial = null) {
  let state = clone(initial);
  const audits = [];
  return {
    async read() { return clone(state); },
    async compareAndSet(expected, next) {
      if (generationOf(state) !== expected) return false;
      state = clone(next);
      return true;
    },
    async appendAudit(receipt) { audits.push(clone(receipt)); },
    get audits() { return clone(audits); },
  };
}

/**
 * Adapter for the Wrangler KV commands used by the deploy workflow.
 * `run` may be injected by a fixture; production uses npx Wrangler and the
 * existing ALERT_STATE binding. KV contention is surfaced as lost-race.
 */
export function createWranglerKvStore({
  key = D1_GENERATION_FENCE_KEY,
  binding = "ALERT_STATE",
  config = "worker/wrangler.toml",
  remote = true,
  wranglerVersion = "4.126.0",
  run = null,
  readAfterWriteMs = 90_000,
  readAfterWritePollMs = 3_000,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  const invoke = run || createWranglerInvoker({ wranglerVersion });
  const common = ["kv", "key", "--binding", binding, ...(remote ? ["--remote"] : []), "--config", config];
  const read = async () => {
    try {
      const result = await invoke([...common.slice(0, 2), "get", key, "--text", ...common.slice(2)]);
      const raw = String(result?.stdout ?? result ?? "").trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      // d1-01 stored only a published fingerprint. It is a valid prior
      // publication for the gate, but not a live generation claim to fence.
      return parsed?.schema === D1_PUBLICATION_STATE_SCHEMA ? null : parsed;
    } catch (error) {
      const details = `${error?.stderr || ""} ${error?.message || ""}`.toLowerCase();
      if (details.includes("not found") || details.includes("does not exist") || details.includes("missing")) return null;
      throw error;
    }
  };
  const putKey = async (targetKey, value) => {
    await invoke([...common.slice(0, 2), "put", targetKey, JSON.stringify(value), ...common.slice(2)]);
  };
  // The write is only committed once it is readable. Matching generation, holder,
  // and fingerprint is not enough: those are identical across a claim, its
  // acceptance, and its renewals, so a stale read of an earlier step in the same
  // generation used to pass as confirmation of a later one.
  const observedAsWritten = (observed, next) => observed?.generation === next.generation
    && observed?.holder === next.holder
    && observed?.fingerprint === next.fingerprint
    && observed?.status === next.status
    && (observed?.lease_until ?? null) === (next.lease_until ?? null);

  return {
    read,
    async compareAndSet(expected, next) {
      // Precondition read. A generation older than expected is the cross-PoP
      // stale-read shape after a reclaim already confirmed expected in this run
      // (see Deploy worker 36872149742): poll rather than treating it as lost.
      // A newer generation is a real competitor and fails immediately.
      let current = await read();
      for (let waited = 0; ; ) {
        const currentGen = current?.generation ?? null;
        if (currentGen === expected) break;
        if (currentGen != null && expected != null && currentGen > expected) return false;
        if (waited >= readAfterWriteMs) return false;
        await sleep(readAfterWritePollMs);
        waited += readAfterWritePollMs;
        current = await read();
      }
      await putKey(key, next);
      // KV is eventually consistent, so poll until this process can read its own
      // write back. Returning before then lets the next fence command in the
      // deploy read-modify-write a state that predates this put.
      for (let waited = 0; ; waited += readAfterWritePollMs) {
        if (observedAsWritten(await read(), next)) return true;
        if (waited >= readAfterWriteMs) return false;
        await sleep(readAfterWritePollMs);
      }
    },
    async appendAudit(receipt) {
      const generation = receipt?.reclaimed_by?.generation ?? receipt?.abandoned_claim?.generation ?? "unknown";
      await putKey(`${D1_GENERATION_FENCE_AUDIT_KEY_PREFIX}${generation}`, receipt);
    },
  };
}

export function fileStore(path) {
  let state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  return {
    async read() { return clone(state); },
    async compareAndSet(expected, next) {
      if ((state?.generation ?? null) !== expected) return false;
      state = clone(next);
      writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
      return true;
    },
    async appendAudit(receipt) { return receipt; },
  };
}

// A bare `--flag` is a boolean, not a flag that swallows the next token. Consuming
// the next token unconditionally made `--remote --config worker/wrangler.toml` read as
// remote="--config", left config on its silent default, and then rejected the real path
// as a positional. Only a token that is not itself a flag can be a value.
export function parseArgs(argv) {
  const args = { command: argv[2] };
  for (let index = 3; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) fail(`unknown argument ${argument}`);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      args[argument.slice(2)] = "true";
    } else {
      args[argument.slice(2)] = next;
      index += 1;
    }
  }
  return args;
}

function required(args, name) {
  if (!args[name]) fail(`missing --${name}`);
  return args[name];
}

function ledgerFromArgs(args) {
  return args.ledger ? createFileLedger(args.ledger) : null;
}

function storeFromArgs(args) {
  if (args["state-file"]) return fileStore(args["state-file"]);
  return createWranglerKvStore({
    key: args.key || D1_GENERATION_FENCE_KEY,
    binding: args.binding || "ALERT_STATE",
    config: args.config || "worker/wrangler.toml",
    remote: args.remote !== "false",
    wranglerVersion: args["wrangler-version"] || "4.126.0",
  });
}

function writeOutput(path, value) {
  if (path) writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  else process.stdout.write(`${JSON.stringify(value)}\n`);
}

function writeGithubOutput(path, values) {
  if (!path) return;
  writeFileSync(path, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""), { flag: "a" });
}

async function main(argv) {
  const args = parseArgs(argv);
  const store = storeFromArgs(args);
  const ledger = ledgerFromArgs(args);
  let result;
  if (args.command === "claim") {
    const snapshot = JSON.parse(readFileSync(required(args, "snapshot"), "utf8"));
    if (snapshot.schema !== SNAPSHOT_SCHEMA) fail("snapshot has the wrong schema");
    let recoveryScope = null;
    let pendingResolved = false;
    if (args["resume-successor"] === true || args["resume-successor"] === "true") {
      const prior = await store.read();
      if (prior?.recovery === true) {
        if (!prior.recovery_scope?.preserved_snapshot_key) fail("missing recovery proof");
        const { recoveryScopeForSnapshot } = await import("./d1_production_delta.mjs");
        recoveryScope = recoveryScopeForSnapshot({
          snapshot,
          preservedSnapshotKey: prior.recovery_scope.preserved_snapshot_key,
        });
      }
      if (prior?.pending_transaction) {
        if (!args.database) fail("pending remote transaction");
        const { createWranglerD1PublicationAdapter } = await import("./d1_production_delta.mjs");
        const adapter = createWranglerD1PublicationAdapter({
          database: args.database,
          config: args.config || "worker/wrangler.toml",
          remote: args.remote !== "false",
          generation: prior.generation,
          holder: prior.holder,
          fingerprint: prior.fingerprint,
        });
        pendingResolved = await adapter.has(prior.pending_transaction.batch_id, {
          model_id: prior.pending_transaction.model_id,
          partition: prior.pending_transaction.partition,
          ordinal: prior.pending_transaction.ordinal,
        });
        if (!pendingResolved) fail("pending remote transaction");
      }
    }
    result = await claimGeneration({
      store, ledger, holder: required(args, "holder"), fingerprint: required(args, "fingerprint"),
      watermarks: watermarksFromSnapshot(snapshot), leaseMs: Number(args["lease-ms"] || DEFAULT_LEASE_MS),
      recoveryResume: args["resume-successor"] === true || args["resume-successor"] === "true",
      recoveryScope, pendingResolved,
    });
    writeGithubOutput(args["github-output"], { claimed: String(result.claimed), generation: result.generation ?? "" });
  } else if (args.command === "renew") {
    result = await renewGeneration({ store, ledger, generation: Number(required(args, "generation")), holder: required(args, "holder"), fingerprint: args.fingerprint, leaseMs: Number(args["lease-ms"] || DEFAULT_LEASE_MS) });
  } else if (args.command === "abandon") {
    result = await abandonGeneration({ store, ledger, generation: Number(required(args, "generation")), holder: required(args, "holder"), fingerprint: args.fingerprint });
  } else if (args.command === "commit-check") {
    result = await checkGenerationCommit({ store, ledger, generation: Number(required(args, "generation")), holder: required(args, "holder"), fingerprint: args.fingerprint });
    writeGithubOutput(args["github-output"], { committable: String(result.committable), fenced: String(result.fenced) });
  } else if (args.command === "complete") {
    result = await completeGeneration({ store, ledger, generation: Number(required(args, "generation")), holder: required(args, "holder"), fingerprint: args.fingerprint });
  } else {
    fail("usage: claim, renew, abandon, commit-check, or complete");
  }
  writeOutput(args.receipt, result);
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("d1_generation_fence.mjs")) {
  main(process.argv).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
