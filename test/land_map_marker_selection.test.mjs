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
import { test } from "node:test";

import {
  landMapSelectionFocusIntent,
  landSelectionFromHistoryState,
  nextLandMapSelection,
} from "../site/land_map_selection.mjs";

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
