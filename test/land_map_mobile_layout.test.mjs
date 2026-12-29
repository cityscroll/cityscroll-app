/**
 * Land Map on a narrow screen: the same population orientation, and a way out, before
 * the canvas asks for a marker.
 *
 *   node --test test/land_map_mobile_layout.test.mjs
 *
 * LM-07 proved a marker pairs with a focusable summary; LM-09 proved the boundary context.
 * Neither guarantees a resident scrolling a tall canvas on a phone can still see the total,
 * the unmapped count, or a way back to the List without scrolling past it first. This pins
 * the fix: the orientation strip -- counts, unmappedness, and an unconditional List link --
 * reads before the canvas, on every model and at every width, because CSS reflow changes
 * arrangement, not membership, and this content has to be first in the DOM to read first on
 * a phone that never zooms out far enough to see two things at once.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildLandMapModel } from "../site/land_map_model.mjs";
import { LAND_PROJECT_MAP_POINT_SPECIMENS } from "./helpers/land_map_specimens.mjs";
import { filterLandSnapshot } from "../site/resident_snapshot_queries.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(ROOT, "..", ...parts), "utf8");

const landDefault = JSON.parse(read("site", "data", "land_default_ulurp.json"));
const points = JSON.parse(read("site", "data", "land_project_map_points.json"));

const en = new Function(
  "window",
  read("site", "i18n.js") + "\nreturn window.STRINGS.en;",
)({ LANG: "en", LANG_META: { en: { intlDate: "en-US" } } });

function t(key, values = {}) {
  const template = en[key];
  assert.ok(template, `${key} has no English string`);
  return String(template).replace(/\{(\w+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole);
}

const DEFAULT_FILTER = Object.freeze({ status: "active", stage: "any", limit: 40 });
// Shared with every other consumer of LAND_PROJECT_MAP_POINT_SPECIMENS
// (site/land_project_map_points.mjs) instead of carrying its own copy, so a
// refresh that rotates these specimens out needs only one re-pin.
/** A multi-BBL rezoning anchor: on the map, and emphatically not at an address. */
const ANCHOR_SPECIMEN = LAND_PROJECT_MAP_POINT_SPECIMENS.multi_bbl;
/** A project with no published point at all -- reachable only through the List. */
const UNMAPPED_SPECIMEN = LAND_PROJECT_MAP_POINT_SPECIMENS.no_retained_bbl;

const rowsFor = (overrides = {}) =>
  filterLandSnapshot(landDefault.projects, { ...DEFAULT_FILTER, ...overrides });

const modelFor = (selectedProjectId, overrides = {}) => buildLandMapModel({
  rows: rowsFor(overrides),
  pointLookup: points,
  selectedProjectId,
  filters: { ...DEFAULT_FILTER, ...overrides },
});


test("the default 40-row corpus keeps its mapped/unmapped partition", () => {
  const model = modelFor(null);
  const rows = rowsFor();
  // The split moves with each refresh, so it is derived independently from the point lookup
  // and compared with what the model reports, instead of pinned to yesterday's counts.
  const expectedMapped = rows.filter((row) => Object.hasOwn(points.points, row.project_id)).length;
  assert.equal(model.counts.total, 40);
  assert.equal(model.counts.total, rows.length);
  assert.equal(model.counts.mapped, expectedMapped);
  assert.equal(model.counts.unmapped, rows.length - expectedMapped);
  assert.ok(model.counts.mapped > 0, "no project in the default corpus is placed on the map");
  assert.ok(rows.some((row) => row.project_id === ANCHOR_SPECIMEN), "anchor specimen left the corpus");
  assert.ok(rows.some((row) => row.project_id === UNMAPPED_SPECIMEN), "unmapped specimen left the corpus");
  assert.ok(
    !model.markers.some((marker) => marker.projectId === UNMAPPED_SPECIMEN),
    "the unmapped specimen minted a marker it has no point for",
  );
});






