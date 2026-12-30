import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENCY_DOSSIER_MAP_SCHEMA,
  AGENCY_DOSSIER_TILE_IDS,
  AGENCY_SUMMARY_ROW_ORDER,
  projectAgencyDossierMap,
  projectAgencySummaryRows,
  renderAgencyPetitionDrawer,
  renderAgencySummary,
} from "../site/agency_dossier_map.mjs";
import { renderResidentInstitutionIdentity } from "../site/civic_institution_resident_identity.mjs";

function view(overrides = {}) {
  return {
    kind: "agency-constellation",
    id: "parks-and-recreation",
    canonical_id: "parks-and-recreation",
    categories: [],
    ...overrides,
  };
}

function category(fields) {
  return { status: "matched", count: 0, items: [], ...fields };
}

test("dossier map always has six tiles and does not invent a count", () => {
  const map = projectAgencyDossierMap(view());
  assert.equal(map.schema, AGENCY_DOSSIER_MAP_SCHEMA);
  assert.deepEqual(map.tiles.map((tile) => tile.id), [...AGENCY_DOSSIER_TILE_IDS]);
  assert.deepEqual(map.tiles.map((tile) => tile.figure), Array(6).fill("Not available"));
  assert.equal(map.buyer, null);
  // With nothing measured there is no summary row to show, and no zero.
  assert.deepEqual(projectAgencySummaryRows(map), []);
  assert.equal(renderAgencySummary(map), "");
});

test("open solicitations use the open measure, not a linked contract count", () => {
  const map = projectAgencyDossierMap(view({
    categories: [
      category({
        id: "contracts",
        count: 539,
        universe: "linked",
        as_of: "2026-11-29",
        method: "passport_ei_graph_v1",
        open_solicitations: {
          consulted: true,
          count: 4,
          as_of: "2026-11-17",
          source_system: "city_record",
          total: 4,
        },
      }),
    ],
  }));
  const open = map.tiles.find((tile) => tile.id === "open_rfps");
  const registered = map.tiles.find((tile) => tile.id === "registered_contracts");
  assert.equal(open.figure, "4");
  assert.equal(open.vintage, "2026-11-17");
  assert.equal(open.raw.count, 4);
  assert.equal(registered.figure, "539");
  assert.equal(registered.label, "Contracts");
  assert.equal(registered.detail, "Linked contract records");
  assert.doesNotMatch(registered.figure, /\$/);
  assert.equal(registered.vintage, "2026-11-29");
});

test("a consulted open list of zero is 0 observed, and a missing list is not", () => {
  const zero = projectAgencyDossierMap(view({
    categories: [category({
      id: "contracts",
      universe: "linked",
      count: 12,
      open_solicitations: { consulted: true, count: 0, as_of: "2026-11-17", total: 0 },
    })],
  }));
  assert.equal(zero.tiles.find((tile) => tile.id === "open_rfps").figure, "0 observed");
  const missing = projectAgencyDossierMap(view({
    categories: [category({
      id: "contracts",
      universe: "linked",
      count: 12,
      open_solicitations: { consulted: false, count: null, as_of: null, total: null },
    })],
  }));
  assert.equal(missing.tiles.find((tile) => tile.id === "open_rfps").figure, "Not available");
  assert.equal(missing.tiles.find((tile) => tile.id === "open_rfps").state, "unavailable");
});

test("registered value and linked count stay side by side with their own dates", () => {
  const map = projectAgencyDossierMap(view({
    categories: [category({
      id: "contracts",
      universe: "linked",
      count: 80,
      as_of: "2026-11-29",
    })],
    fiscal_context: {
      status: "matched",
      years: [{
        fiscal_year: 2024,
        current_registered_value: 1420000000,
        registered_contract_count: 900,
      }],
      provenance: { registered_contract_source: { snapshot_date: "2026-10-01" } },
    },
  }));
  const tile = map.tiles.find((entry) => entry.id === "registered_contracts");
  assert.equal(tile.label, "Registered contracts");
  assert.equal(tile.figure, "$1,420,000,000");
  assert.match(tile.detail, /900 registered contracts/);
  assert.match(tile.detail, /80 linked contract records/);
  assert.equal(tile.vintage, "2026-10-01");
  assert.equal(tile.raw.linked_as_of, "2026-11-29");
  assert.equal(tile.href, "#agency-fiscal-context");
  const html = renderAgencySummary(map);
  assert.match(html, /data-agency-summary-row="contracts" href="#agency-fiscal-context"/);
  assert.match(html, />900 <span data-i18n="agency_summary_registered_other">registered contracts<\/span>/);
  assert.match(html, /\$1,420,000,000 <span data-i18n="agency_summary_registered_in_year">registered in fiscal year<\/span> 2024/);
  assert.match(html, /<time datetime="2026-10-01">Oct 1, 2026<\/time>/);
});

