#!/usr/bin/env node

/**
 * The ordinary production D1 delta-publication transaction, plus the unattended
 * missing-snapshot recovery path.
 *
 * Ordinary cycles compose the partition planner, generation fence, bounded
 * publisher, canary, reconciliation, and receipt inputs for a keyed delta.
 * When published fence state references a generation-qualified KV snapshot that
 * is absent, or when the fence key holds a non-published claim/abandonment with
 * no delta snapshot baseline, `runMissingSnapshotRecovery` performs an explicit
 * rebuild that republishes the current baseline and writes a fresh snapshot
 * under the key the completed fence will reference, so the next cycle can plan
 * a delta. Operator-directed rebuilds remain available through the separate
 * explicit rebuild workflow; the `disable_incremental_publication` kill switch
 * still pauses both ordinary deltas and this recovery path.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readSourceDocument, sqlLiteral } from "./build_worker_d1_read_models.mjs";
import {
  DEFAULT_MAX_OPS_PER_BATCH,
  D1_BOUNDED_PUBLISH_RECEIPT_SCHEMA,
  planBatches,
  publicationBoundsFromPolicy,
  publishBounded,
  stagedPublicationReason,
} from "./d1_bounded_publisher.mjs";
import {
  buildCanaryEvidence,
  loadReleasePolicy,
  alignCanarySlice,
  canaryBatchOpCap,
  scopedDeltaPlan,
  selectCanaryScope,
  verifyPartitionScope,
  verifyPartitionScopeCompletely,
  verifySlicedCanary,
} from "./d1_canary.mjs";
import { PLAN_SCHEMA, SNAPSHOT_SCHEMA, planDelta } from "./d1_delta_plan.mjs";
import { D1_GENERATION_FENCE_SCHEMA, clearRecoveryPending, createFileLedger, createWranglerKvStore, noteRecoveryPending } from "./d1_generation_fence.mjs";
import { assessRecoveryGuard, snapshotInputRevision } from "./guard_recovery_cleanup.mjs";
import { loadManifest, manifestFingerprint } from "./d1_manifest.mjs";
import { buildReconcileReport, selectReconcileScope } from "./d1_reconcile.mjs";
import { createWranglerInvoker, runWrangler } from "./lib/wrangler_exec.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const D1_PRODUCTION_DELTA_RESULT_SCHEMA = "cityscroll.d1-production-delta-result.v1";
export const D1_PUBLICATION_SNAPSHOT_KEY_PREFIX = "d1-publication:snapshot:v2:";
export const D1_PUBLICATION_RECOVERY_SCHEMA = "cityscroll.d1-publication-recovery.v1";
export const MISSING_SNAPSHOT_REBUILD_REASON =
  "published D1 state referenced a missing generation-qualified snapshot; explicit rebuild recovery republished the current baseline";
export const NO_DELTA_SNAPSHOT_BASELINE_REASON = "no_delta_snapshot_baseline";
export const NO_DELTA_SNAPSHOT_BASELINE_REBUILD_REASON =
  "published D1 fence has no delta snapshot baseline; explicit rebuild recovery republished the current baseline";
export const RECOVERY_BOOTSTRAP_REASONS = new Set([
  "published_snapshot_missing",
  NO_DELTA_SNAPSHOT_BASELINE_REASON,
]);

/**
 * Resolve whether fence state carries a published delta snapshot baseline.
 * A claimed/accepted/abandoned fence with no recorded baseline (for example
 * generation 21 left behind after a migration failure) is not a baseline —
 * callers must route that shape to missing-snapshot recovery instead of exiting.
 *
 * A claim that has not been accepted still names the published generation it
 * superseded. Canary refusal and other pre-write failures abandon that claim
 * without mutating D1. Treating the abandon itself as a missing baseline would
 * start an explicit rebuild, and that rebuild deletes the keyword-search
 * tables before the replacement rows commit, so exact contract and PIN
 * searches return nothing until the rebuild finishes. The recorded baseline
 * keeps the next deploy on the delta path.
 */
