#!/usr/bin/env node

/**
 * Bounded, idempotent, resumable publication of a D1 delta plan (release-control
 * card d1-06).
 *
 * Today's publication path renders one opaque SQL file per model and applies it
 * in a single remote command; a transient failure partway through forces a full
 * rerun. This module splits a delta plan (tools/d1_delta_plan.mjs) into small,
 * deterministic batches and applies them one at a time, so a failure resumes
 * from a checkpoint instead of starting over.
 *
 * Three stages stay separate:
 *   plan     resolvePartitionOps/planBatches — pure. A delta plan plus the
 *            current keyed rows (tools/d1_stable_keys.mjs) becomes an ordered
 *            list of bounded batches. No I/O, no SQL text.
 *   render   renderBatch — SQL text for one batch, built from the same
 *            statement generators tools/build_worker_d1_read_models.mjs uses
 *            for the existing rebuild/upsert paths. Statement text is never
 *            duplicated here.
 *   execute  publishBounded — applies rendered batches through an injected
 *            executor, one batch per D1 transaction, settling the publication
 *            generation fence (tools/d1_generation_fence.mjs) before any write
 *            and re-checking it before every subsequent batch, and writing a
 *            checkpoint receipt after every committed one.
 *
 * Every operation is keyed (natural or companion identity, per the manifest),
 * so replaying an already-applied batch through the same upsert/delete
 * statements is a no-op. That is what makes a retried or resumed batch safe.
 *
 * A batch never splits a table's own delete-then-insert convergence pair (the
 * FTS5 companion's upsert rendering): that pair is generated from one op entry
 * and batches are chunked by op, never by rendered statement.
 *
 * This module accepts keyed delta plans and the staged "rebuild" plan produced
 * by tools/d1_explicit_rebuild.mjs. Rebuild batches retain the same fence,
 * checkpoint, retry, and receipt machinery; this module still never decides
 * that a rebuild is necessary. Rebuilds and large deltas (above the release
 * policy's live-delta row and delete bounds, or deleting at least half a
 * non-trivial table) are staged into generation-scoped shadow tables and
 * applied to the served tables in one final atomic swap transaction, so
 * readers never observe a partially refilled table.
 *
 * This publisher is off by default (see boundedPublisherEnabled). The ordinary
 * deploy workflow uses the upsert SQL path; the workflow_dispatch rebuild job
 * stages a plan for this publisher and does not directly execute SQL.
 *
 * Usage:
 *   node tools/d1_bounded_publisher.mjs plan --plan <deltaplan.json> --generation <n>
 *                                             [--max-ops <n>] [--out <path>]
 *   node tools/d1_bounded_publisher.mjs dry-run --plan <deltaplan.json> --generation <n>
 *                                                [--max-ops <n>] [--out <path>]
 *   node tools/d1_bounded_publisher.mjs execute --plan <deltaplan.json> --generation <n>
 *                                                --holder <h> --fingerprint <fp>
 *                                                --checkpoint <path> --database <name>
 *                                                [--config <path>] [--max-ops <n>]
 *                                                [--max-attempts <n>] [--backoff-ms <n>]
 *                                                [--state-file <path>] [--receipt <path>]
 *   node tools/d1_bounded_publisher.mjs rollback --checkpoint <path> --reason "<text>"
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { deleteOrder, deleteStatement, insertStatement, readSourceDocument, sqlLiteral, upsertStatements } from "./build_worker_d1_read_models.mjs";
import { PLAN_SCHEMA } from "./d1_delta_plan.mjs";
import { checkGenerationCommit, createWranglerKvStore, fileStore, renewGeneration } from "./d1_generation_fence.mjs";
import { loadManifest, modelEntry } from "./d1_manifest.mjs";
import { TABLE_COLUMNS, VIRTUAL_TABLES, WHOLE_MODEL_PARTITION, keyColumns, tableRows } from "./d1_stable_keys.mjs";
import { createWranglerInvoker } from "./lib/wrangler_exec.mjs";

export const D1_BOUNDED_PUBLISH_PLAN_SCHEMA = "cityscroll.d1-bounded-publish-plan.v1";
export const D1_BOUNDED_PUBLISH_DRYRUN_SCHEMA = "cityscroll.d1-bounded-publish-dry-run.v1";
export const D1_BOUNDED_PUBLISH_RECEIPT_SCHEMA = "cityscroll.d1-bounded-publish-receipt.v1";
export const D1_PUBLICATION_PROGRESS_SCHEMA = "cityscroll.d1-publication-progress.v1";

const PROGRESS_NEXT_ACTION = {
  stalled: "stop admission at the batch boundary and reconcile durable markers before resuming",
  uncertain: "retain the generation fence and reconcile the in-flight marker before another write",
  in_progress: "continue the same generation; elapsed time alone is not a failure",
  recover_missing_snapshot: "continue the explicit rebuild for this generation; elapsed time alone is not a failure",
  complete: "record the snapshot and complete the same generation fence",
  refused_pre_write: "stop before any write and leave the live claim untouched",
  stale_holder: "stop this attempt; do not reset the fence or cancel the current holder",
  failed_write: "resume the same generation at the unfinished batch; do not mark that batch complete",
  duplicate_checkpoint: "keep the existing checkpoint; do not apply or count that batch again",
  missing_baseline: "rebuild only through the missing-snapshot recovery for this generation",
};

function cleanProgressToken(value) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(text)) return null;
  return text;
}

/**
 * One redacted observation of publication progress. The view lists only run
 * identity, batch counts, durations, a failure class, and a safe next action.
 * Statement text and row payloads are not fields on this object.
 */
