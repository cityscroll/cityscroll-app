// Fixture-closable release proof for the resident geography navigator.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  GEOGRAPHY_NAVIGATION_POINT_BUNDLES,
} from "../site/geography_navigation_capability.mjs";
import {
  buildCityHallPointOverlapFixtureModel,
  buildBk1503CouncilOverlapFixtureModel,
  renderSelectedGeographyOverlapDrawerHtml,
} from "../site/geography_navigation_overlap_ui.mjs";
import {
  GEOGRAPHY_MAP_FALLBACK_REASONS,
  GEOGRAPHY_MAP_STYLE,
} from "../site/geography_navigation_map.mjs";
import {
  geographyRecordProjection,
} from "../site/geography_navigation_records.mjs";
import {
  GEOGRAPHY_NAVIGATION_EPHEMERAL_KEYS,
  geographyNavigationPayloadLeaksEphemeral,
  parseGeographyNavigationState,
  serializeGeographyNavigationState,
} from "../site/geography_navigation_state.mjs";

const ROOT = process.cwd();
const BUDGETS_PATH = join(ROOT, "performance-budgets.json");
const MAP_SOURCE = readFileSync(join(ROOT, "site/app/map.mjs"), "utf8");
const LAND_SOURCE = readFileSync(join(ROOT, "site/app/land.mjs"), "utf8");
const RELEASE_BROWSER_SOURCE = readFileSync(join(ROOT, "test/browser/geography_navigation_release.py"), "utf8");

const BK1503 = "geography:nta2020:BK1503";

function activityFixture() {
  const ids = ["meeting-a", "meeting-b", "meeting-c"];
  return {
    geography_items: {
      by_key: {
        [BK1503]: { meetings: ids },
      },
    },
    records: {
      meetings: Object.fromEntries(ids.map((id) => [id, { id }])),
    },
  };
}

function allCaptureRows(manifest) {
  return (manifest.captures || []).flatMap((capture) => (
    Array.isArray(capture.captures) ? capture.captures : [capture]
  ));
}

function isUnrelatedCapture(capture) {
  return capture?.surface_role === "unrelated"
    || String(capture?.name || "").startsWith("unrelated-");
}

function unrelatedCaptureRows(manifest) {
  return allCaptureRows(manifest).filter(isUnrelatedCapture);
}

const GEOGRAPHY_NAVIGATION_RUNTIME_PATH_RE = /geography_navigation_(?:map|shell|runtime)(?:\.mjs)?/;
const GEOGRAPHY_NAVIGATION_LAYER_PATH_RE = /\/data\/geography\/(?:layer_registry\.json|layers\/)/;

function deriveGeographyNavigationArtifactRequests(observedRequestPaths) {
  const paths = Array.isArray(observedRequestPaths) ? observedRequestPaths.map(String) : [];
  return {
    geography_navigation_runtime_requested: paths.some((path) => GEOGRAPHY_NAVIGATION_RUNTIME_PATH_RE.test(path)),
    geography_navigation_layer_artifact_requested: paths.some((path) => GEOGRAPHY_NAVIGATION_LAYER_PATH_RE.test(path)),
  };
}

/**
 * Delivery-side A8 unrelated-route boundary: require ≥2 outside-surface rows whose
 * measured request booleans re-derive from retained observed_request_paths, and
 * refuse any unrelated row that requested the navigator runtime or a layer artifact.
 */
function assertUnrelatedRouteArtifactBoundary(manifest) {
  const unrelated = unrelatedCaptureRows(manifest);
  if (unrelated.length < 2) {
    throw new Error(
      `unrelated route captures missing: need at least 2 outside geography-navigation rows, found ${unrelated.length}`,
    );
  }
  for (const capture of unrelated) {
    const route = capture.route || capture.name || "<unknown>";
    if (!Array.isArray(capture.observed_request_paths)) {
      throw new Error(`unrelated route ${route} is missing observed_request_paths`);
    }
    const derived = deriveGeographyNavigationArtifactRequests(capture.observed_request_paths);
    if (capture.geography_navigation_runtime_requested !== derived.geography_navigation_runtime_requested) {
      throw new Error(
        `unrelated route ${route} geography_navigation_runtime_requested does not re-derive from observed_request_paths`,
      );
    }
    if (capture.geography_navigation_layer_artifact_requested !== derived.geography_navigation_layer_artifact_requested) {
      throw new Error(
        `unrelated route ${route} geography_navigation_layer_artifact_requested does not re-derive from observed_request_paths`,
      );
    }
    if (derived.geography_navigation_runtime_requested) {
      throw new Error(
        `unrelated route ${route} requested geography-navigation runtime`,
      );
    }
    if (derived.geography_navigation_layer_artifact_requested) {
      throw new Error(
        `unrelated route ${route} requested geography-navigation layer artifact`,
      );
    }
  }
  return unrelated;
}

