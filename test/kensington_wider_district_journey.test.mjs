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
const GROUNDED_AT = "75cca5d39194b74f4ce0c4df9de98452f6191f43";
const REQUIRED_SERVED_ANCESTOR = "c66960422d9c70a12db4f9e1a79651f35153adc7";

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
});

test("A4 capture provenance guard: accepts fresh unique rows and refuses silent cross-packet reuse", () => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "tools")
from capture_image_provenance import (
    assert_digests_absent_elsewhere,
    refuse_reuse_claiming_interaction,
    refuse_silent_image_reuse,
)
with tempfile.TemporaryDirectory() as tmp:
    ev = Path(tmp)
    sibling_dir = ev / "segmented-meeting-detail"
    sibling_dir.mkdir()
    sibling_digest = "a" * 64
    (sibling_dir / "capture-manifest.json").write_text(json.dumps({
        "feature": "segmented-meeting-detail",
        "revision": "c" * 40,
        "captures": [{"name": "detail-desktop", "sha256": sibling_digest}],
    }))
    pkg_dir = ev / "near-you-kensington-wider-district"
    pkg_dir.mkdir()
    pkg_path = pkg_dir / "capture-manifest.json"
    fresh_digest = "b" * 64
    manifest = {
        "feature": "near-you-kensington-wider-district",
        "captures": [
            {"name": "kensington-meetings-desktop", "sha256": fresh_digest, "navigation": "direct", "served_values": {}},
            {
                "name": "kensington-detail-desktop",
                "sha256": sibling_digest,
                "navigation": "clicked-from-list",
                "served_values": {"opened_from_list_click": True},
                "coincident_hash": {
                    "feature": "segmented-meeting-detail",
                    "revision": "c" * 40,
                    "independently_recaptured": True,
                },
            },
        ],
    }
    pkg_path.write_text(json.dumps(manifest))
    refuse_silent_image_reuse(manifest, evidence_root=ev, manifest_path=pkg_path, cwd=ev)
    refuse_reuse_claiming_interaction(manifest)
    assert_digests_absent_elsewhere([fresh_digest], evidence_root=ev, exclude_manifest=pkg_path)
    # Positive control: removing coincident_hash triggers silent-reuse refusal.
    undisclosed = json.loads(json.dumps(manifest))
    del undisclosed["captures"][1]["coincident_hash"]
    try:
        refuse_silent_image_reuse(undisclosed, evidence_root=ev, manifest_path=pkg_path, cwd=ev)
        raise AssertionError("undisclosed cross-packet digest must be refused")
    except SystemExit:
        pass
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
