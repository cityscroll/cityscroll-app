import { test } from "node:test";
import assert from "node:assert/strict";

import { buildAgencyLobbyingFunding, SCHEMA_VERSION } from "../tools/build_agency_lobbying_funding.mjs";
import { renderAgencyLobbyingFundingSection } from "../site/agency_constellation_sections/lobbying_funding.mjs";
import { renderAgencyTopVendorsSection } from "../site/agency_constellation_sections/vendors.mjs";
import {
  AGENCY_CONSTELLATION_SECTIONS,
} from "../site/agency_constellation_section_registry.mjs";
import { buildAgencyConstellationView } from "../site/agency_constellation_model.mjs";
import { buildAgencyVendorRollups } from "../site/agency_vendor_rollup.mjs";

const AS_OF = { lobbying: "2026-12-22", council_funding: "2026-12-20", awards: "2026-12-18" };

function filing(year, agencyId, subjects = []) {
  return {
    report_year: String(year),
    lobbyist_typed_targets: agencyId
      ? [{ kind: "agency", agency: { canonical_id: agencyId } }]
      : [],
    periodic_typed_targets: [],
    lobbyist_subjects: subjects.map((key) => ({ key })),
    periodic_subjects: [],
  };
}

function councilRow(agencyId, year, extra = {}) {
  return {
    agency_id: agencyId,
    fiscal_year: year,
    awards: extra.awards ?? 10,
    dollars: extra.dollars ?? 1000,
    organizations: extra.organizations ?? 4,
    median_award: extra.median_award ?? 250,
    largest_programs: extra.programs || [
      { program_name: "Meals", awards: 3, dollars: 600 },
      { program_name: "Transit", awards: 2, dollars: 400 },
    ],
  };
}

test("builder keeps the three newest lobbying years, five programs, and drops an agency with neither number", () => {
  const programs = Array.from({ length: 8 }, (_, index) => ({
    program_name: `Program ${String.fromCharCode(65 + index)}`,
    awards: index + 1,
    dollars: (8 - index) * 100,
  }));
  const { document, bytes } = buildAgencyLobbyingFunding({
    organizations: {
      "org-named": [
        filing(2026, "youth-and-community-development", ["budget"]),
        filing(2023, "youth-and-community-development", ["procurement"]),
        filing(2025, "parks", ["procurement"]),
      ],
      "org-award": [filing(2024, "youth-and-community-development", ["budget", "procurement"])],
      "org-old": [filing(2022, "aging")],
    },
    links: [
      { org_key: "org-award", vendor_stem: "ACME" },
      { org_key: "org-other", vendor_stem: "OTHER" },
    ],
    awards: [
      { agency_name: "Youth and Community Development", vendor_name: "Acme Inc" },
      { agency_name: "Youth and Community Development", vendor_name: "Other LLC" },
      { agency_name: "Youth and Community Development", vendor_name: "Plain Co" },
    ],
    councilRows: [
      councilRow("youth-and-community-development", 2026, { programs }),
      councilRow("youth-and-community-development", 2025),
      councilRow("youth-and-community-development", 2024),
      councilRow("youth-and-community-development", 2023),
      councilRow("parks", 2026),
    ],
    asOf: AS_OF,
  });

  assert.equal(document.schema_version, SCHEMA_VERSION);
  assert.equal(document.schema, "cityscroll.agency_lobbying_funding.v1");
  assert.ok(bytes.length < 1024 * 1024);
  assert.equal(document.agencies.aging, undefined);
  const youth = document.agencies["youth-and-community-development"];
  assert.equal(youth.lobbying.window.from_year, 2024);
  assert.equal(youth.lobbying.window.to_year, 2026);
  assert.equal(youth.lobbying.organizations_naming_agency, 2);
  assert.equal(youth.lobbying.of_those_with_award_from_agency, 1);
  assert.equal(youth.lobbying.award_recipients, 3);
  assert.equal(youth.lobbying.award_recipients_filing_lobbying_reports, 2);
  assert.deepEqual(youth.lobbying.subjects, { budget: 2, procurement: 1 });
  assert.deepEqual(youth.council_funding.map((row) => row.fiscal_year), [2026, 2025, 2024]);
  assert.equal(youth.council_funding[0].top_programs.length, 5);
  assert.equal(youth.council_funding[0].top_programs[0].name, "Program A");
  assert.equal(youth.as_of.lobbying, "2026-12-22");
  assert.equal(document.agencies.parks.lobbying.organizations_naming_agency, 1);
  assert.equal(document.agencies.parks.council_funding.length, 1);
});

