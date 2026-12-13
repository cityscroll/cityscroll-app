// The scheduled sampler was waiting for legacy shell hooks that the current
// public documents do not render. These checks build those documents with the
// production renderers and measure the same pages twice: once with the hooks
// the failing runs requested, and once with the canonical contract.
//
//   node --test test/surface_load_canonical_readiness.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { meetingsBrowseFromModel } from "../capabilities/meetings.mjs";
import {
  buildOpenContractsResult,
  parseContractsQuery,
  renderContractsCapabilityPage,
} from "../site/contracts_capability_page.mjs";
import { entityHref, entityRouteRef } from "../site/entity_pivot.mjs";
import {
  buildMeetingsResult,
  parseMeetingsQuery,
  renderMeetingsCapabilityPage,
} from "../site/meetings_capability_page.mjs";
import { noticeDocumentPath } from "../site/notice_permalink.mjs";
import { renderEdgeNotice, renderNoticeDocument } from "../site/pages_edge.mjs";
import { LEGACY_LENS_ROUTES } from "../site/route_migration.mjs";
import { parseRulesQuery, renderRulesCapabilityPage } from "../site/rules_capability_page.mjs";
import { buildVendorDocumentView } from "../site/vendor_document.mjs";
import { renderVendorCapabilityPage } from "../site/vendor_capability_page.mjs";
import {
  READY_TIMEOUT_MS,
  assessMarkup,
  measureSet,
  routeLocationReady,
} from "../tools/surface_load_readiness.mjs";

const FIXTURE = JSON.parse(readFileSync(new URL("../ontology/fixtures/dimensions/surface_load.json", import.meta.url), "utf8"));
const ORIGIN = "https://cityscroll.org";
const NOTICE_IDS = ["20260724018", "20260714029", "20260706036", "20241112003"];
const NOTICE_TITLES = {
  "20260724018": "Integrated Commercial Hotels Program",
  "20260714029": "Notice of Public Hearing and Opportunity to Comment on FHV and Taxi Parking",
  "20260706036": "Correction: Subcommittee on Landmarks, Public Sitings, Resiliency, and Dispositions",
  "20241112003": "Notice of voluntary public hearing for the listed property disposition",
};
const FAMILY_READY_MS = 3900;
const SETTLE_MS = 1800;

const LEGACY = [
  { id: "money-list", route: "#money", root_selector: "#tab-money", ready_selector: "#list .row", action_selector: "#tab-money .watchbtn" },
  { id: "notice-award", route: "#notice/20260724018", root_selector: "#noticeview", ready_selector: "#noticeview .next-action-rail", action_selector: "#noticeview .next-action-rail" },
  { id: "notice-rules", route: "#notice/20260714029", root_selector: "#noticeview", ready_selector: "#noticeview .next-action-rail", action_selector: "#noticeview .next-action-rail" },
  { id: "notice-meeting", route: "#notice/20260706036", root_selector: "#noticeview", ready_selector: "#noticeview .next-action-rail", action_selector: "#noticeview .next-action-rail" },
  { id: "notice-property", route: "#notice/20241112003", root_selector: "#noticeview", ready_selector: "#noticeview .next-action-rail", action_selector: "#noticeview .next-action-rail" },
  { id: "rules-list", route: "#rules", root_selector: "#tab-rules", ready_selector: "#rulesfeed > :not(.empty)", action_selector: "#tab-rules .watchbtn" },
  { id: "meetings-list", route: "#meetings", root_selector: "#tab-meetings", ready_selector: "#meetingsfeed > :not(.empty)", action_selector: "#tab-meetings .watchbtn" },
  { id: "vendor-profile", route: "#vendor/Camba%20Inc.", root_selector: "#entityview", ready_selector: "#entityview .vendor-variant-item", action_selector: "#entityview .next-action-rail" },
];

function definition(id) {
  return FIXTURE.definitions.find((item) => item.id === id);
}

function noticePage(id) {
  const row = {
    request_id: id,
    short_title: NOTICE_TITLES[id],
    section_name: id === "20260724018" ? "Procurement" : "Public Hearings and Meetings",
    type_of_notice_description: id === "20260724018" ? "Award" : "Public Hearing",
    agency_name: "Department of Citywide Administrative Services",
    start_date: "2026-07-24",
    additional_description_1: `${NOTICE_TITLES[id]}. The published notice ${id} states the agency action in the City Record.`,
  };
  const bodyHtml = renderEdgeNotice(row, id, null, null, { titleElement: "h1" });
  return renderNoticeDocument({
    title: NOTICE_TITLES[id],
    canonical: `${ORIGIN}${noticeDocumentPath(id)}`,
    id,
    bodyHtml,
  });
}