test("an open-universe contract count is not reused as registered value", () => {
  const map = projectAgencyDossierMap(view({
    categories: [category({
      id: "contracts",
      universe: "open",
      count: 15,
      as_of: "2026-11-01",
    })],
  }));
  const open = map.tiles.find((tile) => tile.id === "open_rfps");
  const registered = map.tiles.find((tile) => tile.id === "registered_contracts");
  assert.equal(open.figure, "15");
  assert.equal(registered.figure, "Not available");
  assert.equal(registered.state, "unavailable");
});

test("vendor tile names the award window and omits an unobserved M/WBE share", () => {
  const map = projectAgencyDossierMap(view({
    categories: [category({
      id: "vendors",
      count: 8,
      method: "agency_vendor_awards_12mo_v1",
      as_of: "2026-11-29",
      window_start: "2025-11-29",
    })],
  }));
  const tile = map.tiles.find((entry) => entry.id === "vendors");
  assert.equal(tile.figure, "8");
  assert.equal(tile.label, "Vendors");
  assert.equal(tile.detail, "Top vendors by award value, last 12 months");
  assert.equal(tile.mwbe, "not_observed");
  assert.equal(tile.raw.mwbe_share_percent, null);
  // A top-vendors list length is not a count of vendors, so it is not a
  // summary row; the vendor section below still names it as a top list.
  assert.equal(renderAgencySummary(map), "");
});

test("rules and mandates are summed only when both counts are integers", () => {
  const both = projectAgencyDossierMap(view({
    categories: [
      category({ id: "rules", count: 2, as_of: "2026-08-01" }),
      category({ id: "obligations", count: 5, as_of: "2026-08-01" }),
    ],
  }));
  const summed = both.tiles.find((tile) => tile.id === "rules_mandates");
  assert.equal(summed.figure, "7");
  assert.equal(summed.detail, "2 rules · 5 mandates");
  assert.equal(summed.href, "#agency-section-rules");
  const partial = projectAgencyDossierMap(view({
    categories: [
      category({ id: "rules", count: 2 }),
      category({ id: "obligations", status: "unknown", count: null }),
    ],
  }));
  assert.equal(partial.tiles.find((tile) => tile.id === "rules_mandates").figure, "Not available");
  const none = projectAgencyDossierMap(view({
    categories: [
      category({ id: "rules", status: "empty", count: 0 }),
      category({ id: "obligations", status: "empty", count: 0 }),
    ],
  }));
  const empty = none.tiles.find((tile) => tile.id === "rules_mandates");
  assert.equal(empty.figure, "0 observed");
  assert.equal(empty.href, "#mandates-conformance");
});

test("budget requests treat unavailable zeros as missing and recorded zeros as observed", () => {
  const absent = projectAgencyDossierMap(view());
  assert.equal(absent.tiles.find((tile) => tile.id === "budget_requests").figure, "Not available");
  const unavailable = projectAgencyDossierMap(view({
    budget_requests: { state: "unavailable", request_count: 0, source: { as_of: "2026-01-01" } },
  }));
  assert.equal(unavailable.tiles.find((tile) => tile.id === "budget_requests").figure, "Not available");
  const none = projectAgencyDossierMap(view({
    budget_requests: { state: "none_recorded", request_count: 0, source: { as_of: "2026-01-01" } },
  }));
  const zero = none.tiles.find((tile) => tile.id === "budget_requests");
  assert.equal(zero.figure, "0 observed");
  assert.equal(zero.vintage, "2026-01-01");
  const available = projectAgencyDossierMap(view({
    budget_requests: { state: "available", request_count: 12, source: { as_of: "2026-06-01" } },
  }));
  const tile = available.tiles.find((entry) => entry.id === "budget_requests");
  assert.equal(tile.figure, "12");
  assert.equal(tile.href, "#agency-budget-requests");
  assert.equal(tile.vintage, "2026-06-01");
});