export function resolvePriorSnapshotBaseline(state) {
  if (
    state
    && state.schema === D1_GENERATION_FENCE_SCHEMA
    && state.status === "published"
    && Number.isInteger(state.generation)
    && state.generation >= 1
  ) {
    return {
      status: "published",
      snapshot_key: snapshotKeyForGeneration(state.generation),
      generation: state.generation,
      recovery: null,
    };
  }

  if (
    state
    && state.schema === D1_GENERATION_FENCE_SCHEMA
    && state.status !== "published"
    && state.accepted_at == null
    && Number.isInteger(state.baseline_generation)
    && state.baseline_generation >= 1
  ) {
    return {
      status: "published",
      snapshot_key: snapshotKeyForGeneration(state.baseline_generation),
      generation: state.baseline_generation,
      recovery: null,
    };
  }

  const generation =
    state
    && state.schema === D1_GENERATION_FENCE_SCHEMA
    && Number.isInteger(state.generation)
    && state.generation >= 1
      ? state.generation
      : null;

  return {
    status: "missing",
    snapshot_key: generation ? snapshotKeyForGeneration(generation) : null,
    generation,
    recovery: {
      schema: D1_PUBLICATION_RECOVERY_SCHEMA,
      status: "bootstrap_required",
      action: "explicit_rebuild",
      reason: NO_DELTA_SNAPSHOT_BASELINE_REASON,
      published_generation: generation,
      snapshot_key: generation ? snapshotKeyForGeneration(generation) : null,
      baseline: { status: "unavailable", source: "no_published_fence_baseline" },
      d1_writes: { commands: null, rows: null },
      observed_fence_status: state?.status ?? null,
    },
  };
}

/**
 * Classify only a missing generation-qualified KV object as bootstrap recovery.
 * An auth, transport, or other Wrangler failure must continue to fail closed.
 */
export function buildMissingPriorSnapshotRecovery({ published_state: state, snapshot_key: snapshotKey, kv_error: errorText } = {}) {
  if (!/(?:\b404\s*:?\s+Not Found\b|-\s+404\b)/i.test(String(errorText || ""))) return null;
  if (state?.schema !== D1_GENERATION_FENCE_SCHEMA || state.status !== "published" || !Number.isInteger(state.generation) || state.generation < 1) {
    fail("missing prior snapshot recovery requires a published generation fence state");
  }
  if (typeof snapshotKey !== "string" || snapshotKey !== `${D1_PUBLICATION_SNAPSHOT_KEY_PREFIX}${state.generation}`) {
    fail("missing prior snapshot recovery key does not match the published generation");
  }
  return {
    schema: D1_PUBLICATION_RECOVERY_SCHEMA,
    status: "bootstrap_required",
    action: "explicit_rebuild",
    reason: "published_snapshot_missing",
    published_generation: state.generation,
    snapshot_key: snapshotKey,
    baseline: { status: "unavailable", source: "missing_kv_snapshot" },
    d1_writes: { commands: null, rows: null },
  };
}

/**
 * Bound the post-rebuild verification sample to the canary ceilings and treat
 * that sample as the complete candidate set so a truncated full-corpus scan
 * cannot fail a recovery that intentionally verifies a bounded sample.
 */
export function selectRecoveryVerifyScope({ manifest, sourceDocuments, policy }) {
  const scope = selectReconcileScope({
    manifest,
    sourceDocuments,
    policy,
    maxPartitions: policy.canary.max_partitions,
    maxRows: policy.canary.max_rows,
  });
  return {
    candidate_count: scope.selected.length,
    selected: scope.selected,
    rows: scope.rows,
    truncated: false,
  };
}

export function recoveryScopeForSnapshot({ snapshot, manifest = null, preservedSnapshotKey } = {}) {
  if (typeof preservedSnapshotKey !== "string" || preservedSnapshotKey.length === 0) fail("missing preserved snapshot");
  const source = manifest || loadManifest();
  return {
    manifest_fingerprint: manifestFingerprint(source),
    input_revision: snapshotInputRevision(snapshot),
    preserved_snapshot_key: preservedSnapshotKey,
  };
}

async function assertProductionRecoveryGuard({ markerPath = null, fenceStore = null, snapshot = null, entry = "recovery" } = {}) {
  const state = fenceStore ? await fenceStore.read() : null;
  const decision = assessRecoveryGuard({
    markerExists: Boolean(markerPath && existsSync(markerPath)),
    state,
    snapshot,
    entry,
  });
  if (!decision.ok) fail(decision.reason);
  return decision;
}

function bindRecoveryTransactions({ fenceStore, fenceLedger, generation, holder, fingerprint, adapter, appliedBatchStore, now }) {
  const store = appliedBatchStore || adapter;
  return {
    commands: adapter.commands,
    async execute(sql, batch) {
      const checkpoint_id = applicationCheckpointId(fingerprint, batch, { generation, holder });
      const noted = await noteRecoveryPending({
        store: fenceStore, ledger: fenceLedger, generation, holder, fingerprint,
        batch: { ...batch, checkpoint_id }, now: now(),
      });
      if (!noted.noted) fail(noted.reason || "recovery lease is not held");
      return adapter.execute(sql, batch);
    },
    async has(batchId, batch) {
      const committed = await store.has(batchId, batch);
      if (committed && batch) {
        const checkpoint_id = applicationCheckpointId(fingerprint, batch, { generation, holder });
        await clearRecoveryPending({
          store: fenceStore, ledger: fenceLedger, generation, holder, fingerprint,
          batch: { batch_id: batchId, checkpoint_id },
        });
      }
      return committed;
    },
    async listCommitted() {
      if (typeof store.listCommitted !== "function") return [];
      return store.listCommitted();
    },
    select: (...args) => store.select(...args),
  };
}

