#!/usr/bin/env node

/**
 * Canary a bounded partition set before a production-wide D1 publication
 * (release-control card d1-08).
 *
 * Nothing in the ladder so far proves, before letting a generation's delta
 * plan run against every partition, that a small applied slice actually
 * matches what the source documents say it should be. This module selects a
 * small partition set from a delta plan (bounded by the production policy at
 * worker/d1-release-policy.json), applies only that slice through the
 * existing bounded publisher (tools/d1_bounded_publisher.mjs) against an
 * injected target adapter, and then compares source-derived expectations
 * (tools/d1_stable_keys.mjs tableRows) against what the target actually
 * returns: key presence, per-table row counts for the partition, the stored
 * watermark, and one representative query per model.
 *
 * The target adapter is the same shape the bounded publisher's executor
 * already uses, extended with a read side:
 *   { execute(sql, batch) -> Promise<void>, select(sql, params) -> Promise<object[]> }
 * so a test can point both the publisher and this module at the same
 * in-memory/SQLite double.
 *
 * Any invariant failure — the canary publish itself not completing, a missing/
 * duplicate/stale/unexpected row, a watermark mismatch, or a failed
 * representative query — produces a failing evidence object. This module
 * never marks a generation accepted; it only ever reports pass or fail. A
 * caller must treat "failed" as "stop the generation, preserve the receipt,
 * and only rebuild explicitly" (release-control card d1-09).
 *
 * Usage:
 *   node tools/d1_canary.mjs select --plan <deltaplan.json> [--policy <path>]
 *                                    [--max-partitions <n>] [--max-rows <n>] [--out <path>]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_MAX_OPS_PER_BATCH, planBatches, publishBounded, resolvePartitionOps } from "./d1_bounded_publisher.mjs";
import { PLAN_SCHEMA } from "./d1_delta_plan.mjs";
import { modelEntry } from "./d1_manifest.mjs";
import { TABLE_COLUMNS, keyColumns, tableRows } from "./d1_stable_keys.mjs";
import { readSourceDocument, sqlLiteral } from "./build_worker_d1_read_models.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const D1_CANARY_EVIDENCE_SCHEMA = "cityscroll.d1-canary-evidence.v1";
export const D1_RELEASE_POLICY_SCHEMA = "cityscroll.d1-release-policy.v1";
export const DEFAULT_RELEASE_POLICY_PATH = resolve(ROOT, "worker/d1-release-policy.json");
/**
 * Who publishes the D1 read models. `app` is this repository's deploy; `data`
 * is the data plane's publisher. All three models share one writer here, so
 * the owner is one value and not a per-model list.
 */
export const D1_PUBLISHER_OWNERS = Object.freeze(["app", "data"]);

export const FINDING_CLASSIFICATIONS = Object.freeze(["missing", "duplicate", "stale", "unexpected"]);

export class D1ReleasePolicyError extends Error {
  constructor(detail) {
    super(`d1 release policy: ${detail}`);
    this.name = "D1ReleasePolicyError";
  }
}

export class D1CanaryError extends Error {
  constructor(detail) {
    super(`d1 canary: ${detail}`);
    this.name = "D1CanaryError";
  }
}

function policyFail(detail) {
  throw new D1ReleasePolicyError(detail);
}

function canaryFail(detail) {
  throw new D1CanaryError(detail);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(canonical(value));
}

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function requirePlainObject(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) policyFail(`${field} must be an object`);
  return value;
}

function requireKnownKeys(value, allowed, field) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) policyFail(`${field}.${key} is not a known field`);
  }
}

function requirePositiveInteger(value, field) {
  if (!Number.isInteger(value) || value < 1) policyFail(`${field} must be a positive integer`);
  return value;
}

/**
 * Production policy as data: the maximum canary scope (partition count and
 * row count), a separate bounded scope for reconcile, and the abort
 * threshold both tools use to stop accumulating findings and report a
 * truncated result instead of scanning without limit.
 */
