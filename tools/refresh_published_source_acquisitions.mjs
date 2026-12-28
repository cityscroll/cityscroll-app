#!/usr/bin/env node
// Prepare these independent acquisitions for the existing guarded R2 publisher.
// The full civic job publishes only the outputs admitted in this run.
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dueSlackHours, runRefreshCommands, selectedArtifactsForRun } from "./first_class_refresh.mjs";
import { sha256Bytes } from "./lib/procurement_index_coherence.mjs";
import { PRODUCER_REBUILD_RECEIPT_PATH } from "./rebuild_procurement_release_group.mjs";
import {
  PUBLISHED_ACQUISITION_SOURCES,
  publishedAcquisitionReceipt,
  readPublishedAcquisition,
  readVerifiedSbsDirectory,
} from "./lib/published_source_acquisition.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const OATH_SOURCE = "oath-trial-calendar";
const SBS_SOURCE = "sbs-certified-business-list";

// A missing active release used to be recorded and skipped. The civic job
// then exited 0, so acquisition stopped with no signal.
export const ACQUISITION_PREPARATION_FAILURES = new Set([
  "active_release_unreadable",
  "active_inputs_unreadable",
  "refresh_failed",
]);

export function acquisitionPreparationFailure(rows) {
  return rows.find((row) => ACQUISITION_PREPARATION_FAILURES.has(row.status)) || null;
}

function place(root, path, bytes) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
}

function isSbsRowShard(name) {
  return /^rows-\d{3}\.json$/.test(name);
}

async function restoreActive(root, artifact, active, options) {
  if (artifact.source_contract_id === SBS_SOURCE) {
    const { DIR } = await import("../warehouse/lib/sbs_certified_business_directory.mjs");
    const files = await readVerifiedSbsDirectory(active, options);
    for (const [path, bytes] of files) place(root, "site/" + path, bytes);
    for (const name of readdirSync(join(root, "site", DIR))) {
      if (isSbsRowShard(name) && !files.has(join(DIR, name))) unlinkSync(join(root, "site", DIR, name));
    }
    return;
  }
  place(root, artifact.public_artifact_path, active.bytes);
}

function sourceContract(registry, r2Registry, sourceId, artifactId, datasetId) {
  const artifact = registry.first_class_artifacts.find(({ id }) => id === artifactId);
  const dataset = r2Registry.datasets.find(({ dataset_id }) => dataset_id === datasetId);
  if (artifact?.source_contract_id !== sourceId || !dataset?.paths.includes(artifact.public_artifact_path)) {
    throw new Error(`published acquisition mapping disagrees with the registries for ${sourceId}`);
  }
  return { artifact, dataset };
}

function commandsSucceeded(refresh) {
  return refresh.status === "succeeded" && refresh.commands.every(({ status }) => status === "succeeded");
}

async function verifySbsCandidate(root, payload) {
  const { serveGateFindings, verifyDirectoryFiles } = await import("../warehouse/lib/sbs_certified_business_directory.mjs");
  try {
    return !serveGateFindings(payload).length
      && !verifyDirectoryFiles((path) => readFileSync(join(root, "site", path), "utf8")).length;
  } catch {
    return false;
  }
}