export function publicationProgressView({
  runId = null,
  runAttempt = null,
  revision = null,
  stage = "publish",
  generation = null,
  completed = 0,
  total = 0,
  elapsedMs = 0,
  sinceCommittedMs = 0,
  failureClass = null,
  remoteCommandCount = null,
  receiptStatus = null,
} = {}) {
  const allowedFailure = [
    null,
    "stalled", "uncertain",
    "refused_pre_write",
    "stale_holder",
    "failed_write",
    "duplicate_checkpoint",
    "missing_baseline",
  ];
  const failure_class = allowedFailure.includes(failureClass) ? failureClass : null;
  const terminalFailure = failure_class && failure_class !== "duplicate_checkpoint" && failure_class !== "missing_baseline";
  const status = terminalFailure
    ? "failed"
    : (receiptStatus === "complete" ? "complete" : "in_progress");
  let safe_next_action = PROGRESS_NEXT_ACTION.in_progress;
  if (failure_class) safe_next_action = PROGRESS_NEXT_ACTION[failure_class];
  else if (status === "complete") safe_next_action = PROGRESS_NEXT_ACTION.complete;
  else if (stage === "recover_missing_snapshot") safe_next_action = PROGRESS_NEXT_ACTION.recover_missing_snapshot;
  const view = {
    schema: D1_PUBLICATION_PROGRESS_SCHEMA,
    run_id: cleanProgressToken(runId),
    run_attempt: cleanProgressToken(runAttempt),
    revision: cleanProgressToken(revision),
    stage: cleanProgressToken(stage) || "publish",
    generation: Number.isInteger(generation) ? generation : null,
    completed_batches: completed,
    total_batches: total,
    ms_since_last_committed_progress: Math.max(0, Math.round(sinceCommittedMs)),
    elapsed_ms: Math.max(0, Math.round(elapsedMs)),
    failure_class,
    safe_next_action,
    status,
  };
  if (Number.isInteger(remoteCommandCount) && remoteCommandCount >= 0) {
    view.remote_command_count = remoteCommandCount;
  }
  return view;
}

/** Classify a fence rejection without copying holder ids or statement text. */
export function classifyFenceStop({ reason, completedBatches, currentHolder, holder } = {}) {
  if (reason === "stale_generation" || (currentHolder && holder && currentHolder !== holder)) {
    return "stale_holder";
  }
  if ((completedBatches || 0) === 0) return "refused_pre_write";
  return "stale_holder";
}

/**
 * Record one committed batch. A batch id already present is a duplicate
 * checkpoint and does not increase the completed count. Callers must not call
 * this after a write that failed to commit.
 */
export function commitProgressBatch(receipt, entry) {
  if (receipt.completed_batches.some((batch) => batch.batch_id === entry.batch_id)) {
    return { advanced: false, failure_class: "duplicate_checkpoint" };
  }
  receipt.completed_batches.push(entry);
  return { advanced: true, failure_class: null };
}

export const DEFAULT_MAX_OPS_PER_BATCH = 500;
export const DEFAULT_MAX_LIVE_DELTA_OPS = 20_000;
export const DEFAULT_MAX_LIVE_DELTA_DELETES = 1_000;
export const MIN_LIVE_DELETE_SHARE_FLOOR = 100;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_BACKOFF_MS = 500;
export const FEATURE_FLAG_ENV = "D1_BOUNDED_PUBLISHER_ENABLED";