export function validateReleasePolicy(policy) {
  requirePlainObject(policy, "policy");
  if (policy.schema !== D1_RELEASE_POLICY_SCHEMA) policyFail(`policy.schema must be ${D1_RELEASE_POLICY_SCHEMA}`);
  requireKnownKeys(policy, [
    "schema", "canary", "reconcile", "abort_threshold", "large_change",
    "budget_guardrail", "incremental_publication", "publisher",
  ], "policy");

  requirePlainObject(policy.canary, "policy.canary");
  requireKnownKeys(policy.canary, ["max_partitions", "max_rows"], "policy.canary");
  requirePositiveInteger(policy.canary.max_partitions, "policy.canary.max_partitions");
  requirePositiveInteger(policy.canary.max_rows, "policy.canary.max_rows");

  requirePlainObject(policy.reconcile, "policy.reconcile");
  requireKnownKeys(policy.reconcile, ["max_partitions", "max_rows"], "policy.reconcile");
  requirePositiveInteger(policy.reconcile.max_partitions, "policy.reconcile.max_partitions");
  requirePositiveInteger(policy.reconcile.max_rows, "policy.reconcile.max_rows");

  requirePlainObject(policy.abort_threshold, "policy.abort_threshold");
  requireKnownKeys(policy.abort_threshold, ["max_findings"], "policy.abort_threshold");
  requirePositiveInteger(policy.abort_threshold.max_findings, "policy.abort_threshold.max_findings");

  if (policy.large_change !== undefined) {
    requirePlainObject(policy.large_change, "policy.large_change");
    requireKnownKeys(policy.large_change, ["max_live_ops", "max_live_deletes"], "policy.large_change");
    requirePositiveInteger(policy.large_change.max_live_ops, "policy.large_change.max_live_ops");
    requirePositiveInteger(policy.large_change.max_live_deletes, "policy.large_change.max_live_deletes");
  }

  if (policy.budget_guardrail !== undefined) {
    requirePlainObject(policy.budget_guardrail, "policy.budget_guardrail");
    requireKnownKeys(policy.budget_guardrail, ["window", "measurements", "thresholds", "escalation_contact", "escalation"], "policy.budget_guardrail");
    if (typeof policy.budget_guardrail.window !== "string" || policy.budget_guardrail.window.trim() === "") {
      policyFail("policy.budget_guardrail.window must be a non-empty string");
    }
    requirePlainObject(policy.budget_guardrail.measurements, "policy.budget_guardrail.measurements");
    requireKnownKeys(policy.budget_guardrail.measurements, ["rows_written", "batch_count", "generation_count"], "policy.budget_guardrail.measurements");
    for (const key of ["rows_written", "batch_count", "generation_count"]) {
      const measurement = policy.budget_guardrail.measurements[key];
      requirePlainObject(measurement, `policy.budget_guardrail.measurements.${key}`);
      requireKnownKeys(measurement, ["receipt_field", "aggregation"], `policy.budget_guardrail.measurements.${key}`);
      if (typeof measurement.receipt_field !== "string" || measurement.receipt_field.trim() === "") {
        policyFail(`policy.budget_guardrail.measurements.${key}.receipt_field must be a non-empty string`);
      }
      if (typeof measurement.aggregation !== "string" || measurement.aggregation.trim() === "") {
        policyFail(`policy.budget_guardrail.measurements.${key}.aggregation must be a non-empty string`);
      }
    }
    requirePlainObject(policy.budget_guardrail.thresholds, "policy.budget_guardrail.thresholds");
    requireKnownKeys(policy.budget_guardrail.thresholds, ["rows_written", "batch_count", "generation_count"], "policy.budget_guardrail.thresholds");
    for (const key of ["rows_written", "batch_count", "generation_count"]) {
      requirePositiveInteger(policy.budget_guardrail.thresholds[key], `policy.budget_guardrail.thresholds.${key}`);
    }
    if (typeof policy.budget_guardrail.escalation_contact !== "string" || policy.budget_guardrail.escalation_contact.trim() === "") {
      policyFail("policy.budget_guardrail.escalation_contact must be a non-empty string");
    }
    requirePlainObject(policy.budget_guardrail.escalation, "policy.budget_guardrail.escalation");
    requireKnownKeys(policy.budget_guardrail.escalation, ["on", "stop"], "policy.budget_guardrail.escalation");
    for (const key of ["on", "stop"]) {
      if (typeof policy.budget_guardrail.escalation[key] !== "string" || policy.budget_guardrail.escalation[key].trim() === "") {
        policyFail(`policy.budget_guardrail.escalation.${key} must be a non-empty string`);
      }
    }
  }

  if (policy.incremental_publication !== undefined) {
    requirePlainObject(policy.incremental_publication, "policy.incremental_publication");
    requireKnownKeys(policy.incremental_publication, ["enabled", "disable_input", "recovery", "ordinary_path"], "policy.incremental_publication");
    if (policy.incremental_publication.enabled !== true) policyFail("policy.incremental_publication.enabled must be true");
    for (const key of ["disable_input", "recovery", "ordinary_path"]) {
      if (typeof policy.incremental_publication[key] !== "string" || policy.incremental_publication[key].trim() === "") {
        policyFail(`policy.incremental_publication.${key} must be a non-empty string`);
      }
    }
  }

  if (policy.publisher !== undefined) {
    requirePlainObject(policy.publisher, "policy.publisher");
    requireKnownKeys(policy.publisher, ["owner", "return_path"], "policy.publisher");
    if (!D1_PUBLISHER_OWNERS.includes(policy.publisher.owner)) {
      policyFail(`policy.publisher.owner must be one of ${D1_PUBLISHER_OWNERS.join(", ")}`);
    }
    if (policy.publisher.return_path !== undefined
      && (typeof policy.publisher.return_path !== "string" || policy.publisher.return_path.trim() === "")) {
      policyFail("policy.publisher.return_path must be a non-empty string");
    }
  }

  return policy;
}

export function loadReleasePolicy(path = DEFAULT_RELEASE_POLICY_PATH) {
  if (!existsSync(path)) policyFail(`no release policy at ${path}`);
  return validateReleasePolicy(JSON.parse(readFileSync(path, "utf8")));
}

/** `column = 'value' AND column2 = 'value2'`, reusing the manifest's own key columns and SQL literal escaping. */
export function keyPredicate(entry, table, keyValues) {
  const columns = keyColumns(entry, table);
  if (columns.length !== keyValues.length) {
    canaryFail(`${table} key has ${keyValues.length} values for ${columns.length} key columns`);
  }
  return columns.map((column, index) => `${column} = ${sqlLiteral(keyValues[index])}`).join(" AND ");
}

function partitionScopeClause(entry, table) {
  if (entry.partition.kind === "family" && (TABLE_COLUMNS[table] || []).includes(entry.partition.column)) {
    return { clause: `${entry.partition.column} = ?`, bound: true };
  }
  return { clause: "1 = 1", bound: false };
}

/**
 * Rows per wrangler `d1 execute --json` page when scanning a partition.
 *
 * Deploy worker 37399462266 failed post-publish reconcile when a single
 * unpaged SELECT of ocp_awards (~54k rows) produced ~68 MiB of wrangler
 * stdout and tripped tools/lib/wrangler_exec.mjs's 32 MiB retain bound.
 * Keyset paging (ORDER BY key, WHERE key > last) keeps each remote JSON dump
 * under that bound without OFFSET's quadratic rows-read cost, while still
 * comparing every observed row (missing / duplicate / stale / unexpected).
 *
 * Page size starts at DEFAULT_PARTITION_SCAN_PAGE_ROWS and then tracks the
 * measured JSON bytes-per-row so later pages stay near
 * PARTITION_SCAN_TARGET_PAGE_BYTES (comfortably under the 32 MiB retain bound).
 */
export const DEFAULT_PARTITION_SCAN_PAGE_ROWS = 500;
/** Hard ceiling after bytes-per-row sizing; keeps a single page far under 32 MiB. */
export const MAX_PARTITION_SCAN_PAGE_ROWS = 8_000;
/** Target retained JSON size per page (~8 MiB); well under WRANGLER_STDIO_MAX_BYTES. */
export const PARTITION_SCAN_TARGET_PAGE_BYTES = 8 * 1024 * 1024;
export const MIN_PARTITION_SCAN_PAGE_ROWS = 1;

function orderByKeyColumns(keyCols) {
  if (!Array.isArray(keyCols) || keyCols.length === 0) {
    canaryFail("partition scan needs at least one key column for stable paging");
  }
  return keyCols.join(", ");
}

/**
 * Keyset "strictly after last key" predicate for one or more ORDER BY columns.
 * Uses SQLite row-value comparison `(c1, c2, ...) > (?, ?, ...)` so multi-column
 * keys stay a single lexicographic step with one bound value per key column.
 */
export function keysetAfterPredicate(keyCols, lastKeyValues) {
  if (!Array.isArray(keyCols) || keyCols.length === 0) {
    canaryFail("keyset predicate needs at least one key column");
  }
  if (!Array.isArray(lastKeyValues) || lastKeyValues.length !== keyCols.length) {
    canaryFail(
      `keyset predicate key has ${Array.isArray(lastKeyValues) ? lastKeyValues.length : 0} `
      + `values for ${keyCols.length} key columns`,
    );
  }
  if (keyCols.length === 1) {
    return { clause: `${keyCols[0]} > ?`, params: [lastKeyValues[0]] };
  }
  return {
    clause: `(${keyCols.join(", ")}) > (${keyCols.map(() => "?").join(", ")})`,
    params: [...lastKeyValues],
  };
}

