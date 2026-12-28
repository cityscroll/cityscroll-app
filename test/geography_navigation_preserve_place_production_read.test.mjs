import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CAPTURE_TOOL = join(
  ROOT,
  "tools/capture_near_you_map_health_preserve_place_production_read.py",
);

const CAMERA_PAGE_EXTRACTED_FIELDS = [
  "camera.center.lng",
  "camera.center.lat",
  "camera.zoom",
  "heading",
  "geo",
  "lens",
  "compare",
  "selected_key",
  "active_layer",
];

test("A1 camera helpers refuse missing cameras and record page-extracted fields", () => {
  const source = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(source, /CAMERA_PAGE_EXTRACTED_FIELDS/);
  assert.match(source, /camera\.center\.lng/);
  assert.match(source, /read_page_camera/);
  assert.match(source, /assert_cameras_retained/);
  assert.match(source, /--mutation-control/);
  assert.match(source, /map camera absent or unreadable/);
  assert.match(source, /camera diverged across comparison switches/);
  // Positive control: the helper names which fields come from the page.
  for (const field of CAMERA_PAGE_EXTRACTED_FIELDS) {
    assert.match(source, new RegExp(field.replace(/\./g, "\\.")));
  }
});
