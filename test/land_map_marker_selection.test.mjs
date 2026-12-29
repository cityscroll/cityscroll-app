/**
 * Land Map marker selection: one identity, held in memory, checked against the filtered rows.
 *
 *   node --test test/land_map_marker_selection.test.mjs
 *
 * LM-06 proved a marker is a rendering of a filtered row. Selection is the seam where that
 * claim is easiest to lose, so the three ways it is normally lost are pinned here:
 *
 *   - a selection that is not a row. A project id the current filter does not hold must not
 *     become a selected marker, a summary, or a record reconstructed from a point.
 *   - a selection that says more than the point knows. A 25-lot anchor and a single-lot
 *     centre are both "selected"; only the summary's own words keep them apart.
 *   - a selection that is two things at once. Exactly one active marker, and the detail route
 *     it offers is the same canonical route the List card offers -- never a second address
 *     for the same project.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildLandMapModel } from "../site/land_map_model.mjs";
import {
  LAND_MAP_SELECTION_HISTORY_KEY,
  landMapSelectionFocusIntent,
  landSelectionFromHistoryState,
  landSelectionHistoryPatch,
  nextLandMapSelection,
} from "../site/land_map_selection.mjs";
import { landProjectPath } from "../site/land_project_route.mjs";
import { filterLandSnapshot } from "../site/resident_snapshot_queries.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(ROOT, "..", ...parts), "utf8");

const landDefault = JSON.parse(read("site", "data", "land_default_ulurp.json"));
const points = JSON.parse(read("site", "data", "land_project_map_points.json"));
const runtimeSrc = read("site", "app", "map_runtime.mjs");
const routingSrc = read("site", "app", "routing.mjs");
const selectionSrc = read("site", "land_map_selection.mjs");
const viewStateSrc = read("site", "land_view_state.mjs");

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
/** A point the projection knows and no filtered row claims. */
const POINT_ONLY_ID = "2099Z9999";

const pointsWithOrphan = () => ({
  schema: points.schema,
  points: {
    ...points.points,
    [POINT_ONLY_ID]: { lat: 40.71, lon: -74.0, method: "publisher_point", precision: "exact", bbl_count: 0 },
  },
});

const rowsFor = (overrides = {}) =>
  filterLandSnapshot(landDefault.projects, { ...DEFAULT_FILTER, ...overrides });

const modelFor = (selectedProjectId, overrides = {}) => buildLandMapModel({
  rows: rowsFor(overrides),
  pointLookup: pointsWithOrphan(),
  selectedProjectId,
  filters: { ...DEFAULT_FILTER, ...overrides },
});

// A refresh rotates the 40-row Default Land snapshot and the point
// projection independently, so ANCHOR_SPECIMEN/UNMAPPED_SPECIMEN/the
// excluding borough below are picked by rule against today's model rather
// than pinned to fixed ids and a fixed lot count.
const DEFAULT_MODEL = modelFor(null);
/** A currently-mapped project demonstrating the multi_bbl_anchor placement method. */
/** A project with no published point at all. Reachable through the List, never through a marker. */
const UNMAPPED_SPECIMEN = [...DEFAULT_MODEL.unmapped].map((item) => item.projectId).sort()[0];
/** A borough the anchor specimen's own row is not in. */
assert.ok(ANCHOR_SPECIMEN, "no current default-model marker uses multi_bbl_anchor");
assert.ok(UNMAPPED_SPECIMEN, "no current default-model row is unmapped");
assert.ok(EXCLUDING_BOROUGH, "no current borough excludes the anchor specimen");


/** The single-lot centroid the default filter happens to hold, whichever it is. */
function exactSpecimen() {
  const model = modelFor(null);
  const marker = model.markers.find((item) => item.precision === "exact");
  assert.ok(marker, "the default filter holds no exact single-lot point to compare against");
  return marker.projectId;
}














