import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import {
  NOW_SURFACE_SCHEMA_VERSION,
  buildNowSurface,
  countNowSurfaceItems,
} from "../site/now_surface.mjs";
import { NOW_SOURCE_TIMEOUT_MS, nowDateLabel, renderNowSurface, safeJson } from "../site/now_view.mjs";
import { propertyProjectionScope, projectPropertyRecord } from "../site/property_action_projection.mjs";
import { primaryDocumentOutputs } from "../tools/build_primary_documents.mjs";

const require = createRequire(import.meta.url);
const CrolActions = require("../site/action_registry.js");

const TODAY = "2026-08-03";

test("build-rendered Now includes an eligible Council event from the shared meeting feed", () => {
  const nowOutput = primaryDocumentOutputs().find(([path]) => path.endsWith("/now/index.html"));
  assert.ok(nowOutput, "expected the primary document builder to emit Now");
  const html = nowOutput[1];
  // Population property: at least one live Legistar Council calendar meeting
  // appears on Now. Do not pin a named EventId — the publisher window rolls.
  assert.match(html, /href="\/meetings\/meeting%3Anyc_legistar_events%3A\d+"/);
  assert.match(html, /NYC Council calendar/);
  assert.match(html, /Committee on |City Council/);
});

function fixtureSources() {
  return {
    money: {
      status: "available",
      generated_at: "2026-08-03T08:00:00Z",
      notices: [
        {
          request_id: "bid-open",
          short_title: "Bridge inspection services",
          agency_name: "Transportation",
          type_of_notice_description: "Solicitation",
          due_date: "2026-08-04T14:00:00",
          selection_method_description: "Competitive Sealed Bids",
        },
        {
          request_id: "bid-closed",
          short_title: "Expired bid",
          agency_name: "Transportation",
          type_of_notice_description: "Solicitation",
          due_date: "2026-08-02T14:00:00",
        },
        {
          request_id: "bid-rolling",
          short_title: "Rolling vendor list",
          agency_name: "Citywide Administrative Services",
          type_of_notice_description: "Solicitation",
          rolling_deadline: true,
          due_date: null,
        },
      ],
    },
    staffing: {
      status: "available",
      generated_at: "2026-08-03T08:00:00Z",
      exams: [
        {
          exam_number: "7001",
          title: "Housing Inspector",
          eligibility: "open_competitive",
          schedule_status: "scheduled",
          application_start: "2026-08-01",
          application_end: "2026-08-14",
          official_application_url: "https://www.nyc.gov/examsforjobs",
        },
        {
          exam_number: "7000",
          title: "Closed exam",
          application_start: "2026-07-01",
          application_end: "2026-08-01",
        },
      ],
    },
    rules: {
      status: "available",
      generated_at: "2026-08-03T08:00:00Z",
      rules: [
        {
          request_id: "rule-comment",
          agency: "Buildings",
          title: "Energy code amendments",
          stage: "comment-open",
          city_record: { request_id: "rule-comment", event_date: "2026-08-07" },
          nyc_rules: {
            url: "https://rules.cityofnewyork.us/rule/energy-code/",
            comment_url: "https://rules.cityofnewyork.us/rule/energy-code/",
            comment_by_date: "2026-08-07",
            hearing_date: "2026-08-07",
          },
          events: [
            { event_type: "comment_close", valid_at: "2026-08-07", source_field: "comment_by_date", status: "scheduled" },
            { event_type: "public_hearing", valid_at: "2026-08-07", source_field: "hearing_date_1", status: "scheduled" },
          ],
        },
        {
          request_id: "rule-effective",
          agency: "Sanitation",
          title: "Containerization requirements",
          stage: "adopted",
          nyc_rules: { url: "https://rules.cityofnewyork.us/rule/containerization/" },
          events: [
            { event_type: "effective", valid_at: "2026-08-12", source_field: "rule_adoption_date", status: "scheduled" },
          ],
        },
      ],
    },
    property: {
      status: "available",
      generated_at: "2026-08-03T08:00:00Z",
      properties: [
        {
          request_id: "property-actions",
          short_title: "City-owned parcel disposition",
          agency_name: "Housing Preservation and Development",
          section_name: "Property Disposition",
          disposition_stage: "auction_or_rfp",
          commercial: {
            timed_events: [
              {
                kind: "objection_deadline",
                deadline: "2026-08-06",
                confidence: "high",
                date_source: "literal",
                source_field: "additional_description_1",
                source_span: { text: "Objections must be submitted by August 6, 2026." },
              },
              {
                kind: "bid_deadline",
                deadline: "2026-08-04",
                confidence: "high",
                date_source: "derived_from_relative_rule",
                source_field: "additional_description_1",
                source_span: { text: "Bids close one business day before the sale." },
              },
              {
                kind: "auction",
                start: "2026-08-09T10:00:00",
                confidence: "high",
                date_source: "literal",
                source_field: "additional_description_1",
                source_span: { text: "The auction is August 9, 2026 at 10 a.m." },
              },
            ],
          },
          property_location: { scope: "local", boroughs: ["Bronx"] },
        },
      ],
    },
    meetings: {
      status: "available",
      generated_at: "2026-08-03T08:00:00Z",
      hearings: [
        {
          request_id: "hearing-next",
          agency: "Landmarks Preservation Commission",
          title: "Public hearing agenda",
          event_date: "2026-08-04T09:00:00",
          source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/hearing-next",
          affected_area: { scope: "local", boroughs: ["Manhattan"] },
        },
      ],
    },
    land: {
      status: "available",
      generated_at: "2026-08-03T08:00:00Z",
      hearings: [
        {
          project_id: "2026X0001",
          project_name: "Example rezoning",
          hearing_date: "2026-08-05",
          hearing_at: "2026-08-05T10:00:00",
          source: "zap-api-milestones",
          portal_url: "https://zap.planning.nyc.gov/projects/2026X0001",
          borough: "Bronx",
          provenance: { field: "dcp-reviewmeetingdate" },
        },
      ],
    },
  };
}

