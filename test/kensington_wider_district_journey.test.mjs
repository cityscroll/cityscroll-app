/**
 * Kensington wider-district journey: see the September 23 CB14 Housing and
 * Land Use Committee meeting as labeled broader activity from overlapping
 * community districts, kept separate from exact Kensington membership.
 *
 * Public alias: ce70cec48d558
 *
 * District activity is pinned to a main-vintage fixture: scheduled refresh
 * densifies October K14 meetings and newest-first broader preview top-3 drops
 * Sept 23. Do not change product Near You sort to compensate.
 *
 * Verify: node --test test/kensington_wider_district_journey.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { renderMeetingDocument } from "../site/meeting_document.mjs";
import {
  bindNearYouRecordInspection,
  nearYouEventTimeLabel,
  nearYouRecordInspectionFacts,
  parseNearYouRecordInspection,
  renderNearYouRecordInspectionBody,
  serializeNearYouRecordInspection,
} from "../site/near_you_record_inspection.mjs";
import {
  BROADER_DISTRICTS_KICKER,
  broaderDistrictRelationsFromCrosswalkRows,
  buildNearYouBroaderDistrictSection,
} from "../site/near_you_broader_districts.mjs";
import {
  buildNearYouViewModel,
  renderNearYouDeferredParts,
} from "../site/near_you_view.mjs";
import { scopeFromNearYouUrl } from "../site/near_you_scope_runtime.mjs";
import { parseGeographyNavigationState } from "../site/geography_navigation_state.mjs";
import {
  lookupParcelMemberships,
  normalizeParcelMembership,
  parcelShardKey,
} from "../site/parcel_geography.mjs";
import { click, keydown, mountDocument } from "./helpers/preview_dom.mjs";
import { withPinnedClock } from "./helpers/test_clock.mjs";
import {
  broaderDistrictsFromCommittedArtifacts,
  buildLocalGeographyPublication,
  residentialPlacesFromNtaLayer,
} from "../tools/build_worker_route_read_models.mjs";
import { handleNearYou } from "../worker/src/near_you.mjs";
import { workerMeetingGet } from "../worker/src/hearings.mjs";
import {
  MEETING_MANIFEST_KEY,
  NEAR_YOU_MANIFEST_KEY,
} from "../worker/src/lib/route_read_model_kv.mjs";
import { readSharedMeetingReadModelDocument } from "../tools/lib/shared_meeting_read_model_io.mjs";

const ROOT = process.cwd();
const EVIDENCE_DIR = join(ROOT, "docs/evidence/near-you-kensington-wider-district");
const MANIFEST_PATH = join(EVIDENCE_DIR, "capture-manifest.json");
const GROUNDED_AT = "75cca5d39194b74f4ce0c4df9de98452f6191f43";
// Landed squash-merge on the default branch (recorded in delivery.json). Capture
// refuses until the served Pages artifact-manifest contains this ancestor.
const REQUIRED_SERVED_ANCESTOR = "c66960422d9c70a12db4f9e1a79651f35153adc7";
const DELIVERY_PATH = join(EVIDENCE_DIR, "delivery.json");

const SEPT23_ID =
  "meeting:community_board:https://cb14brooklyn.com/meeting/housing-and-land-use-committee-meeting-september-2026/";
const KENSINGTON_ROUTE =
  "https://cityscroll.org/near-you/?geo=nta2020%3ABK1203&surface=map&lens=meetings";
const KENSINGTON_GEO = "nta2020:BK1203";
const KENSINGTON_KEY = "geography:nta2020:BK1203";
const DETAIL_ROUTE =
  "/meetings/meeting%3Acommunity_board%3Ahttps%3A%2F%2Fcb14brooklyn.com%2Fmeeting%2Fhousing-and-land-use-committee-meeting-september-2026%2F";
const CB14_PARCELS = Object.freeze(["3066990010", "3076200025", "3050700035"]);

const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const activity = readJson("site/data/district_activity.json");
const boundaries = readJson("site/data/district_boundaries.json");
const sharedMeetings = readSharedMeetingReadModelDocument(
  join(ROOT, "site/data/shared_meeting_read_model.json"),
);
// Main-vintage K12/K14 broader candidates + records. Refresh densifies October
// K14 meetings so newest-first top-3 drops Sept 23; freeze candidates only.
const broaderCandidates = readJson(
  "test/fixtures/kensington-wider-district/broader_candidate_lists.json",
);
const residentialPlaces = residentialPlacesFromNtaLayer(
  readJson("site/data/geography/layers/nta2020/26B.json"),
);
const crosswalkManifest = readJson("site/data/geography/crosswalks/manifest.json");
const crosswalkShardMeta = (crosswalkManifest.shards || []).find(
  (entry) => entry.pair_id === "nta2020__community_district",
);
const crosswalkRows = crosswalkShardMeta?.path
  ? readJson(crosswalkShardMeta.path).rows || []
  : [];
import { resolveGeographyDir, resolveGeographyRelDir } from "./helpers/geography_fixture_dir.mjs";
const parcelRelDir = resolveGeographyRelDir(ROOT, "parcel-geography");
const parcelManifest = readJson(`${parcelRelDir}/manifest.json`);

function kensingtonScope() {
  return scopeFromNearYouUrl(KENSINGTON_ROUTE);
}

function kensingtonGeographyState() {
  return parseGeographyNavigationState(new URL(KENSINGTON_ROUTE).search);
}

function broaderSlicesFromActivity(relations) {
  const slices = {};
  for (const relation of relations || []) {
    const memberIds = broaderCandidates.districts?.[relation.id]
      || activity.district_items?.by_level?.community_district?.[relation.id]?.meetings
      || [];
    const meetings = {};
    for (const id of memberIds) {
      const record = broaderCandidates.records?.[id] || activity.records?.meetings?.[id];
      if (record) meetings[id] = record;
    }
    slices[`community-district:${relation.id}`] = {
      records: { meetings },
      district_items: {
        by_level: {
          community_district: {
            [relation.id]: { meetings: memberIds },
          },
        },
      },
    };
  }
  return slices;
}

function kensingtonBroaderOptions() {
  const relations = broaderDistrictsFromCommittedArtifacts()[KENSINGTON_KEY] || [];
  return {
    relations,
    slices: broaderSlicesFromActivity(relations),
  };
}

function kensingtonView(now, options = {}) {
  return withPinnedClock(now, () => {
    const view = buildNearYouViewModel(kensingtonScope(), activity, boundaries, {
      geographyState: kensingtonGeographyState(),
      broaderDistricts: options.broaderDistricts === undefined
        ? kensingtonBroaderOptions()
        : options.broaderDistricts,
    });
    const parts = renderNearYouDeferredParts(view);
    return { view, html: parts.resultsHtml };
  });
}

function septBroaderRecord(view) {
  for (const district of view.broader_districts?.districts || []) {
    const row = (district.records || []).find((entry) => entry.id === SEPT23_ID);
    if (row) return { district, record: row };
  }
  return null;
}

function kv(values) {
  return {
    async get(key) {
      return values.get(key) || null;
    },
  };
}

function storePublication(publication) {
  const values = new Map();
  for (const entry of publication.nearYou.entries) values.set(entry.key, entry.value);
  for (const entry of publication.meetings.entries) values.set(entry.key, entry.value);
  values.set(NEAR_YOU_MANIFEST_KEY, JSON.stringify(publication.nearYou.manifest));
  values.set(MEETING_MANIFEST_KEY, JSON.stringify(publication.meetings.manifest));
  return values;
}

function mountSeptBroaderCard(html, options = {}) {
  const wrapped = `<div data-near-you-root data-lens="meetings" data-geo="${KENSINGTON_GEO}">${html}</div>`;
  const { doc, container } = mountDocument(wrapped, { containerClass: "near-you-host" });
  const root = container.querySelector("[data-near-you-root]") || container;
  const binder = bindNearYouRecordInspection(root, options);
  const card = root.querySelector(`[data-record-id="${SEPT23_ID}"][data-broader-scope="broader"]`);
  assert.ok(card, "September 23 broader card must render");
  return { doc, root, card, dialog: doc.getElementById("near-you-record-inspection"), binder };
}

function publicationDeps(tag) {
  return {
    parcel_membership_generation: `parcel-${tag}`,
    parcel_coordinate_vintage: `pluto-${tag}`,
    assertion_generation: `assertion-${tag}`,
    source_generation: sharedMeetings.generated_at || "2026-09-23",
  };
}

test("helpers: broader relations keep K12/K14 and drop K07 touches", () => {
  const relations = broaderDistrictRelationsFromCrosswalkRows(
    crosswalkRows.filter((row) => row.from_key === KENSINGTON_KEY),
  );
  assert.deepEqual(relations.map((row) => row.id), ["K12", "K14"]);
  assert.equal(relations.some((row) => row.id === "K07"), false);
  const committed = broaderDistrictsFromCommittedArtifacts()[KENSINGTON_KEY] || [];
  assert.deepEqual(committed.map((row) => row.id), ["K12", "K14"]);
});

test("A1 [outcome] Kensington meetings show September 23 under wider-district activity with date, time, and venue", async () => {
  const morning = await kensingtonView("2026-09-23T14:00:00.000Z");
  assert.match(morning.html, new RegExp(BROADER_DISTRICTS_KICKER));
  assert.match(morning.html, /data-broader-district="K14"/);
  assert.doesNotMatch(morning.html, /data-broader-district="K07"/);
  const found = septBroaderRecord(morning.view);
  assert.ok(found, "September 23 record must appear under wider-district activity");
  assert.equal(found.district.id, "K14");
  assert.equal(found.record.title, "Housing and Land Use Committee Meeting");
  assert.equal(found.record.venue_address, "810 East 16th Street, Brooklyn, NY 11230");
  assert.match(morning.html, /810 East 16th Street/);
  assert.match(morning.html, /6:30 PM/);
  assert.match(morning.html, /Held in Midwood/);
  assert.match(morning.html, new RegExp(SEPT23_ID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(morning.html, new RegExp(DETAIL_ROUTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal((morning.view.results?.ids || []).includes(SEPT23_ID), false);

  const facts = nearYouRecordInspectionFacts(found.record, { now: "2026-09-23T14:00:00.000Z" });
  assert.equal(facts.basis, "Held in Midwood");
  assert.equal(facts.time_label, "6:30 PM");
  assert.equal(facts.venue_address, "810 East 16th Street, Brooklyn, NY 11230");
  assert.equal(
    parseNearYouRecordInspection(serializeNearYouRecordInspection(facts))?.venue_address,
    "810 East 16th Street, Brooklyn, NY 11230",
  );

  const { card, dialog } = mountSeptBroaderCard(morning.html);
  const titleLink = card.querySelector(".near-record-title-link");
  assert.ok(titleLink?.getAttribute("href")?.includes("housing-and-land-use-committee-meeting-september-2026"));
  click(card.querySelector(".near-record-inspect"));
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /810 East 16th Street/);
  assert.match(dialog.textContent, /6:30 PM/);
  const openLink = dialog.querySelector("[data-near-you-record-inspection-open]");
  assert.ok(openLink?.getAttribute("href")?.includes("housing-and-land-use-committee-meeting-september-2026"));
});

test("A2 [outcome] inspect, detail, and Back retain Kensington; exact and broader counts stay separate", async () => {
  const { view, html } = await kensingtonView("2026-09-23T14:00:00.000Z");
  const exactCount = view.results?.count;
  const broaderCount = (view.broader_districts?.districts || [])
    .reduce((sum, district) => sum + Number(district.count || 0), 0);
  assert.ok(broaderCount >= 1);
  // Exact membership for Kensington stays separate from broader preview counts.
  assert.equal((view.results?.ids || []).includes(SEPT23_ID), false);
  if (exactCount != null) {
    assert.notEqual(exactCount, broaderCount);
  } else {
    assert.match(html, /Matching meetings records|not available|0 meetings records/i);
  }
  assert.match(html, /data-results-count=|Matching meetings records|not available/i);
  assert.match(html, new RegExp(BROADER_DISTRICTS_KICKER));

  const { doc, root, card, dialog } = mountSeptBroaderCard(html);
  const inspect = card.querySelector(".near-record-inspect");
  click(inspect);
  assert.equal(dialog.open, true);
  assert.equal(root.getAttribute("data-geo"), KENSINGTON_GEO);
  assert.equal(root.getAttribute("data-lens"), "meetings");
  click(dialog.querySelector("[data-near-you-record-inspection-close]"));
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, inspect);
  assert.equal(root.getAttribute("data-geo"), KENSINGTON_GEO);

  dialog.showModal = undefined;
  click(inspect);
  keydown(dialog, "Escape");
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, inspect);
  assert.equal(root.getAttribute("data-geo"), KENSINGTON_GEO);

  // Place retention lives on the Near You root and share URL; deferred results
  // keep meeting destinations while the selected Kensington geo stays on the shell.
  assert.equal(root.getAttribute("data-geo"), KENSINGTON_GEO);
  assert.match(
    String(view.shareHref || view.href || ""),
    /geo=(?:nta2020%3ABK1203|geography%3Anta2020%3ABK1203)|nta2020:BK1203|geography:nta2020:BK1203/,
  );
  assert.match(html, /\/meetings\/meeting%3Acommunity_board/);
  assert.match(html, /data-broader-district="K14"/);
});

test("A3 [boundary] CB14 parcels stay out of exact BK1203; K07 does not preview; broader failure preserves exact", async () => {
  void parcelManifest;
  for (const bbl of CB14_PARCELS) {
    const shardPath = join(resolveGeographyDir(ROOT, "parcel-geography"), `${parcelShardKey(bbl)}.json`);
    assert.ok(existsSync(shardPath), `shard for ${bbl} must exist`);
    const shard = JSON.parse(readFileSync(shardPath, "utf8"));
    const membership = lookupParcelMemberships(shard, bbl);
    assert.ok(membership, `parcel ${bbl} must resolve`);
    const raw = shard.parcels?.[bbl]?.memberships?.nta2020;
    const normalized = normalizeParcelMembership("nta2020", raw);
    assert.ok(normalized, `${bbl} nta2020 must normalize`);
    assert.equal(normalized.ids.includes("BK1203"), false, `${bbl} must not be exact Kensington`);
  }

  const kenIds = activity.geography_items?.by_key?.[KENSINGTON_KEY]?.meetings || [];
  assert.equal(kenIds.includes(SEPT23_ID), false);

  // K07 touches only: forcing it into relations must still yield no preview when
  // the builder filters material_for_navigation, and a synthetic non-material
  // relation without records manufactures no group.
  const emptyK07 = buildNearYouBroaderDistrictSection({
    relations: [{ id: "K07", key: "geography:community_district:K07", pct_from: 0, records: [] }],
    exactIds: [],
  });
  assert.equal(emptyK07.districts.length, 0);

  const healthy = await kensingtonView("2026-09-23T14:00:00.000Z", { broaderDistricts: null });
  assert.equal((healthy.view.results?.ids || []).includes(SEPT23_ID), false);
  assert.equal(healthy.view.broader_districts?.districts?.length || 0, 0);
  // Exact panel still renders when broader enrichment is omitted.
  assert.match(healthy.html, /near-results-heading|Matching meetings records|data-results-count/);
  assert.doesNotMatch(healthy.html, new RegExp(BROADER_DISTRICTS_KICKER));

  let attempts = 0;
  const { html } = await kensingtonView("2026-09-23T14:00:00.000Z");
  const { card, dialog, root } = mountSeptBroaderCard(html, {
    loadDetail: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("detail unavailable");
      return "Committee materials are available on the full record.";
    },
  });
  click(card.querySelector(".near-record-inspect"));
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(dialog.textContent, /Further detail did not load/);
  assert.equal(root.getAttribute("data-geo"), KENSINGTON_GEO);
  assert.ok(dialog.querySelector("[data-near-you-record-inspection-retry]"));
  click(dialog.querySelector("[data-near-you-record-inspection-retry]"));
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 2);
  assert.match(dialog.textContent, /Committee materials are available/);
  assert.equal(root.getAttribute("data-geo"), KENSINGTON_GEO);
});

test("A4 lean Worker path: Kensington deferred broader preview stays on published slices", async () => {
  // Pin K12/K14 membership lists to the same main-vintage fixture A1/A2 use so
  // October densification cannot push Sept 23 out of the broader preview top-3.
  const pinnedActivity = structuredClone(activity);
  pinnedActivity.records = pinnedActivity.records || {};
  pinnedActivity.records.meetings = {
    ...(pinnedActivity.records.meetings || {}),
    ...(broaderCandidates.records || {}),
  };
  pinnedActivity.district_items = pinnedActivity.district_items || {};
  pinnedActivity.district_items.by_level = pinnedActivity.district_items.by_level || {};
  pinnedActivity.district_items.by_level.community_district = {
    ...(pinnedActivity.district_items.by_level.community_district || {}),
  };
  for (const [districtId, memberIds] of Object.entries(broaderCandidates.districts || {})) {
    const prior = pinnedActivity.district_items.by_level.community_district[districtId] || {};
    pinnedActivity.district_items.by_level.community_district[districtId] = {
      ...prior,
      meetings: memberIds,
    };
  }

  const publication = buildLocalGeographyPublication({
    activity: pinnedActivity,
    geography: {},
    meetings: sharedMeetings,
    version: "kensington-wider-lean",
    residentialPlaces,
    dependencies: publicationDeps("wider-lean"),
  });
  assert.equal(publication.activation.activate, true, publication.activation.reason);
  const broader = publication.nearYou.manifest.broader_districts?.[KENSINGTON_KEY] || [];
  assert.deepEqual(broader.map((row) => row.id), ["K12", "K14"]);

  const values = storePublication(publication);
  const deferred = await handleNearYou(new Request(
    `https://cityscroll.org/near-you/deferred.json?geo=${encodeURIComponent(KENSINGTON_GEO)}&lens=meetings&surface=map`,
  ), { ALERT_STATE: kv(values) });
  assert.equal(deferred.status, 200);
  const body = await deferred.json();
  assert.match(body.results_html, new RegExp(BROADER_DISTRICTS_KICKER));
  assert.match(body.results_html, /810 East 16th Street/);
  assert.match(body.results_html, /6:30 PM/);
  assert.match(body.results_html, /Held in Midwood/);
  assert.match(body.results_html, /data-broader-district="K14"/);
  assert.doesNotMatch(body.results_html, /data-broader-district="K07"/);

  const reads = [];
  const detail = await workerMeetingGet({
    ALERT_STATE: {
      get: async (key) => {
        reads.push(key);
        return values.get(key) || null;
      },
    },
  }).execute({ meetingId: SEPT23_ID });
  assert.equal(detail.availability, "available");
  assert.ok(reads.every((key) => key === MEETING_MANIFEST_KEY || key.startsWith("meetings:v1:")));
  assert.equal(reads.includes("hearings:location:v1"), false);
  const detailHtml = renderMeetingDocument(detail.meeting, {
    schema: sharedMeetings.schema,
    rows: [detail.meeting],
  });
  assert.match(detailHtml, /810 East 16th Street/);
  assert.match(detailHtml, /Housing and Land Use Committee Meeting/);
});

test("A4 capture tool refuses stale served builds and records ancestor guard", () => {
  const captureTool = readFileSync(
    join(ROOT, "tools/capture_kensington_wider_district_journey.py"),
    "utf8",
  );
  assert.match(captureTool, /def revision_contains_required_ancestor/);
  assert.match(captureTool, /require_served_page_revision_contains_delivery|does not contain required ancestor/);
  assert.match(captureTool, /REQUIRED_ANCESTOR/);
  assert.match(captureTool, /load_recorded_delivery|delivery\.json/);
  assert.match(captureTool, /near-you-kensington-wider-district/);
  assert.match(captureTool, /Wider district activity|data-broader-district/);
  assert.match(captureTool, /810 East 16th/);
  assert.match(captureTool, /capture_run_id/);
  assert.match(captureTool, /reused_from/);
  assert.match(captureTool, /capture_image_provenance|refuse_silent_image_reuse/);
  assert.match(captureTool, /refuse_reuse_claiming_interaction/);
  assert.match(captureTool, /click_named_row_into_detail|clicked-from-list/);
  assert.match(captureTool, /replacing prior packet|Fresh packet only/);
  // Per-run receipt: proof only this execution could have produced.
  assert.match(captureTool, /validate_run_receipt/);
  assert.match(captureTool, /demonstrate_host_dedup/);
  assert.match(captureTool, /page_load_receipt/);
  assert.match(captureTool, /cf-ray/i);
  const delivery = JSON.parse(readFileSync(DELIVERY_PATH, "utf8"));
  assert.equal(delivery.landed_commit, REQUIRED_SERVED_ANCESTOR);
  assert.equal(delivery.surface, "pages");
});

test("A4 [verification] production capture manifest records hosted desktop/mobile screenshots", (t) => {
  if (!existsSync(MANIFEST_PATH)) {
    t.skip("production capture pending after delivery deploys with wider-district previews");
    return;
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.equal(manifest.schema, "cityscroll.render_capture_manifest.v1");
  assert.equal(manifest.feature, "near-you-kensington-wider-district");
  assert.equal(manifest.public_alias, "ce70cec48d558");
  assert.equal(manifest.image_binaries_committed, false);
  assert.equal(manifest.capture_mode, "headless-playwright-production-served-site");
  assert.equal(manifest.revision_format, "served artifact-manifest source_commit_sha");
  assert.match(manifest.revision || "", /^[0-9a-f]{40}$/);
  assert.equal(manifest.required_ancestor_contained, true);
  assert.match(String(manifest.capture_run_id || ""), /\S/);
  assert.ok(Array.isArray(manifest.captures));
  assert.ok(manifest.captures.length >= 4, "desktop/mobile for list and detail");

  const byName = Object.fromEntries(manifest.captures.map((row) => [row.name, row]));
  const digests = new Set();
  for (const name of [
    "kensington-meetings-desktop",
    "kensington-meetings-mobile",
    "kensington-detail-desktop",
    "kensington-detail-mobile",
  ]) {
    const row = byName[name];
    assert.ok(row, `missing capture ${name}`);
    assert.equal(typeof row.route, "string");
    assert.ok(row.viewport?.width >= 320);
    assert.ok(row.viewport?.height >= 480);
    assert.match(row.revision || "", /^[0-9a-f]{40}$/);
    assert.ok(row.data_vintage);
    assert.ok(row.assertion);
    assert.match(row.sha256 || "", /^[0-9a-f]{64}$/);
    assert.match(row.screenshot_url || "", /^https:\/\//);
    assert.equal(row.file, null);
    assert.equal(row.capture_run_id, manifest.capture_run_id);
    assert.equal(digests.has(row.sha256), false, `${name} must be unique within this packet`);
    digests.add(row.sha256);
    assert.ok(row.served_values?.named_row_present || row.served_values?.detail_title_present);
  }

  assert.equal(byName["kensington-meetings-desktop"].viewport.width, 1440);
  assert.equal(byName["kensington-meetings-mobile"].viewport.width, 390);
  assert.match(byName["kensington-meetings-desktop"].route, /geo=nta2020%3ABK1203/);
  assert.match(byName["kensington-detail-desktop"].route, /housing-and-land-use-committee-meeting-september-2026/);

  for (const name of ["kensington-meetings-desktop", "kensington-meetings-mobile"]) {
    const values = byName[name].served_values;
    assert.equal(byName[name].reused_from, undefined, `${name} list capture is local to this packet`);
    assert.equal(values.named_row_present, true, `${name} named row`);
    assert.equal(values.wider_district_present, true, `${name} wider-district label`);
    assert.equal(values.venue_address_present, true, `${name} venue address`);
    assert.equal(values.broader_district_k14_present, true, `${name} K14 broader group`);
    assert.equal(values.broader_district_k07_present, false, `${name} K07 absent`);
  }
  for (const name of ["kensington-detail-desktop", "kensington-detail-mobile"]) {
    const row = byName[name];
    const values = row.served_values;
    // The card requires a genuinely CLICKED detail at both widths. Each detail
    // row is fresh to this run and asserts the click that reached it - never
    // reuse metadata. The deployed meeting-detail page is deterministic, so the
    // re-captured bytes match a sibling packet; that coincidence is disclosed in
    // a coincident_hash field, not laundered as reuse.
    assert.equal(row.reused_from, undefined, `${name} clicked detail must be fresh, not reused`);
    assert.equal(row.navigation, "clicked-from-list", `${name} reached by clicking the broader row`);
    assert.equal(values.opened_from_list_click, true, `${name} records the observed click`);
    assert.equal(values.detail_title_present, true, `${name} detail title`);
    assert.equal(values.venue_address_present, true, `${name} venue address`);
    const coincident = row.coincident_hash;
    assert.equal(typeof coincident, "object", `${name} discloses its deterministic byte-coincidence`);
    assert.equal(coincident.feature, "segmented-meeting-detail", `${name} names the sibling packet`);
    assert.match(String(coincident.revision || ""), /^[0-9a-f]{40}$/, `${name} names the sibling revision`);
    assert.equal(coincident.independently_recaptured, true, `${name} affirms an in-run re-capture`);
  }

  // A deterministic page keeps the same hosted address across runs, so the run
  // receipt is what proves this execution: a live upload exchange and the
  // per-request served headers, all inside one run window.
  const receipt = manifest.run_receipt;
  assert.equal(typeof receipt, "object", "manifest carries a run_receipt");
  assert.equal(receipt.capture_run_id, manifest.capture_run_id, "run receipt shares the manifest run id");
  const runStart = Date.parse(receipt.run_started_at);
  const runEnd = Date.parse(receipt.run_finished_at);
  assert.ok(Number.isFinite(runStart) && Number.isFinite(runEnd) && runEnd >= runStart, "run window is coherent");

  const demo = receipt.host_dedup_demonstration;
  assert.equal(typeof demo, "object", "run receipt demonstrates host content-addressing in-run");
  assert.equal(demo.first_upload.returned_url, demo.repeat_same_bytes.returned_url, "identical bytes returned the same URL");
  assert.notEqual(demo.altered_one_byte.returned_url, demo.first_upload.returned_url, "a one-byte change returned a different URL");
  assert.equal(demo.same_bytes_returned_same_url, true);
  assert.equal(demo.altered_bytes_returned_different_url, true);

  for (const name of [
    "kensington-meetings-desktop",
    "kensington-meetings-mobile",
    "kensington-detail-desktop",
    "kensington-detail-mobile",
  ]) {
    const rowReceipt = byName[name].run_receipt;
    assert.equal(typeof rowReceipt, "object", `${name} carries a per-row run receipt`);
    assert.equal(rowReceipt.capture_run_id, manifest.capture_run_id, `${name} receipt shares the run id`);
    const capturedAt = Date.parse(rowReceipt.captured_at);
    assert.ok(capturedAt >= runStart && capturedAt <= runEnd, `${name} captured inside the run window`);
    assert.equal(rowReceipt.page_load.http_status, 200, `${name} page loaded with a 200`);
    assert.match(String(rowReceipt.page_load.headers["cf-ray"] || ""), /^[0-9a-f]{16}-[A-Z0-9]{2,4}$/, `${name} records a per-request CF-Ray`);
    assert.ok(rowReceipt.page_load.headers.date, `${name} records the served Date`);
    assert.match(String(rowReceipt.page_load.served_revision || ""), /^[0-9a-f]{40}$/, `${name} records the served revision`);
    assert.match(String(rowReceipt.upload.returned_url || ""), /^https:\/\//, `${name} records the upload URL`);
    assert.equal(rowReceipt.upload.returned_url, byName[name].screenshot_url, `${name} upload URL matches the row`);
    assert.ok(typeof rowReceipt.upload.http_status === "number", `${name} records the upload status`);
    assert.equal(rowReceipt.click_observation.navigation, byName[name].navigation, `${name} records the observed navigation`);
  }
});

test("A4 capture provenance: fresh rows, no reuse, list unique, detail collisions disclosed", (t) => {
  if (!existsSync(MANIFEST_PATH)) {
    t.skip("production capture pending after delivery deploys with wider-district previews");
    return;
  }
  const result = spawnSync(
    "python3",
    [
      "-c",
      `import json, sys
from pathlib import Path
sys.path.insert(0, "tools")
from capture_image_provenance import (
    assert_digests_absent_elsewhere,
    refuse_reuse_claiming_interaction,
    refuse_silent_image_reuse,
)
root = Path(${JSON.stringify(ROOT)})
path = root / "docs/evidence/near-you-kensington-wider-district/capture-manifest.json"
manifest = json.loads(path.read_text())
# The guard accepts this packet: no silent reuse, no reused-row interaction claim.
refuse_silent_image_reuse(
    manifest,
    evidence_root=root / "docs/evidence",
    manifest_path=path,
    cwd=root,
)
refuse_reuse_claiming_interaction(manifest)
# No row carries reuse metadata; every digest is unique within the packet.
digests = [row["sha256"] for row in manifest["captures"]]
assert all(row.get("reused_from") in (None, {}) for row in manifest["captures"]), "no reused_from"
assert len(digests) == len(set(digests)), "packet digests must be unique"
# List rows are direct captures whose bytes appear nowhere else in the tree.
list_digests = [r["sha256"] for r in manifest["captures"] if r["name"].startswith("kensington-meetings-")]
assert_digests_absent_elsewhere(
    list_digests,
    evidence_root=root / "docs/evidence",
    exclude_manifest=path,
)
# Detail rows are clicked and fresh, but the deterministic meeting-detail page
# renders byte-identically to the segmented-meeting-detail packet; each such row
# discloses the coincidence explicitly instead of copying the image silently.
for row in manifest["captures"]:
    if not row["name"].startswith("kensington-detail-"):
        continue
    assert row.get("reused_from") in (None, {}), row["name"]
    assert row.get("navigation") == "clicked-from-list", row["name"]
    assert row["served_values"].get("opened_from_list_click") is True, row["name"]
    coincident = row.get("coincident_hash")
    assert isinstance(coincident, dict), row["name"]
    assert coincident.get("feature") == "segmented-meeting-detail", row["name"]
    assert coincident.get("independently_recaptured") is True, row["name"]
print("ok")
`,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "ok");
});

test("A4 capture guard refuses a reused row that also claims a click", () => {
  // Positive control: disclosure can never satisfy a clicked-detail clause, so
  // a row carrying reused_from must be refused the moment it claims an
  // interaction (navigation or an opened_from_list_click served value).
  const result = spawnSync(
    "python3",
    [
      "-c",
      `import sys
from pathlib import Path
sys.path.insert(0, "tools")
from capture_image_provenance import refuse_reuse_claiming_interaction

def refused(manifest):
    try:
        refuse_reuse_claiming_interaction(manifest)
        return False
    except SystemExit:
        return True

reused_from = {"feature": "segmented-meeting-detail", "revision": "a" * 40, "captured_at": "2026-09-25T20:07:57Z"}
# A reused row claiming a click via navigation is refused.
assert refused({"captures": [{"name": "d1", "reused_from": reused_from, "navigation": "clicked-from-list"}]})
# A reused row claiming a click via a served value is refused.
assert refused({"captures": [{"name": "d2", "reused_from": reused_from, "navigation": "direct", "served_values": {"opened_from_list_click": True}}]})
# A reused row that claims no interaction is permitted by this guard.
assert not refused({"captures": [{"name": "d3", "reused_from": reused_from, "navigation": "direct", "served_values": {"opened_from_list_click": False}}]})
# A fresh row (no reuse) that claims a click is permitted; the click stands.
assert not refused({"captures": [{"name": "d4", "navigation": "clicked-from-list", "served_values": {"opened_from_list_click": True}}]})
print("ok")
`,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "ok");
});

test("A4 capture run receipt: every row is backed by this run's receipt", (t) => {
  if (!existsSync(MANIFEST_PATH)) {
    t.skip("production capture pending after delivery deploys with wider-district previews");
    return;
  }
  const result = spawnSync(
    "python3",
    [
      "-c",
      `import json, sys
from pathlib import Path
sys.path.insert(0, "tools")
from capture_run_receipt import validate_run_receipt
root = Path(${JSON.stringify(ROOT)})
path = root / "docs/evidence/near-you-kensington-wider-district/capture-manifest.json"
manifest = json.loads(path.read_text())
# Accepts the committed packet: every row carries a receipt from this run.
validate_run_receipt(manifest)
print("ok")
`,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "ok");
});

test("A4 capture run receipt guard: refuses a missing or wrong-run receipt", () => {
  // Positive controls: a deterministic digest and hosted address cannot stand
  // in for proof of execution, so a row with no receipt from this run - or a
  // receipt stamped with a different run id, or outside the run window - is
  // refused.
  const result = spawnSync(
    "python3",
    [
      "-c",
      `import sys
sys.path.insert(0, "tools")
from capture_run_receipt import validate_run_receipt

def refused(manifest):
    try:
        validate_run_receipt(manifest)
        return False
    except SystemExit:
        return True

RID = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"

def receipt(nav, url, clicked):
    return {
        "capture_run_id": RID,
        "captured_at": "2026-09-26T11:07:43Z",
        "page_load": {
            "url": "https://cityscroll.org/near-you/",
            "http_status": 200,
            "served_revision": "c" * 40,
            "headers": {"date": "Sat, 26 Sep 2026 11:07:38 GMT", "cf-ray": "a411ce559aa04391-EWR"},
        },
        "upload": {
            "returned_url": url,
            "http_status": 200,
            "requested_at": "2026-09-26T11:07:51Z",
            "responded_at": "2026-09-26T11:07:52Z",
            "elapsed_seconds": 0.6,
        },
        "click_observation": {"navigation": nav, "opened_from_list_click": clicked},
    }

def row(name, nav, url, clicked):
    return {
        "name": name,
        "navigation": nav,
        "screenshot_url": url,
        "served_values": {"opened_from_list_click": clicked},
        "run_receipt": receipt(nav, url, clicked),
    }

def manifest():
    return {
        "capture_run_id": RID,
        "revision": "c" * 40,
        "run_receipt": {
            "capture_run_id": RID,
            "run_started_at": "2026-09-26T11:07:35Z",
            "run_finished_at": "2026-09-26T11:07:54Z",
            "host_dedup_demonstration": {
                "first_upload": {"sha256": "a" * 64, "http_status": 200, "returned_url": "https://files.catbox.moe/aaa.bin", "requested_at": "2026-09-26T11:07:36Z", "responded_at": "2026-09-26T11:07:37Z"},
                "repeat_same_bytes": {"sha256": "a" * 64, "http_status": 200, "returned_url": "https://files.catbox.moe/aaa.bin", "requested_at": "2026-09-26T11:07:37Z", "responded_at": "2026-09-26T11:07:38Z"},
                "altered_one_byte": {"sha256": "b" * 64, "http_status": 200, "returned_url": "https://files.catbox.moe/bbb.bin", "requested_at": "2026-09-26T11:07:38Z", "responded_at": "2026-09-26T11:07:39Z"},
                "same_bytes_returned_same_url": True,
                "altered_bytes_returned_different_url": True,
            },
        },
        "captures": [
            row("kensington-meetings-desktop", "direct", "https://files.catbox.moe/odna8r.png", False),
            row("kensington-detail-desktop", "clicked-from-list", "https://files.catbox.moe/snzlc1.png", True),
        ],
    }

# A coherent single-run manifest is accepted.
assert not refused(manifest()), "healthy manifest must pass"
# A row missing its receipt is refused.
m = manifest(); del m["captures"][1]["run_receipt"]; assert refused(m), "missing receipt must be refused"
# A receipt from a different run id is refused.
m = manifest(); m["captures"][1]["run_receipt"]["capture_run_id"] = OTHER; assert refused(m), "wrong run id must be refused"
# A captured_at outside the run window is refused.
m = manifest(); m["captures"][1]["run_receipt"]["captured_at"] = "2026-09-26T12:30:00Z"; assert refused(m), "out-of-window capture must be refused"
# A demonstration that shows no host dedup is refused.
m = manifest(); m["run_receipt"]["host_dedup_demonstration"]["same_bytes_returned_same_url"] = False; assert refused(m), "broken dedup demo must be refused"
print("ok")
`,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "ok");
});

test("grounded revision marker remains recorded for this branch", () => {
  assert.match(GROUNDED_AT, /^[0-9a-f]{40}$/);
  const broaderSource = readFileSync(join(ROOT, "site/near_you_broader_districts.mjs"), "utf8");
  assert.match(broaderSource, /Wider district activity/);
  const digest = createHash("sha256").update(broaderSource).digest("hex");
  assert.equal(digest.length, 64);
  // Keep the pending ancestor token visible until the delivery commit lands.
  assert.equal(typeof REQUIRED_SERVED_ANCESTOR, "string");
  void renderNearYouRecordInspectionBody;
});