function fail(message) {
  throw new Error(`d1 bounded publisher: ${message}`);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Whether the direct CLI is allowed to run. The ordinary workflow uses the composed production runner. */
export function boundedPublisherEnabled(env = process.env) {
  return env[FEATURE_FLAG_ENV] === "true";
}

export function batchId({ generation, modelId, partition, ordinal }) {
  return `${generation}:${modelId}:${partition}:${ordinal}`;
}

function companionParentTable(entry, table) {
  const identity = entry.tables.find((candidate) => candidate.name === table)?.identity;
  return identity?.strategy === "companion" && identity.of ? identity.of : null;
}

/**
 * Inserts and updates with each companion row (FTS) placed immediately after
 * its parent so a prefix of the list still contains a provable document.
 * Parent tables stay ahead of the groups that reference them.
 */
function orderedUpserts(entry, upserts, rank) {
  const groups = new Map();
  for (const op of upserts) {
    const parentTable = companionParentTable(entry, op.table) || op.table;
    const groupKey = `${parentTable}|${op.key}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(op);
  }
  const orderedKeys = [...groups.keys()].sort((left, right) => {
    const leftSplit = left.indexOf("|");
    const rightSplit = right.indexOf("|");
    const tableCompare = (rank.get(left.slice(0, leftSplit)) ?? 0) - (rank.get(right.slice(0, rightSplit)) ?? 0);
    if (tableCompare !== 0) return tableCompare;
    return compareText(left.slice(leftSplit + 1), right.slice(rightSplit + 1));
  });
  const ops = [];
  for (const groupKey of orderedKeys) {
    const group = groups.get(groupKey);
    group.sort((left, right) => (rank.get(left.table) ?? 0) - (rank.get(right.table) ?? 0) || compareText(left.key, right.key));
    ops.push(...group);
  }
  return ops;
}

/**
 * One partition's changed rows as an ordered, keyed operation list: deletes
 * first (children before the parents they reference, matching the builder's
 * delete order), then inserts/updates (parents before children, companions
 * kept with the parent they describe). Unchanged partitions are omitted.
 */
export function resolvePartitionOps(entry, planModel, currentRowsByKey) {
  const order = deleteOrder(entry);
  const rank = new Map(entry.tables.map((table, index) => [table.name, index]));
  const partitions = [];
  for (const partitionPlan of planModel.partitions) {
    if (!partitionPlan.counts || partitionPlan.counts.total_ops === 0) continue;
    const deletes = [...(partitionPlan.ops?.delete || [])]
      .sort((left, right) => order.indexOf(left.table) - order.indexOf(right.table) || compareText(left.key, right.key));
    const upserts = orderedUpserts(
      entry,
      [...(partitionPlan.ops?.insert || []), ...(partitionPlan.ops?.update || [])],
      rank,
    );

    const ops = [];
    for (const op of deletes) {
      if (!Array.isArray(op.key_values)) fail(`delete for ${entry.model_id} ${op.table} ${op.key} carries no key_values`);
      ops.push({ kind: "delete", table: op.table, key_values: op.key_values });
    }
    for (const op of upserts) {
      const row = currentRowsByKey.get(`${op.table}|${op.key}`);
      if (!row) fail(`no current row for ${entry.model_id} ${op.table} ${op.key}: plan and source document disagree`);
      ops.push({ kind: "upsert", table: op.table, key_values: row.key_values, columns: row.columns });
    }
    partitions.push({ partition: partitionPlan.partition, ops });
  }
  return partitions;
}

function estimatedWritesFor(op) {
  if (op.kind === "stage-table") return 0;
  if (op.kind === "stage-row") return 1;
  if (op.kind === "stage-swap") return Number.isInteger(op.estimated_writes) ? op.estimated_writes : 1;
  return op.kind === "upsert" && VIRTUAL_TABLES.has(op.table) ? 2 : 1;
}

/** Staging table name for one model table within a generation. */
export function stageTableName(generation, table) {
  if (!Number.isInteger(generation) || generation < 1) fail("generation must be a positive integer");
  return `__d1_stage_${generation}_${table}`;
}

/**
 * A publication whose change would delete enough rows to expose an empty or
 * partial served table is routed through shadow tables and one atomic swap.
 * Rebuilds always take that path. Ordinary keyed deltas stay on the bounded
 * live path only while their size and delete share stay below the policy
 * bounds.
 */
export function stagedPublicationReason(plan, planModel, {
  maxLiveOps = DEFAULT_MAX_LIVE_DELTA_OPS,
  maxLiveDeletes = DEFAULT_MAX_LIVE_DELTA_DELETES,
} = {}) {
  if (!Number.isInteger(maxLiveOps) || maxLiveOps < 1) fail("maxLiveOps must be a positive integer");
  if (!Number.isInteger(maxLiveDeletes) || maxLiveDeletes < 1) fail("maxLiveDeletes must be a positive integer");
  if (plan?.operation === "rebuild") return "rebuild";
  const totals = planModel?.totals;
  if (!totals) return null;
  const totalOps = Number(totals.total_ops) || 0;
  const deletes = Number(totals.delete) || 0;
  const priorRows = (Number(totals.unchanged) || 0) + (Number(totals.update) || 0) + deletes;
  if (totalOps > maxLiveOps) return "large_delta";
  if (deletes > maxLiveDeletes) return "large_delete";
  if (deletes >= MIN_LIVE_DELETE_SHARE_FLOOR && deletes * 2 >= priorRows) return "majority_delete";
  return null;
}

/** Resolve the policy's live-delta bounds with the checked-in defaults. */
export function publicationBoundsFromPolicy(policy) {
  const large = policy?.large_change || {};
  return {
    maxLiveOps: Number.isInteger(large.max_live_ops) ? large.max_live_ops : DEFAULT_MAX_LIVE_DELTA_OPS,
    maxLiveDeletes: Number.isInteger(large.max_live_deletes) ? large.max_live_deletes : DEFAULT_MAX_LIVE_DELTA_DELETES,
  };
}

function stagedModelPartition(entry, currentRows, generation) {
  const createOps = entry.tables.map((table) => ({
    kind: "stage-table",
    table: table.name,
    stage_table: stageTableName(generation, table.name),
  }));
  const rowOps = currentRows.map((row) => ({
    kind: "stage-row",
    table: row.table,
    stage_table: stageTableName(generation, row.table),
    columns: row.columns,
  }));
  const swapOp = {
    kind: "stage-swap",
    tables: entry.tables.map((table) => ({
      table: table.name,
      stage_table: stageTableName(generation, table.name),
    })),
    estimated_writes: Math.max(1, currentRows.length),
  };
  return [{ partition: WHOLE_MODEL_PARTITION, ops: [...createOps, ...rowOps, swapOp] }];
}

/**
 * A delta plan plus the current keyed rows becomes a flat, deterministic list
 * of bounded batches (one D1 transaction each), with per-model summaries for
 * reporting. Pure: no I/O beyond reading the already-loaded source documents.
 */
export function planBatches({
  plan,
  manifest,
  sourceDocuments,
  generation,
  maxOpsPerBatch = DEFAULT_MAX_OPS_PER_BATCH,
  maxLiveOps = DEFAULT_MAX_LIVE_DELTA_OPS,
  maxLiveDeletes = DEFAULT_MAX_LIVE_DELTA_DELETES,
}) {
  if (!plan || plan.schema !== PLAN_SCHEMA) fail("plan is missing or has the wrong schema");
  if (!["delta", "rebuild"].includes(plan.operation)) fail(`bounded publisher accepts delta or rebuild plans only, got operation "${plan.operation}"`);
  if (!Number.isInteger(generation) || generation < 1) fail("generation must be a positive integer");
  if (!Number.isInteger(maxOpsPerBatch) || maxOpsPerBatch < 1) fail("maxOpsPerBatch must be a positive integer");
  if (!Number.isInteger(maxLiveOps) || maxLiveOps < 1) fail("maxLiveOps must be a positive integer");
  if (!Number.isInteger(maxLiveDeletes) || maxLiveDeletes < 1) fail("maxLiveDeletes must be a positive integer");

  const batches = [];
  const models = [];
  let totalOps = 0;
  let totalEstimatedWrites = 0;

  for (const planModel of plan.models) {
    const entry = modelEntry(manifest, planModel.model_id);
    const source = sourceDocuments[planModel.model_id];
    if (source === undefined) fail(`no source document for ${planModel.model_id}`);
    const currentRows = tableRows(entry, source).rows;
    const currentRowsByKey = new Map(currentRows.map((row) => [`${row.table}|${row.key}`, row]));
    const stagingReason = stagedPublicationReason(plan, planModel, { maxLiveOps, maxLiveDeletes });
    const partitions = stagingReason
      ? stagedModelPartition(entry, currentRows, generation)
      : resolvePartitionOps(entry, planModel, currentRowsByKey);

    let modelBatchCount = 0;
    let modelEstimatedWrites = 0;
    let modelOpCount = 0;
    for (const { partition, ops } of partitions) {
      for (let start = 0, ordinal = 0; start < ops.length; start += maxOpsPerBatch, ordinal += 1) {
        const slice = ops.slice(start, start + maxOpsPerBatch);
        const estimatedWrites = slice.reduce((sum, op) => sum + estimatedWritesFor(op), 0);
        batches.push({
          batch_id: batchId({ generation, modelId: planModel.model_id, partition, ordinal }),
          model_id: planModel.model_id,
          partition,
          ordinal,
          ops: slice,
          op_count: slice.length,
          estimated_writes: estimatedWrites,
        });
        modelBatchCount += 1;
        modelEstimatedWrites += estimatedWrites;
        modelOpCount += slice.length;
        totalEstimatedWrites += estimatedWrites;
      }
    }
    totalOps += modelOpCount;
    models.push({
      model_id: planModel.model_id,
      delta_counts: planModel.totals || null,
      batch_count: modelBatchCount,
      estimated_writes: modelEstimatedWrites,
      publication_mode: stagingReason ? "staged_swap" : "live_delta",
      staging_reason: stagingReason,
      staged_rows: stagingReason ? currentRows.length : 0,
    });
  }

  return {
    schema: D1_BOUNDED_PUBLISH_PLAN_SCHEMA,
    manifest_fingerprint: plan.manifest_fingerprint,
    generation,
    max_ops_per_batch: maxOpsPerBatch,
    batches,
    models,
    summary: { total_batches: batches.length, total_ops: totalOps, total_estimated_writes: totalEstimatedWrites },
  };
}

/** SQL text for one batch, reusing the builder's own statement generators. */
export function renderBatch(entry, ops) {
  const lines = [];
  for (const op of ops) {
    if (op.kind === "truncate") {
      lines.push(`DELETE FROM ${op.table};`);
    } else if (op.kind === "sql") {
      lines.push(op.sql.endsWith(";") ? op.sql : `${op.sql};`);
    } else if (op.kind === "delete") {
      lines.push(deleteStatement(entry, op.table, op.key_values));
    } else if (op.kind === "insert") {
      lines.push(insertStatement(entry, { table: op.table, key_values: op.key_values, columns: op.columns }));
    } else if (op.kind === "stage-table") {
      const columns = TABLE_COLUMNS[op.table];
      if (!columns) fail(`no column contract for ${op.table}`);
      lines.push(`DROP TABLE IF EXISTS ${op.stage_table};`);
      lines.push(`CREATE TABLE ${op.stage_table} AS SELECT ${columns.join(", ")} FROM ${op.table} WHERE 0;`);
    } else if (op.kind === "stage-row") {
      const columns = TABLE_COLUMNS[op.table];
      if (!columns) fail(`no column contract for ${op.table}`);
      const values = columns.map((column) => sqlLiteral(op.columns[column]));
      lines.push(`INSERT INTO ${op.stage_table} (${columns.join(", ")}) VALUES (${values.join(", ")});`);
    } else if (op.kind === "stage-swap") {
      for (const table of deleteOrder(entry)) lines.push(`DELETE FROM ${table};`);
      for (const table of entry.tables.map((candidate) => candidate.name)) {
        const columns = TABLE_COLUMNS[table];
        const stage = op.tables.find((candidate) => candidate.table === table)?.stage_table;
        if (!columns || !stage) fail(`stage swap for ${entry.model_id} is missing ${table}`);
        if (VIRTUAL_TABLES.has(table)) {
          const target = entry.tables.find((candidate) => candidate.name === table).identity.of;
          const predicate = keyColumns(entry, target)
            .map((column) => `${target}.${column} = s.${column}`).join(" AND ");
          const selected = columns.map((column) => `s.${column}`).join(", ");
          lines.push(`INSERT INTO ${table} (rowid, ${columns.join(", ")}) SELECT (SELECT rowid FROM ${target} WHERE ${predicate}), ${selected} FROM ${stage} s;`);
        } else {
          lines.push(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.join(", ")} FROM ${stage};`);
        }
      }
      for (const candidate of op.tables) lines.push(`DROP TABLE ${candidate.stage_table};`);
    } else {
      lines.push(...upsertStatements(entry, { table: op.table, key_values: op.key_values, columns: op.columns }));
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** A dry-run summary: model, generation, delta counts, batch count, and estimated writes — no execution. */
export function dryRunReport({ plan, batchPlan }) {
  return {
    schema: D1_BOUNDED_PUBLISH_DRYRUN_SCHEMA,
    generation: batchPlan.generation,
    manifest_fingerprint: plan.manifest_fingerprint,
    max_ops_per_batch: batchPlan.max_ops_per_batch,
    models: batchPlan.models,
    summary: batchPlan.summary,
  };
}

/** transient: retry with bounded backoff; permanent: stop the generation immediately. */
export function classifyFailure(error) {
  if (error && typeof error.transient === "boolean") return error.transient ? "transient" : "permanent";
  const text = `${error?.code || ""} ${error?.message || ""} ${error?.stderr || ""}`.toLowerCase();
  if (/(timeout|timed out|econnreset|econnrefused|etimedout|eai_again|429|too many requests|rate limit|5\d\d\b|service unavailable|internal server error|bad gateway|gateway timeout)/.test(text)) {
    return "transient";
  }
  return "permanent";
}

function loadCheckpoint(path) {
  if (!path || !existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeCheckpoint(path, receipt) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
}

function initialReceipt({ generation, holder, fingerprint, manifestFingerprint, totalBatches }) {
  return {
    schema: D1_BOUNDED_PUBLISH_RECEIPT_SCHEMA,
    generation,
    holder,
    fingerprint,
    manifest_fingerprint: manifestFingerprint,
    total_batches: totalBatches,
    completed_batches: [],
    next_batch_id: null,
    status: "in_progress",
    fence: null,
    stopped_reason: null,
    rollback: null,
  };
}

/**
 * Record one fence decision on the receipt. A rejection is terminal for this
 * run and names the stale generation alongside the generation that now holds
 * the fence, so an overlap can be diagnosed from the receipt alone.
 */
function recordFenceRejection(receipt, boundary, batch) {
  const outcome = boundary.outcome || {};
  receipt.status = "stopped_fenced";
  receipt.fence = {
    ...outcome,
    batch_id: batch ? batch.batch_id : null,
    batches_applied: receipt.completed_batches.length,
  };
  receipt.stopped_reason = `generation ${receipt.generation} is fenced by generation ${outcome.current_generation ?? "unknown"}`
    + `${batch ? ` before batch ${batch.batch_id}` : " before any write"} (${outcome.reason || "fenced"})`;
  receipt.next_batch_id = batch ? batch.batch_id : receipt.next_batch_id;
  return receipt;
}

function resumeIndex(batches, receipt) {
  if (!receipt) return 0;
  const done = new Set(receipt.completed_batches.map((entry) => entry.batch_id));
  const index = batches.findIndex((batch) => !done.has(batch.batch_id));
  return index === -1 ? batches.length : index;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function renewBeforeNextBatch({ batchPlan, index, fenceStore, fenceLedger, holder, fingerprint, now }) {
  if (index + 1 >= batchPlan.batches.length) return;
  await renewGeneration({
    store: fenceStore, ledger: fenceLedger, generation: batchPlan.generation,
    holder, fingerprint, now: now(),
  });
  // A lost race or expired lease is deliberately handled by the next batch's
  // mandatory commit check, which records the full stale/current fence outcome
  // before returning without a mutation.
}

/**
 * Apply every batch of a bounded plan, one D1 transaction at a time, resuming
 * from an existing checkpoint at `checkpointPath` when one names this same
 * generation and manifest fingerprint. The generation fence is settled before
 * the first batch and re-checked before every subsequent one
 * (checkGenerationCommit); a fenced result stops without writing and leaves a
 * receipt naming the stale generation and the generation that fenced it. A
 * transient failure retries with bounded backoff and a bounded
 * attempt count; a permanent failure (or a transient one that exhausts its
 * attempts) stops the generation immediately, leaving the checkpoint naming
 * the first unfinished batch so a later call with the same arguments resumes
 * there.
 *
 * The injected `now` is the run's only clock: lease liveness at the fence and
 * the receipt's timestamps are both read from it, so a fixture can drive the
 * whole write path deterministically.
 */
export async function publishBounded({
  batchPlan,
  manifest,
  fenceStore,
  fenceLedger = null,
  holder,
  fingerprint,
  executor,
  appliedBatchStore = null,
  checkpointPath = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  backoffMs = DEFAULT_BACKOFF_MS,
  now = () => Date.now(),
  wait = sleep,
  monotonicNow = () => performance.now(),
  progressContext = null,
  recovery = false,
  recoveryScope = null,
  knownCommittedBatchIds = null,
}) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) fail("maxAttempts must be a positive integer");
  if (!Number.isInteger(backoffMs) || backoffMs < 0) fail("backoffMs must be a non-negative integer");
  if (appliedBatchStore && typeof appliedBatchStore.has !== "function") {
    fail("appliedBatchStore must provide has(batchId)");
  }

  let receipt = loadCheckpoint(checkpointPath);
  if (receipt) {
    if (receipt.generation !== batchPlan.generation || receipt.manifest_fingerprint !== batchPlan.manifest_fingerprint) {
      fail("checkpoint names a different generation or manifest fingerprint; discard it before retrying under a new generation");
    }
  } else {
    receipt = initialReceipt({
      generation: batchPlan.generation, holder, fingerprint,
      manifestFingerprint: batchPlan.manifest_fingerprint, totalBatches: batchPlan.batches.length,
    });
  }
  const startedMono = monotonicNow();
  let lastCommitMono = startedMono;
  const emitProgress = (failureClass = null) => {
    if (!progressContext) return null;
    const at = monotonicNow();
    const remoteCommandCount = typeof progressContext.remoteCommandCount === "function"
      ? progressContext.remoteCommandCount()
      : null;
    const view = publicationProgressView({
      runId: progressContext.runId,
      runAttempt: progressContext.runAttempt,
      revision: progressContext.revision,
      stage: progressContext.stage || "publish",
      generation: batchPlan.generation,
      completed: receipt.completed_batches.length,
      total: batchPlan.batches.length,
      elapsedMs: at - startedMono,
      sinceCommittedMs: at - lastCommitMono,
      failureClass,
      remoteCommandCount: Number.isInteger(remoteCommandCount) ? remoteCommandCount : null,
      receiptStatus: receipt.status,
    });
    progressContext.onProgress?.(view);
    return view;
  };

  if (receipt.status === "complete") {
    emitProgress(null);
    return receipt;
  }

  // The fence is settled once before any batch is rendered or executed, so a
  // stale generation is rejected without a single visible mutation — including
  // when its plan is empty or its checkpoint would otherwise resume mid-way.
  const gate = await checkGenerationCommit({
    recovery, recoveryScope, store: fenceStore, ledger: fenceLedger,
    generation: batchPlan.generation, holder, fingerprint, now: now(),
  });
  if (gate.fenced) {
    recordFenceRejection(receipt, gate, batchPlan.batches[resumeIndex(batchPlan.batches, receipt)] || null);
    writeCheckpoint(checkpointPath, receipt);
    emitProgress(classifyFenceStop({
      reason: gate.outcome?.reason,
      completedBatches: receipt.completed_batches.length,
      currentHolder: gate.outcome?.current_holder,
      holder,
    }));
    return receipt;
  }
  receipt.fence = gate.outcome || null;
  emitProgress(receipt.completed_batches.length === 0 ? (progressContext?.openingClass || null) : null);

  // Recovery has a ten-minute lease. Reserve four minutes for a bounded
  // write, marker verification and readback. Never skip a pre-write fence
  // check. Renew only when its returned lease is approaching that margin.
  const stopRecovery = (batch, failureClass, reason) => {
    receipt.status = "stopped_permanent_error";
    receipt.stopped_reason = reason;
    receipt.next_batch_id = batch.batch_id;
    writeCheckpoint(checkpointPath, receipt);
    emitProgress(failureClass);
    return receipt;
  };
  const expired = () => {
    const at = monotonicNow();
    return at - lastCommitMono >= 300_000 || at - startedMono >= 75 * 60_000;
  };
  const entryCache = new Map();
  const startIndex = resumeIndex(batchPlan.batches, receipt);
  for (let index = startIndex; index < batchPlan.batches.length; index += 1) {
    const batch = batchPlan.batches[index];

    if (recovery && expired()) return stopRecovery(batch, "stalled", "recovery admission budget exhausted");
    // Production executors persist a generation+holder scoped checkpoint id in
    // the same D1 transaction as the application mutations (see
    // applicationCheckpointId). It is therefore authoritative after a lost
    // response or a same-generation retry, unlike a runner-local checkpoint
    // file. Markers from an abandoned prior generation must not match.
    // A successor may also pass batch ids already proved for this generation
    // and fingerprint, and those skip the per-batch marker read.
    const provedCommitted = knownCommittedBatchIds?.has(batch.batch_id) === true
      || Boolean(appliedBatchStore && await appliedBatchStore.has(batch.batch_id, batch));
    if (provedCommitted) {
      const recoveredAt = new Date(now()).toISOString();
      const committed = commitProgressBatch(receipt, {
        batch_id: batch.batch_id, model_id: batch.model_id, partition: batch.partition, ordinal: batch.ordinal,
        ops_applied: batch.op_count, attempt: 0, recovered: true, started_at: recoveredAt, finished_at: recoveredAt,
      });
      if (!committed.advanced) {
        emitProgress("duplicate_checkpoint");
        continue;
      }
      lastCommitMono = monotonicNow();
      receipt.next_batch_id = index + 1 < batchPlan.batches.length ? batchPlan.batches[index + 1].batch_id : null;
      writeCheckpoint(checkpointPath, receipt);
      emitProgress(null);
      if (!recovery) await renewBeforeNextBatch({ batchPlan, index, fenceStore, fenceLedger, holder, fingerprint, now });
      continue;
    }

    // A long publication re-checks the fence between batches: a generation that
    // is superseded partway through stops here rather than continuing to write.
    const boundary = await checkGenerationCommit({
      store: fenceStore, ledger: fenceLedger, generation: batchPlan.generation, holder, fingerprint, now: now(),
      recovery, recoveryScope,
    });
    if (boundary.fenced) {
      recordFenceRejection(receipt, boundary, batch);
      writeCheckpoint(checkpointPath, receipt);
      emitProgress(classifyFenceStop({
        reason: boundary.outcome?.reason,
        completedBatches: receipt.completed_batches.length,
        currentHolder: boundary.outcome?.current_holder,
        holder,
      }));
      return receipt;
    }

    if (recovery) {
      if (expired()) return stopRecovery(batch, "stalled", "recovery stalled before admission");
      let lease = Date.parse(boundary.state?.lease_until);
      if (!(lease > now())) return stopRecovery(batch, "stalled", "expired recovery lease");
      if (lease - now() <= 240_000) {
        const renewed = await renewGeneration({
          store: fenceStore, ledger: fenceLedger, generation: batchPlan.generation, holder, fingerprint, now: now(),
        });
        if (!renewed.renewed) return stopRecovery(batch, "stalled", "recovery lease renewal refused");
        lease = Date.parse(renewed.state.lease_until);
      }
      if (expired() || !(lease - now() > 240_000)) {
        return stopRecovery(batch, "stalled", "insufficient verified recovery lease");
      }
    }
    if (!entryCache.has(batch.model_id)) entryCache.set(batch.model_id, modelEntry(manifest, batch.model_id));
    const entry = entryCache.get(batch.model_id);
    const sql = renderBatch(entry, batch.ops);

    const startedAt = new Date(now()).toISOString();
    let attempt = 0;
    let applied = false;
    let recovered = false;
    while (!applied) {
      attempt += 1;
      try {
        await executor.execute(sql, batch);
        applied = true;
      } catch (error) {
        // A timeout can arrive after D1 committed. The atomic marker resolves
        // that ambiguity without replaying an already-applied batch.
        if (appliedBatchStore && await appliedBatchStore.has(batch.batch_id, batch)) {
          applied = true;
          recovered = true;
          break;
        }
        if (recovery) {
          return stopRecovery(batch, "uncertain", "recovery write unconfirmed by durable marker");
        }
        const classification = classifyFailure(error);
        if (classification === "permanent" || attempt >= maxAttempts) {
          receipt.status = "stopped_permanent_error";
          receipt.stopped_reason = `${classification} error on attempt ${attempt} of batch ${batch.batch_id}: ${error?.message || error}`;
          receipt.next_batch_id = batch.batch_id;
          writeCheckpoint(checkpointPath, receipt);
          emitProgress("failed_write");
          return receipt;
        }
        await wait(backoffMs * 2 ** (attempt - 1));
      }
    }

    if (appliedBatchStore && !await appliedBatchStore.has(batch.batch_id, batch)) {
      if (recovery) return stopRecovery(batch, "uncertain", "recovery write missing durable marker");
      receipt.status = "stopped_permanent_error";
      receipt.stopped_reason = `permanent error on attempt ${attempt} of batch ${batch.batch_id}: atomic D1 checkpoint marker missing after execution`;
      receipt.next_batch_id = batch.batch_id;
      writeCheckpoint(checkpointPath, receipt);
      emitProgress("failed_write");
      return receipt;
    }

    const committed = commitProgressBatch(receipt, {
      batch_id: batch.batch_id, model_id: batch.model_id, partition: batch.partition, ordinal: batch.ordinal,
      ops_applied: batch.op_count, attempt, recovered, started_at: startedAt, finished_at: new Date(now()).toISOString(),
    });
    if (!committed.advanced) {
      emitProgress("duplicate_checkpoint");
      continue;
    }
    lastCommitMono = monotonicNow();
    receipt.next_batch_id = index + 1 < batchPlan.batches.length ? batchPlan.batches[index + 1].batch_id : null;
    writeCheckpoint(checkpointPath, receipt);
    emitProgress(null);
    if (!recovery) await renewBeforeNextBatch({ batchPlan, index, fenceStore, fenceLedger, holder, fingerprint, now });
  }

  receipt.status = "complete";
  receipt.next_batch_id = null;
  writeCheckpoint(checkpointPath, receipt);
  emitProgress(null);
  return receipt;
}

/** Record an operator-visible rollback reason on the checkpoint receipt (flag off + rebuild is the actual rollback). */
export function recordRollback({ checkpointPath, reason, now = () => Date.now() }) {
  if (!reason || !String(reason).trim()) fail("rollback needs a non-empty reason");
  const receipt = loadCheckpoint(checkpointPath) || {
    schema: D1_BOUNDED_PUBLISH_RECEIPT_SCHEMA, generation: null, holder: null, fingerprint: null,
    manifest_fingerprint: null, total_batches: 0, completed_batches: [], next_batch_id: null,
    status: "rolled_back", fence: null, stopped_reason: null, rollback: null,
  };
  receipt.rollback = { at: new Date(now()).toISOString(), reason: String(reason).trim() };
  writeCheckpoint(checkpointPath, receipt);
  return receipt;
}

/** Thin adapter: one wrangler d1 execute invocation per batch, each batch its own file and its own remote transaction. */
export function createWranglerD1Executor({
  database,
  config = "worker/wrangler.toml",
  remote = true,
  wranglerVersion = "4.126.0",
  run = null,
} = {}) {
  if (!database) fail("createWranglerD1Executor requires a database name");
  const invoke = run || createWranglerInvoker({ wranglerVersion });
  return {
    async execute(sql) {
      const dir = mkdtempSync(join(tmpdir(), "d1-bounded-batch-"));
      const file = join(dir, "batch.sql");
      writeFileSync(file, sql);
      try {
        await invoke(["d1", "execute", database, ...(remote ? ["--remote"] : []), "--yes", "--file", file, "--config", config]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function parseArgs(argv) {
  const args = { command: argv[2] };
  for (let index = 3; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) fail(`unknown argument ${argument}`);
    args[argument.slice(2)] = argv[++index];
  }
  return args;
}

function required(args, name) {
  if (!args[name]) fail(`missing --${name}`);
  return args[name];
}

function writeOutput(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!path) { process.stdout.write(text); return; }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function loadSourceDocuments(manifest) {
  const sources = {};
  for (const entry of manifest.models) sources[entry.model_id] = readSourceDocument(entry);
  return sources;
}

function storeFromArgs(args) {
  if (args["state-file"]) return fileStore(args["state-file"]);
  return createWranglerKvStore({
    key: args.key, binding: args.binding || "ALERT_STATE", config: args.config || "worker/wrangler.toml",
    remote: args.remote !== "false", wranglerVersion: args["wrangler-version"] || "4.126.0",
  });
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.command === "plan" || args.command === "dry-run") {
    const plan = JSON.parse(readFileSync(required(args, "plan"), "utf8"));
    const manifest = loadManifest();
    const batchPlan = planBatches({
      plan, manifest, sourceDocuments: loadSourceDocuments(manifest),
      generation: Number(required(args, "generation")),
      maxOpsPerBatch: args["max-ops"] ? Number(args["max-ops"]) : DEFAULT_MAX_OPS_PER_BATCH,
    });
    writeOutput(args.out, args.command === "dry-run" ? dryRunReport({ plan, batchPlan }) : batchPlan);
    return 0;
  }
  if (args.command === "execute") {
    if (!boundedPublisherEnabled()) {
      console.error(`d1 bounded publisher: refused, ${FEATURE_FLAG_ENV} is not "true"; use the explicit rebuild workflow for recovery`);
      return 1;
    }
    const plan = JSON.parse(readFileSync(required(args, "plan"), "utf8"));
    const manifest = loadManifest();
    const generation = Number(required(args, "generation"));
    const batchPlan = planBatches({
      plan, manifest, sourceDocuments: loadSourceDocuments(manifest), generation,
      maxOpsPerBatch: args["max-ops"] ? Number(args["max-ops"]) : DEFAULT_MAX_OPS_PER_BATCH,
    });
    const receipt = await publishBounded({
      batchPlan, manifest, fenceStore: storeFromArgs(args),
      holder: required(args, "holder"), fingerprint: required(args, "fingerprint"),
      executor: createWranglerD1Executor({ database: required(args, "database"), config: args.config || "worker/wrangler.toml" }),
      checkpointPath: required(args, "checkpoint"),
      maxAttempts: args["max-attempts"] ? Number(args["max-attempts"]) : DEFAULT_MAX_ATTEMPTS,
      backoffMs: args["backoff-ms"] ? Number(args["backoff-ms"]) : DEFAULT_BACKOFF_MS,
    });
    writeOutput(args.receipt, receipt);
    return receipt.status === "complete" ? 0 : 1;
  }
  if (args.command === "rollback") {
    const receipt = recordRollback({ checkpointPath: required(args, "checkpoint"), reason: required(args, "reason") });
    writeOutput(args.receipt, receipt);
    return 0;
  }
  console.error("d1_bounded_publisher: usage: plan | dry-run | execute | rollback (see file header)");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv).then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