function syntheticUnrelatedManifest() {
  return {
    captures: [
      {
        name: "unrelated-home",
        surface_role: "unrelated",
        route: "/",
        observed_request_paths: ["/", "/app/main.mjs", "/brand.css"],
        geography_navigation_runtime_requested: false,
        geography_navigation_layer_artifact_requested: false,
      },
      {
        name: "unrelated-browse",
        surface_role: "unrelated",
        route: "/browse/",
        observed_request_paths: ["/browse/", "/browse_view.mjs", "/brand.css"],
        geography_navigation_runtime_requested: false,
        geography_navigation_layer_artifact_requested: false,
      },
    ],
  };
}

test("A1: desktop BK1503 comparison shows exact ordered percentages and count-equals-list", () => {
  const model = buildBk1503CouncilOverlapFixtureModel();
  assert.equal(model.selected.key, BK1503);
  assert.deepEqual(
    model.area_section.rows.map((row) => [row.id, row.display_pct]),
    [["48", "69.0%"], ["46", "31.0%"]],
  );
  const projection = geographyRecordProjection(activityFixture(), { key: BK1503, lens: "meetings" });
  assert.equal(projection.count, projection.ids.length);
  assert.equal(projection.count, 3);
  assert.match(renderSelectedGeographyOverlapDrawerHtml(model), /69\.0%[\s\S]*31\.0%/);
});

test("A2: narrow touch and keyboard proof harness checks overflow, target, and retry constraints", () => {
  assert.match(RELEASE_BROWSER_SOURCE, /traverse_to_primary_controls/);
  assert.match(RELEASE_BROWSER_SOURCE, /assert_inner_width_matches_viewport/);
  assert.match(RELEASE_BROWSER_SOURCE, /TARGET_SIZE_FLOOR_CSS_PX = 44/);
  assert.match(RELEASE_BROWSER_SOURCE, /load_recorded_delivery/);
  assert.match(RELEASE_BROWSER_SOURCE, /resolve_landed_ancestor/);
  assert.match(RELEASE_BROWSER_SOURCE, /--update-a2-boundary/);
  assert.match(RELEASE_BROWSER_SOURCE, /install_deferred_records_failure/);
  assert.match(RELEASE_BROWSER_SOURCE, /wait_for_visible_retry_target/);
  assert.match(RELEASE_BROWSER_SOURCE, /deferred_failure/);
  assert.match(RELEASE_BROWSER_SOURCE, /entry-boundary-360-retry/);
});

test("A3: City Hall point journey keeps MN0102, M01, Council 1, and Precinct 1 under At this location", () => {
  const model = buildCityHallPointOverlapFixtureModel();
  const ids = model.point_section.lines.map((line) => line.id);
  assert.deepEqual(ids, ["MN0102", "M01", "1", "1"]);
  assert.equal(model.point_section.heading, "At this location");
  assert.equal(model.area_section.available, false);
  assert.match(renderSelectedGeographyOverlapDrawerHtml(model), /At this location/);
  assert.doesNotMatch(renderSelectedGeographyOverlapDrawerHtml(model), /overlaps 2 Council districts/);
});

test("A5: map fallback reason taxonomy covers every enhancement failure mode", () => {
  assert.deepEqual(
    Object.values(GEOGRAPHY_MAP_FALLBACK_REASONS).sort(),
    ["basemap_tile_failure", "destroyed", "dynamic_import_failure", "local_layer_failure", "style_failure", "webgl_context_lost", "webgl_unsupported"].sort(),
  );
});

test("A6: serialized geography navigation state excludes raw location inputs", () => {
  const fixture = GEOGRAPHY_NAVIGATION_POINT_BUNDLES[0];
  const state = parseGeographyNavigationState({ geo: "nta2020:BK1503", address: "1508 Sheepshead Bay Road", lat: fixture.coordinates[1], lng: fixture.coordinates[0] });
  const params = serializeGeographyNavigationState(state, { includeDefaults: true });
  assert.equal(geographyNavigationPayloadLeaksEphemeral(params), false);
  for (const key of GEOGRAPHY_NAVIGATION_EPHEMERAL_KEYS) assert.equal(params.has(key), false, key);
});

