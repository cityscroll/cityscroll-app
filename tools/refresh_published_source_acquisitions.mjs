#!/usr/bin/env node
// Prepare these independent acquisitions for the existing guarded R2 publisher.
// The full civic job publishes only the outputs admitted in this run.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dueSlackHours, runRefreshCommands } from "./first_class_refresh.mjs";
import { sha256Bytes } from "./lib/procurement_index_coherence.mjs";
import { PRODUCER_REBUILD_RECEIPT_PATH } from "./rebuild_procurement_release_group.mjs";
import {
  PUBLISHED_ACQUISITION_SOURCES,
  publishedAcquisitionReceipt,
  readActivatedDataFile,
  readPublishedAcquisition,
} from "./lib/published_source_acquisition.mjs";

const ROOT = resolve(import.meta.dirname, "..");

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

async function restoreActive(root, artifact, datasetId, active, options) {
  if (artifact.source_contract_id === "sbs-certified-business-list") {
    const { DIR: SBS_DIR, verifyDirectoryFiles } = await import("../warehouse/lib/sbs_certified_business_directory.mjs");
    const manifestPath = artifact.public_artifact_path.slice("site/".length);
    const files = new Map([[manifestPath, active.bytes]]);
    for (const { path } of [...active.payload.shards, active.payload.names, active.payload.facets]) {
      if (!path.startsWith(`${SBS_DIR}/`)
        || !/^(?:rows-\d{3}|names|facets)\.json$/.test(path.slice(SBS_DIR.length + 1))) {
        throw new Error("invalid SBS release member");
      }
      const file = await readActivatedDataFile(`site/${path}`, datasetId, { ...options, expectedRelease: active.release });
      if (!file) throw new Error("SBS release member is missing or moved");
      files.set(path, file.bytes);
    }
    const findings = verifyDirectoryFiles((path) => files.get(path)?.toString("utf8"));
    if (findings.length) throw new Error("SBS release members failed integrity verification");
    for (const [path, bytes] of files) place(root, `site/${path}`, bytes);
    return;
  }
  place(root, artifact.public_artifact_path, active.bytes);
}

export async function preparePublishedSourceAcquisitions({
  root = ROOT,
  now,
  registry,
  r2Registry,
  fetchImpl,
  origin,
  procurementReceipt,
  run = runRefreshCommands,
} = {}) {
  const rows = [];
  for (const [sourceId, { artifactId, datasetId }] of Object.entries(PUBLISHED_ACQUISITION_SOURCES)) {
    const artifact = registry.first_class_artifacts.find(({ id }) => id === artifactId);
    const dataset = r2Registry.datasets.find(({ dataset_id }) => dataset_id === datasetId);
    if (artifact?.source_contract_id !== sourceId || !dataset?.paths.includes(artifact.public_artifact_path)) {
      throw new Error(`published acquisition mapping disagrees with the registries for ${sourceId}`);
    }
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
    const previous = active.receipt?.observed_at;
    const cadence = artifact.normal_refresh_cadence_hours;
    const due = !previous || Date.parse(now) - Date.parse(previous) >= (cadence - dueSlackHours(cadence)) * 3_600_000;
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
    if (!due) {
      row.status = "not_due";
      continue;
    }
    try {
      await restoreActive(root, artifact, datasetId, active, { fetchImpl, origin });
    } catch {
      row.status = "active_inputs_unreadable";
      continue;
    }
    const refresh = run(registry, {
      root, now, artifactIds: [artifactId], dependentMaterializers: false,
      stdio: ["ignore", 2, 2],
    });
    if (refresh.status !== "succeeded" || refresh.commands.some(({ status }) => status !== "succeeded")) {
      row.status = "refresh_failed";
      continue;
    }
    const payload = JSON.parse(readFileSync(join(root, artifact.public_artifact_path), "utf8"));
    const receipt = publishedAcquisitionReceipt(sourceId, payload);
    // Only a successful acquisition inside this run can move the pointer.
    if (!receipt || Date.parse(receipt.observed_at) < Date.parse(now)
      || (previous && Date.parse(receipt.observed_at) <= Date.parse(previous))) {
      row.status = "acquisition_not_advanced";
      continue;
    }
    row.status = "ready";
    row.receipt = receipt;
    row.paths = dataset.paths;
  }
  return rows;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [receiptPath] = process.argv.slice(2);
  if (!receiptPath) throw new Error("usage: refresh_published_source_acquisitions.mjs <receipt-path>");
  const read = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
  let procurementReceipt;
  try { procurementReceipt = read(PRODUCER_REBUILD_RECEIPT_PATH); } catch { /* no acquisition handoff */ }
  const rows = await preparePublishedSourceAcquisitions({
    now: new Date().toISOString(),
    registry: read("site/data/source_contracts.json"),
    r2Registry: read("ops/first-class-refresh/r2-data-plane-datasets.json"),
    procurementReceipt,
  });
  place(ROOT, receiptPath, `${JSON.stringify({ sources: rows }, null, 2)}\n`);
  const failure = acquisitionPreparationFailure(rows);
  if (failure) {
    console.error(`published source acquisition failed: ${failure.source_contract_id} ${failure.status}`);
    process.exitCode = 1;
  }
}
