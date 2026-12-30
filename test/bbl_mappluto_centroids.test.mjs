import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BBL_MAPPLUTO_CENTROID_CANARIES,
  BBL_MAPPLUTO_CENTROIDS_ARTIFACT,
  BBL_MAPPLUTO_CENTROIDS_MIN_COVERAGE,
  assertBblMapplutoCentroidsServeGate,
  bblMapplutoCentroidsServeGateFindings,
  buildBblMapplutoCentroidsDoc,
  collectSellFacingBbls,
  lookupBblCentroid,
  normalizeBbl,
  sellFacingProjectIds,
} from "../site/bbl_mappluto_centroids.mjs";

import {
  BBL_MAPPLUTO_CENTROID_REMOVALS,
  reconcileCentroidGenerations,
} from "../tools/lib/mappluto_acquisition.mjs";

import { extractCentroidsFromPlutoCsv } from "../tools/build_bbl_mappluto_centroids.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("normalizeBbl pads and strips non-digits", () => {
  assert.equal(normalizeBbl("3012660036"), "3012660036");
  assert.equal(normalizeBbl("3-01266-0036"), "3012660036");
  assert.equal(normalizeBbl(3012660036), "3012660036");
});

const FIXTURE_NOW = "2026-08-18T12:00:00.000Z";

test("serve gate fails closed on empty / low coverage / missing canary", () => {
  const empty = buildBblMapplutoCentroidsDoc({
    mode: "mappluto_pluto_csv",
    byBbl: {},
    sellFacingBbls: ["1010000001", "1010000002"],
    materializedAt: FIXTURE_NOW,
  });
  const findings = bblMapplutoCentroidsServeGateFindings(empty, { now: FIXTURE_NOW });
  assert.ok(findings.some((line) => /empty|below floor|canary/i.test(line)));
  assert.throws(() => assertBblMapplutoCentroidsServeGate(empty, { now: FIXTURE_NOW }));
});

test("serve gate accepts retained MapPLUTO extract with canary + coverage", () => {
  const sellFacing = ["3012660036", "1017670001", "1017670002"];
  const doc = buildBblMapplutoCentroidsDoc({
    mode: "mappluto_pluto_csv",
    byBbl: {
      "3012660036": { lat: 40.6696224, lon: -73.9557834 },
      "5017800015": { lat: 40.6083294, lon: -74.1876383 },
      "1017670001": { lat: 40.8, lon: -73.95 },
      "1017670002": { lat: 40.801, lon: -73.951 },
    },
    sellFacingBbls: sellFacing,
    materializedAt: FIXTURE_NOW,
  });
  assert.equal(doc.coverage.rate, 1);
  assert.equal(doc.coverage.canaries["3012660036"].status, "matched");
  assert.equal(doc.coverage.canaries["5017800015"].status, "matched");
  assertBblMapplutoCentroidsServeGate(doc, { now: FIXTURE_NOW });
  assert.deepEqual(lookupBblCentroid(doc, ["3012660036"]), {
    bbl: "3012660036",
    lat: 40.6696224,
    lon: -73.9557834,
  });
});

test("collectSellFacingBbls unions zap_bbl rows with canary BBLs", () => {
  const collected = collectSellFacingBbls(
    {
      rows: [
        { project_id: "2022M0258", bbls: ["1017670001"] },
        { project_id: "other", bbls: ["9999999999"] },
      ],
    },
    new Set(["2022M0258"]),
  );
  assert.ok(collected.bbls.includes("1017670001"));
  assert.ok(collected.bbls.includes("3012660036"));
  assert.equal(collected.by_project["2022M0258"][0], "1017670001");
  assert.ok(!collected.bbls.includes("9999999999"));
});

test("committed centroid lookup covers >=95% of sell-facing BBLs and keeps canary", () => {
  const artifactPath = join(ROOT, BBL_MAPPLUTO_CENTROIDS_ARTIFACT);
  assert.ok(
    existsSync(artifactPath),
    `${BBL_MAPPLUTO_CENTROIDS_ARTIFACT} missing — run node tools/build_bbl_mappluto_centroids.mjs`,
  );
  const doc = JSON.parse(readFileSync(artifactPath, "utf8"));
  assertBblMapplutoCentroidsServeGate(doc);
  assert.ok(doc.coverage.rate >= BBL_MAPPLUTO_CENTROIDS_MIN_COVERAGE);

  const projects = JSON.parse(
    readFileSync(join(ROOT, "site/data/zap_projects_warehouse_lookup.json"), "utf8"),
  );
  const bbls = JSON.parse(
    readFileSync(join(ROOT, "site/data/zap_bbl_warehouse_lookup.json"), "utf8"),
  );
  const sellFacing = collectSellFacingBbls(bbls, sellFacingProjectIds(projects));
  let matched = 0;
  for (const bbl of sellFacing.bbls) {
    if (doc.by_bbl?.[bbl]) matched += 1;
  }
  // Denominator in the artifact is sell-facing zap_bbl BBLs (canaries may be extra).
  const sellFacingOnly = sellFacing.bbls.filter(
    (bbl) => !Object.prototype.hasOwnProperty.call(BBL_MAPPLUTO_CENTROID_CANARIES, bbl)
      || (bbls.rows || []).some(
        (row) => Array.isArray(row.bbls) && row.bbls.map(String).includes(bbl),
      ),
  );
  const universe = sellFacingOnly.length ? sellFacingOnly : sellFacing.bbls;
  matched = universe.filter((bbl) => doc.by_bbl?.[bbl]).length;
  const rate = universe.length ? matched / universe.length : 0;
  assert.ok(
    rate >= BBL_MAPPLUTO_CENTROIDS_MIN_COVERAGE,
    `sell-facing BBL centroid coverage ${rate} below ${BBL_MAPPLUTO_CENTROIDS_MIN_COVERAGE}`,
  );
  assert.ok(doc.by_bbl["3012660036"]);
  assert.equal(doc.coverage.canaries["3012660036"].status, "matched");
  assert.ok(doc.by_bbl["5017800015"], "2025R0257 MapPLUTO canary 5017800015 must stay in the centroid table");
  assert.equal(doc.coverage.canaries["5017800015"].status, "matched");
});