function keysetAtOrBeforePredicate(keyCols, keyValues) {
  if (!Array.isArray(keyCols) || keyCols.length === 0) {
    canaryFail("keyset upper bound needs at least one key column");
  }
  if (!Array.isArray(keyValues) || keyValues.length !== keyCols.length) {
    canaryFail(
      `keyset upper bound has ${Array.isArray(keyValues) ? keyValues.length : 0} `
      + `values for ${keyCols.length} key columns`,
    );
  }
  if (keyCols.length === 1) {
    return { clause: `${keyCols[0]} <= ?`, params: [keyValues[0]] };
  }
  return {
    clause: `(${keyCols.join(", ")}) <= (${keyCols.map(() => "?").join(", ")})`,
    params: [...keyValues],
  };
}

/**
 * Choose the next page row count from a measured JSON dump so the next page
 * stays near the target byte budget and never exceeds maxRows.
 */
export function partitionScanPageRowsFromBytes({
  encodedBytes,
  rowCount,
  targetBytes = PARTITION_SCAN_TARGET_PAGE_BYTES,
  maxRows = MAX_PARTITION_SCAN_PAGE_ROWS,
  minRows = MIN_PARTITION_SCAN_PAGE_ROWS,
} = {}) {
  if (!Number.isInteger(rowCount) || rowCount < 1) return Math.max(minRows, Math.min(maxRows, DEFAULT_PARTITION_SCAN_PAGE_ROWS));
  if (!Number.isInteger(encodedBytes) || encodedBytes < 1) {
    return Math.max(minRows, Math.min(maxRows, DEFAULT_PARTITION_SCAN_PAGE_ROWS));
  }
  if (!Number.isInteger(targetBytes) || targetBytes < 1) {
    canaryFail(`partition scan targetBytes must be a positive integer, got ${targetBytes}`);
  }
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    canaryFail(`partition scan maxRows must be a positive integer, got ${maxRows}`);
  }
  if (!Number.isInteger(minRows) || minRows < 1) {
    canaryFail(`partition scan minRows must be a positive integer, got ${minRows}`);
  }
  if (minRows > maxRows) canaryFail(`partition scan minRows ${minRows} exceeds maxRows ${maxRows}`);
  const bytesPerRow = encodedBytes / rowCount;
  const sized = Math.floor(targetBytes / bytesPerRow);
  if (!Number.isFinite(sized) || sized < 1) return minRows;
  return Math.max(minRows, Math.min(maxRows, sized));
}

function addRowsToKeyMap(byKey, rows, keyCols) {
  for (const row of rows) {
    const keyValues = keyCols.map((column) => row[column]);
    const key = keyValues.join("|");
    const bucket = byKey.get(key) || [];
    const { __cityscroll_scan_rowid: _scanRowid, ...storedRow } = row;
    bucket.push(storedRow);
    byKey.set(key, bucket);
  }
}

/**
 * Every row of one table currently in the target, scoped to a partition,
 * keyed the same way tableRows keys them. Reads page with keyset pagination
 * (WHERE key cols > last key, ORDER BY key, LIMIT n) so each adapter.select
 * response stays wrangler-stdout-bounded without OFFSET's quadratic cost.
 *
 * When `pageRows` is omitted, the first page uses DEFAULT_PARTITION_SCAN_PAGE_ROWS
 * and later pages resize from the measured JSON bytes-per-row toward
 * PARTITION_SCAN_TARGET_PAGE_BYTES (capped at MAX_PARTITION_SCAN_PAGE_ROWS).
 * An explicit `pageRows` keeps a fixed page size (tests and forced ceilings).
 */
export async function scanTableForPartition({
  entry,
  table,
  partition,
  adapter,
  pageRows = null,
  targetPageBytes = PARTITION_SCAN_TARGET_PAGE_BYTES,
  maxPageRows = MAX_PARTITION_SCAN_PAGE_ROWS,
  afterKeyValues = null,
  throughKeyValues = null,
  maxTotalRows = null,
} = {}) {
  const adaptive = pageRows == null;
  if (!adaptive && (!Number.isInteger(pageRows) || pageRows < 1)) {
    canaryFail(`partition scan pageRows must be a positive integer, got ${pageRows}`);
  }
  if (!Number.isInteger(targetPageBytes) || targetPageBytes < 1) {
    canaryFail(`partition scan targetPageBytes must be a positive integer, got ${targetPageBytes}`);
  }
  if (!Number.isInteger(maxPageRows) || maxPageRows < 1) {
    canaryFail(`partition scan maxPageRows must be a positive integer, got ${maxPageRows}`);
  }
  if (maxTotalRows !== null && (!Number.isInteger(maxTotalRows) || maxTotalRows < 1)) {
    canaryFail(`partition scan maxTotalRows must be a positive integer, got ${maxTotalRows}`);
  }
  const columns = TABLE_COLUMNS[table];
  if (!columns) canaryFail(`no TABLE_COLUMNS entry for ${table}`);
  const scope = partitionScopeClause(entry, table);
  const keyCols = keyColumns(entry, table);
  const cursorCols = [...keyCols, "rowid"];
  const orderBy = orderByKeyColumns(cursorCols);
  const byKey = new Map();
  let limit = adaptive ? Math.min(DEFAULT_PARTITION_SCAN_PAGE_ROWS, maxPageRows) : Math.min(pageRows, maxPageRows);
  let lastCursorValues = null;
  let observedRows = 0;
  let scanComplete = true;
  for (;;) {
    const requestLimit = limit;
    const params = [];
    let where = scope.clause;
    if (scope.bound) params.push(partition);
    if (lastCursorValues || afterKeyValues) {
      const keyset = lastCursorValues
        ? keysetAfterPredicate(cursorCols, lastCursorValues)
        : keysetAfterPredicate(keyCols, afterKeyValues);
      where = `(${where}) AND ${keyset.clause}`;
      params.push(...keyset.params);
    }
    if (throughKeyValues) {
      const upper = keysetAtOrBeforePredicate(keyCols, throughKeyValues);
      // SQLite comparisons against NULL are neither true nor false. The first
      // bounded range therefore owns every corrupt row with a NULL logical-key
      // component explicitly; otherwise `key <= upper` would silently omit it.
      const nullKeys = keyCols.map((column) => `${column} IS NULL`).join(" OR ");
      const boundedUpper = afterKeyValues
        ? upper.clause
        : `((${nullKeys}) OR ${upper.clause})`;
      where = `(${where}) AND ${boundedUpper}`;
      params.push(...upper.params);
    }
    const sql = `SELECT rowid AS __cityscroll_scan_rowid, ${columns.join(", ")} FROM ${table} WHERE ${where} ORDER BY ${orderBy} LIMIT ${requestLimit}`;
    const rows = await adapter.select(sql, params);
    const remaining = maxTotalRows === null ? rows.length : Math.max(0, maxTotalRows - observedRows);
    const retainedRows = rows.slice(0, remaining);
    addRowsToKeyMap(byKey, retainedRows, keyCols);
    observedRows += retainedRows.length;
    if (retainedRows.length < rows.length) {
      scanComplete = false;
      break;
    }
    if (rows.length === 0) break;
    if (adaptive) {
      const encodedBytes = Buffer.byteLength(JSON.stringify(rows), "utf8");
      limit = partitionScanPageRowsFromBytes({
        encodedBytes,
        rowCount: rows.length,
        targetBytes: targetPageBytes,
        maxRows: maxPageRows,
      });
    }
    if (rows.length < requestLimit) break;
    const lastRow = rows[rows.length - 1];
    lastCursorValues = [...keyCols.map((column) => lastRow[column]), lastRow.__cityscroll_scan_rowid];
  }
  Object.defineProperties(byKey, {
    scanComplete: { value: scanComplete, enumerable: false },
    observedRows: { value: observedRows, enumerable: false },
  });
  return byKey;
}