test("Now compiles two independently ordered lanes from existing action and time records", () => {
  const surface = buildNowSurface(fixtureSources(), {
    today: TODAY,
    compileActionRail: CrolActions.compileActionRail,
  });

  assert.equal(surface.schema_version, NOW_SURFACE_SCHEMA_VERSION);
  assert.deepEqual(
    surface.act_by.dated.map((item) => item.id),
    ["money:bid-open", "property:property-actions:objection_deadline:2026-08-06", "rules:rule-comment:comment", "staffing:7001", "property:property-actions:bid_deadline:2026-08-04"],
    "verified deadlines sort by date; derived dates follow every verified closing window",
  );
  assert.deepEqual(surface.act_by.open_without_date.map((item) => item.id), ["money:bid-rolling"]);
  assert.deepEqual(
    surface.happening_soon.items.map((item) => item.id),
    [
      "meetings:meeting:city_record:hearing-next",
      "land:2026X0001:2026-08-05",
      "rules:rule-comment:public_hearing:2026-08-07",
      "property:property-actions:auction:2026-08-09",
      "rules:rule-effective:effective:2026-08-12",
    ],
  );
});

test("Now source loading settles for data-present and data-absent inputs", async () => {
  const available = await safeJson(() => Promise.resolve({ notices: [{ request_id: "current" }] }), "notices", 25);
  assert.deepEqual(available, {
    status: "available",
    notices: [{ request_id: "current" }],
  });

  const timedOut = await safeJson(() => new Promise(() => {}), "notices", 10);
  assert.deepEqual(timedOut, {
    status: "unavailable",
    reason: "timeout",
    notices: [],
  });
  assert.equal(NOW_SOURCE_TIMEOUT_MS, 12_000);
});

test("an empty but available Now snapshot resolves to empty lanes", () => {
  const emptySources = Object.fromEntries([
    "money", "staffing", "rules", "property", "meetings", "land", "consultations",
  ].map((domain) => [domain, { status: "available" }]));
  const surface = buildNowSurface(emptySources, { today: TODAY });
  assert.equal(surface.counts.total, 0);
  assert.deepEqual(surface.act_by.dated, []);
  assert.deepEqual(surface.act_by.open_without_date, []);
  assert.deepEqual(surface.happening_soon.items, []);
});

