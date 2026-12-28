import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MAP_SOURCE = readFileSync(join(ROOT, "site/geography_navigation_map.mjs"), "utf8");

test("map host records collision observation fields for shell label capture", () => {
  assert.match(MAP_SOURCE, /dataset\.overlappingNeighborhoodLabelCount/);
  assert.match(MAP_SOURCE, /dataset\.labelTextAllowOverlap/);
  assert.match(MAP_SOURCE, /dataset\.labelTextIgnorePlacement/);
  assert.match(MAP_SOURCE, /text-allow-overlap/);
  assert.match(MAP_SOURCE, /text-ignore-placement/);
});