/** Tolerant of storage-affinity coercion (e.g. a TEXT-affinity column round-tripping a number as a string). */
function normalizedColumnsJson(columns) {
  const normalized = {};
  for (const key of Object.keys(columns).sort()) {
    const value = columns[key];
    normalized[key] = value === null || value === undefined ? null : String(value);
  }
  return JSON.stringify(normalized);
}

/** Diff a table's expected (source-derived) rows against what the target actually holds, for one partition. */
export function classifyPartitionFindings({ entry, table, partition, expectedRows, observedByKey }) {
  const findings = [];
  const expectedKeys = new Set(expectedRows.map((row) => row.key));
  for (const row of expectedRows) {
    const observed = observedByKey.get(row.key) || [];
    if (observed.length === 0) {
      findings.push({ classification: "missing", model_id: entry.model_id, table, partition, key: row.key });
    } else if (observed.length > 1) {
      findings.push({ classification: "duplicate", model_id: entry.model_id, table, partition, key: row.key, observed_count: observed.length });
    } else if (normalizedColumnsJson(row.columns) !== normalizedColumnsJson(observed[0])) {
      findings.push({ classification: "stale", model_id: entry.model_id, table, partition, key: row.key });
    }
  }
  for (const key of observedByKey.keys()) {
    if (!expectedKeys.has(key)) {
      findings.push({ classification: "unexpected", model_id: entry.model_id, table, partition, key, observed_count: observedByKey.get(key).length });
    }
  }
  return findings;
}

export function sortFindings(findings) {
  return [...findings].sort((left, right) => (
    compareText(left.model_id, right.model_id)
    || compareText(left.table, right.table)
    || compareText(left.partition, right.partition)
    || compareText(left.classification, right.classification)
    || compareText(left.key, right.key)
  ));
}

/** Model ids that store a queryable per-partition (or per-model) watermark column; ocp_awards stores none. */
const WATERMARK_TARGETS = Object.freeze({
  keyword_search: { table: "keyword_search_families", column: "as_of", keyColumn: "family_id" },
  entity_intelligence: { table: "entity_intelligence_meta", column: "generated_at", keyColumn: "id", keyValue: "current" },
});

function expectedWatermark(entry, sourceDocument, partition) {
  if (entry.watermark.scope === "partition") {
    return sourceDocument?.families?.[partition]?.[entry.watermark.field] ?? null;
  }
  return sourceDocument?.[entry.watermark.field] ?? null;
}

async function verifyWatermark({ entry, sourceDocument, partition, adapter }) {
  const target = WATERMARK_TARGETS[entry.model_id];
  if (!target) return { model_id: entry.model_id, partition, status: "not_applicable", expected: null, observed: null };
  const expected = expectedWatermark(entry, sourceDocument, partition);
  const keyValue = target.keyValue ?? partition;
  const rows = await adapter.select(`SELECT ${target.column} FROM ${target.table} WHERE ${target.keyColumn} = ?`, [keyValue]);
  const observed = rows[0]?.[target.column] ?? null;
  return { model_id: entry.model_id, partition, status: observed === expected ? "match" : "mismatch", expected, observed };
}

function firstWord(text) {
  const word = String(text || "").trim().split(/\s+/)[0] || "";
  return word.replace(/[^\p{L}\p{N}_-]/gu, "");
}

/** One representative query per model: an FTS lookup for keyword search, a key lookup for the others. */
const REPRESENTATIVE_QUERY = Object.freeze({
  async keyword_search({ entry, partition, rowsByTable, adapter }) {
    const sample = (rowsByTable.get("keyword_search_documents") || [])[0];
    if (!sample) return { model_id: entry.model_id, partition, status: "skipped_no_rows", detail: null };
    const word = firstWord(sample.columns.search_text);
    if (!word) return { model_id: entry.model_id, partition, status: "skipped_no_rows", detail: null };
    const rows = await adapter.select(
      "SELECT document_id FROM keyword_search_fts WHERE family_id = ? AND keyword_search_fts MATCH ?",
      [partition, `"${word.replaceAll('"', '""')}"`],
    );
    const found = rows.some((row) => row.document_id === sample.columns.document_id);
    return {
      model_id: entry.model_id, partition, status: found ? "passed" : "failed",
      detail: found ? null : `fts lookup for "${word}" did not return ${sample.columns.document_id}`,
    };
  },
  async ocp_awards({ entry, partition, rowsByTable, adapter }) {
    const sample = (rowsByTable.get("ocp_awards_warehouse") || [])[0];
    if (!sample) return { model_id: entry.model_id, partition, status: "skipped_no_rows", detail: null };
    const rows = await adapter.select(
      `SELECT vendor_name FROM ocp_awards_warehouse WHERE ${keyPredicate(entry, "ocp_awards_warehouse", sample.key_values)}`,
      [],
    );
    const ok = rows[0]?.vendor_name === sample.columns.vendor_name;
    return { model_id: entry.model_id, partition, status: ok ? "passed" : "failed", detail: ok ? null : "key lookup returned an unexpected vendor_name" };
  },
  async entity_intelligence({ entry, partition, rowsByTable, adapter }) {
    const sample = (rowsByTable.get("entity_intelligence_entities") || [])[0];
    if (!sample) return { model_id: entry.model_id, partition, status: "skipped_no_rows", detail: null };
    const rows = await adapter.select(
      `SELECT display_name FROM entity_intelligence_entities WHERE ${keyPredicate(entry, "entity_intelligence_entities", sample.key_values)}`,
      [],
    );
    const ok = rows[0]?.display_name === sample.columns.display_name;
    return { model_id: entry.model_id, partition, status: ok ? "passed" : "failed", detail: ok ? null : "key lookup returned an unexpected display_name" };
  },
});