test("upcoming hearings count only a complete dated set on or after the record date", () => {
  const truncated = projectAgencyDossierMap(view({
    categories: [category({
      id: "meetings",
      count: 20,
      total_count: 20,
      as_of: "2026-11-01",
      items: [{ date: "2026-12-01" }],
    })],
  }));
  const hidden = truncated.tiles.find((tile) => tile.id === "upcoming_hearings");
  assert.equal(hidden.figure, "Not available");
  assert.equal(hidden.detail, "20 linked meetings");
  const dated = projectAgencyDossierMap(view({
    categories: [category({
      id: "meetings",
      count: 3,
      total_count: 3,
      as_of: "2026-11-01",
      items: [
        { when: "2026-10-01" },
        { date: "2026-11-01" },
        { event_date: "2026-12-02" },
      ],
    })],
  }));
  assert.equal(dated.tiles.find((tile) => tile.id === "upcoming_hearings").figure, "2");
  const empty = projectAgencyDossierMap(view({
    categories: [category({ id: "meetings", status: "empty", count: 0, items: [] })],
  }));
  assert.equal(empty.tiles.find((tile) => tile.id === "upcoming_hearings").figure, "0 observed");
});

test("buyer link renders only when an external procurement bridge is configured and a procurement figure is positive", () => {
  const bridge = {
    label: "Partner Buyer",
    basePath: "/partner/",
    agencyHrefTemplate: "/partner/?agency={agency_id}#agencies",
    agencyLabel: "Open buyer view in Partner Buyer",
  };
  const quiet = projectAgencyDossierMap(view({
    canonical_id: "parks-and-recreation",
    categories: [category({ id: "vendors", status: "empty", count: 0 })],
  }), { externalBridge: bridge });
  assert.equal(quiet.buyer, null);
  const unconfigured = projectAgencyDossierMap(view({
    canonical_id: "parks-and-recreation",
    categories: [category({ id: "vendors", count: 2, method: "agency_vendor_awards_12mo_v1" })],
  }));
  assert.equal(unconfigured.buyer, null);
  const present = projectAgencyDossierMap(view({
    canonical_id: "parks-and-recreation",
    categories: [category({ id: "vendors", count: 2, method: "agency_vendor_awards_12mo_v1" })],
  }), { externalBridge: bridge });
  assert.equal(present.buyer.href, "/partner/?agency=parks-and-recreation#agencies");
  assert.equal(present.buyer.label, "Open buyer view in Partner Buyer");
  const unsafe = projectAgencyDossierMap(view({
    canonical_id: "Agency Name",
    categories: [category({ id: "vendors", count: 2 })],
  }), { externalBridge: bridge });
  assert.equal(unsafe.buyer, null);
});

test("fiscal strip cites IBO measures and does not label them as an expense budget", () => {
  const missing = renderAgencySummary(projectAgencyDossierMap(view()));
  assert.doesNotMatch(missing, /data-agency-dossier-fiscal|Not available|\$|OMB|positions/);
  const strip = renderAgencySummary(projectAgencyDossierMap(view({
    fiscal_context: {
      status: "matched",
      fiscal_history: { years: [2021, 2022] },
      provenance: { fiscal_source: { publisher_vintage: "FY2022" } },
      years: [
        { fiscal_year: 2021, ibo_actual_expenditures: 10, ibo_staffing: 3 },
        { fiscal_year: 2022, ibo_actual_expenditures: 2500, ibo_staffing: 40 },
      ],
    },
  })));
  assert.match(strip, /IBO actual expenditures, FY2022: \$2,500\. Publisher vintage FY2022\./);
  assert.match(strip, /IBO staffing, FY2022: 40 positions\. Publisher vintage FY2022\./);
  assert.match(strip, /IBO fiscal years FY2021–FY2022\./);
  assert.match(strip, /<details class="agency-fold" data-agency-fold="fiscal-history">/);
  assert.doesNotMatch(strip.match(/<details[^>]*>/)?.[0] || "", /\sopen/);
  assert.match(strip, /href="#agency-fiscal-context"/);
  assert.doesNotMatch(strip, /OMB/);
});

