import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  BBL_MAPPLUTO_CENTROID_CANARIES,
  normalizeBbl,
} from "../site/bbl_mappluto_centroids.mjs";
import { LAND_PROJECT_MAP_POINT_SPECIMENS, landNoRetainedBblSpecimen } from "./helpers/land_map_specimens.mjs";
import {
  LAND_MAPABILITY_CENSUS_SCHEMA,
  LAND_MAPABILITY_DENOMINATOR,
  LAND_MAPABILITY_JOIN_VERSION,
  LAND_MAPABILITY_METHODS,
  REJECTED_PLACEMENT_METHODS,
  assertLandMapabilityContract,
  censusLandMapability,
  landMapabilityContractFindings,
} from "../tools/lib/land_mapability_census.mjs";
import {
  CENSUS_JSON,
  CENSUS_MD,
  buildLandMapabilityCensusFromRepo,
} from "../tools/build_land_mapability_census.mjs";

const requireJson = createRequire(import.meta.url);
const landDefault = requireJson("../site/data/land_default_ulurp.json");
const zapBbl = requireJson("../site/data/zap_bbl_warehouse_lookup.json");
const mapplutoCentroids = requireJson("../site/data/bbl_mappluto_centroids_lookup.json");
const committed = requireJson("../docs/evidence/land-map-view-census.json");

const censusSrc = readFileSync(new URL("../tools/lib/land_mapability_census.mjs", import.meta.url), "utf8");

function census(overrides = {}) {
  return censusLandMapability({
    landDefault,
    zapBbl,
    mapplutoCentroids,
    listBytes: committed.aggregations.list_baseline.bytes,
    artifactHashes: committed.artifacts
      ? {
          land_default: committed.artifacts.land_default.sha256,
          zap_bbl: committed.artifacts.zap_bbl.sha256,
          mappluto_centroids: committed.artifacts.mappluto_centroids.sha256,
        }
      : {},
    geocode: async () => ({ status: "matched", lat: 40.7, lon: -74.0, method: "address_geocode" }),
    districtCentroids: { Brooklyn: { lat: 40.65, lon: -73.95 }, K01: { lat: 40.72, lon: -73.96 } },
    neighborParcels: true,
    ...overrides,
  });
}

test("committed census matches a fresh join of the pinned artifacts", () => {
  const rebuilt = buildLandMapabilityCensusFromRepo();
  assert.deepEqual(rebuilt, committed);
  assertLandMapabilityContract(rebuilt);
});

test("aggregations preserve the 40-row denominator and stay internally consistent", () => {
  const agg = committed.aggregations;
  assert.equal(committed.schema, LAND_MAPABILITY_CENSUS_SCHEMA);
  assert.equal(committed.join_version, LAND_MAPABILITY_JOIN_VERSION);
  assert.equal(agg.denominator, 40);
  // Tallies move with each refresh, so assert the relations between them and a
  // floor, not yesterday's counts.
  assert.equal(agg.mapped + agg.unmapped, agg.denominator);
  assert.equal(agg.coverage_percent, Number(((agg.mapped / agg.denominator) * 100).toFixed(1)));
  assert.ok(agg.coverage_percent >= 50, `at least half of the Land rows place on the map (got ${agg.coverage_percent}%)`);
  assert.ok(agg.mapped <= agg.exact_bbl_projects && agg.exact_bbl_projects <= agg.denominator);
  assert.ok(agg.unique_bbl_keys <= agg.bbl_occurrences);
  assert.ok(agg.unique_centroid_keys <= agg.unique_bbl_keys);
  assert.ok(agg.matched_centroid_occurrences <= agg.bbl_occurrences);
  assert.equal(
    agg.methods.single_bbl_centroid + agg.methods.multi_bbl_anchor,
    agg.mapped,
    "every placed row is a single-centroid or an anchored multi-BBL placement",
  );
  assert.ok(agg.methods.single_bbl_centroid + agg.methods.multi_bbl_anchor > 0);
  assert.equal(committed.projects.filter((row) => row.mapped).length, agg.mapped);
  assert.equal(agg.list_baseline.bytes, committed.artifacts.land_default.bytes);
  assert.equal(committed.projects.length, LAND_MAPABILITY_DENOMINATOR);
  assert.equal(committed.new_publisher_work, false);
  assert.equal(committed.runtime_network, false);
  assert.equal(committed.geocoder_input, false);
});

test("every unmapped project stays named and without a marker", () => {
  const unmappedRows = committed.projects.filter((row) => !row.mapped);
  assert.deepEqual([...committed.unmapped_project_ids].sort(), unmappedRows.map((row) => row.project_id).sort());
  assert.equal(committed.unmapped_project_ids.length, committed.aggregations.unmapped);
  for (const id of committed.unmapped_project_ids) {
    const row = committed.projects.find((item) => item.project_id === id);
    assert.equal(row.mapped, false);
    assert.equal(row.point, null);
    assert.equal(row.method, LAND_MAPABILITY_METHODS.UNMAPPED);
    assert.ok(row.unmapped_reason);
  }
});