test("Now renderer replaces the loading state for populated and empty surfaces", () => {
  const box = { innerHTML: "" };
  globalThis.$ = () => box;
  globalThis.announce = () => {};
  globalThis.fdt = (value) => String(value);
  globalThis.EXT_ATTRS = "rel=\"noopener\"";
  globalThis.extSR = () => "";
  globalThis.t = (key, values = {}) => key === "results_count" ? `${values.n} results` : key;

  const emptySources = Object.fromEntries([
    "money", "staffing", "rules", "property", "meetings", "land", "consultations",
  ].map((domain) => [domain, { status: "available" }]));
  renderNowSurface(buildNowSurface(emptySources, { today: TODAY }));
  assert.doesNotMatch(box.innerHTML, /Loading current deadlines and events/);
  assert.match(box.innerHTML, /now_empty_act/);
  assert.match(box.innerHTML, /now_empty_events/);

  renderNowSurface(buildNowSurface(fixtureSources(), {
    today: TODAY,
    compileActionRail: CrolActions.compileActionRail,
  }));
  assert.doesNotMatch(box.innerHTML, /Loading current deadlines and events/);
  assert.match(box.innerHTML, /class="now-card[ "]/);
});

test("closed actions never enter Act by and every item retains route, domain, source, and basis", () => {
  const surface = buildNowSurface(fixtureSources(), {
    today: TODAY,
    compileActionRail: CrolActions.compileActionRail,
  });
  const all = [
    ...surface.act_by.dated,
    ...surface.act_by.open_without_date,
    ...surface.happening_soon.items,
  ];

  assert.equal(all.some((item) => item.id.includes("closed")), false);
  for (const item of all) {
    assert.ok(item.route.startsWith("/"), item.id);
    assert.ok(item.domain, item.id);
    assert.ok(item.source?.label, item.id);
    assert.ok(item.time?.basis, item.id);
  }
  assert.equal(countNowSurfaceItems(surface), all.length);
  assert.equal(surface.counts.total, all.length);
  assert.equal(surface.counts.act_by, surface.act_by.dated.length + surface.act_by.open_without_date.length);
  assert.equal(surface.counts.happening_soon, surface.happening_soon.items.length);
});

test("Property action characters project into destination scopes without changing source identity", () => {
  const surface = buildNowSurface(fixtureSources(), {
    today: TODAY,
    compileActionRail: CrolActions.compileActionRail,
  });
  const property = [...surface.act_by.dated, ...surface.happening_soon.items]
    .find((item) => item.id.startsWith("property:"));
  assert.equal(property.domain, "property");
  assert.deepEqual(property.scope_domains, ["property", "money"]);
  assert.equal(property.projection.canonical_route, property.route);
  assert.equal(property.projection.canonical_id, "property-actions");
  assert.equal(property.action_character, "marketplace");

  const marketplace = projectPropertyRecord({
    request_id: "auction-1",
    route: "/notices/auction-1",
    action_character: "marketplace",
  });
  assert.deepEqual(marketplace.scope_domains, ["property", "money"]);
  assert.equal(propertyProjectionScope("marketplace", { surface: "money" }).facets.domains[0], "money");
  assert.equal(marketplace.projection.canonical_route, "/notices/auction-1");
  const participation = projectPropertyRecord({ request_id: "hearing-1", action_character: "participation" });
  assert.deepEqual(participation.scope_domains, ["property", "meetings"]);
});