test("an agency with only Council funding omits the lobbying object", () => {
  const { document } = buildAgencyLobbyingFunding({
    organizations: { "org-a": [filing(2026, "parks")] },
    links: [],
    awards: [],
    councilRows: [councilRow("aging", 2026, { awards: 4, dollars: 800, organizations: 2, median_award: 400 })],
    asOf: AS_OF,
  });
  const aging = document.agencies.aging;
  assert.equal(aging.lobbying, undefined);
  assert.equal(aging.council_funding[0].awards, 4);
  assert.equal(aging.council_funding[0].amount, 800);
  assert.equal(aging.council_funding[0].median_amount, 400);
  assert.equal(document.agencies.parks.council_funding, undefined);
});

test("section renders both numbers, Council funding alone, and nothing when the agency has no entry", () => {
  const both = renderAgencyLobbyingFundingSection({
    lobbying: {
      window: { from_year: 2024, to_year: 2026 },
      organizations_naming_agency: 95,
      of_those_with_award_from_agency: 30,
      award_recipients: 421,
      award_recipients_filing_lobbying_reports: 93,
      subjects: { budget: 10, procurement: 4 },
    },
    council_funding: [{
      fiscal_year: 2026,
      awards: 4796,
      amount: 210000000,
      organizations: 1422,
      median_amount: 10000,
      top_programs: [{ name: "After school", awards: 12, amount: 500000 }],
    }],
    as_of: AS_OF,
  }, { agencyId: "youth-and-community-development" });
  assert.match(both, /95/);
  assert.match(both, /reported lobbying this agency/);
  assert.match(both, /30/);
  assert.match(both, /421/);
  assert.match(both, /93/);
  assert.match(both, /4,796/);
  assert.match(both, /\$210,000,000/);
  assert.match(both, /1,422/);
  assert.match(both, /\$10,000/);
  assert.match(both, /After school/);
  assert.match(both, /https:\/\/data\.cityofnewyork\.us\/d\/fmf3-knd8/);
  assert.match(both, /https:\/\/rnd\.council\.nyc\.gov\/expense_funding\//);
  assert.match(both, /Dec 22, 2026/);
  assert.match(both, /Dec 20, 2026/);
  assert.doesNotMatch(both, /met with|influenced|won because/i);
  assert.match(both, /href="\/browse\/contracts\//);

  const councilOnly = renderAgencyLobbyingFundingSection({
    council_funding: [{
      fiscal_year: 2026, awards: 2, amount: 50, organizations: 1, median_amount: 50, top_programs: [],
    }],
    as_of: AS_OF,
  }, { agencyId: "aging" });
  assert.match(councilOnly, /Council funding/);
  assert.doesNotMatch(councilOnly, /reported lobbying/);
  assert.doesNotMatch(councilOnly, /missing/i);

  assert.equal(renderAgencyLobbyingFundingSection(null, { agencyId: "parks" }), "");
  assert.equal(renderAgencyLobbyingFundingSection({}, { agencyId: "parks" }), "");
});

test("vendor rows carry a lobbying-report marker from client-to-vendor links", () => {
  const rollup = buildAgencyVendorRollups([
    { agency_name: "Police Department", type_of_notice_description: "Award", start_date: "2026-08-11", vendor_name: "Acme Inc", contract_amount: "100" },
    { agency_name: "Police Department", type_of_notice_description: "Award", start_date: "2026-08-11", vendor_name: "Plain Co", contract_amount: "40" },
  ], { asOf: "2026-08-12" });
  const acme = rollup.by_id["police-department"][0];
  const stem = decodeURIComponent(acme.subject_ref.slice("vendor:stem:".length));
  rollup.lobbying_vendor_stems = [stem];
  const view = buildAgencyConstellationView("police-department", { vendor_rollups: rollup });
  const items = view.categories.find((category) => category.id === "vendors").items;
  assert.equal(items[0].files_lobbying_reports, true);
  assert.equal(items[1].files_lobbying_reports, undefined);
  const html = renderAgencyTopVendorsSection({
    id: "vendors",
    label: "Top vendors by award $ (last 12 mo)",
    status: "matched",
    items,
  });
  assert.match(html, new RegExp(`href="${items[0].href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#vendor-lobbying-filings"`));
  assert.match(html, /Files lobbying reports/);
  assert.equal((html.match(/Files lobbying reports/g) || []).length, 1);
  const vendors = AGENCY_CONSTELLATION_SECTIONS.find((section) => section.id === "vendors");
  const funding = AGENCY_CONSTELLATION_SECTIONS.find((section) => section.id === "lobbying-funding");
  assert.ok(funding.order > vendors.order);
});
