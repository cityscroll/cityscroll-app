/**
 * The Land Map marker join: every accepted placement method and precision has resident-facing
 * English copy.
 *
 *   node --test test/land_map_marker_join.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { LAND_MAP_ACCEPTED_POINT_METHODS } from "../site/land_map_model.mjs";
import { KNOWN_LAND_POINT_PRECISIONS } from "../site/land_project_geography.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(ROOT, "..", ...parts), "utf8");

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