test("fiscal strip reads the latest year the publisher reported, never a later year with no figure", () => {
  const strip = renderAgencySummary(projectAgencyDossierMap(view({
    fiscal_context: {
      status: "matched",
      fiscal_history: { years: [2021, 2022] },
      years: [
        { fiscal_year: 2021, ibo_actual_expenditures: 10, ibo_staffing: 3 },
        { fiscal_year: 2022, ibo_actual_expenditures: 2500, ibo_staffing: 40 },
        // Procurement-only years carry no IBO figure; they are null, not zero.
        { fiscal_year: 2026, ibo_actual_expenditures: null, ibo_staffing: null, current_registered_value: 99 },
        { fiscal_year: 2027, ibo_actual_expenditures: null, ibo_staffing: null, registered_contract_count: 4 },
      ],
    },
  })));
  assert.match(strip, /IBO actual expenditures, FY2022: \$2,500\./);
  assert.match(strip, /IBO staffing, FY2022: 40 positions\./);
  assert.doesNotMatch(strip, /FY202[67]: \$0|FY202[67]: 0 positions/);
});

test("petition guidance stays intact inside a closed drawer", () => {
  const petition = '<section id="agency-petition"><h2>How to petition a city agency</h2><a href="https://rules.cityofnewyork.us/">official petition form</a><p>CityScroll does not save, submit, or track a petition draft.</p></section>';
  const drawer = renderAgencyPetitionDrawer(petition);
  assert.match(drawer, /^<details class="agency-petition-drawer" data-petition-drawer="1">/);
  assert.doesNotMatch(drawer.match(/<details[^>]*>/)?.[0] || "", /\sopen/);
  assert.ok(drawer.includes(petition));
  assert.match(drawer, /<summary>Take action \/ Petition<\/summary>/);
  assert.equal(renderAgencyPetitionDrawer("  "), "");
});

test("inline former names keep the default disclosure for other callers", () => {
  const projection = {
    schema: "cityscroll.civic_institution_resident_identity.v1",
    canonical_id: "doitt",
    kind_label: "Mayoral agency",
    former_names: ["Department of Information Technology and Telecommunications"],
  };
  const inline = renderResidentInstitutionIdentity(projection, { formerNames: "inline" });
  assert.match(inline, /Also known as Department of Information Technology and Telecommunications\. Earlier records keep those names\./);
  assert.doesNotMatch(inline, /<details/);
  const closed = renderResidentInstitutionIdentity(projection);
  assert.match(closed, /<summary>Former names<\/summary>/);
  assert.match(closed, /<details class="institution-statutory-history"/);
});

function fullView() {
  return view({
    categories: [
      category({
        id: "contracts",
        universe: "linked",
        count: 770,
        as_of: "2026-12-10",
        open_solicitations: {
          consulted: true, count: 2, as_of: "2026-12-25", total: 2, next_close: "2027-01-08T14:00:00.000",
        },
      }),
      category({ id: "vendors", count: 8, method: "agency_vendor_awards_12mo_v1", as_of: "2026-12-19" }),
      category({ id: "rules", count: 1, as_of: "2026-12-01" }),
      category({ id: "obligations", count: 142, as_of: "2026-12-01" }),
      category({
        id: "meetings",
        count: 1,
        total_count: 1,
        as_of: "2026-12-16",
        items: [{ date: "2026-12-30" }],
      }),
    ],
    fiscal_context: {
      status: "matched",
      years: [{ fiscal_year: 2027, current_registered_value: 1814679572, registered_contract_count: 46 }],
      provenance: { registered_contract_source: { snapshot_date: "2026-08-18" } },
    },
    budget_requests: {
      state: "available",
      request_count: 194,
      board_count: 51,
      source: { as_of: "2026-11-24" },
    },
  });
}