test("a multi-BBL specimen is anchored on its retained centroids", () => {
  // The specimen is chosen by shape from the committed snapshot
  // (test/helpers/land_map_specimens.mjs); its centroid count is read from the
  // row, not pinned, because it changes whenever the project's parcels do.
  assert.ok(LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl, "the snapshot has a multi-BBL project");
  const row = committed.projects.find(
    (item) => item.project_id === LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl,
  );
  assert.equal(row.mapped, true);
  assert.equal(row.method, LAND_MAPABILITY_METHODS.MULTI_BBL_ANCHOR);
  assert.ok(row.exact_bbl_count > 1);
  assert.ok(row.unique_matched_centroid_count > 1);
  assert.ok(row.unique_matched_centroid_count <= row.exact_bbl_count);
  assert.equal(row.point_role, "existence_proof");
  assert.equal(Number.isFinite(row.point.lat), true);
  assert.equal(Number.isFinite(row.point.lon), true);
  assert.equal(row.join_version, LAND_MAPABILITY_JOIN_VERSION);
});

test("an unmapped specimen stays unmapped, and a project with no retained BBL has no point", () => {
  const unmappedId = LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl;
  assert.ok(unmappedId, "the snapshot has an unmapped project");
  const row = committed.projects.find((item) => item.project_id === unmappedId);
  assert.equal(row.mapped, false);
  assert.equal(row.point, null);
  assert.ok(["no_retained_bbl", "exact_bbl_missing_centroid"].includes(row.unmapped_reason));
  // The no-retained-BBL reason is proven on a synthetic project, so the
  // assertion holds whether or not today's snapshot has such a row.
  const placed = committed.projects.find((item) => item.mapped);
  const stripped = census({
    zapBbl: { ...zapBbl, rows: zapBbl.rows.filter((item) => item.project_id !== placed.project_id) },
  });
  const noBbl = stripped.projects.find((item) => item.project_id === placed.project_id);
  assert.equal(noBbl.mapped, false);
  assert.equal(noBbl.exact_bbl_count, 0);
  assert.equal(noBbl.unmapped_reason, "no_retained_bbl");
  assert.equal(noBbl.point, null);
  if (landNoRetainedBblSpecimen) {
    const real = committed.projects.find((item) => item.project_id === landNoRetainedBblSpecimen);
    assert.equal(real.exact_bbl_count, 0);
  }
});

test("the 2026K0123 MapPLUTO centroid canary keeps its pinned BBL's centroid retained", () => {
  // The canary's job is permalink continuity if /zap-outcomes KV ever drops
  // 2026K0123: its BBL must always resolve to a centroid regardless of
  // whether the project is currently in the 40-row Default Land snapshot.
  // 2026K0123 has rotated out of the current snapshot, so the coincidence
  // this test once demonstrated (the canary and the project's own exact-BBL
  // match agreeing) is not observable this refresh; the canary's standing
  // guarantee is checked directly against the committed centroid lookup
  // instead of against this census.
  const canaryBbl = Object.keys(BBL_MAPPLUTO_CENTROID_CANARIES).find(
    (bbl) => BBL_MAPPLUTO_CENTROID_CANARIES[bbl] === "2026K0123",
  );
  assert.ok(canaryBbl);
  assert.ok(mapplutoCentroids.by_bbl[normalizeBbl(canaryBbl)]);
});

test("geocoded points, district guesses, neighboring parcels, and outcome points do not map", () => {
  const unmappedSpecimen = LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl;
  const baseline = census();
  const mutatedProjects = landDefault.projects.map((project) => {
    if (project.project_id !== unmappedSpecimen) return project;
    return { ...project, latitude: 40.694, longitude: -73.986, lat: 40.694, lon: -73.986 };
  });
  const neighborTarget = baseline.unmapped_project_ids[1] ?? unmappedSpecimen;
  const neighborBbl = Object.keys(mapplutoCentroids.by_bbl)[0];
  const mutatedBbl = {
    ...zapBbl,
    rows: [
      ...zapBbl.rows,
      { project_id: `${unmappedSpecimen}-neighbor-ignored`, bbls: [neighborBbl] },
    ],
  };
  const polluted = census({
    landDefault: { ...landDefault, projects: mutatedProjects, outcomes: { [unmappedSpecimen]: { lat: 40.69, lon: -73.98 } } },
    zapBbl: mutatedBbl,
    geocode: () => ({ status: "matched", lat: 40.71, lon: -74.01, method: "address_geocode" }),
    districtCentroids: { Brooklyn: { lat: 40.65, lon: -73.95 } },
    neighborParcels: { [neighborTarget]: [neighborBbl] },
  });
  assert.deepEqual(polluted.unmapped_project_ids, baseline.unmapped_project_ids);
  assert.equal(polluted.aggregations.mapped, baseline.aggregations.mapped);
  assert.equal(polluted.aggregations.unmapped, baseline.aggregations.unmapped);
  const polluteTarget = polluted.projects.find((row) => row.project_id === unmappedSpecimen);
  assert.equal(polluteTarget.mapped, false);
  assert.equal(polluteTarget.point, null);
  const neighbor = polluted.projects.find((row) => row.project_id === neighborTarget);
  assert.equal(neighbor.mapped, false);
  assert.equal(neighbor.exact_bbl_keys.includes(neighborBbl), false);
  for (const method of REJECTED_PLACEMENT_METHODS) {
    assert.equal(polluted.projects.some((row) => row.method === method), false);
  }
});