test("Now meeting cards link through meeting_id and never invent a City Record notice route", () => {
  const surface = buildNowSurface(fixtureSources(), {
    today: TODAY,
    compileActionRail: CrolActions.compileActionRail,
  });
  const cityRecord = surface.happening_soon.items.find((item) => item.id.startsWith("meetings:"));
  assert.equal(cityRecord.route, "/meetings/meeting%3Acity_record%3Ahearing-next");
  assert.doesNotMatch(cityRecord.route, /undefined|\/notices\//);

  const missingNotice = buildNowSurface({
    ...fixtureSources(),
    meetings: {
      status: "available",
      generated_at: "2026-09-09T12:00:00.000Z",
      hearings: [
        {
          title: "A hearing without a notice id",
          event_date: "2026-09-10T10:00:00",
        },
      ],
    },
  }, { today: "2026-09-09" });
  assert.equal(missingNotice.happening_soon.items.some((item) => item.domain === "meetings"), false);
  assert.equal(
    JSON.stringify(missingNotice).includes("/notices/undefined")
      || JSON.stringify(missingNotice).includes("/notices/null"),
    false,
  );
});

test("the Council calendar fixture appears in Now's happening-soon lane inside the thirty-day horizon", () => {
  const meetingId = "meeting:nyc_legistar_events:22691";
  const surface = buildNowSurface({
    ...Object.fromEntries(["money", "staffing", "rules", "property", "land"].map((domain) => [
      domain,
      { status: "available" },
    ])),
    meetings: {
      status: "available",
      generated_at: "2026-09-09T12:00:00.000Z",
      hearings: [
        {
          meeting_id: meetingId,
          source_system: "nyc_legistar_events",
          title: "Committee on Contracts",
          event_date: "2026-09-23T10:00:00",
          committee: { name: "Committee on Contracts" },
          venue: { address: "250 Broadway - 8th Floor - Hearing Room 2" },
          source_url: "https://nyc.legistar.com/MeetingDetail.aspx?LEGID=22691",
        },
      ],
    },
  }, { today: "2026-09-09" });
  const item = surface.happening_soon.items.find((row) => row.id === `meetings:${meetingId}`);
  assert.ok(item);
  assert.equal(item.route, "/meetings/meeting%3Anyc_legistar_events%3A22691");
  assert.equal(item.source.system, "nyc_legistar_events");
  assert.doesNotMatch(item.route, /undefined|\/notices\//);
  assert.equal(item.time.day, "2026-09-23");
});

test("an opaque future scope can filter both lanes without changing their compiler contract", () => {
  const calls = [];
  const scope = { geography: { borough: "Bronx" } };
  const surface = buildNowSurface(fixtureSources(), {
    today: TODAY,
    scope,
    compileActionRail: CrolActions.compileActionRail,
    matchesScope(item, receivedScope) {
      calls.push([item.id, receivedScope]);
      return item.place?.boroughs?.includes(receivedScope.geography.borough) || item.domain === "staffing";
    },
  });

  assert.ok(calls.length > 0);
  assert.ok(calls.every(([, received]) => received === scope));
  assert.ok([
    ...surface.act_by.dated,
    ...surface.act_by.open_without_date,
    ...surface.happening_soon.items,
  ].every((item) => item.domain === "staffing" || item.place?.boroughs?.includes("Bronx")));
});

test("unavailable source models are disclosed and do not become confident empty results", () => {
  const sources = fixtureSources();
  sources.rules = { status: "unavailable", reason: "request_failed", rules: [] };
  delete sources.land;
  const surface = buildNowSurface(sources, {
    today: TODAY,
    compileActionRail: CrolActions.compileActionRail,
  });

  assert.deepEqual(surface.coverage.unavailable_sources, ["rules", "land"]);
  assert.equal(surface.coverage.complete, false);
  assert.equal(surface.coverage.sources.rules.status, "unavailable");
  assert.equal(surface.coverage.sources.land.reason, "source_not_loaded");
  assert.equal(surface.act_by.dated.some((item) => item.domain === "rules"), false);
});

test("Now date labels describe the date and suppress a fact already named by the kind chip", () => {
  const strings = {
    now_basis_no_date: "No fixed date published",
    now_date_responses_due: "Responses due",
    now_date_comment_by: "Comment by",
    now_date_hearing: "Hearing",
    now_window_response: "Open for bids",
    now_window_comment: "Open for comment",
    disposition_stage_hearing: "Hearing",
  };
  globalThis.t = (key) => strings[key] || key;

  assert.equal(nowDateLabel({ lane: "act_by", kind: "bid", time: { value: "2026-08-04" } }), "Responses due");
  assert.equal(nowDateLabel({ lane: "act_by", kind: "comment", time: { value: "2026-08-04" } }), "Comment by");
  assert.equal(nowDateLabel({ lane: "happening_soon", kind: "hearing", time: { value: "2026-08-04" } }), "");
  assert.equal(nowDateLabel({ lane: "act_by", kind: "bid", time: { value: null } }), "No fixed date published");
});

test("meeting records that are not hearings carry the Meeting event kind", () => {
  const sources = fixtureSources();
  sources.meetings.hearings.push({
    request_id: "meeting-next",
    agency: "Community Board 1",
    title: "Monthly community board meeting",
    event_date: "2026-08-06T18:00:00",
  });
  const surface = buildNowSurface(sources, { today: TODAY, compileActionRail: CrolActions.compileActionRail });
  assert.equal(surface.happening_soon.items.find((item) => item.id === "meetings:meeting:city_record:meeting-next")?.kind, "meeting");
});

test("Now is promoted as a document route while browse-by-type groups remain", () => {
  const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
  const routing = readFileSync(new URL("../site/app/routing.mjs", import.meta.url), "utf8");
  const main = readFileSync(new URL("../site/app/main.mjs", import.meta.url), "utf8");
  const nowApp = readFileSync(new URL("../site/app/now.mjs", import.meta.url), "utf8");
  const nowView = readFileSync(new URL("../site/now_view.mjs", import.meta.url), "utf8");
  const model = readFileSync(new URL("../site/now_surface.mjs", import.meta.url), "utf8");

  assert.match(html, /href="\/now\/"/);
  assert.match(html, /id="tab-now" class="tabpane"/);
  assert.match(html, /id="nowview" hidden><\/div>/);
  assert.doesNotMatch(html, /id="nowview"[^>]*>[\s\S]*now_loading/);
  assert.doesNotMatch(html, /class="tabbtn"[^>]+data-tab="now"/);
  for (const group of ["money", "people", "land", "rules", "meetings"]) {
    assert.match(html, new RegExp(`data-tab="${group}"`));
  }
  assert.match(html, /Browse by type/);
  assert.doesNotMatch(html, /class="tabbtn"[^>]+data-tab="alerts"/);
  assert.match(html, /href="\/following\/"/);
  assert.doesNotMatch(html, /data-tab="map"/);
  assert.match(html, /href="\/near-you\/"/);
  assert.match(html, /href="\/browse\/"/);
  assert.match(routing, /raw === "now" \|\| raw\.startsWith\("now\?"\)/);
  assert.match(routing, /scopeFromRouteHash\("#"\+raw/);
  assert.match(routing, /showNow\(\{\s*scope:CrolScope\.scopeHasConstraints\(scope\)\?scope:null,/);
  assert.match(main, /import\("\.\/now\.mjs"\)/);
  assert.match(nowApp, /import\("\.\.\/now_view\.mjs"\)/);
  assert.doesNotMatch(nowApp, /now_surface/);
  assert.match(nowView, /workerJson\("\/rules", "rules"\)/);
  assert.match(nowView, /workerJson\("\/property-locations", "properties"\)/);
  assert.match(nowView, /workerJson\("\/hearings", "hearings"\)/);
  assert.match(nowView, /NOW_SOURCE_TIMEOUT_MS/);
  assert.match(nowView, /Promise\.race\(\[request, timeout\]\)/);
  assert.doesNotMatch(model, /extractPropertyTimedEvents|extractPropertyReaderActions/);
});

test("open solicitation titles on Now read through the shared procurement rules", () => {
  const sources = fixtureSources();
  sources.money.notices = [{
    request_id: "bid-shout",
    short_title: "Bid Extension: INDEFINITE DELIVERY INDEFINITE QUANTITY (IDIQ) CONTRACT FOR HVAC REPAIR",
    agency_name: "Transportation",
    type_of_notice_description: "Solicitation",
    due_date: "2026-08-10T10:00:00.000",
    pin: "84127P0002",
  }, {
    request_id: "bid-pin",
    short_title: "84127P0003-Bridge Inspection Services",
    agency_name: "Transportation",
    type_of_notice_description: "Solicitation",
    due_date: "2026-08-11T10:00:00.000",
    pin: "84127P0003",
  }];
  const surface = buildNowSurface(sources, { today: TODAY, compileActionRail: CrolActions.compileActionRail });
  const items = [...surface.act_by.dated, ...surface.act_by.open_without_date].filter((item) => item?.domain === "money");
  const titles = items.map((item) => item.title);
  assert.ok(titles.includes("Bid Extension: Indefinite Delivery Indefinite Quantity (IDIQ) Contract for HVAC Repair"), titles.join(" | "));
  assert.ok(titles.includes("Bridge Inspection Services"), titles.join(" | "));
  const shouted = items.find((item) => item.request_id === "bid-shout");
  assert.match(shouted.raw_title, /INDEFINITE DELIVERY/, "the published title stays inspectable");
});
