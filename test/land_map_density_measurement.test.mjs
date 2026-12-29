// LM-16: the Land Map density-summary measurement gate. Measuring overlap
// must never touch canonical project identity, List access, unmapped
// accounting, selection, or filters (A1); any eventual summary derives
// solely from currently filtered marker ids and discloses its numerator and
// scope (A2); geometry alone never authorizes a district/borough
// choropleth, an area-prevalence claim, or a hidden unmapped placement
// (A3); and sparse, dense, filtered, and stop-receipt fixtures prove
// identity, count reconciliation, and a reversible rollout (A4).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildLandMapModel } from "../site/land_map_model.mjs";
import {
  LAND_MAP_DENSITY_NEGATIVE_RULES,
  LAND_MAP_DENSITY_OVERLAP_RATE_THRESHOLD,
  LAND_MAP_DENSITY_SCHEMA,
  LAND_MAP_DENSITY_STOP_REASONS,
  buildLandMapDensityReceipt,
  computeMarkerOverlap,
  evaluateLandMapDensitySummary,
  markerAccounting,
  validateLandMapDensityReceipt,
} from "../site/land_map_density_measurement.mjs";
import { build as buildDensityReceipt } from "../tools/build_land_map_density_receipt.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(ROOT, "..", ...parts), "utf8");
const readJson = (...parts) => JSON.parse(read(...parts));

const landDefault = readJson("site", "data", "land_default_ulurp.json");
const points = readJson("site", "data", "land_project_map_points.json");

function accountingFromModel(model, rows) {
  return markerAccounting({
    totalIds: rows.map((row) => String(row.project_id)),
    mappedIds: model.mapped.map((item) => item.projectId),
    unmappedIds: model.unmapped.map((item) => item.projectId),
  });
}




test("an accounting mismatch stops even when the geometry would otherwise ship", () => {
  const accounting = markerAccounting({ totalIds: ["A", "B"], mappedIds: ["A"], unmappedIds: ["A"] });
  assert.equal(accounting.reconciled, false);
  const overlap = computeMarkerOverlap([{ projectId: "A", x: 0, y: 0 }, { projectId: "A2", x: 0, y: 0 }], 5);
  const decision = evaluateLandMapDensitySummary({
    accounting,
    overlap,
    reviewed: true,
    taskImpactEvidence: "should not matter",
  });
  assert.equal(decision.outcome, "stop");
  assert.equal(decision.reason, LAND_MAP_DENSITY_STOP_REASONS.MARKER_ACCOUNTING_MISMATCH);
});

test("an all-unmapped population stops as having no mapped markers", () => {
  const accounting = markerAccounting({ totalIds: ["A", "B"], mappedIds: [], unmappedIds: ["A", "B"] });
  const overlap = computeMarkerOverlap([], 5);
  const decision = evaluateLandMapDensitySummary({ accounting, overlap });
  assert.equal(decision.outcome, "stop");
  assert.equal(decision.reason, LAND_MAP_DENSITY_STOP_REASONS.NO_MAPPED_MARKERS);
});

test("negative-rule ledger matches the card's negative rule bullets one for one", () => {
  assert.deepEqual([...LAND_MAP_DENSITY_NEGATIVE_RULES].sort(), [
    "add_density_as_new_filter_engine",
    "aggregate_raw_point_data_outside_filtered_model",
    "infer_density_for_unmapped_projects",
    "ship_district_or_borough_choropleth",
    "suppress_project_markers",
    "use_boundary_geometry_as_denominator",
  ]);
});

test("a stop receipt carries the full evidence contract and validates", () => {
  const accounting = markerAccounting({ totalIds: ["A", "B"], mappedIds: ["A", "B"], unmappedIds: [] });
  const overlap = computeMarkerOverlap([{ projectId: "A", x: 0, y: 0 }, { projectId: "B", x: 500, y: 500 }], 5);
  const decision = evaluateLandMapDensitySummary({ accounting, overlap });
  const receipt = buildLandMapDensityReceipt({ decision, sourceVintages: { fixture: "inline" } });
  assert.equal(receipt.schema, LAND_MAP_DENSITY_SCHEMA);
  assert.equal(receipt.outcome, "stop");
  assert.ok(receipt.stop_reason);
  assert.equal(receipt.disclosure.numerator, 2);
  assert.ok(Object.keys(receipt.source_vintages).length > 0);
  assert.equal(validateLandMapDensityReceipt(receipt).ok, true);
});

test("a ship receipt carries no stop reason and validates", () => {
  const accounting = markerAccounting({ totalIds: ["A", "B"], mappedIds: ["A", "B"], unmappedIds: [] });
  const overlap = computeMarkerOverlap([{ projectId: "A", x: 0, y: 0 }, { projectId: "B", x: 0, y: 0 }], 5);
  const decision = evaluateLandMapDensitySummary({
    accounting,
    overlap,
    reviewed: true,
    taskImpactEvidence: "recorded usability pass",
  });
  const receipt = buildLandMapDensityReceipt({ decision });
  assert.equal(receipt.outcome, "ship");
  assert.equal(receipt.stop_reason, null);
  assert.equal(validateLandMapDensityReceipt(receipt).ok, true);
});



test("the LM-16 density receipt builder produces a valid, reproducible stop receipt", () => {
  const receipt = buildDensityReceipt();
  assert.equal(validateLandMapDensityReceipt(receipt).ok, true);
  assert.equal(receipt.outcome, "stop");
  assert.equal(
    receipt.marker_accounting.mapped_count + receipt.marker_accounting.unmapped_count,
    receipt.marker_accounting.total_count,
  );
  for (const id of receipt.overlap_measurement?.affected_marker_ids || []) {
    assert.ok(receipt.marker_accounting.mapped_ids.includes(id), `${id} must be a real mapped marker id`);
  }
  assert.deepEqual(buildDensityReceipt(), receipt);
});