export function snapshotKeyForGeneration(generation) {
  if (!Number.isInteger(generation) || generation < 1) fail("generation must be a positive integer");
  return `${D1_PUBLICATION_SNAPSHOT_KEY_PREFIX}${generation}`;
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Durable applied-batch marker key. Scoped to the claimed generation and
 * holder so an abandoned prior generation (same fingerprint) can never mark
 * this generation's batches — especially rebuild staging and swap batches — as already done.
 * Shape: generation:holder:fingerprint:model:partition:ordinal
 */
export function applicationCheckpointId(fingerprint, batch, { generation, holder } = {}) {
  if (!Number.isInteger(generation) || generation < 1) fail("applicationCheckpointId requires a positive generation");
  if (typeof holder !== "string" || holder.length === 0) fail("applicationCheckpointId requires a non-empty holder");
  if (!fingerprint || !batch?.model_id || batch.partition === undefined || batch.ordinal === undefined) {
    fail("applicationCheckpointId requires fingerprint and batch model/partition/ordinal");
  }
  return `${generation}:${holder}:${fingerprint}:${batch.model_id}:${batch.partition}:${batch.ordinal}`;
}

function fail(message) {
  throw new Error(`d1 production delta: ${message}`);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function terminalResult({ outcome, reason, plan, batchPlan, publishReceipt, canaryEvidence, reconcileReport }) {
  return {
    schema: D1_PRODUCTION_DELTA_RESULT_SCHEMA,
    outcome,
    reason,
    plan,
    batchPlan,
    publishReceipt,
    canaryEvidence,
    reconcileReport,
  };
}

function publicationOutcome(receipt) {
  if (receipt.status === "stopped_fenced") {
    return { outcome: "abandoned", reason: receipt.stopped_reason };
  }
  if (receipt.status === "stopped_permanent_error") {
    const transient = /^transient error/.test(receipt.stopped_reason || "");
    return {
      outcome: transient ? "failed_transient_exhausted" : "failed_permanent",
      reason: receipt.stopped_reason || "bounded D1 publication stopped",
    };
  }
  return { outcome: "failed_permanent", reason: `bounded D1 publication stopped with ${receipt.status}` };
}

/**
 * Compose one full ordinary run. Publication batches are capped at the canary
 * row bound so a row-capped slice is a prefix of those batches. Canary batches
 * retain their full-plan batch ids; the wide publisher therefore recovers them
 * through appliedBatchStore instead of replaying the canary slice.
 */
export async function runProductionDelta({
  priorSnapshot,
  currentSnapshot,
  manifest,
  sourceDocuments,
  generation,
  fingerprint,
  holder,
  fenceStore,
  fenceLedger = null,
  adapter,
  appliedBatchStore = adapter,
  policy,
  maxOpsPerBatch = DEFAULT_MAX_OPS_PER_BATCH,
  recordedAt = new Date().toISOString(),
  now = () => Date.now(),
  monotonicNow = () => performance.now(),
  progressContext = null,
}) {
  await assertProductionRecoveryGuard({ fenceStore, snapshot: currentSnapshot, entry: "delta" });
  const plan = planDelta({ prior: priorSnapshot, current: currentSnapshot });
  if (plan.operation !== "delta") fail("ordinary publication accepted a non-delta plan");
  const batchOps = canaryBatchOpCap({ maxOpsPerBatch, policy });
  const bounds = publicationBoundsFromPolicy(policy);
  const batchPlan = planBatches({
    plan, manifest, sourceDocuments, generation, maxOpsPerBatch: batchOps, ...bounds,
  });
  // A staged model is written only to shadow tables until its final atomic
  // swap, so the live canary must not apply a delete/insert prefix to that
  // served table. Small changed models still get the ordinary live canary;
  // staged models are proved by the complete post-swap reconcile.
  const stagedModels = new Set(plan.models
    .filter((model) => stagedPublicationReason(plan, model, bounds))
    .map((model) => model.model_id));
  const canarySourcePlan = stagedModels.size > 0
    ? { ...plan, models: plan.models.filter((model) => !stagedModels.has(model.model_id)) }
    : plan;
  const scope = alignCanarySlice(selectCanaryScope({ plan: canarySourcePlan, policy }), batchOps);
  let canaryPublishReceipt = null;
  let verification = null;
  if (scope.selected.length > 0) {
    const canaryPlan = scopedDeltaPlan(canarySourcePlan, scope.selected, { manifest, sourceDocuments });
    const canaryBatchPlan = planBatches({
      plan: canaryPlan, manifest, sourceDocuments, generation, maxOpsPerBatch: batchOps, ...bounds,
    });
    canaryPublishReceipt = await publishBounded({
      batchPlan: canaryBatchPlan, manifest, fenceStore, fenceLedger, holder, fingerprint,
      executor: adapter, appliedBatchStore, now, monotonicNow,
      progressContext: progressContext ? { ...progressContext, stage: "bounded_canary" } : null,
    });
    if (canaryPublishReceipt.status === "complete") {
      verification = scope.sliced
        ? await verifySlicedCanary({ manifest, sourceDocuments, adapter, plan: canaryPlan })
        : await verifyPartitionScope({ manifest, sourceDocuments, adapter, selection: scope.selected });
    }
  }
  const canaryEvidence = buildCanaryEvidence({
    generation, policy, scope, publishReceipt: canaryPublishReceipt, verification, recordedAt,
  });
  if (canaryEvidence.status !== "passed") {
    const stopped = canaryPublishReceipt?.status === "complete"
      ? { outcome: "failed_permanent", reason: canaryEvidence.reason }
      : publicationOutcome(canaryPublishReceipt);
    return terminalResult({ ...stopped, plan, batchPlan, publishReceipt: canaryPublishReceipt, canaryEvidence, reconcileReport: null });
  }

  const publishReceipt = await publishBounded({
    batchPlan, manifest, fenceStore, fenceLedger, holder, fingerprint,
    executor: adapter, appliedBatchStore, now, monotonicNow,
    progressContext: progressContext ? { ...progressContext, stage: progressContext.stage || "bounded_delta" } : null,
  });
  if (publishReceipt.status !== "complete") {
    return terminalResult({
      ...publicationOutcome(publishReceipt), plan, batchPlan, publishReceipt, canaryEvidence, reconcileReport: null,
    });
  }

  // Reconcile the affected partitions. The scope is the publication delta,
  // keeping the proof bounded to this generation rather than rescanning every
  // unrelated resident row.
  const selected = plan.models
    .flatMap((model) => model.partitions
      .filter((partition) => partition.counts.total_ops > 0)
      .map((partition) => ({ model_id: model.model_id, partition: partition.partition, rows: partition.counts.total_ops })))
    .sort((left, right) => compareText(left.model_id, right.model_id) || compareText(left.partition, right.partition));
  // The policy bounds one verification window/chunk, not the cumulative size
  // of a valid generation. Walk every changed partition through a finite
  // sequence of bounded key ranges so a large delta receives complete proof
  // instead of being fully written and then rejected solely for its size.
  const reconcileVerification = await verifyPartitionScopeCompletely({
    manifest,
    sourceDocuments,
    adapter,
    selection: selected,
    maxPartitions: policy.reconcile.max_partitions,
    maxRows: policy.reconcile.max_rows,
    maxFindings: policy.abort_threshold.max_findings,
  });
  const reconcileScope = {
    candidate_count: selected.length,
    selected: reconcileVerification.coverage.partitions,
    rows: reconcileVerification.coverage.expected_rows,
  };
  const reconcileReport = buildReconcileReport({
    generation, policy, scope: reconcileScope, verification: reconcileVerification,
    truncated: !reconcileVerification.coverage.complete, recordedAt,
  });
  if (!reconcileReport.consistent) {
    return terminalResult({
      outcome: "failed_permanent", reason: "post-publication reconciliation was not consistent",
      plan, batchPlan, publishReceipt, canaryEvidence, reconcileReport,
    });
  }

  const unchanged = batchPlan.summary.total_ops === 0;
  return terminalResult({
    outcome: unchanged ? "skipped" : "published",
    reason: unchanged ? "partition snapshot unchanged" : "bounded D1 delta published and reconciled",
    plan, batchPlan, publishReceipt, canaryEvidence, reconcileReport,
  });
}

/**
 * Unattended recovery when published fence state points at a missing
 * generation-qualified snapshot. Republishes the current baseline as an
 * explicit rebuild, verifies a canary-bounded sample, and returns the
 * artifacts the workflow needs to write the fresh snapshot key before
 * completing the fence.
 */
export async function runMissingSnapshotRecovery({
  currentSnapshot,
  recovery,
  manifest,
  sourceDocuments,
  generation,
  fingerprint,
  holder,
  fenceStore,
  fenceLedger = null,
  adapter,
  appliedBatchStore = adapter,
  policy,
  maxOpsPerBatch = DEFAULT_MAX_OPS_PER_BATCH,
  recordedAt = new Date().toISOString(),
  now = () => Date.now(),
  monotonicNow = () => performance.now(),
  progressContext = null,
  reason = null,
}) {
  if (!recovery || recovery.schema !== D1_PUBLICATION_RECOVERY_SCHEMA || !RECOVERY_BOOTSTRAP_REASONS.has(recovery.reason)) {
    fail("missing-snapshot recovery requires a bootstrap recovery record");
  }
  if (currentSnapshot?.schema !== SNAPSHOT_SCHEMA) fail("current snapshot has the wrong schema");
  await assertProductionRecoveryGuard({ fenceStore, snapshot: currentSnapshot });
  const recoveryScope = recoveryScopeForSnapshot({
    snapshot: currentSnapshot, manifest, preservedSnapshotKey: recovery.snapshot_key,
  });
  const bound = bindRecoveryTransactions({
    fenceStore, fenceLedger, generation, holder, fingerprint, adapter, appliedBatchStore, now,
  });
  const knownCommittedBatchIds = new Set(await bound.listCommitted());

  const rebuildReason = reason
    ?? (recovery.reason === NO_DELTA_SNAPSHOT_BASELINE_REASON
      ? NO_DELTA_SNAPSHOT_BASELINE_REBUILD_REASON
      : MISSING_SNAPSHOT_REBUILD_REASON);
  const plan = planDelta({ prior: null, current: currentSnapshot, rebuild: rebuildReason });
  if (plan.operation !== "rebuild") fail("missing-snapshot recovery did not produce a rebuild plan");
  const batchPlan = planBatches({ plan, manifest, sourceDocuments, generation, maxOpsPerBatch });

  const publishReceipt = await publishBounded({
    batchPlan, manifest, fenceStore, fenceLedger, holder, fingerprint,
    executor: bound, appliedBatchStore: bound, now, monotonicNow, recovery: true,
    recoveryScope, knownCommittedBatchIds,
    progressContext: progressContext ? {
      ...progressContext,
      stage: "recover_missing_snapshot",
      openingClass: recovery.baseline?.status === "unavailable" ? "missing_baseline" : null,
    } : null,
  });
  if (publishReceipt.status !== "complete") {
    return {
      ...terminalResult({
        ...publicationOutcome(publishReceipt), plan, batchPlan, publishReceipt,
        canaryEvidence: null, reconcileReport: null,
      }),
      recovery: {
        ...recovery,
        status: "bootstrap_failed",
        rebuilt_generation: null,
        rebuilt_snapshot_key: null,
        d1_writes: {
          commands: publishReceipt.completed_batches?.length ?? null,
          rows: publishReceipt.totals?.observed_writes ?? null,
        },
      },
      snapshotToPersist: currentSnapshot,
    };
  }

  const scope = selectRecoveryVerifyScope({ manifest, sourceDocuments, policy });
  if (scope.selected.length === 0) {
    return {
      ...terminalResult({
        outcome: "failed_permanent",
        reason: "missing-snapshot recovery could not select a verification sample",
        plan, batchPlan, publishReceipt, canaryEvidence: null, reconcileReport: null,
      }),
      recovery: { ...recovery, status: "bootstrap_failed", rebuilt_generation: null, rebuilt_snapshot_key: null },
      snapshotToPersist: currentSnapshot,
    };
  }
  const verification = await verifyPartitionScope({
    manifest, sourceDocuments, adapter, selection: scope.selected,
  });
  const reconcileReport = buildReconcileReport({
    generation, policy, scope, verification, truncated: scope.truncated, recordedAt,
  });
  if (!reconcileReport.consistent) {
    return {
      ...terminalResult({
        outcome: "failed_permanent",
        reason: "missing-snapshot recovery verification was not consistent",
        plan, batchPlan, publishReceipt, canaryEvidence: null, reconcileReport,
      }),
      recovery: {
        ...recovery,
        status: "bootstrap_failed",
        rebuilt_generation: null,
        rebuilt_snapshot_key: null,
        d1_writes: {
          commands: publishReceipt.completed_batches?.length ?? null,
          rows: publishReceipt.totals?.observed_writes ?? null,
        },
      },
      snapshotToPersist: currentSnapshot,
    };
  }

  const rebuiltSnapshotKey = snapshotKeyForGeneration(generation);
  const rebuiltRecovery = {
    ...recovery,
    status: "rebuilt",
    action: "explicit_rebuild",
    rebuilt_generation: generation,
    rebuilt_snapshot_key: rebuiltSnapshotKey,
    baseline: { status: "rebuilt", source: "current_snapshot_rebuild" },
    d1_writes: {
      commands: publishReceipt.completed_batches?.length ?? null,
      rows: publishReceipt.totals?.observed_writes ?? null,
    },
  };
  return {
    ...terminalResult({
      outcome: "published",
      reason,
      plan, batchPlan, publishReceipt, canaryEvidence: null, reconcileReport,
    }),
    recovery: rebuiltRecovery,
    snapshotToPersist: currentSnapshot,
    sourceSnapshotSha256: sha256Text(`${JSON.stringify(currentSnapshot)}\n`),
  };
}

function bindSql(sql, params) {
  let index = 0;
  const bound = sql.replace(/\?/g, () => {
    if (index >= params.length) fail("D1 select has fewer parameters than placeholders");
    return sqlLiteral(params[index++]);
  });
  if (index !== params.length) fail("D1 select has more parameters than placeholders");
  return bound;
}

function parseWranglerRows(stdout) {
  const parsed = JSON.parse(stdout);
  const results = Array.isArray(parsed) ? parsed : [parsed];
  if (results.some((result) => result?.success === false)) fail("Wrangler D1 query reported failure");
  return results.flatMap((result) => Array.isArray(result?.results) ? result.results : []);
}

/** Wrangler-backed read/write adapter used only by the production workflow. */
export function createWranglerD1PublicationAdapter({
  database,
  config = "worker/wrangler.toml",
  remote = true,
  wranglerVersion = "4.126.0",
  fingerprint,
  generation,
  holder,
  run = null,
  pendingPath = null,
} = {}) {
  if (!database) fail("database is required");
  if (!Number.isInteger(generation) || generation < 1) fail("generation must be a positive integer");
  if (typeof holder !== "string" || holder.length === 0) fail("holder is required");
  if (!fingerprint) fail("fingerprint is required");
  const invoke = run || createWranglerInvoker({ wranglerVersion });
  const location = remote ? ["--remote"] : ["--local"];
  const base = ["d1", "execute", database, ...location, "--yes", "--config", config];
  const commands = { total: 0, query: 0, execute: 0 };
  const invokeTracked = async (args, kind) => {
    commands.total += 1;
    commands[kind] += 1;
    return invoke(args);
  };
  const select = async (sql, params = []) => {
    const { stdout } = await invokeTracked([...base, "--command", bindSql(sql, params), "--json"], "query");
    return parseWranglerRows(stdout);
  };
  let pending = null;
  const checkpointFor = (batch) => applicationCheckpointId(fingerprint, batch, { generation, holder });
  return {
    commands,
    async execute(sql, batch) {
      const marker = `INSERT INTO d1_publication_batches (batch_id, checkpoint_id, generation, fingerprint, model_id, partition_id, ordinal, op_count, estimated_application_writes) VALUES (${[
        batch.batch_id, checkpointFor(batch), generation, fingerprint, batch.model_id, batch.partition, batch.ordinal, batch.op_count, batch.estimated_writes,
      ].map(sqlLiteral).join(", ")});`;
      const dir = mkdtempSync(join(tmpdir(), "d1-production-batch-"));
      const file = join(dir, "batch.sql");
      writeFileSync(file, `${sql.trim()}\n${marker}\n`);
      try {
        if (pendingPath) {
          pending = checkpointFor(batch);
          mkdirSync(dirname(pendingPath), { recursive: true });
          writeFileSync(pendingPath, JSON.stringify({ generation, checkpoint_id: pending }), { flag: "wx" });
        }
        await invokeTracked([...base, "--file", file], "execute");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    select,
    async listCommitted() {
      const rows = await select(
        "SELECT batch_id FROM d1_publication_batches WHERE generation = ? AND fingerprint = ?",
        [generation, fingerprint],
      );
      return rows.map((row) => row.batch_id).filter((batchId) => typeof batchId === "string");
    },
    async has(batchId, batch = null) {
      const checkpointId = batch ? checkpointFor(batch) : batchId;
      const rows = await select("SELECT checkpoint_id FROM d1_publication_batches WHERE checkpoint_id = ?", [checkpointId]);
      const committed = rows.some((row) => row.checkpoint_id === checkpointId);
      if (committed && pendingPath && pending === checkpointId) {
        rmSync(pendingPath);
        pending = null;
      }
      return committed;
    },
  };
}

function parseArgs(argv) {
  const args = { command: argv[2] };
  for (let index = 3; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith("--")) fail(`unknown argument ${flag}`);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) args[flag.slice(2)] = true;
    else { args[flag.slice(2)] = next; index += 1; }
  }
  return args;
}

function required(args, name) {
  if (args[name] === undefined || args[name] === "") fail(`missing --${name}`);
  return args[name];
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

function progressContextFromArgs(args, adapter) {
  const progressOut = args["progress-out"] || null;
  if (!progressOut && !process.env.GITHUB_RUN_ID) return null;
  let logged = -1;
  const onProgress = (view) => {
    if (progressOut) writeJson(progressOut, view);
    const boundary = view.completed_batches === 0
      || view.completed_batches % 25 === 0
      || view.status !== "in_progress"
      || view.failure_class;
    const signature = `${view.completed_batches}:${view.status}:${view.failure_class || ""}`;
    if (!boundary || signature === logged) return;
    logged = signature;
    process.stderr.write(
      `d1 publication progress stage=${view.stage} generation=${view.generation ?? ""}`
      + ` completed=${view.completed_batches}/${view.total_batches}`
      + ` elapsed_ms=${view.elapsed_ms} since_commit_ms=${view.ms_since_last_committed_progress}`
      + ` failure_class=${view.failure_class || "none"}`
      + `${view.remote_command_count != null ? ` remote_commands=${view.remote_command_count}` : ""}\n`,
    );
  };
  return {
    runId: args["run-id"] || process.env.GITHUB_RUN_ID || null,
    runAttempt: args["run-attempt"] || process.env.GITHUB_RUN_ATTEMPT || null,
    revision: args.revision || process.env.GITHUB_SHA || null,
    stage: args.command === "recover-missing-snapshot" ? "recover_missing_snapshot" : "bounded_delta",
    remoteCommandCount: () => adapter?.commands?.total ?? null,
    onProgress,
  };
}

function sourceDocumentsFor(manifest) {
  return Object.fromEntries(manifest.models.map((entry) => [entry.model_id, readSourceDocument(entry, ROOT)]));
}

function writePublicationArtifacts(outDir, result, { generation, fingerprint }) {
  writeJson(join(outDir, "delta-plan.json"), result.plan);
  writeJson(join(outDir, "batch-plan.json"), result.batchPlan);
  if (result.publishReceipt) writeJson(join(outDir, "publish-receipt.json"), result.publishReceipt);
  if (result.canaryEvidence) writeJson(join(outDir, "canary-evidence.json"), result.canaryEvidence);
  if (result.reconcileReport) writeJson(join(outDir, "reconcile-report.json"), result.reconcileReport);
  if (result.recovery) writeJson(join(outDir, "recovery.json"), result.recovery);
  writeJson(join(outDir, "result.json"), {
    schema: result.schema, outcome: result.outcome, reason: result.reason,
    generation, fingerprint,
    recovery_status: result.recovery?.status ?? null,
    rebuilt_snapshot_key: result.recovery?.rebuilt_snapshot_key ?? null,
  });
}

/**
 * One-line stderr for a non-zero recover/execute exit. Deploy worker 36877675700
 * failed recover-missing-snapshot with exit 1 and an empty step log; the outcome
 * lived only in artifacts. Always print outcome + reason (and fence detail when
 * the bounded publisher stopped) before returning non-zero.
 */
export function formatCliFailureMessage(command, result, { generation = null } = {}) {
  const outcome = result?.outcome || "failed";
  const reason = result?.reason
    || result?.publishReceipt?.stopped_reason
    || "unknown failure";
  const fence = result?.publishReceipt?.fence;
  const parts = [
    `d1_production_delta ${command}: outcome=${outcome}`,
    `reason=${reason}`,
  ];
  if (generation != null) parts.push(`generation=${generation}`);
  if (fence?.reason) {
    parts.push(
      `fence=${fence.reason}`
      + `${fence.current_generation != null ? ` current_generation=${fence.current_generation}` : ""}`
      + `${fence.current_holder ? ` current_holder=${fence.current_holder}` : ""}`
      + `${fence.current_status ? ` current_status=${fence.current_status}` : ""}`,
    );
  }
  return `${parts.join(" ")}\n`;
}

function exitPublicationCommand(command, result, { generation = null } = {}) {
  const ok = command === "execute"
    ? ["published", "skipped"].includes(result.outcome)
    : result.outcome === "published";
  if (ok) return 0;
  process.stderr.write(formatCliFailureMessage(command, result, { generation }));
  return 1;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.command === "snapshot-key") {
    process.stdout.write(`${snapshotKeyForGeneration(Number(required(args, "generation")))}\n`);
    return 0;
  }
  if (args.command === "prior-snapshot-key") {
    const statePath = required(args, "state");
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
    const resolved = resolvePriorSnapshotBaseline(state);
    if (args["baseline-out"]) writeJson(args["baseline-out"], {
      status: resolved.status,
      snapshot_key: resolved.snapshot_key,
      generation: resolved.generation,
      reason: resolved.recovery?.reason ?? null,
      observed_fence_status: resolved.recovery?.observed_fence_status ?? (state?.status ?? null),
    });
    if (resolved.status === "published") {
      process.stdout.write(`${resolved.snapshot_key}\n`);
      return 0;
    }
    // No published delta baseline (claimed/abandoned/missing fence). Route to
    // missing-snapshot recovery instead of exiting non-zero.
    if (args["recovery-out"]) writeJson(args["recovery-out"], resolved.recovery);
    process.stderr.write(
      `d1 production delta: no delta snapshot baseline`
      + `${resolved.recovery?.observed_fence_status ? ` (fence status=${resolved.recovery.observed_fence_status})` : ""}`
      + `; routing to missing-snapshot recovery\n`,
    );
    return 0;
  }
  if (args.command === "classify-prior-snapshot-failure") {
    const recovery = buildMissingPriorSnapshotRecovery({
      published_state: JSON.parse(readFileSync(required(args, "state"), "utf8")),
      snapshot_key: required(args, "snapshot-key"),
      kv_error: readFileSync(required(args, "error-file"), "utf8"),
    });
    if (!recovery) return 1;
    writeJson(required(args, "out"), recovery);
    process.stdout.write(`${JSON.stringify(recovery)}\n`);
    return 0;
  }
  if (args.command === "recover-missing-snapshot") {
    const outDir = resolve(required(args, "out-dir"));
    const currentSnapshot = JSON.parse(readFileSync(required(args, "current"), "utf8"));
    const recovery = JSON.parse(readFileSync(required(args, "recovery"), "utf8"));
    if (currentSnapshot.schema !== SNAPSHOT_SCHEMA) fail("current snapshot has the wrong schema");
    const manifest = loadManifest();
    const generation = Number(required(args, "generation"));
    const fingerprint = required(args, "fingerprint");
    const holder = required(args, "holder");
    const config = args.config || "worker/wrangler.toml";
    // Each command has its own clock and drains its complete process group.
    // A lost write response is resolved only by the matching durable D1 marker.
    const run = (argv) => runWrangler(argv, {
      wranglerVersion: args["wrangler-version"] || "4.126.0",
      processGroup: true, signal: AbortSignal.timeout(90_000),
    });
    const pendingPath = join(outDir, "unconfirmed-write.json");
    if (existsSync(pendingPath)) fail("prior recovery write requires reconciliation");
    const adapter = createWranglerD1PublicationAdapter({
      database: required(args, "database"), config, generation, fingerprint, holder, run, pendingPath,
    });
    const fenceStore = createWranglerKvStore({
      run,
      key: args.key || "d1-publication:state:v1", binding: args.binding || "ALERT_STATE",
      config, remote: args.remote !== "false", wranglerVersion: args["wrangler-version"] || "4.126.0",
    });
    const fenceLedger = args.ledger ? createFileLedger(args.ledger) : null;
    const result = await runMissingSnapshotRecovery({
      currentSnapshot, recovery, manifest, sourceDocuments: sourceDocumentsFor(manifest),
      generation, fingerprint, holder, fenceStore, fenceLedger, adapter, appliedBatchStore: adapter,
      policy: loadReleasePolicy(args.policy),
      maxOpsPerBatch: args["max-ops"] ? Number(args["max-ops"]) : DEFAULT_MAX_OPS_PER_BATCH,
      progressContext: progressContextFromArgs(args, adapter),
    });
    writePublicationArtifacts(outDir, result, { generation, fingerprint });
    if (result.recovery) writeJson(required(args, "recovery"), result.recovery);
    return exitPublicationCommand("recover-missing-snapshot", result, { generation });
  }
  if (args.command !== "execute") {
    console.error("d1_production_delta: usage: execute|recover-missing-snapshot --current <snapshot> [--prior <snapshot>] [--recovery <path>] --generation <n> --holder <id> --fingerprint <sha256> --database <name> --out-dir <dir>");
    return 2;
  }
  const outDir = resolve(required(args, "out-dir"));
  const priorSnapshot = JSON.parse(readFileSync(required(args, "prior"), "utf8"));
  const currentSnapshot = JSON.parse(readFileSync(required(args, "current"), "utf8"));
  if (priorSnapshot.schema !== SNAPSHOT_SCHEMA || currentSnapshot.schema !== SNAPSHOT_SCHEMA) fail("snapshot has the wrong schema");
  const manifest = loadManifest();
  const generation = Number(required(args, "generation"));
  const fingerprint = required(args, "fingerprint");
  const holder = required(args, "holder");
  const config = args.config || "worker/wrangler.toml";
  const adapter = createWranglerD1PublicationAdapter({ database: required(args, "database"), config, generation, fingerprint, holder });
  const fenceStore = createWranglerKvStore({
    key: args.key || "d1-publication:state:v1", binding: args.binding || "ALERT_STATE",
    config, remote: args.remote !== "false", wranglerVersion: args["wrangler-version"] || "4.126.0",
  });
  const fenceLedger = args.ledger ? createFileLedger(args.ledger) : null;
  const result = await runProductionDelta({
    priorSnapshot, currentSnapshot, manifest, sourceDocuments: sourceDocumentsFor(manifest),
    generation, fingerprint, holder, fenceStore, fenceLedger, adapter, appliedBatchStore: adapter,
    policy: loadReleasePolicy(args.policy),
    maxOpsPerBatch: args["max-ops"] ? Number(args["max-ops"]) : DEFAULT_MAX_OPS_PER_BATCH,
    progressContext: progressContextFromArgs(args, adapter),
  });
  writePublicationArtifacts(outDir, result, { generation, fingerprint });
  return exitPublicationCommand("execute", result, { generation });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv).then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