// Regression: a regenerate rebuilt the lookup from the current ZAP window only and
// dropped lots that Land pages for older projects still resolve (/browse/zoning/
// #land/2026R0127 lost its map). These lots are mapped by the committed lookup and
// stay mapped unless an explicit removal names them.
test("committed lookup keeps lots that earlier generations mapped for Land projects", () => {
  const doc = JSON.parse(readFileSync(join(ROOT, BBL_MAPPLUTO_CENTROIDS_ARTIFACT), "utf8"));
  const removed = new Set(BBL_MAPPLUTO_CENTROID_REMOVALS.map((entry) => normalizeBbl(entry.bbl)));
  for (const [bbl, projectId] of [
    ["5007087501", "2026R0127"],
    ["5000920001", "2026R0137"],
  ]) {
    assert.ok(
      doc.by_bbl[bbl] || removed.has(bbl),
      `lot ${bbl} (project ${projectId}) dropped from the centroid lookup without an explicit removal`,
    );
  }
  assert.ok(
    Number(doc.source_receipt?.carried_forward_bbls) >= 0,
    "the lookup receipt records how many previously mapped lots were carried forward",
  );
});

test("regenerate keeps every previously mapped lot unless an explicit removal names it", () => {
  const previous = {
    "5007087501": { lat: 40.5, lon: -74.1 },
    "3012660036": { lat: 40.6696224, lon: -73.9557834 },
    "1017670001": { lat: 40.7995, lon: -73.9412 },
  };
  // The fresh extract only covers the current window and moved one lot.
  const fresh = { "3012660036": { lat: 40.67, lon: -73.956 } };
  const merged = reconcileCentroidGenerations(previous, fresh, []);
  assert.deepEqual(Object.keys(merged.byBbl), ["1017670001", "3012660036", "5007087501"]);
  assert.deepEqual(merged.byBbl["3012660036"], { lat: 40.67, lon: -73.956 }, "fresh coordinates win");
  assert.deepEqual(merged.byBbl["5007087501"], previous["5007087501"]);
  assert.deepEqual(merged.carriedForward, ["1017670001", "5007087501"]);
  assert.deepEqual(merged.removed, []);

  const withRemoval = reconcileCentroidGenerations(
    previous,
    fresh,
    [{ bbl: "1017670001", reason: "lot merged out of the publisher release" }],
  );
  assert.equal("1017670001" in withRemoval.byBbl, false);
  assert.deepEqual(withRemoval.removed, ["1017670001"]);
  assert.deepEqual(withRemoval.carriedForward, ["5007087501"]);
});

test("a removal needs a reason, a previously mapped lot, and a lot the publisher dropped", () => {
  const previous = { "5007087501": { lat: 40.5, lon: -74.1 } };
  assert.throws(
    () => reconcileCentroidGenerations(previous, {}, [{ bbl: "5007087501", reason: "" }]),
    /needs a bbl and a reason/,
  );
  assert.throws(
    () => reconcileCentroidGenerations(previous, {}, [{ bbl: "1017670001", reason: "gone" }]),
    /never mapped/,
  );
  assert.throws(
    () => reconcileCentroidGenerations(previous, previous, [{ bbl: "5007087501", reason: "gone" }]),
    /still returns/,
  );
});

test("a lot the City lists without a point keeps the point it had", async () => {
  // On December 30, 2026 the City's table held thirteen lots with an empty latitude.
  const dir = mkdtempSync(join(tmpdir(), "lot-points-"));
  try {
    const file = join(dir, "lots.csv");
    writeFileSync(file, "BBL,latitude,longitude\n1012620034,,\n1012620017,40.7569786,-73.9801\n");
    const { byBbl } = await extractCentroidsFromPlutoCsv(file, ["1012620034", "1012620017"]);
    assert.deepEqual(Object.keys(byBbl), ["1012620017"]);
    const held = { "1012620034": { lat: 40.7567, lon: -73.9798 } };
    assert.deepEqual(reconcileCentroidGenerations(held, byBbl, []).carriedForward, ["1012620034"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