/**
 * Compare source-derived expectations against a target adapter for exactly
 * the given (model_id, partition) selection: key presence, per-table counts,
 * duplicates, staleness, unexpected rows, the stored watermark, and one
 * representative query per model. Shared by canary (after a bounded publish)
 * and reconcile (against an already-accepted generation, no publish at all).
 */
export async function verifyPartitionScope({ manifest, sourceDocuments, adapter, selection }) {
  const findings = [];
  const watermarks = [];
  const representativeQueries = [];
  let rowsScanned = 0;

  for (const { model_id, partition } of selection) {
    const entry = modelEntry(manifest, model_id);
    const sourceDocument = sourceDocuments[model_id];
    const { rows } = tableRows(entry, sourceDocument);
    const partitionRows = rows.filter((row) => row.partition === partition);
    rowsScanned += partitionRows.length;

    const rowsByTable = new Map();
    for (const row of partitionRows) {
      if (!rowsByTable.has(row.table)) rowsByTable.set(row.table, []);
      rowsByTable.get(row.table).push(row);
    }

    for (const table of entry.tables.map((candidate) => candidate.name)) {
      const expectedRows = rowsByTable.get(table) || [];
      const observedByKey = await scanTableForPartition({ entry, table, partition, adapter });
      findings.push(...classifyPartitionFindings({ entry, table, partition, expectedRows, observedByKey }));
    }

    watermarks.push(await verifyWatermark({ entry, sourceDocument, partition, adapter }));

    const representativeQuery = REPRESENTATIVE_QUERY[model_id];
    if (representativeQuery) {
      representativeQueries.push(await representativeQuery({ entry, partition, rowsByTable, adapter }));
    }
  }

  return { findings: sortFindings(findings), watermarks, representativeQueries, rowsScanned };
}

function compareKeyValues(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const comparison = compareText(String(left[index] ?? ""), String(right[index] ?? ""));
    if (comparison !== 0) return comparison;
  }
  return 0;
}

function tableVerificationChunks({ entry, table, expectedRows, maxRows }) {
  const ordered = [...expectedRows].sort((left, right) => compareKeyValues(left.key_values, right.key_values));
  if (ordered.length === 0) {
    return [{ entry, table, expectedRows: [], afterKeyValues: null, throughKeyValues: null }];
  }
  const chunks = [];
  for (let start = 0; start < ordered.length; start += maxRows) {
    const rows = ordered.slice(start, start + maxRows);
    const final = start + rows.length === ordered.length;
    chunks.push({
      entry,
      table,
      expectedRows: rows,
      afterKeyValues: start === 0 ? null : ordered[start - 1].key_values,
      // The final range is deliberately open-ended so unexpected target rows
      // after the last expected key are still covered.
      throughKeyValues: final ? null : rows[rows.length - 1].key_values,
    });
  }
  return chunks;
}

/**
 * Verify every selected changed partition as a finite sequence of bounded
 * table-key ranges. `maxPartitions` bounds each sequential window,
 * `maxRows` bounds the expected rows in a chunk and every SELECT page, and
 * `maxFindings` stops a corrupt generation without allowing partial coverage
 * to report consistency.
 */
export async function verifyPartitionScopeCompletely({
  manifest,
  sourceDocuments,
  adapter,
  selection,
  maxPartitions,
  maxRows,
  maxFindings,
}) {
  for (const [name, value] of Object.entries({ maxPartitions, maxRows, maxFindings })) {
    if (!Number.isInteger(value) || value < 1) canaryFail(`${name} must be a positive integer`);
  }

  const work = [];
  const partitions = [];
  const partitionChecks = [];
  for (const [partitionIndex, item] of selection.entries()) {
    const entry = modelEntry(manifest, item.model_id);
    const sourceDocument = sourceDocuments[item.model_id];
    const partitionRows = tableRows(entry, sourceDocument).rows
      .filter((row) => row.partition === item.partition);
    const rowsByTable = new Map();
    for (const row of partitionRows) {
      if (!rowsByTable.has(row.table)) rowsByTable.set(row.table, []);
      rowsByTable.get(row.table).push(row);
    }
    const chunks = [];
    for (const table of entry.tables.map((candidate) => candidate.name)) {
      chunks.push(...tableVerificationChunks({
        entry,
        table,
        expectedRows: rowsByTable.get(table) || [],
        maxRows,
      }));
    }
    const partitionCoverage = {
      model_id: item.model_id,
      partition: item.partition,
      changed_rows: item.rows ?? null,
      expected_rows: partitionRows.length,
      chunks_total: chunks.length,
      chunks_completed: 0,
      complete: false,
    };
    partitions.push(partitionCoverage);
    partitionChecks.push({ entry, sourceDocument, rowsByTable });
    for (const chunk of chunks) work.push({ ...chunk, partitionIndex, partition: item.partition });
  }

  const windows = [];
  for (let start = 0; start < partitions.length; start += maxPartitions) {
    const members = partitions.slice(start, start + maxPartitions);
    windows.push({
      ordinal: windows.length,
      partition_count: members.length,
      expected_rows: members.reduce((sum, item) => sum + item.expected_rows, 0),
      chunks_total: members.reduce((sum, item) => sum + item.chunks_total, 0),
      chunks_completed: 0,
      complete: false,
    });
  }

  const findings = [];
  const watermarks = [];
  const representativeQueries = [];
  let rowsScanned = 0;
  let observedRows = 0;
  let abortedReason = null;

  for (const chunk of work) {
    const observedByKey = await scanTableForPartition({
      entry: chunk.entry,
      table: chunk.table,
      partition: chunk.partition,
      adapter,
      maxPageRows: maxRows,
      maxTotalRows: maxRows,
      afterKeyValues: chunk.afterKeyValues,
      throughKeyValues: chunk.throughKeyValues,
    });
    observedRows += observedByKey.observedRows;
    const chunkFindings = classifyPartitionFindings({
      entry: chunk.entry,
      table: chunk.table,
      partition: chunk.partition,
      expectedRows: chunk.expectedRows,
      observedByKey,
    });
    const remaining = Math.max(0, maxFindings - findings.length);
    findings.push(...chunkFindings.slice(0, remaining));
    rowsScanned += chunk.expectedRows.length;

    if (!observedByKey.scanComplete) {
      abortedReason = "max_rows";
      break;
    }
    const coverage = partitions[chunk.partitionIndex];
    coverage.chunks_completed += 1;

    if (chunkFindings.length > remaining || findings.length >= maxFindings) {
      abortedReason = "max_findings";
      break;
    }

    if (coverage.chunks_completed !== coverage.chunks_total) continue;
    const { entry, sourceDocument, rowsByTable } = partitionChecks[chunk.partitionIndex];
    watermarks.push(await verifyWatermark({
      entry, sourceDocument, partition: chunk.partition, adapter,
    }));
    const representativeQuery = REPRESENTATIVE_QUERY[entry.model_id];
    if (representativeQuery) {
      representativeQueries.push(await representativeQuery({
        entry, partition: chunk.partition, rowsByTable, adapter,
      }));
    }
    coverage.complete = true;
  }

  for (const window of windows) {
    const members = partitions.slice(
      window.ordinal * maxPartitions,
      (window.ordinal + 1) * maxPartitions,
    );
    window.chunks_completed = members.reduce((sum, item) => sum + item.chunks_completed, 0);
    window.complete = members.every((item) => item.complete);
  }
  const complete = !abortedReason && partitions.every((item) => item.complete);
  return {
    findings: sortFindings(findings),
    watermarks,
    representativeQueries,
    rowsScanned,
    coverage: {
      complete,
      aborted_reason: abortedReason,
      candidate_partitions: selection.length,
      verified_partitions: partitions.filter((item) => item.complete).length,
      expected_rows: partitions.reduce((sum, item) => sum + item.expected_rows, 0),
      observed_rows: observedRows,
      chunks_total: partitions.reduce((sum, item) => sum + item.chunks_total, 0),
      chunks_completed: partitions.reduce((sum, item) => sum + item.chunks_completed, 0),
      windows,
      partitions,
    },
  };
}