test("A7: field-vital budgets stay explicit in performance-budgets.json", () => {
  const budgets = JSON.parse(readFileSync(BUDGETS_PATH, "utf8"));
  assert.equal(budgets.fixtures["near-you.geography-navigation"], undefined);
  assert.equal(budgets.fieldVitals.lcpMs, 2500);
  assert.equal(budgets.fieldVitals.inpMs, 200);
  assert.equal(budgets.fieldVitals.cls, 0.1);
  assert.equal(budgets.fieldVitals.quantile, 0.75);
});

test("A8: unrelated routes omit the navigator runtime and the map requests simplified geometry only", () => {
  const sourceProbe = readFileSync(join(ROOT, "site/index.html"), "utf8");
  assert.doesNotMatch(sourceProbe, /geography_navigation_(?:map|shell)/);
  assert.doesNotMatch(LAND_SOURCE, /geography_navigation_(?:map|shell)/);
  assert.match(MAP_SOURCE, /loadSimplifiedNavigationLayer|simplifiedLayerSiteUrl/);
  assert.doesNotMatch(MAP_SOURCE, /artifacts\.full/);
  assert.match(RELEASE_BROWSER_SOURCE, /--capture-unrelated-routes/);
  assert.match(RELEASE_BROWSER_SOURCE, /UNRELATED_ROUTES/);
  assert.match(RELEASE_BROWSER_SOURCE, /derive_geography_navigation_artifact_requests/);
});

test("A8 positive control: an unrelated row that requests a navigator artifact is refused by name", () => {
  const manifest = syntheticUnrelatedManifest();
  const baseline = assertUnrelatedRouteArtifactBoundary(manifest);
  assert.ok(baseline.length >= 2);

  const runtimePoisoned = structuredClone(manifest);
  const runtimeRow = unrelatedCaptureRows(runtimePoisoned)[0];
  assert.ok(runtimeRow?.route);
  runtimeRow.observed_request_paths = [
    ...runtimeRow.observed_request_paths,
    "/geography_navigation_map.mjs",
  ];
  runtimeRow.geography_navigation_runtime_requested = true;
  assert.throws(
    () => assertUnrelatedRouteArtifactBoundary(runtimePoisoned),
    new RegExp(`${runtimeRow.route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*geography-navigation runtime`),
  );

  const layerPoisoned = structuredClone(manifest);
  const layerRow = unrelatedCaptureRows(layerPoisoned)[1] || unrelatedCaptureRows(layerPoisoned)[0];
  assert.ok(layerRow?.route);
  layerRow.observed_request_paths = [
    ...layerRow.observed_request_paths,
    "/data/geography/layer_registry.json",
  ];
  layerRow.geography_navigation_layer_artifact_requested = true;
  assert.throws(
    () => assertUnrelatedRouteArtifactBoundary(layerPoisoned),
    new RegExp(`${layerRow.route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*geography-navigation layer artifact`),
  );
});

test("A9: release browser harness supports deployed version and production journey flags", () => {
  assert.match(RELEASE_BROWSER_SOURCE, /--fill-deployed-version/);
  assert.match(RELEASE_BROWSER_SOURCE, /--write-production-journey/);
  assert.match(RELEASE_BROWSER_SOURCE, /artifact-manifest\.json/);
  assert.match(RELEASE_BROWSER_SOURCE, /source_commit_sha/);
});

test("A14: map style tokens keep quiet fills and emphasized selection outlines", () => {
  assert.ok(GEOGRAPHY_MAP_STYLE.ACTIVE_FILL_OPACITY < 0.2);
  assert.ok(GEOGRAPHY_MAP_STYLE.SELECTED_LINE_WIDTH > GEOGRAPHY_MAP_STYLE.ACTIVE_LINE_WIDTH);
});

test("Near You A1/A3: browser harness binds first-view map geometry and production journey routes", () => {
  assert.match(RELEASE_BROWSER_SOURCE, /MINIMUM_VISIBLE_MAP_HEIGHT = 240/);
  assert.match(RELEASE_BROWSER_SOURCE, /BK0101/);
  assert.match(RELEASE_BROWSER_SOURCE, /MN0102/);
  assert.match(RELEASE_BROWSER_SOURCE, /PRODUCTION_JOURNEY_ROUTES/);
  assert.match(RELEASE_BROWSER_SOURCE, /BK1403/);
  assert.match(RELEASE_BROWSER_SOURCE, /--check-production-journey/);
});
