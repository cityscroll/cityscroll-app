import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { landMapSpecimens } from "./helpers/land_map_specimens.mjs";

const landDefault = { projects: [{ project_id: "B2" }, { project_id: "A1" }, { project_id: "C3" }, { project_id: "D4" }] };
const mapPoints = {
  points: { B2: { method: "multi_bbl_anchor" }, A1: { method: "single_bbl_centroid" }, C3: { method: "single_bbl_centroid" } },
  unmapped: { D4: { reason: "exact_bbl_missing_centroid" } },
};

test("specimens are picked by shape in project-id order, never by a literal id", () => {
  const picked = landMapSpecimens({ landDefault, mapPoints });
  assert.equal(picked.single_bbl, "A1");
  assert.equal(picked.multi_bbl, "B2");
  assert.equal(picked.unmapped, "D4");
  assert.equal(picked.unmapped_reason("D4"), "exact_bbl_missing_centroid");
});

test("a shape with no member in the snapshot is null, not a stale id", () => {
  const picked = landMapSpecimens({ landDefault, mapPoints });
  assert.equal(picked.no_retained_bbl, null);
  const withIt = landMapSpecimens({
    landDefault,
    mapPoints: { ...mapPoints, unmapped: { D4: { reason: "no_retained_bbl" } } },
  });
  assert.equal(withIt.no_retained_bbl, "D4");
});

test("every project in the committed snapshot is placed or unmapped, and some are placed", () => {
  const landDefaultCommitted = JSON.parse(readFileSync(new URL("../site/data/land_default_ulurp.json", import.meta.url), "utf8"));
  const pointsCommitted = JSON.parse(readFileSync(new URL("../site/data/land_project_map_points.json", import.meta.url), "utf8"));
  const ids = landDefaultCommitted.projects.map((project) => project.project_id);
  const placed = ids.filter((id) => pointsCommitted.points[id]);
  const unmapped = ids.filter((id) => pointsCommitted.unmapped[id]);
  assert.equal(placed.length + unmapped.length, ids.length);
  assert.ok(placed.length > 0, "no project in the committed snapshot is placed on the map");
});