/**
 * Publication batches must be no larger than the canary row cap, so a
 * row-capped slice is a prefix of the wide plan's batches and those batches
 * keep the same ids. A shorter slice under the same ordinal would make the
 * wide phase skip operations it had not applied.
 */
export function canaryBatchOpCap({ maxOpsPerBatch, policy }) {
  const cap = Math.min(maxOpsPerBatch, policy.canary.max_rows);
  if (!Number.isInteger(cap) || cap < 1) canaryFail("canary batch cap must be a positive integer");
  return cap;
}

/** Largest multiple of the batch size that still fits in the row cap. */
export function alignedCanaryRowCap({ maxRows, batchOps }) {
  if (!Number.isInteger(maxRows) || maxRows < 1) canaryFail("canary row cap must be a positive integer");
  if (!Number.isInteger(batchOps) || batchOps < 1) canaryFail("canary batch size must be a positive integer");
  const aligned = Math.floor(maxRows / batchOps) * batchOps;
  if (aligned < 1) canaryFail("canary row cap does not cover one publication batch");
  return aligned;
}

/**
 * Select a bounded partition set from a delta plan: every changed partition
 * is a candidate, greedily accepted in (model_id, partition) order while
 * staying within the policy's canary scope. A candidate whose own row count
 * already exceeds the row bound is skipped rather than admitted whole.
 * When every changed partition is over the row bound, select a row-capped
 * prefix of the first one (`row_cap` on that selection, `sliced: true`)
 * instead of refusing the release. Refuses only when that prefix cannot be
 * formed. An empty change set still selects nothing and passes.
 */
export function selectCanaryScope({ plan, policy, maxPartitions = null, maxRows = null }) {
  if (!plan || plan.schema !== PLAN_SCHEMA) canaryFail("canary requires a delta plan (cityscroll.d1-delta-plan.v2)");
  if (plan.operation !== "delta") canaryFail(`canary runs against a delta plan only, got operation "${plan.operation}"`);

  const boundPartitions = maxPartitions ?? policy.canary.max_partitions;
  const boundRows = maxRows ?? policy.canary.max_rows;
  if (boundPartitions > policy.canary.max_partitions) {
    canaryFail(`requested canary scope of ${boundPartitions} partitions exceeds the policy maximum of ${policy.canary.max_partitions}`);
  }
  if (boundRows > policy.canary.max_rows) {
    canaryFail(`requested canary scope of ${boundRows} rows exceeds the policy maximum of ${policy.canary.max_rows}`);
  }

  const candidates = [];
  for (const model of [...plan.models].sort((left, right) => compareText(left.model_id, right.model_id))) {
    for (const partition of [...model.partitions].sort((left, right) => compareText(left.partition, right.partition))) {
      if (!partition.counts || partition.counts.total_ops === 0) continue;
      candidates.push({ model_id: model.model_id, partition: partition.partition, rows: partition.counts.total_ops });
    }
  }

  const selected = [];
  let rows = 0;
  for (const candidate of candidates) {
    if (selected.length >= boundPartitions) break;
    if (candidate.rows > boundRows) continue;
    if (selected.length > 0 && rows + candidate.rows > boundRows) continue;
    selected.push({ model_id: candidate.model_id, partition: candidate.partition });
    rows += candidate.rows;
  }

  let sliced = false;
  if (candidates.length > 0 && selected.length === 0) {
    if (boundPartitions < 1 || boundRows < 1) {
      canaryFail(
        `no changed partition fits the canary policy (max_partitions=${policy.canary.max_partitions}, max_rows=${policy.canary.max_rows}); `
        + "shrink the release or widen the policy before publishing production-wide",
      );
    }
    const candidate = candidates[0];
    const rowCap = Math.min(boundRows, candidate.rows);
    selected.push({ model_id: candidate.model_id, partition: candidate.partition, row_cap: rowCap });
    rows = rowCap;
    sliced = true;
  }

  return {
    selected,
    rows,
    candidate_count: candidates.length,
    truncated: candidates.length > selected.length || sliced,
    sliced,
  };
}

/**
 * Shrink a sliced selection so its op count is a whole number of publication
 * batches. Whole-partition selections are unchanged.
 */
export function alignCanarySlice(scope, batchOps) {
  if (!scope?.sliced) return scope;
  const aligned = Math.min(scope.rows, alignedCanaryRowCap({ maxRows: scope.rows, batchOps }));
  return {
    ...scope,
    rows: aligned,
    selected: scope.selected.map((item) => (
      Number.isInteger(item.row_cap) ? { ...item, row_cap: aligned } : item
    )),
  };
}

function totalsForPartitions(partitions) {
  const totals = {
    insert: 0, update: 0, delete: 0, unchanged: 0, total_ops: 0,
    unchanged_partitions: 0, changed_partitions: 0, added_partitions: 0, removed_partitions: 0,
  };
  for (const partition of partitions) {
    for (const field of ["insert", "update", "delete", "unchanged", "total_ops"]) totals[field] += partition.counts[field];
    totals[`${partition.status}_partitions`] += 1;
  }
  return totals;
}

function opIdentity(op) {
  return `${op.table}|${op.key}`;
}