test("dropping unmapped rows is a denominator change and fails the contract", () => {
  const mappedOnly = {
    ...committed,
    aggregations: {
      ...committed.aggregations,
      denominator: 33,
      unmapped: 0,
      coverage_percent: 100,
      list_baseline: { rows: 33, bytes: committed.aggregations.list_baseline.bytes },
    },
    unmapped_project_ids: [],
    projects: committed.projects.filter((row) => row.mapped),
  };
  const findings = landMapabilityContractFindings(mappedOnly);
  assert.equal(findings.some((line) => /denominator/.test(line)), true);
  assert.throws(() => assertLandMapabilityContract(mappedOnly), /denominator/);
});

test("aggregate drift inside the 40-row denominator restamps rather than failing the writer", () => {
  // A scheduled refresh that rewrites land_default / WH-06 joins changes how
  // many of the 40 rows place with retained centroids. The contract must keep
  // the denominator and reject incoherent or empty populations, while letting
  // the measured mapped/unmapped tallies advance with the inputs — pinning
  // yesterday's aggregates blocked the rebuild writer after ordinary refresh.
  const restamped = structuredClone(committed);
  const moved = restamped.projects.find((row) => !row.mapped);
  assert.ok(moved, "committed census needs at least one unmapped row to restamp");
  moved.mapped = true;
  moved.method = LAND_MAPABILITY_METHODS.SINGLE_BBL_CENTROID;
  moved.unmapped_reason = null;
  moved.point = { lat: 40.7, lon: -74.0 };
  restamped.unmapped_project_ids = restamped.unmapped_project_ids.filter(
    (id) => id !== moved.project_id,
  );
  restamped.aggregations.mapped = committed.aggregations.mapped + 1;
  restamped.aggregations.unmapped = committed.aggregations.unmapped - 1;
  restamped.aggregations.coverage_percent = Number(
    ((restamped.aggregations.mapped / LAND_MAPABILITY_DENOMINATOR) * 100).toFixed(1),
  );
  restamped.aggregations.methods = {
    ...committed.aggregations.methods,
    [LAND_MAPABILITY_METHODS.SINGLE_BBL_CENTROID]:
      committed.aggregations.methods[LAND_MAPABILITY_METHODS.SINGLE_BBL_CENTROID] + 1,
  };
  assert.deepEqual(landMapabilityContractFindings(restamped), []);
  assertLandMapabilityContract(restamped);
});

test("serialized list byte growth is recorded evidence, not a semantic failure", () => {
  const changedBytes = structuredClone(committed);
  changedBytes.aggregations.list_baseline.bytes += 1;
  changedBytes.artifacts.land_default.bytes += 1;
  assert.deepEqual(landMapabilityContractFindings(changedBytes), []);
});

test("census module does not fetch, geocode, or call a live GIS service", () => {
  assert.equal(/\bfetch\s*\(/.test(censusSrc), false);
  assert.equal(/\bgeocode\s*\(/.test(censusSrc), false);
  assert.equal(/arcgis|unpkg|nominatim|mapbox/i.test(censusSrc), false);
  assert.equal(/https?:\/\//.test(censusSrc), false);
  assert.equal(/from ["'].*app\/land\.mjs["']/.test(censusSrc), false);
});

test("markdown receipt names coverage and the unmapped set", () => {
  const markdown = readFileSync(new URL(`../${CENSUS_MD}`, import.meta.url), "utf8");
  assert.match(
    markdown,
    new RegExp(`${committed.aggregations.mapped} of ${committed.aggregations.denominator} projects \\(${committed.aggregations.coverage_percent} percent\\)`),
  );
  assert.match(markdown, new RegExp(LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl));
  assert.match(markdown, new RegExp(LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl));
  assert.match(markdown, new RegExp(String(committed.aggregations.list_baseline.bytes)));
  assert.match(markdown, /node tools\/build_land_mapability_census\.mjs --check/);
  assert.ok(CENSUS_JSON.endsWith("land-map-view-census.json"));
});