function contractsPage() {
  const snapshot = JSON.parse(readFileSync(new URL("../site/data/money_default_open.json", import.meta.url), "utf8"));
  const agencies = JSON.parse(readFileSync(new URL("../site/data/money_procurement_agencies.json", import.meta.url), "utf8")).agencies;
  const state = parseContractsQuery("");
  const data = buildOpenContractsResult(snapshot, state, { clock: new Date(snapshot.generated_at), agencies });
  assert.ok(data.result.results.length > 0, "open contracts snapshot rendered no rows");
  return renderContractsCapabilityPage(data.result, { state, options: data.options });
}

function rulesPage() {
  return renderRulesCapabilityPage({
    availability: "available",
    total_matches: 1,
    results: [{
      id: "20260714029",
      stage: "public_process",
      stage_label: "Public hearing",
      agency: "Taxi and Limousine Commission",
      published_on: "2026-07-14",
      notice_href: noticeDocumentPath("20260714029"),
      display_title: NOTICE_TITLES["20260714029"],
      places: ["Citywide"],
    }],
    pagination: { limit: 25, returned: 1, offset: 0, next_cursor: null, previous_cursor: null },
    freshness: { as_of: "2026-12-12" },
    stage_counts: { all: 1, public_process: 1 },
    agencies: [{ name: "Taxi and Limousine Commission" }],
    coverage: { row_count: 1 },
  }, { state: parseRulesQuery("") });
}

function meetingsPage() {
  const model = {
    schema: "cityscroll.shared_meeting_read_model.v1",
    version: 1,
    generated_at: "2026-12-12T12:00:00.000Z",
    freshness: { generated_at: "2026-12-12T12:00:00.000Z", checked_at: "2026-12-12T11:00:00.000Z" },
    sources: { city_record: { status: "available" } },
    rows: [{
      object_type: "meeting",
      meeting_id: "meeting:city_record:20260706036",
      title: NOTICE_TITLES["20260706036"],
      event_date: "2026-12-14T10:00:00",
      schedule: null,
      source_system: "city_record",
      board_name: null,
      agency: "Landmarks Subcommittee",
      venue: "City Hall",
    }],
  };
  const state = parseMeetingsQuery("");
  const { result } = buildMeetingsResult(model, state);
  assert.equal(meetingsBrowseFromModel(model, {}).total_matches, 1);
  return renderMeetingsCapabilityPage(result, { state });
}

function vendorPage() {
  const browse = JSON.parse(readFileSync(new URL("./fixtures/vendor_document/abm_contracts_browse.json", import.meta.url), "utf8"));
  for (const row of browse.results) row.fields.vendor_name = "Camba Inc.";
  const view = buildVendorDocumentView("Camba Inc.", browse);
  assert.equal(view.stem, "CAMBA");
  assert.equal(view.state, "available");
  return renderVendorCapabilityPage(view, { currentHref: `${ORIGIN}${view.canonical_href}` });
}

function pageAt(html, route) {
  return {
    location: `${ORIGIN}${route}`,
    phases: [
      { atMs: 0, html: `<title>CityScroll</title>`, location: `${ORIGIN}${route}` },
      { atMs: SETTLE_MS, html: `<main id="main"><h1>Contracts</h1><div class="empty skel"><span class="loading"></span> loading notice…</div></main>`, location: `${ORIGIN}${route}` },
      { atMs: FAMILY_READY_MS, html, location: `${ORIGIN}${route}` },
    ],
  };
}

const PAGES = {
  "money-list": pageAt(contractsPage(), LEGACY_LENS_ROUTES.money),
  "rules-list": pageAt(rulesPage(), LEGACY_LENS_ROUTES.rules),
  "meetings-list": pageAt(meetingsPage(), LEGACY_LENS_ROUTES.meetings),
  "vendor-profile": pageAt(vendorPage(), entityHref({ ref: entityRouteRef("vendor", "Camba Inc."), label: "Camba Inc." })),
};
for (const id of NOTICE_IDS) {
  const key = {
    "20260724018": "notice-award",
    "20260714029": "notice-rules",
    "20260706036": "notice-meeting",
    "20241112003": "notice-property",
  }[id];
  PAGES[key] = pageAt(noticePage(id), noticeDocumentPath(id));
}

test("legacy hooks never become ready on the canonical documents", () => {
  const before = measureSet(LEGACY, PAGES);
  assert.equal(before.incomplete, LEGACY.length);
  assert.equal(before.elapsedMs, LEGACY.length * READY_TIMEOUT_MS);
  assert.ok(before.results.every((result) => result.status === "incomplete"));
});

