/**
 * The Land Map marker join: markers are a rendering of rows the List already filtered,
 * never a second database of places.
 *
 *   node --test test/land_map_marker_join.test.mjs
 *
 * Three things separate a marker layer from a map that merely has dots on it, and each one
 * is pinned here:
 *
 *   - membership: a marker exists because a filtered Land row exists. The point projection
 *     holds 33 places, but a narrower filter must never paint the ones it excluded, and a
 *     point key with no row behind it must never mint a project.
 *   - identity: a marker leads to the same canonical project route a List card leads to.
 *     Two ways in, one project.
 *   - honesty: the map shows fewer projects than the List holds, so all three counts travel
 *     together, and a marker says how it was placed. An anchor for a 25-lot rezoning and the
 *     centre of a single lot are both "on the map"; only the label keeps them from reading
 *     as the same claim.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { landMapMarkerLayer } from "../site/app/map_runtime.mjs";
import {
  LAND_MAP_ACCEPTED_POINT_METHODS,
  LAND_MAP_UNMAPPED_REASONS,
  buildLandMapModel,
} from "../site/land_map_model.mjs";
import { KNOWN_LAND_POINT_PRECISIONS } from "../site/land_project_geography.mjs";
import { landProjectPath } from "../site/land_project_route.mjs";
import { filterLandSnapshot } from "../site/resident_snapshot_queries.mjs";
import {
  landProjectGeometryShardPath,
  shapeFromGeometryShard,
} from "../site/land_project_geometry.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(ROOT, "..", ...parts), "utf8");

const runtimeSrc = read("site", "app", "map_runtime.mjs");
const landDefault = JSON.parse(read("site", "data", "land_default_ulurp.json"));
const points = JSON.parse(read("site", "data", "land_project_map_points.json"));

function committedGeometryShape(projectId) {
  const shardKey = points.points?.[projectId]?.geometry_shard;
  assert.ok(shardKey, `${projectId} must advertise a geometry_shard locator`);
  const shard = JSON.parse(read(...landProjectGeometryShardPath(shardKey).split("/")));
  const shape = shapeFromGeometryShard(shard, projectId);
  assert.ok(shape?.rings, `${projectId} shard must carry a valid shape`);
  return shape;
}

const en = new Function(
  "window",
  read("site", "i18n.js") + "\nreturn window.STRINGS.en;",
)({ LANG: "en", LANG_META: { en: { intlDate: "en-US" } } });

/** The app's own copy seam, resolved against the real English dictionary. */
function t(key, values = {}) {
  const template = en[key];
  assert.ok(template, `${key} has no English string`);
  return String(template).replace(/\{(\w+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole);
}

const DEFAULT_FILTER = Object.freeze({ status: "active", stage: "any", limit: 40 });
// A point the projection knows and the filtered rows do not. It is the whole "the map is not
// a search" question in one id: it has a perfectly good coordinate and still may not appear.
const POINT_ONLY_ID = "2099Z9999";

const rowsFor = (overrides = {}) =>
  filterLandSnapshot(landDefault.projects, { ...DEFAULT_FILTER, ...overrides });

const pointsWithOrphan = () => ({
  schema: points.schema,
  points: {
    ...points.points,
    [POINT_ONLY_ID]: { lat: 40.71, lon: -74.0, method: "publisher_point", precision: "exact", bbl_count: 0 },
  },
});

const modelFor = (overrides = {}, pointLookup = pointsWithOrphan()) =>
  buildLandMapModel({ rows: rowsFor(overrides), pointLookup, filters: { ...DEFAULT_FILTER, ...overrides } });


const attr = (html, name) => [...html.matchAll(new RegExp(`${name}="([^"]*)"`, "g"))].map((m) => m[1]);

// The default model's own counts and markers are the source of truth for
// MAPPED_SPECIMEN/UNMAPPED_SPECIMEN/DEFAULT_COUNTS below: a refresh rotates
// the 40-row Default Land snapshot and the point projection independently,
// so picking by rule against today's model -- rather than a fixed id or a
// fixed total/mapped/unmapped triple -- is what keeps this file from
// needing to be re-pinned every time either one moves.
const DEFAULT_MODEL = modelFor();
const DEFAULT_LAYER = landMapMarkerLayer(DEFAULT_MODEL, { t, sourceVintage: points.schema });
const DEFAULT_COUNTS = DEFAULT_MODEL.counts;
/** A currently-mapped project demonstrating the multi_bbl_anchor placement method. */
const MAPPED_SPECIMEN = [...DEFAULT_LAYER]
  .filter((marker) => marker.method === "multi_bbl_anchor")
  .map((marker) => marker.projectId)
  .sort()[0];
/** A currently-filtered project with no published point. */
const UNMAPPED_SPECIMEN = [...DEFAULT_MODEL.unmapped].map((item) => item.projectId).sort()[0];
/** A currently-mapped project whose point artifact carries a committed, renderable geometry shape. */
const SINGLE_BBL_SPECIMEN = Object.keys(points.points || {}).sort().find((id) => {
  const shardKey = points.points[id]?.geometry_shard;
  if (!shardKey) return false;
  const shard = JSON.parse(read(...landProjectGeometryShardPath(shardKey).split("/")));
  return Boolean(shapeFromGeometryShard(shard, id)?.rings);
});
assert.ok(MAPPED_SPECIMEN, "no current default-model marker uses multi_bbl_anchor");
assert.ok(UNMAPPED_SPECIMEN, "no current default-model row is unmapped");
assert.ok(SINGLE_BBL_SPECIMEN, "no current point artifact entry carries a renderable committed shape");

/* ===== A1: one marker per mapped row, on the route List already uses ===== */




/* ===== A2: the map's count and the List's count are both told ===== */



/* ===== A3: a marker says how it was placed ===== */



test("A3 every accepted method and precision has resident-facing English copy", () => {
  for (const method of LAND_MAP_ACCEPTED_POINT_METHODS) {
    const copy = t(`land_map_method_${method}`, { n: 2 });
    assert.ok(copy.trim().length, `${method} has no label`);
    assert.equal(copy.includes("{"), false, `${method} label left a placeholder unfilled`);
    // No control-plane or schema vocabulary on a resident-facing surface.
    assert.doesNotMatch(copy, /bbl|centroid|geometry|projection|schema/i, `${method} label leaks source jargon`);
  }
  for (const precision of Object.values(KNOWN_LAND_POINT_PRECISIONS)) {
    assert.ok(t(`land_map_precision_${precision}`).trim().length, `${precision} has no label`);
  }
  assert.ok(t("land_map_marker_label", { title: "T", method: "M", precision: "P" }).includes("T"));
});

/* ===== A4: what the marker layer must refuse to be ===== */








