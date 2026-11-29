#!/usr/bin/env node
// Remeasure the served population without changing frozen publisher reviews,
// acquisition receipts, disposition decisions, or their historical dates.
// A DOE count change is written only when the served contract-id difference
// is the reviewed Checkbook addition. Every other difference refuses.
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
  DOE_REVIEWED_CHECKBOOK_ADDITIONS,
  doeCensusCountDecision,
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

function gitText(rel) {
  // determinism-lint: allow subprocess read of the committed browse before a DOE count decision
  const result = spawnSync("git", ["show", `HEAD:${rel}`], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`cannot read committed ${rel}: ${(result.stderr || result.error?.message || "").trim()}`);
  }
  return result.stdout;
}

function committedBrowseRows() {
  const manifest = JSON.parse(gitText("site/data/procurement_browse_rows.json"));
  if (!isShardedProcurementBrowsePopulation(manifest)) return manifest.rows || [];
  const shards = procurementBrowsePopulationShardPaths(manifest)
    .map((shardPath) => JSON.parse(gitText(join("site/data", shardPath))));
  return combineProcurementBrowsePopulation(manifest, shards).rows;
}

const doe = browse.rows.filter((row) => /department of education|^education$|education admin|^doe$/i.test(row.agency_name || ""));
const measured = census.doe_missing_record_census;
const decision = doeCensusCountDecision({
  recordedIds: doeContractIds(committedBrowseRows()),
  measuredIds: doeContractIds(doe),
  recordedCount: measured.doe_canonical_rows,
});
if (decision.action === "refuse") {
  throw new Error(decision.reason);
}

for (const entry of Object.values(census.existing_snapshot.artifacts)) {
  entry.sha256 = createHash("sha256").update(readFileSync(entry.path)).digest("hex");
}
census.existing_snapshot.artifacts.browse_rows.row_count = browse.rows.length;
census.existing_snapshot.artifacts.spine_sources.passport_contract_rows = spine.rows.passport_contracts.length;
census.existing_snapshot.artifacts.shared_read_model.object_count = shared.counts.total;
census.existing_snapshot.generated_at = shared.generated_at;
census.existing_snapshot.served_source_counts = countsFor(browse.rows).counts;
measured.served_measurement = { artifact: "site/data/procurement_browse_rows.json", generated_at: shared.generated_at };

if (decision.action === "apply_reviewed_additions") {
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
  measured.re_review = {
    reviewed_at: "2026-11-29",
    reviewer: "delegated reviewer",
    authority: "standing site-owner direction",
    reason: "2 newly observed Department of Education Checkbook contracts registered 2026-11-27, inside the 365-day award window",
    added_contract_ids: [...DOE_REVIEWED_CHECKBOOK_ADDITIONS],
    previous_reviewed_at: previous.reviewed_at || null,
    previous_doe_canonical_rows: decision.count - decision.added.length,
    evidence_artifact: "docs/evidence/authority-native-procurement/doe-census-2026-11-29/additions.csv",
  };
}

writeFileSync(censusPath, `${JSON.stringify(census, null, 2)}\n`);
console.log(decision.action === "apply_reviewed_additions"
  ? `Recounted served institution census; applied reviewed DOE additions ${decision.added.join(", ")}.`
  : "Recounted served institution census; frozen source review was not repeated.");
