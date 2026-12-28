/**
 * Bounded Land project-location materializer.
 *
 *   node --test test/land_project_map_points.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  KNOWN_LAND_POINT_METHODS,
  KNOWN_LAND_POINT_PRECISIONS,
  nearestRetainedCentroid,
  uniqueKnownBblCentroids,
} from "../site/land_project_geography.mjs";
import {
  LAND_PROJECT_MAP_POINTS_JOIN_VERSION,
  LAND_PROJECT_MAP_POINTS_MAX_BYTES,
  LAND_PROJECT_MAP_POINTS_RECEIPT_SCHEMA,
  LAND_PROJECT_MAP_POINTS_RESOLVER_VERSION,
  LAND_PROJECT_MAP_POINTS_SCHEMA,
  assertLandProjectMapPoints,
  landProjectMapPointsFindings,
  materializeLandProjectMapPoints,
} from "../site/land_project_map_points.mjs";
import { LAND_PROJECT_MAP_POINT_SPECIMENS, landUnmappedReason } from "./helpers/land_map_specimens.mjs";
import {
  PAYLOAD_JSON,
  RECEIPT_JSON,
  buildLandProjectMapPointsFromRepo,
} from "../tools/build_land_project_map_points.mjs";
import { buildLandMapabilityCensusFromRepo } from "../tools/build_land_mapability_census.mjs";
import { reconcileDerivedArchitectureEvidence } from "../tools/architecture_evidence_shards.mjs";
import { landProjectGeometryShardKey } from "../site/land_project_geometry.mjs";

const requireJson = createRequire(import.meta.url);
const fixture = requireJson("./fixtures/land_project_map_points/inputs.json");
const materializerSrc = readFileSync(new URL("../site/land_project_map_points.mjs", import.meta.url), "utf8");
const builderSrc = readFileSync(new URL("../tools/build_land_project_map_points.mjs", import.meta.url), "utf8");

function fixtureRun(overrides = {}) {
  return materializeLandProjectMapPoints({
    ...fixture,
    artifactHashes: {
      land_default: "a".repeat(64),
      zap_bbl: "b".repeat(64),
      mappluto_centroids: "c".repeat(64),
    },
    ...overrides,
  });
}

test("fixture single-BBL output is exact for 2026R0127", () => {
  const { payload, receipt } = fixtureRun();
  const point = payload.points["2026R0127"];
  assert.equal(payload.schema, LAND_PROJECT_MAP_POINTS_SCHEMA);
  assert.equal(point.lat, 40.6128941);
  assert.equal(point.lon, -74.1198445);
  assert.equal(point.method, KNOWN_LAND_POINT_METHODS.SINGLE_BBL_CENTROID);
  assert.equal(point.precision, KNOWN_LAND_POINT_PRECISIONS.EXACT);
  assert.equal(point.bbl_count, 1);
  assert.equal(receipt.mapped_project_ids.includes("2026R0127"), true);
  assert.equal("2026R0127" in payload.points, true);
});

test("fixture multi-BBL anchor is a real nearest-mean centroid, not the mean", () => {
  const { payload } = fixtureRun();
  const expected = nearestRetainedCentroid(uniqueKnownBblCentroids([
    { bbl: "3069440002", lat: 40.60, lon: -74.04 },
    { bbl: "3069440004", lat: 40.66, lon: -73.98 },
    { bbl: "3069440007", lat: 40.70, lon: -74.00 },
  ]));
  const point = payload.points["2025K0305"];
  assert.equal(point.method, KNOWN_LAND_POINT_METHODS.MULTI_BBL_ANCHOR);
  assert.equal(point.precision, KNOWN_LAND_POINT_PRECISIONS.ANCHOR);
  assert.equal(point.bbl_count, 3);
  assert.equal(point.lat, expected.lat);
  assert.equal(point.lon, expected.lon);
  assert.notEqual(point.lat, expected.mean.lat);
  assert.notEqual(point.lon, expected.mean.lon);
  const isRetained = [
    [40.60, -74.04],
    [40.66, -73.98],
    [40.70, -74.00],
  ].some(([lat, lon]) => lat === point.lat && lon === point.lon);
  assert.equal(isRetained, true);
});

test("2025M0252 is receipt-only unmapped with no retained BBL", () => {
  const { payload, receipt } = fixtureRun();
  assert.equal("2025M0252" in payload.points, false);
  assert.equal(receipt.source_missing_project_ids.includes("2025M0252"), true);
  const row = receipt.outcomes.find((item) => item.project_id === "2025M0252");
  assert.equal(row.status, "source_missing");
  assert.equal(row.reason, "no_retained_bbl");
  assert.equal(row.bbl_count, 0);
});

test("exact-BBL misses stay source-missing without centroid substitution", () => {
  const { payload, receipt } = fixtureRun();
  assert.equal("2020M0385" in payload.points, false);
  assert.deepEqual(receipt.unmapped_exact_bbl_missing_centroid, ["2020M0385"]);
  const row = receipt.outcomes.find((item) => item.project_id === "2020M0385");
  assert.equal(row.status, "source_missing");
  assert.equal(row.reason, "exact_bbl_missing_centroid");
  assert.equal(row.exact_bbl_count, 1);
  assert.equal(row.bbl_count, 0);
});

test("repeated materialization is byte-stable", () => {
  const first = fixtureRun();
  const second = fixtureRun();
  assert.deepEqual(first.payload, second.payload);
  assert.deepEqual(first.receipt, second.receipt);
});

test("geocoded, district, borough, and invalid extras never publish", () => {
  const { payload, receipt } = fixtureRun({
    publisherPoints: {
      REJECTED1: { method: "address_geocode", lat: 40.71, lon: -73.96 },
      "2025M0252": { method: "district_guess", lat: 40.69, lon: -73.98 },
      "2020M0385": { method: "borough_centroid", lat: 40.78, lon: -73.96 },
      "2026R0127": { lat: Number.NaN, lon: -74.1 },
    },
    propertyPoints: {
      "2025M0252": { method: "outcome_point", lat: 40.7, lon: -74.0 },
    },
  });
  assert.equal("REJECTED1" in payload.points, false);
  assert.equal("2025M0252" in payload.points, false);
  assert.equal("2020M0385" in payload.points, false);
  assert.equal(payload.points["2026R0127"].method, KNOWN_LAND_POINT_METHODS.SINGLE_BBL_CENTROID);
  const rejected = receipt.outcomes.find((item) => item.project_id === "REJECTED1");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.reason, "address_geocode_rejected");
  assert.equal(receipt.rejected_project_ids.includes("REJECTED1"), true);
  const exactMiss = receipt.outcomes.find((item) => item.project_id === "2020M0385");
  assert.equal(exactMiss.status, "source_missing");
  assert.equal(exactMiss.reason, "exact_bbl_missing_centroid");
});

test("source vintages and generation identity stay on the receipt", () => {
  const { payload, receipt } = fixtureRun();
  assert.equal(payload.generation, undefined);
  assert.equal(payload.inputs, undefined);
  assert.equal(payload.outcomes, undefined);
  assert.equal(receipt.schema, LAND_PROJECT_MAP_POINTS_RECEIPT_SCHEMA);
  assert.equal(receipt.resolver_version, LAND_PROJECT_MAP_POINTS_RESOLVER_VERSION);
  assert.equal(receipt.join_version, LAND_PROJECT_MAP_POINTS_JOIN_VERSION);
  assert.equal(receipt.inputs.land_default.vintage.generated_at, "2026-08-23T07:59:14.162Z");
  assert.equal(receipt.inputs.zap_bbl.vintage.phase, "WH-06");
  assert.equal(receipt.inputs.mappluto_centroids.vintage.source, "mappluto");
  assert.deepEqual(receipt.inputs.join_keys, ["project_id", "bbl"]);
  // Fixture lockstep: universe tracks the frozen landDefault project list.
  assert.equal(receipt.counts.universe, fixture.landDefault.projects.length);
  assert.equal(receipt.generation.derivation, "node tools/build_land_project_map_points.mjs");
  assert.equal(receipt.inputs.land_default.sha256.length, 64);
});

test("every default project is a payload point or a receipt row", () => {
  const { payload, receipt } = fixtureRun();
  assertLandProjectMapPoints(payload, receipt);
  const represented = new Set([
    ...Object.keys(payload.points),
    ...receipt.outcomes.map((row) => row.project_id),
  ]);
  assert.deepEqual([...represented].sort(), [
    "2020M0385",
    "2025K0305",
    "2025M0252",
    "2026R0127",
    "REJECTED1",
  ]);
  // Regression caught: every fixture project is represented exactly once.
  assert.equal(receipt.counts.universe, fixture.landDefault.projects.length);
  assert.equal(represented.size, fixture.landDefault.projects.length);
  assert.equal(Object.keys(payload.points).length, receipt.counts.mapped);
});

test("dropping unmapped rows fails the contract", () => {
  const { payload, receipt } = fixtureRun();
  const mappedOnly = {
    ...receipt,
    counts: { ...receipt.counts, unmapped: 0, source_missing: 0, rejected: 0 },
    unmapped_project_ids: [],
    rejected_project_ids: [],
    source_missing_project_ids: [],
    outcomes: receipt.outcomes.filter((row) => row.status === "mapped"),
  };
  const findings = landProjectMapPointsFindings(payload, mappedOnly);
  assert.equal(findings.some((line) => /universe/.test(line)), true);
});

test("materializer and builder have no fetch or geocoder dependency", () => {
  for (const src of [materializerSrc, builderSrc]) {
    assert.equal(/\bfetch\s*\(/.test(src), false);
    assert.equal(/\bgeocode\s*\(/.test(src), false);
    assert.equal(/createPrecomputedAddressGeocoder/.test(src), false);
    assert.equal(/arcgis|unpkg|nominatim|mapbox|leaflet/i.test(src), false);
    assert.equal(/from ["'].*app\/land\.mjs["']/.test(src), false);
  }
});

test("committed projection places a single-parcel project exactly and anchors a multi-parcel project on a retained centroid", () => {
  // The specimens are chosen by shape from the committed snapshot (see
  // test/helpers/land_map_specimens.mjs), so a refresh that rotates projects
  // does not need a re-pin; the properties below hold for any project of the shape.
  assert.ok(LAND_PROJECT_MAP_POINT_SPECIMENS.single_bbl, "the snapshot has a single-parcel project");
  assert.ok(LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl, "the snapshot has a multi-parcel project");
  const built = buildLandProjectMapPointsFromRepo();
  const census = buildLandMapabilityCensusFromRepo();
  const payload = JSON.parse(readFileSync(new URL(`../${PAYLOAD_JSON}`, import.meta.url), "utf8"));
  const receipt = JSON.parse(readFileSync(new URL(`../${RECEIPT_JSON}`, import.meta.url), "utf8"));
  assert.deepEqual(built.payload, payload);
  assert.deepEqual(built.receipt, receipt);
  assertLandProjectMapPoints(payload, receipt, { payloadBytes: receipt.generation.payload_bytes });

  const single = payload.points[LAND_PROJECT_MAP_POINT_SPECIMENS.single_bbl];
  const singleRow = census.projects.find((row) => row.project_id === LAND_PROJECT_MAP_POINT_SPECIMENS.single_bbl);
  assert.equal(single.method, KNOWN_LAND_POINT_METHODS.SINGLE_BBL_CENTROID);
  assert.equal(single.precision, KNOWN_LAND_POINT_PRECISIONS.EXACT);
  assert.equal(single.bbl_count, 1);
  assert.equal(singleRow.matched_centroids.length, 1);
  assert.equal(single.lat, singleRow.matched_centroids[0].lat);
  assert.equal(single.lon, singleRow.matched_centroids[0].lon);

  const multiRow = census.projects.find((row) => row.project_id === LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl);
  const expected = nearestRetainedCentroid(uniqueKnownBblCentroids(multiRow.matched_centroids));
  const multi = payload.points[LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl];
  assert.equal(multi.method, KNOWN_LAND_POINT_METHODS.MULTI_BBL_ANCHOR);
  assert.equal(multi.precision, KNOWN_LAND_POINT_PRECISIONS.ANCHOR);
  assert.ok(multi.bbl_count > 1, "an anchored project spans more than one parcel");
  assert.equal(multi.bbl_count, multiRow.unique_matched_centroid_count);
  assert.equal(multi.lat, expected.lat);
  assert.equal(multi.lon, expected.lon);
  assert.equal(
    multiRow.matched_centroids.some((item) => item.lat === multi.lat && item.lon === multi.lon),
    true,
  );
  assert.notEqual(multi.lat, expected.mean.lat);
  assert.notEqual(multi.lon, expected.mean.lon);
});

test("committed receipt keeps an unmapped project and exact-BBL misses out of the payload", () => {
  // An unmapped project is chosen by rule from the committed snapshot; the
  // no_retained_bbl reason itself is proven on a synthetic project above.
  assert.ok(LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl, "the snapshot has an unmapped project");
  const payload = JSON.parse(readFileSync(new URL(`../${PAYLOAD_JSON}`, import.meta.url), "utf8"));
  const receipt = JSON.parse(readFileSync(new URL(`../${RECEIPT_JSON}`, import.meta.url), "utf8"));
  assert.equal(LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl in payload.points, false);
  assert.equal(LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl in payload.unmapped, true);
  const unmappedId = LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl;
  assert.equal(receipt.source_missing_project_ids.includes(unmappedId), true);
  const missingBbl = receipt.outcomes.find((row) => row.project_id === unmappedId);
  assert.equal(missingBbl.status, "source_missing");
  assert.equal(missingBbl.reason, landUnmappedReason(unmappedId));
  assert.ok(["no_retained_bbl", "exact_bbl_missing_centroid"].includes(missingBbl.reason));
  // The exact set of exact-BBL misses is a live population that rotates on
  // every refresh; the preceding test already proves the committed receipt
  // matches a fresh rebuild (built.receipt deepEquals receipt), so read the
  // current committed list directly instead of hand-copying its ids here.
  const exactBblMisses = receipt.unmapped_exact_bbl_missing_centroid;
  assert.ok(exactBblMisses.length > 0, "expected at least one exact-BBL miss in the live population");
  for (const id of exactBblMisses) {
    assert.equal(id in payload.points, false);
    assert.equal(payload.unmapped[id]?.status, "source_missing");
    const row = receipt.outcomes.find((item) => item.project_id === id);
    assert.equal(row.status, "source_missing");
    assert.equal(row.reason, "exact_bbl_missing_centroid");
    assert.equal(row.exact_bbl_count >= 1, true);
    assert.equal(row.bbl_count, 0);
  }
  // Regression caught: catalog/receipt lockstep, complement accounting, mapped
  // point keys, ISO vintage present.
  assert.ok(receipt.counts.universe > 0);
  assert.equal(receipt.counts.universe, receipt.inputs.land_project_catalog.count);
  assert.equal(
    receipt.counts.mapped + receipt.counts.source_missing + receipt.counts.unmapped + receipt.counts.rejected,
    receipt.counts.universe,
  );
  assert.equal(Object.keys(payload.points).length, receipt.counts.mapped);
  assert.equal(Object.keys(payload.unmapped).length, receipt.counts.universe - receipt.counts.mapped);
  assert.ok(receipt.inputs.land_project_catalog, "map points bind to the admitted catalog generation");
  assert.match(
    receipt.inputs.land_project_catalog.vintage.warehouse_materialized_at,
    /^\d{4}-\d{2}-\d{2}T/,
  );
  assert.equal(receipt.inputs.land_project_catalog.vintage.content_id.startsWith("fnv1a32:"), true);
  assert.equal(
    payload.points[LAND_PROJECT_MAP_POINT_SPECIMENS.single_bbl].geometry_shard,
    landProjectGeometryShardKey(LAND_PROJECT_MAP_POINT_SPECIMENS.single_bbl),
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(payload.points[LAND_PROJECT_MAP_POINT_SPECIMENS.single_bbl], "shape"),
    false,
  );
});

test("resident payload stays bounded and does not copy the WH-06 corpus", () => {
  const payloadText = readFileSync(new URL(`../${PAYLOAD_JSON}`, import.meta.url), "utf8");
  const receipt = JSON.parse(readFileSync(new URL(`../${RECEIPT_JSON}`, import.meta.url), "utf8"));
  const zapBytes = statSync(new URL("../site/data/zap_bbl_warehouse_lookup.json", import.meta.url)).size;
  assert.equal(payloadText.includes("\"rows\""), false);
  assert.equal(payloadText.includes("by_bbl"), false);
  assert.equal(Buffer.byteLength(payloadText) < LAND_PROJECT_MAP_POINTS_MAX_BYTES, true);
  assert.equal(Buffer.byteLength(payloadText) < zapBytes / 50, true);
  assert.equal(receipt.generation.payload_bytes, Buffer.byteLength(payloadText));
  assert.equal(receipt.generation.payload_sha256.length, 64);
});

test("architecture-evidence projections reconcile the materializer card", () => {
  const result = reconcileDerivedArchitectureEvidence();
  assert.equal(result.status, "PASS", result.findings.join("; "));
  assert.equal(
    result.evidence.projections["site/data/land_project_map_points.json"].represented_card_ids.includes(
      "cityscroll-engineering/land-map-project-point-materializer",
    ),
    true,
  );
});