export async function preparePublishedSourceAcquisitions({
  root = ROOT,
  now,
  registry,
  r2Registry,
  fetchImpl,
  origin,
  procurementReceipt,
  entityGeo = false,
  meetings = false,
  skipFencedSbs = false,
  skipFencedOath = false,
  run = runRefreshCommands,
} = {}) {
  const rows = [];
  for (const [sourceId, { artifactId, datasetId }] of Object.entries(PUBLISHED_ACQUISITION_SOURCES)) {
    if (entityGeo && sourceId !== SBS_SOURCE) continue;
    if (meetings && sourceId !== OATH_SOURCE) continue;
    const { artifact, dataset } = sourceContract(registry, r2Registry, sourceId, artifactId, datasetId);
    const row = { source_contract_id: sourceId, dataset_id: datasetId };
    rows.push(row);
    let active;
    try {
      active = await readPublishedAcquisition(artifact, datasetId, { fetchImpl, origin });
    } catch {
      // The active release is the baseline. A transient read failure must
      // never cause a pinned historical copy to be sent to the publisher.
    }
    if (!active) {
      row.status = "active_release_unreadable";
      continue;
    }
    row.active_release = active.release;
    row.active_receipt = active.receipt;
    const fencedSbs = sourceId === SBS_SOURCE && active.plane === "r2-group-head";
    if ((entityGeo && !fencedSbs) || (skipFencedSbs && fencedSbs)) {
      row.status = "owned_by_other_publisher";
      continue;
    }
    const fencedOath = sourceId === OATH_SOURCE && active.plane === "r2-group-head";
    if ((meetings && !fencedOath) || (skipFencedOath && fencedOath)) {
      row.status = "owned_by_other_publisher";
      continue;
    }
    const previous = active.receipt?.observed_at;
    const cadence = artifact.normal_refresh_cadence_hours;
    const due = sourceId === SBS_SOURCE
      ? selectedArtifactsForRun({ first_class_artifacts: [artifact] }, root, now, false, "all", null, {
        [artifactId]: { vintage: previous, population: active.payload.row_count },
      }).length > 0
      : !previous || Date.parse(now) - Date.parse(previous) >= (cadence - dueSlackHours(cadence)) * 3_600_000;
    if (sourceId === "nycha-awarded-contracts") {
      // The current procurement run has already attempted NYCHA. Publish its
      // exact successful output without polling the source a second time.
      const proof = procurementReceipt?.source_acquisitions?.[sourceId];
      const path = join(root, artifact.public_artifact_path);
      try {
        const bytes = readFileSync(path);
        if (procurementReceipt?.status === "rebuilt" && proof?.artifact_sha256 === sha256Bytes(bytes)
          && proof.receipt?.source_contract_id === sourceId
          && Date.parse(proof.receipt.observed_at) >= Date.parse(procurementReceipt.generated_at)
          && (!previous || Date.parse(proof.receipt.observed_at) > Date.parse(previous))) {
          row.status = "ready";
          row.receipt = proof.receipt;
          row.paths = dataset.paths;
          continue;
        }
      } catch {
        // An absent output has no receipt to publish.
      }
      row.status = due ? "acquisition_not_advanced" : "not_due";
      continue;
    }
    if (!due && !entityGeo && !meetings) {
      row.status = "not_due";
      continue;
    }
    try {
      await restoreActive(root, artifact, active, { fetchImpl, origin });
    } catch {
      row.status = "active_inputs_unreadable";
      continue;
    }
    if (!due) {
      row.status = "not_due";
      continue;
    }
    const refresh = run(registry, {
      root, now, artifactIds: [artifactId], dependentMaterializers: false,
      stdio: ["ignore", 2, 2],
    });
    if (!commandsSucceeded(refresh)) {
      row.status = "refresh_failed";
      continue;
    }
    const payload = JSON.parse(readFileSync(join(root, artifact.public_artifact_path), "utf8"));
    const receipt = publishedAcquisitionReceipt(sourceId, payload);
    // Only a successful acquisition inside this run can move the pointer.
    if (!receipt || Date.parse(receipt.observed_at) < Date.parse(now)
      || (previous && Date.parse(receipt.observed_at) <= Date.parse(previous))) {
      row.status = sourceId === SBS_SOURCE ? "refresh_failed" : "acquisition_not_advanced";
      continue;
    }
    if (sourceId === SBS_SOURCE && !await verifySbsCandidate(root, payload)) {
      row.status = "refresh_failed";
      continue;
    }
    row.status = "ready";
    row.receipt = receipt;
    row.paths = dataset.paths;
  }
  return rows;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [receiptPath, mode] = process.argv.slice(2);
  if (!receiptPath) throw new Error("usage: refresh_published_source_acquisitions.mjs <receipt-path>");
  const read = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
  let procurementReceipt;
  try { procurementReceipt = read(PRODUCER_REBUILD_RECEIPT_PATH); } catch { /* no acquisition handoff */ }
  const rows = await preparePublishedSourceAcquisitions({
    now: new Date().toISOString(),
    registry: read("site/data/source_contracts.json"),
    r2Registry: read("ops/first-class-refresh/r2-data-plane-datasets.json"),
    procurementReceipt,
    origin: process.env.CITYSCROLL_PUBLIC_ORIGIN || undefined,
    entityGeo: mode === "--entity-geo",
    meetings: mode === "--meetings",
    skipFencedSbs: mode === "--catalog",
    skipFencedOath: mode === "--catalog",
  });
  place(ROOT, receiptPath, `${JSON.stringify({ sources: rows }, null, 2)}\n`);
  const failure = acquisitionPreparationFailure(rows);
  if (failure) {
    console.error(`published source acquisition failed: ${failure.source_contract_id} ${failure.status}`);
    process.exitCode = 1;
  }
}
