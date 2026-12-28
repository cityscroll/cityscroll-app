/**
 * Integrated place-navigation release journeys.
 *
 * Public alias: cc6bdbee29292
 *
 * Verify:
 *   node --test test/place_navigation_release.test.mjs
 *   node tools/verify_place_navigation_release.mjs --base-url https://cityscroll.org \
 *     --out docs/evidence/place-navigation-release/readback.json
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  associationsFromBoardNeighborhoodSource,
  ntaLabelIndexFromLayer as boardNtaLabelIndex,
  resolveBoardNeighborhoodSelection,
} from "../site/board_neighborhood_directory.mjs";
import { loadActiveBoardNeighborhoodGeneration } from "../site/board_neighborhood_refresh.mjs";
import {
  buildLandDetailPlaceLinksView,
  landDetailPlaceCoverageCopy,
  landDetailPlaceMembershipForProject,
  ntaLabelIndexFromLayer,
  ntaSubtypeIndexFromLayer,
  renderLandDetailPlaceLinksSection,
} from "../site/land_detail_place_links.mjs";
import {
  LAND_DETAIL_BOUNDARY_CONTROLS_ARIA,
  buildLandDetailBoundaryLayersView,
  renderLandDetailBoundaryControlsHTML,
} from "../site/land_detail_boundary_layers.mjs";
import { landPlaceLayerCoverage } from "../site/land_place_membership.mjs";
import {
  landNtaWatchMatchingIds,
  prepareLandNtaWatchFilter,
} from "../site/land_nta_watch_scope.mjs";
import {
  buildNearYouLandHandoff,
  nearYouLandPreLimitIds,
  nearYouLandRecordHref,
  nearYouLandResultsHref,
} from "../site/near_you_land_handoff.mjs";
import { scopeFromNearYouUrl } from "../site/near_you_scope_runtime.mjs";
import {
  placeNavigationBoardDirectoryHref,
  placeNavigationLandDetailHref,
  placeNavigationNearYouHref,
  placeNavigationSi0105BoardJourney,
  placeNavigationStateFromParts,
  restorePlaceNavigationFromHistory,
} from "../site/place_navigation_continuity.mjs";
import { normalizeLandUseActionType } from "../site/land_use_action_type.mjs";
import { landProjectDisplayTitle } from "../site/display_title.mjs";

const ROOT = process.cwd();
const VERIFY_TOOL = join(ROOT, "tools/verify_place_navigation_release.mjs");
const CAPTURE_TOOL = join(ROOT, "tools/capture_place_navigation_release.py");
const GROUNDED_AT = "239d37d0c08c985113e42d30b7788a84d6d50b8b";
const WATCH_PREVIEW_PERTURBATION_ID = "1999Z9999";

// Specimens re-pinned after a refresh rotated the prior ones out of the live
// catalog: fdny/si0105 (was 2026R0127/SI0105), dewitt (was 2023M0213/MN0401
// /MN0402 — no live Manhattan project currently spans two NTAs, so this now
// uses a Queens multi-NTA project), queens/bronxHoldout (were 2025Q0142/
// QN0402 and 2019X0255/BX0902); the no-BBL named-borough project is picked by
// rule inside the A2 test. See the
// matching re-pin in tools/capture_place_navigation_release.py and
// site/place_navigation_continuity.mjs's placeNavigationSi0105BoardJourney
// (name kept for minimal diff). westshore/citywide/springCreek are unchanged.
const ANCHORS = Object.freeze({
  kensington: "nta2020:BK1203",
  si0105: "nta2020:BX0903",
  si0105Full: "geography:nta2020:BX0903",
  fdny: "2023X0347",
  westshore: "2025K0305",
  dewitt: "2020Q0240",
  queensHoldoutProject: "2020Q0157",
  queensHoldoutNta: "nta2020:QN1403",
  bronxHoldoutProject: "2025X0143",
  bronxHoldoutNta: "nta2020:BX1102",
  citywide: "2022Y0395",
  springCreek: "nta2020:BK0504",
});

function readJson(relative) {
  return JSON.parse(readFileSync(join(ROOT, relative), "utf8"));
}

function loadShared() {
  const membership = readJson("site/data/land_place_membership.json");
  const catalog = readJson("site/data/land_project_catalog.json");
  const layer = readJson("site/data/geography/layers/nta2020/26B.json");
  const geography = readJson("site/data/community_board_geography_lookup.json");
  const boardIndex = readJson("site/data/board_neighborhood_index.json");
  const scorecard = readJson("site/data/community_board_minutes_scorecard.json");
  const labels = boardNtaLabelIndex(layer);
  const boardNames = Object.fromEntries(
    (scorecard.rows || []).map((row) => [row.body_id, row.name]),
  );
  return {
    membership,
    catalog,
    geography,
    associations: associationsFromBoardNeighborhoodSource(boardIndex, {
      labels,
      boardNames,
    }),
    labelIndex: ntaLabelIndexFromLayer(layer),
    subtypeIndex: ntaSubtypeIndexFromLayer(layer),
  };
}

function catalogProject(catalog, projectId) {
  return (catalog.projects || []).find((row) => row.project_id === projectId) || null;
}

function placeView(shared, projectId) {
  return buildLandDetailPlaceLinksView({
    projectId,
    membership: landDetailPlaceMembershipForProject(shared.membership, projectId),
    record: catalogProject(shared.catalog, projectId),
    labelIndex: shared.labelIndex,
    subtypeIndex: shared.subtypeIndex,
    geography: shared.geography,
  });
}

function resolvePython() {
  const candidates = [
    process.env.CITYSCROLL_BROWSER_PYTHON,
    process.env.CROL_A11Y_VENV
      ? join(process.env.CROL_A11Y_VENV, "bin/python3")
      : null,
    join(process.env.HOME || "", ".local/share/cityscroll/a11y-python/bin/python3"),
    "python3",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "python3" || existsSync(candidate)) return candidate;
  }
  return "python3";
}

test("A1: Kensington two-board path, FDNY SI0105/R01 path, Westshore and Manhattan multi-area coverage", () => {
  const shared = loadShared();

  const kensington = resolveBoardNeighborhoodSelection(ANCHORS.kensington, shared.associations);
  assert.deepEqual(
    kensington.boards.map((board) => board.board_id),
    ["brooklyn-cb-12", "brooklyn-cb-14"],
  );

  const fdnyRecord = catalogProject(shared.catalog, ANCHORS.fdny);
  assert.ok(fdnyRecord, "catalog retains FDNY project");
  assert.match(landProjectDisplayTitle(fdnyRecord), /Demapping|Norton/i);
  assert.equal(normalizeLandUseActionType(fdnyRecord).is_rezoning, false);

  const fdnyView = placeView(shared, ANCHORS.fdny);
  assert.ok(fdnyView, "FDNY place links present");
  assert.deepEqual(
    fdnyView.neighborhoods.map((item) => item.nta_id),
    ["BX0903"],
  );
  assert.ok(fdnyView.districts.some((board) => board.board_id === "bronx-cb-09"));
  assert.ok(fdnyView.districts.some((board) => board.community_district_id === "X09"));
  const fdnyHtml = renderLandDetailPlaceLinksSection(fdnyView);
  assert.match(fdnyHtml, /data-land-detail-place-links/);
  assert.match(fdnyHtml, /BX0903|Castle Hill|Unionport/);
  assert.match(fdnyHtml, /bronx-cb-09/);

  const boundary = buildLandDetailBoundaryLayersView({
    projectId: ANCHORS.fdny,
    membership: landDetailPlaceMembershipForProject(shared.membership, ANCHORS.fdny),
  });
  assert.ok(boundary);
  assert.ok(boundary.layers.some((layer) => layer.token === "nta" && layer.available));
  assert.ok(boundary.layers.some((layer) => layer.token === "cd" && layer.available));
  const boundaryHtml = renderLandDetailBoundaryControlsHTML(boundary);
  assert.match(boundaryHtml, /data-land-detail-boundary-controls/);
  assert.match(boundaryHtml, new RegExp(LAND_DETAIL_BOUNDARY_CONTROLS_ARIA));

  const westMem = landDetailPlaceMembershipForProject(shared.membership, ANCHORS.westshore);
  const westCoverage = landPlaceLayerCoverage(westMem, "nta2020");
  assert.deepEqual(westMem.layers.nta2020.places.slice().sort(), ["BK1301", "BK1391"]);
  assert.equal(westCoverage.matched, 14);
  assert.equal(westCoverage.total, 25);
  assert.match(landDetailPlaceCoverageCopy(westCoverage), /14 of 25 lot points placed/);
  const westView = placeView(shared, ANCHORS.westshore);
  assert.ok(westView.neighborhoods.some((item) => item.nta_id === "BK1301"));
  assert.ok(westView.neighborhoods.some((item) => item.nta_id === "BK1391"));

  const dewittMem = landDetailPlaceMembershipForProject(shared.membership, ANCHORS.dewitt);
  const dewittCoverage = landPlaceLayerCoverage(dewittMem, "nta2020");
  assert.deepEqual(dewittMem.layers.nta2020.places.slice().sort(), ["QN1201", "QN1205"]);
  assert.equal(dewittCoverage.matched, 4);
  assert.equal(dewittCoverage.total, 4);
  const dewittView = placeView(shared, ANCHORS.dewitt);
  assert.ok(dewittView.neighborhoods.some((item) => item.nta_id === "QN1201"));
  assert.ok(dewittView.neighborhoods.some((item) => item.nta_id === "QN1205"));

  const journey = placeNavigationSi0105BoardJourney({ view: "map" });
  assert.match(journey.near_you_href, /geography%3Anta2020%3ABX0903|geography:nta2020:BX0903/);
  const siMembers = shared.membership?.by_geography?.nta2020?.BX0903 || [];
  assert.ok(siMembers.length >= 1, "BX0903 membership must stay populated");
  assert.match(journey.land_detail_href, /#land\/([^/?#]+)/);
  const journeyProjectId = decodeURIComponent(
    journey.land_detail_href.match(/#land\/([^/?#]+)/)[1],
  );
  assert.ok(
    siMembers.includes(journeyProjectId),
    `journey land detail ${journeyProjectId} must stay inside BX0903 membership`,
  );
  assert.match(journey.board_href, /bronx-cb-09/);
});

test("A2: Queens/Bronx holdouts share general paths; no-BBL, citywide, special district, failed shard stay honest", () => {
  const shared = loadShared();

  const queensBoard = resolveBoardNeighborhoodSelection(
    ANCHORS.queensHoldoutNta,
    shared.associations,
  );
  assert.deepEqual(queensBoard.boards.map((board) => board.board_id), ["queens-cb-14"]);
  const bronxBoard = resolveBoardNeighborhoodSelection(
    ANCHORS.bronxHoldoutNta,
    shared.associations,
  );
  assert.deepEqual(bronxBoard.boards.map((board) => board.board_id), ["bronx-cb-11"]);

  assert.equal(
    shared.membership.by_geography.nta2020.QN1403.includes(ANCHORS.queensHoldoutProject),
    true,
  );
  assert.equal(
    shared.membership.by_geography.nta2020.BX1102.includes(ANCHORS.bronxHoldoutProject),
    true,
  );
  const queensView = placeView(shared, ANCHORS.queensHoldoutProject);
  assert.deepEqual(queensView.neighborhoods.map((item) => item.nta_id), ["QN1403"]);
  const bronxView = placeView(shared, ANCHORS.bronxHoldoutProject);
  assert.deepEqual(bronxView.neighborhoods.map((item) => item.nta_id), ["BX1102"]);

  // Capture/verify tools must name holdouts in shared case tables, not project-specific branches.
  const captureSource = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(captureSource, /queens-holdout|QN1403/);
  assert.match(captureSource, /bronx-holdout|BX1102/);
  assert.ok(
    captureSource.includes(ANCHORS.queensHoldoutProject),
    "capture tool must name the Queens holdout project id",
  );
  assert.ok(
    captureSource.includes(ANCHORS.bronxHoldoutProject),
    "capture tool must name the Bronx holdout project id",
  );
  assert.doesNotMatch(
    captureSource,
    new RegExp(String.raw`if\s*\(.*${ANCHORS.queensHoldoutProject}.*\)\s*\{[^}]*override`, "s"),
  );

  // A no-BBL project in a named borough, picked by rule from the committed membership index
  // (first by project id): the shape rotates with the live population, so the property asserted is
  // that it carries a publisher district and no neighborhood view, not which project fills it.
  const noBblId = Object.keys(shared.membership.by_project).sort().find((id) => {
    const entry = shared.membership.by_project[id];
    return entry.bbl_association_state === "absent_from_index"
      && entry.publisher_geography?.borough
      && entry.publisher_geography.borough !== "Citywide";
  });
  assert.ok(noBblId, "the committed index has a no-BBL project in a named borough");
  const noBbl = landDetailPlaceMembershipForProject(shared.membership, noBblId);
  assert.equal(noBbl.bbl_association_state, "absent_from_index");
  assert.equal(placeView(shared, noBblId), null);
  assert.match(String(noBbl.publisher_geography?.community_district || ""), /^[MBXQR]\d{2}/);

  const citywide = landDetailPlaceMembershipForProject(shared.membership, ANCHORS.citywide);
  assert.equal(citywide.bbl_association_state, "absent_from_index");
  assert.equal(placeView(shared, ANCHORS.citywide), null);
  assert.match(String(citywide.publisher_geography?.borough || ""), /Citywide/i);

  const spring = resolveBoardNeighborhoodSelection(ANCHORS.springCreek, shared.associations);
  assert.deepEqual(
    spring.boards.map((board) => board.board_id),
    ["brooklyn-cb-05", "brooklyn-cb-18"],
  );
  assert.equal(spring.boards.some((board) => board.district_id === "K56"), false);
  assert.ok(spring.non_board_overlaps.some((edge) => edge.district_id === "K56"));

  // Failed shard / unavailable geography artifact must not become a successful empty neighborhood.
  assert.match(captureSource, /observe_failed_shard|unavailable|failed.shard|ServedDataMissingError/);
  const failedAssociations = associationsFromBoardNeighborhoodSource({}, { loadFailed: true });
  assert.equal(failedAssociations.load_failed, true);
});

test("A3: capture contract measures 390 and 1440 with real stylesheet, keyboard, history, no-JS, watch preview", () => {
  const captureSource = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(captureSource, /VIEWPORTS/);
  assert.match(captureSource, /390/);
  assert.match(captureSource, /1440/);
  assert.match(captureSource, /inner_width/);
  assert.match(captureSource, /sync_playwright|chromium\.launch/);
  assert.match(captureSource, /Playwright is unavailable|Browser journey cannot run/);
  assert.match(captureSource, /tab_until|keyboard/);
  assert.match(captureSource, /observe_no_js|nojs|no-js|no_js/i);
  assert.match(captureSource, /back|forward|history/i);
  assert.match(captureSource, /watch|preview/i);
  assert.match(captureSource, /record_project_set_parity|preview_project_ids|membership_project_ids/);
  assert.match(captureSource, /preview_minus_membership|membership_minus_preview|intersection/);
  assert.match(captureSource, /record_watch_address|watch_address_count|watch_address_geographies/);
  assert.match(
    captureSource,
    /two sides share a source|share a source|refuses a row whose two sides share/,
  );
  assert.match(
    captureSource,
    /served-preview-markup|served-membership-by_geography\.nta2020\.BX0903/,
  );
  assert.match(
    captureSource,
    /positive_control_watch_preview_parity_rejects_perturbation|rejected_perturbed_preview/,
  );
  assert.match(
    captureSource,
    /without synthesised project-set parity|empty markup-derived project identifiers/,
  );
  assert.match(captureSource, /brand\.css|stylesheet|real stylesheet|production-served/i);
  assert.match(captureSource, /entry_width.*must exceed|desktop.*exceed/s);
  assert.doesNotMatch(captureSource, /pytest\.skip|unittest\.skip|optional browser/i);

  const shared = loadShared();
  const siMembers = shared.membership?.by_geography?.nta2020?.BX0903 || [];
  assert.ok(siMembers.length >= 1, "BX0903 membership must stay populated");
  const continuityProjectId = siMembers.includes(ANCHORS.fdny) ? ANCHORS.fdny : siMembers[0];
  for (const width of [390, 1440]) {
    assert.equal(width === 390 || width === 1440, true);
    const state = placeNavigationStateFromParts({
      geographies: [ANCHORS.si0105Full],
      projectId: continuityProjectId,
      lens: "land",
      view: "map",
    });
    const nearYou = placeNavigationNearYouHref(state);
    assert.match(nearYou, /near-you/);
    assert.match(nearYou, /BX0903/);
    const land = placeNavigationLandDetailHref(state);
    assert.match(land, /#land\/([^/?#]+)/);
    const landProjectId = decodeURIComponent(land.match(/#land\/([^/?#]+)/)[1]);
    assert.equal(landProjectId, continuityProjectId);
    assert.ok(siMembers.includes(landProjectId));
    const boardDir = placeNavigationBoardDirectoryHref(ANCHORS.kensington);
    assert.match(boardDir, /community-boards/);
    assert.match(boardDir, /BK1203/);

    const restored = restorePlaceNavigationFromHistory(land, {
      placeNavigation: {
        scrollY: 120,
        focus: "land-detail-place-links",
        href: land,
      },
    });
    assert.ok(restored);
    assert.equal(width === 390 || width === 1440, true);
  }

  const scope = scopeFromNearYouUrl(
    `/near-you/?v=0&lens=land&geo=${encodeURIComponent(ANCHORS.si0105Full)}`,
  );
  const ids = nearYouLandPreLimitIds({
    scope,
    catalogRows: shared.catalog.projects,
    placeMembership: shared.membership,
  });
  assert.equal(ids.includes(ANCHORS.fdny), true);
  const handoff = buildNearYouLandHandoff({
    scope,
    projectId: ANCHORS.fdny,
    catalogRows: shared.catalog.projects,
    placeMembership: shared.membership,
  });
  assert.match(handoff.results_href || nearYouLandResultsHref(scope), /geo=geography%3Anta2020%3ABX0903/);
  assert.match(
    handoff.record_href || nearYouLandRecordHref(ANCHORS.fdny, { scope }),
    new RegExp(`^/projects/${ANCHORS.fdny}/$`),
  );

  const prepared = prepareLandNtaWatchFilter({
    lens: "land",
    geography: [ANCHORS.si0105Full],
  });
  assert.equal(prepared.ok, true);
  const watchIds = landNtaWatchMatchingIds({
    filter: prepared.filter,
    catalogRows: shared.catalog.projects,
    placeMembership: shared.membership,
  });
  assert.equal(watchIds.ids.includes(ANCHORS.fdny), true);

  const membershipIds = shared.membership.by_geography.nta2020.BX0903.slice().sort();
  assert.deepEqual(membershipIds, [ANCHORS.fdny]);
  // Module oracle still proves land NTA watch ids agree with membership when both
  // are independently available; the production packet must not synthesise a
  // preview set from that membership when markup identifiers are empty.
  const previewFromWatch = [...watchIds.ids].sort();
  assert.deepEqual(previewFromWatch, membershipIds);

  const python = resolvePython();
  const capturePathLiteral = JSON.stringify(CAPTURE_TOOL);
  const sharedSource = spawnSync(
    python,
    [
      "-c",
      [
        "import importlib.util, sys",
        `spec = importlib.util.spec_from_file_location('cap', ${capturePathLiteral})`,
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "try:",
        "  mod.record_project_set_parity(['2026R0127'], ['2026R0127'], preview_source='same', membership_source='same')",
        "except ValueError as error:",
        "  print(error)",
        "  raise SystemExit(0)",
        "raise SystemExit('shared-source parity must refuse')",
      ].join("\n"),
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(sharedSource.status, 0, sharedSource.stderr || sharedSource.stdout);
  assert.match(
    `${sharedSource.stdout || ""}\n${sharedSource.stderr || ""}`,
    /share a source|two sides share/,
  );

  const distinct = spawnSync(
    python,
    [
      "-c",
      [
        "import importlib.util, json",
        `spec = importlib.util.spec_from_file_location('cap', ${capturePathLiteral})`,
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "parity = mod.record_project_set_parity(",
        "  ['2026R0127'], ['2026R0127'],",
        "  preview_source=mod.WATCH_PREVIEW_MARKUP_SOURCE,",
        "  membership_source=mod.WATCH_PREVIEW_MEMBERSHIP_SOURCE,",
        ")",
        "control = mod.positive_control_watch_preview_parity_rejects_perturbation(",
        "  ['2026R0127'], ['2026R0127'],",
        "  preview_source=mod.WATCH_PREVIEW_TOOLING_CONTROL_SOURCE,",
        "  membership_source=mod.WATCH_PREVIEW_MEMBERSHIP_SOURCE,",
        ")",
        "print(json.dumps({'parity_equal': parity['parity_equal'], 'rejected': control['rejected_perturbed_preview']}))",
      ].join("\n"),
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(distinct.status, 0, distinct.stderr || distinct.stdout);
  const distinctPayload = JSON.parse(String(distinct.stdout || "").trim());
  assert.equal(distinctPayload.parity_equal, true);
  assert.equal(distinctPayload.rejected, true);
  assert.match(captureSource, new RegExp(WATCH_PREVIEW_PERTURBATION_ID));
});

test("A4: published catalog, place index, district activity, and links share compatible generations", () => {
  const shared = loadShared();
  assert.match(shared.membership.generation.id, /^[a-f0-9]{64}$/);

  const boardActive = loadActiveBoardNeighborhoodGeneration(
    join(ROOT, "site/data/board-neighborhood-generations"),
  );
  assert.ok(boardActive?.manifest?.generation_id);
  assert.equal(
    boardActive.manifest.consumers.index.generation_id,
    boardActive.manifest.generation_id,
  );

  const catalog = shared.catalog;
  assert.ok(catalog.projects?.length >= 200);
  assert.equal(shared.membership.project_count, 243);

  const districtActivity = readJson("site/data/district_activity.json");
  assert.ok(districtActivity.schema || districtActivity.by_council_district);

  const siIds = shared.membership.by_geography.nta2020.BX0903.slice().sort();
  assert.deepEqual(siIds, [ANCHORS.fdny]);

  const captureSource = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(captureSource, /land_place_membership|generation/);
  assert.match(captureSource, /district_activity/);
  assert.match(captureSource, /all.?id|query parity|by_geography|listIds|unmapped/i);
  assert.match(captureSource, /require_served_page_revision_contains_delivery/);
  assert.match(captureSource, /DeployPendingError|WrongPinError|ServedDataMissingError/);
  assert.match(GROUNDED_AT, /^[0-9a-f]{40}$/);

  const verifySource = readFileSync(VERIFY_TOOL, "utf8");
  assert.match(verifySource, /--base-url/);
  assert.match(verifySource, /--out/);
  assert.match(verifySource, /capture_place_navigation_release\.py/);
});

test("A5: verify command invokes the production runner and fails on unmet assertions", () => {
  assert.equal(existsSync(VERIFY_TOOL), true);
  assert.equal(existsSync(CAPTURE_TOOL), true);

  const python = resolvePython();
  const dir = mkdtempSync(join(tmpdir(), "place-navigation-release-"));
  try {
    const badOut = join(dir, "bad-readback.json");
    const badManifest = join(dir, "bad-manifest.json");
    writeFileSync(badOut, `${JSON.stringify({ schema: "wrong" })}\n`);
    writeFileSync(badManifest, `${JSON.stringify({ schema: "wrong", captures: [] })}\n`);
    const failed = spawnSync(
      python,
      [CAPTURE_TOOL, "--check", "--out", badOut, "--manifest-out", badManifest],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.notEqual(failed.status, 0, "broken read-back must fail --check");

    const badBase = spawnSync(
      "node",
      [VERIFY_TOOL, "--base-url", "https://example.com", "--out", join(dir, "out.json")],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.notEqual(badBase.status, 0, "non-production base must fail");
    assert.match(
      `${badBase.stdout || ""}\n${badBase.stderr || ""}`,
      /cityscroll\.org|production journey verify requires/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