function countsForOps(ops) {
  const counts = { insert: ops.insert.length, update: ops.update.length, delete: ops.delete.length, unchanged: 0, total_ops: 0 };
  counts.total_ops = counts.insert + counts.update + counts.delete;
  return counts;
}

/**
 * Keep the first `rowCap` resolved operations of one partition. The retained
 * set is a prefix of resolvePartitionOps, so re-planning it reproduces that
 * prefix and the same leading batch ids.
 */
function trimPartitionToRowCap({ entry, planModel, partitionPlan, sourceDocument, rowCap }) {
  const currentRows = tableRows(entry, sourceDocument).rows;
  const currentRowsByKey = new Map(currentRows.map((row) => [`${row.table}|${row.key}`, row]));
  const resolved = resolvePartitionOps(entry, { ...planModel, partitions: [partitionPlan] }, currentRowsByKey);
  const prefix = (resolved[0]?.ops || []).slice(0, rowCap);
  const keep = new Set(prefix.map((op) => `${op.table}|${op.key_values.join("|")}`));
  const ops = {
    insert: (partitionPlan.ops?.insert || []).filter((op) => keep.has(opIdentity(op))),
    update: (partitionPlan.ops?.update || []).filter((op) => keep.has(opIdentity(op))),
    delete: (partitionPlan.ops?.delete || []).filter((op) => keep.has(opIdentity(op))),
  };
  if (countsForOps(ops).total_ops !== prefix.length) {
    canaryFail(`row-capped slice for ${planModel.model_id} ${partitionPlan.partition} did not match the publication prefix`);
  }
  return { ...partitionPlan, ops, counts: countsForOps(ops) };
}

/**
 * A delta plan reduced to exactly the selected (model_id, partition) pairs,
 * same schema, ready for planBatches. A selection with `row_cap` keeps only
 * that many leading operations.
 */
export function scopedDeltaPlan(plan, selected, { manifest = null, sourceDocuments = null } = {}) {
  const wanted = new Map();
  for (const item of selected) {
    if (!wanted.has(item.model_id)) wanted.set(item.model_id, new Map());
    wanted.get(item.model_id).set(item.partition, item.row_cap ?? null);
  }
  const models = plan.models
    .filter((model) => wanted.has(model.model_id))
    .map((model) => {
      const limits = wanted.get(model.model_id);
      const partitions = model.partitions
        .filter((partition) => limits.has(partition.partition))
        .map((partition) => {
          const rowCap = limits.get(partition.partition);
          if (!Number.isInteger(rowCap)) return partition;
          if (!manifest || !sourceDocuments) canaryFail("a row-capped canary slice needs the manifest and source documents");
          const entry = modelEntry(manifest, model.model_id);
          return trimPartitionToRowCap({
            entry,
            planModel: model,
            partitionPlan: partition,
            sourceDocument: sourceDocuments[model.model_id],
            rowCap,
          });
        });
      return { ...model, partitions, totals: totalsForPartitions(partitions) };
    });
  return { ...plan, models };
}

/**
 * Compose the closed-shape canary evidence object. Status is always derived
 * here, never trusted from a caller, so a failing publish or a failing
 * verification can never be reported as "passed".
 */
export function buildCanaryEvidence({ generation, policy, scope, publishReceipt = null, verification = null, recordedAt = new Date().toISOString() }) {
  const findings = sortFindings(verification?.findings || []);
  const watermarks = verification?.watermarks || [];
  const representativeQueries = verification?.representativeQueries || [];

  const publishFailed = publishReceipt !== null && publishReceipt.status !== "complete";
  const invariantFailed = findings.length > 0
    || watermarks.some((watermark) => watermark.status === "mismatch")
    || representativeQueries.some((query) => query.status === "failed");
  const status = publishFailed || invariantFailed ? "failed" : "passed";
  const reason = publishFailed
    ? `canary publish did not complete: ${publishReceipt.status}`
    : invariantFailed
      ? "canary verification found an invariant mismatch"
      : "canary verification found no invariant mismatch";

  const base = {
    schema: D1_CANARY_EVIDENCE_SCHEMA,
    recorded_at: recordedAt,
    generation: generation ?? null,
    status,
    reason,
    policy: { max_partitions: policy.canary.max_partitions, max_rows: policy.canary.max_rows },
    scope: {
      candidate_count: scope.candidate_count,
      selected: scope.selected,
      rows: scope.rows,
      truncated: scope.truncated,
      sliced: Boolean(scope.sliced),
    },
    publish_status: publishReceipt?.status ?? null,
    findings,
    findings_count: findings.length,
    watermarks,
    representative_queries: representativeQueries,
  };
  return { ...base, content_hash: sha256Hex(stableStringify(base)) };
}

async function lookupRow({ entry, table, keyValues, adapter }) {
  const columns = TABLE_COLUMNS[table];
  if (!columns) canaryFail(`no TABLE_COLUMNS entry for ${table}`);
  return adapter.select(
    `SELECT ${columns.join(", ")} FROM ${table} WHERE ${keyPredicate(entry, table, keyValues)}`,
    [],
  );
}

function representativeRows(entry, upserts, rowsByKey) {
  const applied = new Set(upserts.map((op) => opIdentity(op)));
  const rowsByTable = new Map();
  for (const op of upserts) {
    const row = rowsByKey.get(`${op.table}|${op.key}`);
    if (!row) continue;
    const identity = entry.tables.find((table) => table.name === op.table)?.identity;
    if (identity?.strategy === "companion") continue;
    const companions = entry.tables
      .filter((table) => table.identity?.strategy === "companion" && table.identity.of === op.table)
      .map((table) => table.name);
    if (companions.some((table) => !applied.has(`${table}|${op.key}`))) continue;
    if (!rowsByTable.has(op.table)) rowsByTable.set(op.table, []);
    rowsByTable.get(op.table).push(row);
  }
  return rowsByTable;
}

function sliceWritesWatermark(entry, partition, partitionPlan) {
  const target = WATERMARK_TARGETS[entry.model_id];
  if (!target) return true;
  const key = target.keyValue ?? partition;
  const ops = [
    ...(partitionPlan.ops?.insert || []),
    ...(partitionPlan.ops?.update || []),
    ...(partitionPlan.ops?.delete || []),
  ];
  return ops.some((op) => op.table === target.table && op.key === key);
}

/**
 * Prove the applied row cap, not the rest of a large partition. Pre-existing
 * rows and not-yet-published tail rows are reconciled after the wide delta.
 */