test("summary rows come in reading order, each a link to its own section", () => {
  const rows = projectAgencySummaryRows(projectAgencyDossierMap(fullView()));
  assert.deepEqual(rows.map((row) => row.id), [...AGENCY_SUMMARY_ROW_ORDER]);
  assert.deepEqual(rows.map((row) => row.href), [
    "#agency-section-contracts",
    "#agency-fiscal-context",
    "#agency-budget-requests",
    "#agency-section-rules",
    "#agency-section-meetings",
  ]);
  const html = renderAgencySummary(projectAgencyDossierMap(fullView()));
  assert.equal((html.match(/<a class="agency-summary-row"/g) || []).length, 5);
  assert.match(html, /<h2 id="agency-summary-heading" data-i18n="agency_summary_heading">Records at a glance<\/h2>/);
});

test("every summary count sits beside the noun it counts, with dates in words", () => {
  const html = renderAgencySummary(projectAgencyDossierMap(fullView()));
  const row = (id) => html.match(new RegExp(`data-agency-summary-row="${id}"[\\s\\S]*?</a>`))?.[0] || "";
  assert.match(row("buying_now"), />2 <span data-i18n="agency_summary_open_other">open solicitations<\/span>/);
  assert.match(row("buying_now"), /next closes<\/span> <time datetime="2027-01-08">Jan 8, 2027<\/time>/);
  assert.match(row("contracts"), />46 <span data-i18n="agency_summary_registered_other">registered contracts<\/span>/);
  assert.match(row("contracts"), /\$1,814,679,572 <span[^>]*>registered in fiscal year<\/span> 2027/);
  assert.match(row("contracts"), /<time datetime="2026-08-18">Aug 18, 2026<\/time>/);
  assert.match(row("board_requests"), />194 <span data-i18n="agency_summary_requests_other">budget requests<\/span>/);
  assert.match(row("board_requests"), />51 <span data-i18n="agency_summary_boards_other">community boards<\/span>/);
  assert.match(row("board_requests"), /<time datetime="2026-11-24">Nov 24, 2026<\/time>/);
  assert.match(row("rules_mandates"), />1 <span data-i18n="agency_summary_rule_one">rule<\/span>/);
  assert.match(row("rules_mandates"), />142 <span data-i18n="agency_summary_mandate_other">mandates<\/span>/);
  assert.match(row("hearings"), />1 <span data-i18n="agency_summary_upcoming_one">upcoming meeting or hearing<\/span>/);
  // No bare figure is left without its noun, no ISO date reaches reader text,
  // and the top-vendors list length is not presented as a vendor count.
  const text = html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(html, /Vendors|vendor/i);
  assert.doesNotMatch(text, /\b0\b|Not available|0 observed/);
});

test("a kind with no records is left out, not shown as zero", () => {
  const base = fullView();
  const map = projectAgencyDossierMap({
    ...base,
    categories: base.categories.map((entry) => (entry.id === "contracts"
      ? { ...entry, open_solicitations: { consulted: true, count: 0, as_of: "2026-12-25", total: 0 } }
      : entry.id === "rules" ? { ...entry, count: 0 } : entry)),
    budget_requests: { state: "none_recorded", request_count: 0, source: { as_of: "2026-11-24" } },
  });
  const rows = projectAgencySummaryRows(map);
  assert.deepEqual(rows.map((row) => row.id), ["contracts", "rules_mandates", "hearings"]);
  const html = renderAgencySummary(map);
  assert.doesNotMatch(html, /Buying now|What boards asked it for|agency_summary_rule_/);
  assert.match(html, />142 <span data-i18n="agency_summary_mandate_other">mandates<\/span>/);
});

test("past meetings without an upcoming count are not called upcoming", () => {
  const base = fullView();
  const map = projectAgencyDossierMap({
    ...base,
    categories: base.categories.map((entry) => (entry.id === "meetings"
      ? { ...entry, count: 3, total_count: 3, items: [{ date: "2026-01-02" }, { date: "2026-02-02" }, { date: "2026-03-02" }] }
      : entry)),
  });
  const hearings = projectAgencySummaryRows(map).find((row) => row.id === "hearings");
  assert.ok(hearings);
  assert.match(hearings.parts.join(""), /^3 <span data-i18n="agency_summary_meetings_other">meetings and hearings<\/span>/);
  assert.doesNotMatch(hearings.parts.join(""), /upcoming/);
});