test("fixture definitions measure those same documents inside the observed window", () => {
  const definitions = LEGACY.map((legacy) => definition(legacy.id));
  const after = measureSet(definitions, PAGES);
  assert.equal(after.incomplete, 0);
  assert.equal(after.elapsedMs, LEGACY.length * FAMILY_READY_MS);
  assert.ok(after.elapsedMs < LEGACY.length * READY_TIMEOUT_MS);
  for (const result of after.results) assert.equal(result.reason, "ready", result.id);
});

test("canonical routes are the stable document paths, with legacy journeys kept separate", () => {
  assert.equal(definition("money-list").route, LEGACY_LENS_ROUTES.money);
  assert.equal(definition("rules-list").route, LEGACY_LENS_ROUTES.rules);
  assert.equal(definition("meetings-list").route, LEGACY_LENS_ROUTES.meetings);
  assert.equal(
    definition("vendor-profile").route,
    entityHref({ ref: entityRouteRef("vendor", "Camba Inc."), label: "Camba Inc." }),
  );
  const noticeIds = {
    "notice-award": "20260724018",
    "notice-rules": "20260714029",
    "notice-meeting": "20260706036",
    "notice-property": "20241112003",
  };
  for (const [id, noticeId] of Object.entries(noticeIds)) {
    assert.equal(definition(id).route, noticeDocumentPath(noticeId));
    assert.equal(definition(id).identity.value, noticeId);
  }
  for (const id of ["land-list", "land-detail", "property-list"]) {
    assert.equal(definition(id).route.startsWith("#"), true, `${id} remains a supported hash journey`);
    assert.equal(definition(id).content_contract, undefined);
  }
  for (const legacy of LEGACY) assert.equal(definition(legacy.id).content_contract, true);
});

test("title, shell, generic heading, wrong id, unresolved navigation, and placeholder are not ready", () => {
  const money = definition("money-list");
  const notice = definition("notice-award");
  const location = `${ORIGIN}${money.route}`;
  assert.equal(assessMarkup({
    html: "<title>Contracts · CityScroll</title>",
    location,
    definition: money,
  }).reason, "title");
  assert.equal(assessMarkup({
    html: "<main id=\"main\"><p>CityScroll</p></main>",
    location,
    definition: money,
  }).reason, "shell");
  assert.equal(assessMarkup({
    html: "<main id=\"main\"><h1>Contracts</h1><div data-contracts-region data-browse-facet=\"contracts\"></div></main>",
    location,
    definition: money,
  }).reason, "generic_heading");
  assert.equal(assessMarkup({
    html: PAGES["notice-award"].phases.at(-1).html.replaceAll("20260724018", "20260724019"),
    location: `${ORIGIN}${noticeDocumentPath("20260724018")}`,
    definition: notice,
  }).reason, "wrong_id");
  assert.equal(assessMarkup({
    html: PAGES["notice-award"].phases.at(-1).html,
    location: `${ORIGIN}/#notice/20260724018`,
    definition: notice,
  }).reason, "unresolved_navigation");
  assert.equal(assessMarkup({
    html: "<main id=\"main\"><div id=\"noticeview\"><div class=\"empty skel\"><span class=\"loading\"></span> loading notice…</div></div></main>",
    location: `${ORIGIN}${notice.route}`,
    definition: notice,
  }).reason, "placeholder");
  assert.equal(routeLocationReady(`${ORIGIN}/#money`, money.route), false);
  assert.equal(routeLocationReady(`${ORIGIN}/browse/zoning/`, "#land"), true);
});

test("a supported legacy hash journey still counts when its own hooks have content", () => {
  const land = definition("land-list");
  const html = `<section id="tab-land"><div id="llist"><article class="row">Zoning application 2022M0258 in Brooklyn has a scheduled hearing.</article></div><button class="watchbtn">Watch this project</button></section>`;
  const result = assessMarkup({
    html,
    location: `${ORIGIN}/#land`,
    definition: land,
  });
  assert.equal(result.ready, true, result.reason);
  const delayed = measureSet([land], {
    "land-list": {
      location: `${ORIGIN}/#land`,
      phases: [
        { atMs: 0, html: `<section id="tab-land"><div id="llist"><p class="empty">Loading land…</p></div></section>`, location: `${ORIGIN}/#land` },
        { atMs: 2200, html, location: `${ORIGIN}/browse/zoning/` },
      ],
    },
  });
  assert.equal(delayed.incomplete, 0);
  assert.equal(delayed.elapsedMs, 2200);
});

test("delayed canonical content is not accepted during the settling window", () => {
  const money = definition("money-list");
  const early = assessMarkup({
    html: PAGES["money-list"].phases[1].html,
    location: PAGES["money-list"].location,
    definition: money,
  });
  assert.equal(early.ready, false);
  const settled = assessMarkup({
    html: PAGES["money-list"].phases.at(-1).html,
    location: PAGES["money-list"].location,
    definition: money,
  });
  assert.equal(settled.ready, true, settled.reason);
});