test("selection stays out of shareable route and watch scope", () => {
  // Presentation keys may include view and optional outline toggles; never selection.
  assert.match(
    viewStateSrc,
    /LAND_PRESENTATION_STATE_KEYS = Object\.freeze\(\[\s*LAND_VIEW_PARAM\s*,\s*LAND_BOUNDARIES_PARAM\s*,?\s*\]\)/,
  );
  assert.match(viewStateSrc, /LAND_BOUNDARIES_PARAM/);
  // Nothing in the route serializer learned a selection parameter.
  assert.ok(!/["']selected["']\s*[,:)]/.test(viewStateSrc), "the view state grew a selection key");
  // Query-shaped, so an ordinary `.map(marker=>...)` is not mistaken for a route parameter.
  for (const source of [routingSrc, selectionSrc, runtimeSrc]) {
    for (const forbidden of ["selectedProject", "selected_project", "selection", "marker", "viewport", "bbox"]) {
      const asParameter = new RegExp(`[?&"'\`]${forbidden}=`, "i");
      assert.ok(!asParameter.test(source), `a selection parameter reached the route: ${forbidden}=`);
    }
  }
  // It is remembered on the history entry instead, which is not shareable, and the key that
  // carries it is a history key rather than a route key.
  assert.equal(LAND_MAP_SELECTION_HISTORY_KEY, "landSelection");
  assert.deepEqual(landSelectionHistoryPatch("2025K0305"), { landSelection: "2025K0305" });
  assert.deepEqual(landSelectionHistoryPatch(null), { landSelection: null });
  // The route module itself is untouched by selection: it neither reads nor writes one.
  assert.ok(!routingSrc.includes("landSelection"), "the route serializer learned about selection");
});

test("a remembered id is read from the history entry, and only when it is a project id", () => {
  const entry = (value) => ({ cityscrollRoute: { landSelection: value } });
  assert.equal(landSelectionFromHistoryState(entry("2025K0305")), "2025K0305");
  assert.equal(landSelectionFromHistoryState(entry("  2025K0305  ")), "2025K0305");
  for (const junk of ["not a project id", "../../etc/passwd", "", "  ", null, undefined, 42, {}]) {
    assert.equal(landSelectionFromHistoryState(entry(junk)), null, `${JSON.stringify(junk)} was accepted`);
  }
  // A history entry that never carried one, or is not an entry at all.
  for (const absent of [null, undefined, {}, [], "string", { cityscrollRoute: null }]) {
    assert.equal(landSelectionFromHistoryState(absent), null);
  }
});

test("a paint decides membership only when it had rows to decide with", () => {
  const requested = "2025K0305";
  // The filter still holds it: kept.
  assert.equal(nextLandMapSelection({ requested, painted: requested, population: 40 }), requested);
  // The filter dropped it: forgotten, so widening the filter cannot bring it back selected.
  assert.equal(nextLandMapSelection({ requested, painted: "", population: 40 }), null);
  assert.equal(nextLandMapSelection({ requested, painted: "2024Q0325", population: 34 }), null);
  // No rows behind the paint -- the cold Map load on the way back from a project detail --
  // is not a verdict, and must not lose the selection the resident is returning to.
  for (const population of [0, "0", null, undefined, NaN, -1]) {
    assert.equal(nextLandMapSelection({ requested, painted: "", population }), requested,
      `a paint over ${JSON.stringify(population)} rows was treated as a refusal`);
  }
  assert.equal(nextLandMapSelection({ requested: "", painted: "", population: 40 }), null);
});

test("focus intent names a control, and never nothing", () => {
  assert.deepEqual(landMapSelectionFocusIntent({ projectId: "2025K0305" }),
    { kind: "selection", projectId: "2025K0305" });
  assert.deepEqual(landMapSelectionFocusIntent({ projectId: "2025K0305", kind: "marker" }),
    { kind: "marker", projectId: "2025K0305" });
  // A cleared selection still has somewhere to put focus: the panel, never the document root.
  for (const empty of [null, undefined, "", "   "]) {
    assert.deepEqual(landMapSelectionFocusIntent({ projectId: empty }), { kind: "panel" });
  }
  assert.deepEqual(landMapSelectionFocusIntent(), { kind: "panel" });
});

test("activating a marker cannot reach the network", () => {
  // Activation fetches the compact point projection. Inspection may also fetch one geometry
  // shard. Both go through fetchLandMapArtifact; the shell holds no bare fetch() call site.
  // Selection itself reports intent to the route and never searches or invents rows.
  assert.doesNotMatch(runtimeSrc, /\bfetch\(/, "the shell should route requests through fetchLandMapArtifact, not fetch()");
  const fetches = [...runtimeSrc.matchAll(/fetchLandMapArtifact\(/g)];
  assert.equal(fetches.length, 2, "expected point activation plus inspection geometry fetch sites");
  assert.match(runtimeSrc, /fetchLandMapArtifact\(LAND_MAP_POINTS_URL/);
  assert.match(runtimeSrc, /loadSelectedLandMapGeometry/);
  for (const forbidden of ["landSearch", "loadLandProjectsSnapshot", "showLandEntry"]) {
    assert.ok(!runtimeSrc.includes(forbidden), `marker selection reached ${forbidden}`);
  }
});

test("the List handoff reuses List's own selection and issues no query", () => {
  const landSrc = read("site", "app", "land.mjs");
  const start = landSrc.indexOf("function landFocusListProject");
  assert.ok(start > -1, "the List handoff target is missing");
  const body = landSrc.slice(start, landSrc.indexOf("\n}", start));
  assert.match(body, /lRows\.findIndex/, "the handoff does not look in the filtered rows");
  assert.match(body, /landSelect\(index, el\)/, "the handoff does not reuse List's own selection");
  for (const forbidden of ["landSearch", "loadLandProjectsSnapshot", "fetch("]) {
    assert.ok(!body.includes(forbidden), `the List handoff reached ${forbidden}`);
  }
  // A project outside the filtered rows is reported missing, never fetched into existence.
  assert.match(body, /if\(index<0\) return false/);
});