export async function verifySlicedCanary({ manifest, sourceDocuments, adapter, plan }) {
  const findings = [];
  const watermarks = [];
  const representativeQueries = [];
  let rowsScanned = 0;

  for (const planModel of plan.models) {
    const entry = modelEntry(manifest, planModel.model_id);
    const sourceDocument = sourceDocuments[planModel.model_id];
    const rowsByKey = new Map(tableRows(entry, sourceDocument).rows.map((row) => [`${row.table}|${row.key}`, row]));
    for (const partitionPlan of planModel.partitions) {
      const partition = partitionPlan.partition;
      const upserts = [...(partitionPlan.ops?.insert || []), ...(partitionPlan.ops?.update || [])];
      const deletes = partitionPlan.ops?.delete || [];
      for (const op of deletes) {
        rowsScanned += 1;
        const observed = await lookupRow({ entry, table: op.table, keyValues: op.key_values, adapter });
        if (observed.length > 0) {
          findings.push({
            classification: "stale", model_id: entry.model_id, table: op.table, partition, key: op.key,
          });
        }
      }
      for (const op of upserts) {
        rowsScanned += 1;
        const expected = rowsByKey.get(`${op.table}|${op.key}`);
        const observed = await lookupRow({ entry, table: op.table, keyValues: op.key_values, adapter });
        if (!expected) {
          findings.push({
            classification: "missing", model_id: entry.model_id, table: op.table, partition, key: op.key,
          });
        } else if (observed.length === 0) {
          findings.push({
            classification: "missing", model_id: entry.model_id, table: op.table, partition, key: op.key,
          });
        } else if (observed.length > 1) {
          findings.push({
            classification: "duplicate", model_id: entry.model_id, table: op.table, partition, key: op.key, observed_count: observed.length,
          });
        } else if (normalizedColumnsJson(expected.columns) !== normalizedColumnsJson(observed[0])) {
          findings.push({
            classification: "stale", model_id: entry.model_id, table: op.table, partition, key: op.key,
          });
        }
      }
      if (sliceWritesWatermark(entry, partition, partitionPlan)) {
        watermarks.push(await verifyWatermark({ entry, sourceDocument, partition, adapter }));
      } else {
        watermarks.push({
          model_id: entry.model_id,
          partition,
          status: "not_in_slice",
          expected: expectedWatermark(entry, sourceDocument, partition),
          observed: null,
        });
      }
      const representativeQuery = REPRESENTATIVE_QUERY[entry.model_id];
      if (representativeQuery) {
        representativeQueries.push(await representativeQuery({
          entry,
          partition,
          rowsByTable: representativeRows(entry, upserts, rowsByKey),
          adapter,
        }));
      }
    }
  }

  return { findings: sortFindings(findings), watermarks, representativeQueries, rowsScanned };
}

/**
 * Run a canary: select a bounded partition set, apply it through the
 * existing bounded publisher against `adapter`, then verify. When nothing in
 * the plan changed, the canary trivially passes with an empty scope. A
 * partition larger than the row cap is proved by a prefix of its publication
 * batches, not by raising the cap. Never returns a receipt claiming the
 * generation was accepted; that stays the caller's decision, gated on
 * evidence.status === "passed".
 */
export async function runCanary({
  plan, manifest, sourceDocuments, generation, policy,
  fenceStore, holder, fingerprint, executor, adapter,
  maxOpsPerBatch = DEFAULT_MAX_OPS_PER_BATCH, maxPartitions = null, maxRows = null,
  recordedAt = new Date().toISOString(),
}) {
  validateReleasePolicy(policy);
  const batchOps = canaryBatchOpCap({ maxOpsPerBatch, policy });
  const scope = alignCanarySlice(
    selectCanaryScope({ plan, policy, maxPartitions, maxRows }),
    batchOps,
  );

  if (scope.selected.length === 0) {
    return buildCanaryEvidence({ generation, policy, scope, publishReceipt: null, verification: null, recordedAt });
  }

  const canaryPlan = scopedDeltaPlan(plan, scope.selected, { manifest, sourceDocuments });
  const batchPlan = planBatches({ plan: canaryPlan, manifest, sourceDocuments, generation, maxOpsPerBatch: batchOps });
  const publishReceipt = await publishBounded({ batchPlan, manifest, fenceStore, holder, fingerprint, executor });

  if (publishReceipt.status !== "complete") {
    return buildCanaryEvidence({ generation, policy, scope, publishReceipt, verification: null, recordedAt });
  }

  const verification = scope.sliced
    ? await verifySlicedCanary({ manifest, sourceDocuments, adapter, plan: canaryPlan })
    : await verifyPartitionScope({ manifest, sourceDocuments, adapter, selection: scope.selected });
  return buildCanaryEvidence({ generation, policy, scope, publishReceipt, verification, recordedAt });
}

/**
 * A flag with no following token, or one immediately followed by another
 * flag (e.g. `--remote --config path`, the shape a bare wrangler-style
 * boolean flag takes in .github/workflows/deploy-worker.yml), is a boolean
 * flag: it is recorded as `true` rather than swallowing the next flag's name
 * as its own value. Swallowing it is exactly the bug class that broke this
 * ladder's other CLIs on a bare `--remote` ahead of `--config`; parsing here
 * must not repeat it.
 */
export function parseArgs(argv) {
  const args = { command: argv[2] };
  for (let index = 3; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith("--")) canaryFail(`unknown argument ${flag}`);
    const name = flag.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      args[name] = true;
    } else {
      args[name] = next;
      index += 1;
    }
  }
  return args;
}

function required(args, name) {
  if (args[name] === undefined || args[name] === "") canaryFail(`missing --${name}`);
  return args[name];
}

function writeOutput(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!path) {
    process.stdout.write(text);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.command === "select") {
    const plan = JSON.parse(readFileSync(required(args, "plan"), "utf8"));
    const policy = loadReleasePolicy(args.policy || DEFAULT_RELEASE_POLICY_PATH);
    const scope = selectCanaryScope({
      plan, policy,
      maxPartitions: args["max-partitions"] ? Number(args["max-partitions"]) : null,
      maxRows: args["max-rows"] ? Number(args["max-rows"]) : null,
    });
    writeOutput(args.out, scope);
    return 0;
  }
  if (args.command === "check") {
    const evidence = JSON.parse(readFileSync(required(args, "evidence"), "utf8"));
    if (evidence.schema !== D1_CANARY_EVIDENCE_SCHEMA) canaryFail(`evidence has the wrong schema, expected ${D1_CANARY_EVIDENCE_SCHEMA}`);
    console.log(evidence.status === "passed" ? "d1_canary: passed" : `d1_canary: failed: ${evidence.reason}`);
    return evidence.status === "passed" ? 0 : 1;
  }
  console.error("d1_canary: usage: select --plan <deltaplan.json> [--policy <path>] [--max-partitions <n>] [--max-rows <n>] [--out <path>]"
    + " | check --evidence <path>");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
