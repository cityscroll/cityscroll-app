#!/usr/bin/env node
// Remeasure the served population without changing frozen publisher reviews,
// acquisition receipts, disposition decisions, or their historical dates.
// A DOE count change is written only when the served contract-id difference
// is a reviewed Checkbook movement. Every other difference refuses.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  combineProcurementBrowsePopulation,
  isShardedProcurementBrowsePopulation,
  procurementBrowsePopulationShardPaths,
} from "../../site/procurement_browse_population_shards.mjs";
import { readProcurementBrowsePopulation } from "../../tools/lib/procurement_browse_population_io.mjs";
import {
  doeCensusCountDecision,
  doeCensusReviewRecord,
  doeContractIds,
} from "../../tools/check_institution_source_census.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const censusPath = "warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json";
const census = JSON.parse(readFileSync(censusPath));
const browse = readProcurementBrowsePopulation("site/data/procurement_browse_rows.json");
const spine = JSON.parse(readFileSync("site/data/procurement_spine_sources.json"));
const shared = JSON.parse(readFileSync("site/data/shared_procurement_read_model.json"));
const sources = (row) => [...new Set(row.source_systems || (row.source_observation_refs || []).map((ref) => ref.split(":", 1)[0]))];
const countsFor = (rows) => {
  const counts = { city_record: 0, passport_public_contracts: 0, checkbook_contracts: 0 };
  const combinations = {};
  for (const row of rows) {
    const names = sources(row).filter((name) => Object.hasOwn(counts, name)).sort();
    for (const name of names) counts[name] += 1;
    const key = names.join("+");
    combinations[key] = (combinations[key] || 0) + 1;
  }
  return { counts, combinations };
};

function tryGitText(rel) {
  // determinism-lint: allow subprocess read of the committed browse before a DOE count decision
  const result = spawnSync("git", ["show", `HEAD:${rel}`], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : null;
}

function committedBrowseRows() {
  const manifestText = tryGitText("site/data/procurement_browse_rows.json");
  if (manifestText == null) return null;
  const manifest = JSON.parse(manifestText);
  if (!isShardedProcurementBrowsePopulation(manifest)) return manifest.rows || [];
  const shards = [];
  for (const shardPath of procurementBrowsePopulationShardPaths(manifest)) {
    const shardText = tryGitText(join("site/data", shardPath));
    // When sharded browse files have been retired from Git to R2, fall back to
    // count-only comparison against the reviewed DOE row total.
    if (shardText == null) return null;
    shards.push(JSON.parse(shardText));
  }
  return combineProcurementBrowsePopulation(manifest, shards).rows;
}

const doe = browse.rows.filter((row) => /department of education|^education$|education admin|^doe$/i.test(row.agency_name || ""));
const measured = census.doe_missing_record_census;
const committedRows = committedBrowseRows();
const decision = committedRows !== null
  ? doeCensusCountDecision({
    recordedIds: doeContractIds(committedRows),
    measuredIds: doeContractIds(doe),
    recordedCount: measured.doe_canonical_rows,
  })
  : (doe.length === measured.doe_canonical_rows
    ? { action: "keep", count: measured.doe_canonical_rows, added: [], removed: [] }
    : {
      action: "refuse",
      added: [],
      removed: [],
      reason: `DOE canonical row count changed (${measured.doe_canonical_rows} -> ${doe.length}) with R2-retired browse shards absent from Git HEAD`,
    });
function stampMechanicalFingerprints() {
  for (const entry of Object.values(census.existing_snapshot.artifacts)) {
    entry.sha256 = createHash("sha256").update(readFileSync(entry.path)).digest("hex");
  }
  census.existing_snapshot.artifacts.browse_rows.row_count = browse.rows.length;
  census.existing_snapshot.artifacts.spine_sources.passport_contract_rows = spine.rows.passport_contracts.length;
  census.existing_snapshot.artifacts.shared_read_model.object_count = shared.counts.total;
  census.existing_snapshot.generated_at = shared.generated_at;
  census.existing_snapshot.served_source_counts = countsFor(browse.rows).counts;
  measured.served_measurement = { artifact: "site/data/procurement_browse_rows.json", generated_at: shared.generated_at };
}

// An unreviewed Department of Education count is reported and left at the
// reviewed number. The mechanical fingerprints still move with the refreshed
// artifacts, and the step exits successfully so unrelated datasets can publish.
if (decision.action === "refuse") {
  stampMechanicalFingerprints();
  const measuredDoe = countsFor(doe);
  measured.pending_human_review = {
    measured_doe_canonical_rows: doe.length,
    measured_doe_rows_by_source: measuredDoe.counts,
    measured_doe_source_combinations: measuredDoe.combinations,
    added_contract_ids: decision.added || [],
    removed_contract_ids: decision.removed || [],
    reason: decision.reason,
    measured_at: shared.generated_at,
  };
  writeFileSync(censusPath, `${JSON.stringify(census, null, 2)}\n`);
  console.error(
    `Department of Education census count needs a human re-review and was not rewritten `
    + `(${measured.doe_canonical_rows} reviewed, ${doe.length} served). Other refreshed datasets remain eligible. ${decision.reason}`,
  );
  console.log("Recorded a pending Department of Education census review; the reviewed count was not rewritten.");
  process.exit(0);
}

stampMechanicalFingerprints();
delete measured.pending_human_review;

const reviewedAction = decision.action === "apply_reviewed_additions"
  || decision.action === "apply_reviewed_window_movement";
if (reviewedAction) {
  const { counts, combinations } = countsFor(doe);
  const previous = measured.re_review || {};
  measured.doe_canonical_rows = decision.count;
  measured.doe_rows_by_source = counts;
  measured.doe_source_combinations = combinations;
  measured.already_served_rows = {
    checkbook_only: combinations.checkbook_contracts || 0,
    passport_only: combinations.passport_public_contracts || 0,
    city_record_and_passport: combinations["city_record+passport_public_contracts"] || 0,
    all_three: combinations["checkbook_contracts+city_record+passport_public_contracts"] || 0,
    total: doe.length,
  };
  const grouped = decision.count.toLocaleString("en-US");
  measured.conclusion = `The reviewed snapshot serves all ${grouped} observed DOE canonical rows through City Record, PASSPort, and Checkbook. The census found zero records demonstrating a distinct missing DOE corpus.`;
  measured.re_review = doeCensusReviewRecord({
    decision,
    previous,
    reviewedAt: decision.action === "apply_reviewed_window_movement" ? "2026-12-06" : "2026-11-29",
  });
}

writeFileSync(censusPath, `${JSON.stringify(census, null, 2)}\n`);
console.log(reviewedAction
  ? `Recounted served institution census; applied reviewed DOE difference added=${decision.added.join(",") || "none"} removed=${decision.removed.join(",") || "none"}.`
  : "Recounted served institution census; frozen source review was not repeated.");
