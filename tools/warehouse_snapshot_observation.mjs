import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolves a source contract's warehouse snapshot observation.
 *
 * A `warehouse_snapshot` entry in `site/data/source_contracts.json` normally
 * records both the declared artifact path (policy) and the artifact's
 * `materialized_at` / `row_count` (an observation restamped by whoever rebuilt
 * the artifact). The contracts listed in {@link OBSERVED_SNAPSHOT_ARTIFACTS}
 * declare only the policy; their observation is read from the validated lookup
 * the entry names, so a data refresh never edits the registry.
 *
 * Every other contract keeps its registry-declared observation unchanged.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export const OBSERVED_SNAPSHOT_ARTIFACTS = Object.freeze({
  "ocp-recent-contract-awards": Object.freeze({
    artifact: "site/data/ocp_awards_warehouse_lookup.json",
    dataset_id: "qyyg-4tf5",
  }),
});

const cache = new Map();

function readLookup(root, artifact) {
  const file = join(root, artifact);
  if (!existsSync(file)) return { error: `lookup ${artifact} is missing` };
  const stamp = statSync(file);
  const key = `${file}:${stamp.size}:${stamp.mtimeMs}`;
  if (!cache.has(key)) {
    try {
      cache.set(key, { lookup: JSON.parse(readFileSync(file, "utf8")) });
    } catch (error) {
      cache.set(key, { error: `lookup ${artifact} is not valid JSON: ${error.message}` });
    }
  }
  return cache.get(key);
}

/** The observation a materialized lookup carries about itself, or the problems that stop it being trusted. */
export function observationFromLookup(lookup, { artifact, dataset_id: datasetId } = {}) {
  const problems = [];
  const rows = Array.isArray(lookup?.rows) ? lookup.rows : null;
  if (!rows) problems.push(`${artifact}: rows must be an array`);
  if (datasetId && lookup?.dataset_id !== datasetId) {
    problems.push(`${artifact}: dataset_id must be ${datasetId}`);
  }
  if (!(typeof lookup?.materialized_at === "string" && Number.isFinite(Date.parse(lookup.materialized_at)))) {
    problems.push(`${artifact}: materialized_at must be an ISO timestamp`);
  }
  if (!Number.isInteger(lookup?.row_count) || lookup.row_count <= 0 || (rows && lookup.row_count !== rows.length)) {
    problems.push(`${artifact}: row_count must be positive and equal rows.length`);
  }
  return problems.length
    ? { problems }
    : { materialized_at: lookup.materialized_at, row_count: lookup.row_count, problems: [] };
}

/**
 * @returns {null | {status: string, artifact: string, materialized_at: string|null,
 *   row_count: number|null, basis: "registry"|"lookup", problems: string[]}}
 */
export function resolveWarehouseSnapshotObservation(contract, { root = ROOT } = {}) {
  const snapshot = contract?.warehouse_snapshot;
  if (!snapshot) return null;
  const declared = {
    status: snapshot.status,
    artifact: snapshot.artifact ?? null,
    materialized_at: snapshot.materialized_at ?? null,
    row_count: Number.isFinite(snapshot.row_count) ? snapshot.row_count : null,
  };
  const policy = OBSERVED_SNAPSHOT_ARTIFACTS[contract.id];
  if (!policy) return { ...declared, basis: "registry", problems: [] };

  const problems = [];
  if (snapshot.artifact !== policy.artifact) {
    problems.push(`${contract.id}: warehouse_snapshot.artifact must be ${policy.artifact}`);
  }
  if (snapshot.materialized_at !== undefined || snapshot.row_count !== undefined) {
    problems.push(
      `${contract.id}: warehouse_snapshot must not declare materialized_at or row_count; they are observed from ${policy.artifact}`,
    );
  }
  const read = readLookup(root, policy.artifact);
  if (read.error) problems.push(`${contract.id}: ${read.error}`);
  const observed = read.lookup ? observationFromLookup(read.lookup, policy) : { problems: [] };
  problems.push(...observed.problems.map((problem) => `${contract.id}: ${problem}`));
  return {
    status: declared.status,
    artifact: declared.artifact,
    materialized_at: observed.materialized_at ?? null,
    row_count: observed.row_count ?? null,
    basis: "lookup",
    problems,
  };
}

/** Resolved observations for every contract that has a snapshot, keyed by contract id. */
export function resolveWarehouseSnapshotObservations(registry, options) {
  const out = {};
  for (const contract of registry?.contracts || []) {
    const resolved = resolveWarehouseSnapshotObservation(contract, options);
    if (resolved) out[contract.id] = resolved;
  }
  return out;
}
