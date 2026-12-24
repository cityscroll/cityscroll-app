import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENCY_DEMAND_HIERARCHY_MAX_BYTES,
  AGENCY_DEMAND_HIERARCHY_SCHEMA,
  DISCIPLINES,
  buildAgencyDemandHierarchy,
  classifyDiscipline,
  createAgencyResolver,
  serializeAgencyDemandHierarchy,
  validateAgencyDemandHierarchy,
} from "../site/agency_demand_hierarchy.mjs";
import { buildFromRoot, DEMAND_HIERARCHY_PATH } from "../tools/build_agency_demand_hierarchy.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

const CROSSWALK = {
  "parks-and-recreation": {
    canonical_name: "Department of Parks and Recreation",
    acronym: "DPR",
    variants: ["DEPT OF PARKS & RECREATION", "Parks and Recreation"],
  },
  "information-technology-and-telecommunications": {
    canonical_name: "Office of Technology and Innovation",
    acronym: "OTI",
    variants: [
      "Department of Information Technology and Telecommunications",
      "Information Technology and Telecommunications",
      "TECHNOLOGY & INNOVATION",
    ],
  },
  "fire-department": {
    canonical_name: "Fire Department",
    acronym: "FDNY",
    variants: ["Fire Department", "FIRE DEPARTMENT"],
  },
  "administrative-trials-and-hearings": {
    canonical_name: "Office of Administrative Trials and Hearings",
    acronym: "OATH",
    variants: ["Administrative Trials and Hearings"],
  },
};

const HISTORY = {
  schema: "cityscroll.agency_procurement_history_by_agency.v1",
  generated_at: "2026-12-16T02:55:17.011Z",
  as_of: "2026-12-16",
  window: { months: 24, start_inclusive: "2024-12-16", end_exclusive: "2026-12-16" },
  agencies: [
    {
      agency_id: "parks-and-recreation",
      display_name: "Parks and Recreation",
      city_record_spellings: ["Parks and Recreation"],
      checkbook_spellings: ["Department of Parks and Recreation"],
      solicitations: { notices: 141 },
      response_window: { median_calendar_days: 27 },
    },
    {
      agency_id: "information-technology-and-telecommunications",
      display_name: "Information Technology and Telecommunications",
      city_record_spellings: ["Information Technology and Telecommunications"],
      checkbook_spellings: ["Department of Information Technology and Telecommunications"],
      solicitations: { notices: 4 },
      response_window: { median_calendar_days: 43.5 },
    },
    {
      agency_id: "fire-department",
      display_name: "Fire Department",
      city_record_spellings: ["Fire Department"],
      checkbook_spellings: ["Fire Department"],
      solicitations: { notices: 25 },
      response_window: { median_calendar_days: 27 },
    },
    {
      agency_id: "administrative-trials-and-hearings",
      display_name: "Administrative Trials and Hearings",
      city_record_spellings: [],
      checkbook_spellings: ["Office of Administrative Trials and Hearings"],
      solicitations: { notices: 0 },
      response_window: { median_calendar_days: null },
    },
  ],
};

const PLAN_INDEX = {
  schema: "cityscroll.procurement_plan_index.v1",
  fiscal_year: 2027,
  source_manifest: { generated_at: "2026-12-18T13:13:24Z" },
  totals: { rows_listable: 39 },
  agencies: [
    {
      agency_code: "DPR",
      agency_id: "parks-and-recreation",
      published_names: ["Department of Parks and Recreation"],
      by_source: { ll1: { rows_listable: 10 }, ll63: { rows_listable: 0 } },
    },
    {
      agency_code: "DPRC",
      agency_id: null,
      published_names: ["DPR-C"],
      by_source: { ll1: { rows_listable: 0 }, ll63: { rows_listable: 7 } },
    },
    {
      agency_code: "OTI",
      agency_id: "information-technology-and-telecommunications",
      published_names: ["OTI", "Office of Technology and Innovation"],
      by_source: { ll1: { rows_listable: 3 }, ll63: { rows_listable: 5 } },
    },
    {
      agency_code: "FDNY",
      agency_id: "fire-department",
      published_names: ["FDNY", "Fire Department of New York"],
      by_source: { ll1: { rows_listable: 1 }, ll63: { rows_listable: 2 } },
    },
    {
      agency_code: "OATH",
      agency_id: "administrative-trials-and-hearings",
      published_names: ["OATH"],
      by_source: { ll1: { rows_listable: 0 }, ll63: { rows_listable: 11 } },
    },
  ],
};

const OPEN = {
  schema: "cityscroll.money_open_solicitations.v1",
  generated_at: "2026-12-16T21:21:46.327Z",
  open_as_of: "2026-12-16",
  count: 8,
  notices: [
    {
      request_id: "20261001001",
      agency_name: "Parks and Recreation",
      category_description: "Construction/Construction Services",
      short_title: "Roofing System Replacement",
    },
    {
      request_id: "20261001002",
      agency_name: "Parks and Recreation",
      category_description: "Goods and Services",
      short_title: "Personal Safety System Rope Bag",
    },
    {
      request_id: "20261001003",
      agency_name: "Fire Department",
      category_description: "Goods",
      short_title: "Office Supplies",
    },
    {
      request_id: "20261001004",
      agency_name: "Administrative Trials and Hearings",
      category_description: "Services (other than human services)",
      short_title: "Specialty Investment Consultants",
    },
    {
      request_id: "20261001005",
      agency_name: "Administrative Trials and Hearings",
      category_description: "Human Services/Client Services",
      short_title: "Open-Ended Request for Proposals for Justice Involved Supportive Housing",
    },
    {
      request_id: "20261001006",
      agency_name: "Administrative Trials and Hearings",
      category_description: "Services (other than human services)",
      short_title: "Public Art Study on the New York City Draft Riots",
    },
    {
      request_id: "20261001007",
      agency_name: "Administrative Trials and Hearings",
      category_description: "Goods and Services",
      short_title: "Information Technology Services in Connection with Contingent Staffing",
    },
    {
      request_id: "20261001008",
      agency_name: "Parks and Recreation",
      category_description: "Goods and Services",
      short_title: "Computer Supplies and Equipment",
    },
  ],
};

const PASSPORT = {
  schema: "cityscroll.passport_discovery.v1",
  as_of: "2026-12-19T17:09:25.689Z",
  source: { system: "passport_public_rfx", ingested_at: "2026-12-19T12:00:26.917Z" },
  coverage: { status: "complete", confirmed_open: 4, information_requests: 3, competitive_solicitations: 1 },
  requests: [
    {
      id: "rfx:85827Y1429:39493",
      agency: "DEPARTMENT OF INFORMATION TECHNOLOGY AND TELECOMMUNICATIONS",
      name: "PKWARE SOFTWARE SUPPORT AND MAINTENANCE",
      category: "Maintenance - Software",
      industry: "Professional Services",
    },
    {
      id: "rfx:85827Y1417:39221",
      agency: "DEPARTMENT OF INFORMATION TECHNOLOGY AND TELECOMMUNICATIONS",
      name: "Audiovisual Equipment and Accessories",
      category: "Audiovisual Equipment and Accessories",
      industry: "Goods - IT Related",
    },
    {
      id: "rfx:05727Y0689:1",
      agency: "FIRE DEPARTMENT",
      name: "PERSONAL SAFETY SYSTEM ROPE BAG - ROUND 2",
      category: "Emergency Management Equipment and Supplies",
      industry: "Goods",
    },
    {
      id: "rfx:84627Y0576:2",
      agency: "DEPARTMENT OF PARKS AND RECREATION",
      name: "Fort Totten Building 429 Reconstruction",
      category: "General Contractor/Construction Services",
      industry: "Construction",
    },
  ],
};

const PAY = {
  schema: "cityscroll.analytics_first_payment_timing.v1",
  generated_at: "2026-12-10T22:24:37.197Z",
  snapshot_date: "2026-12-10T22:24:37.197Z",
  payment_years: { fiscal_years: [2026], from: "2025-07-01", through: "2026-06-30" },
  agencies: [
    {
      agency: "Department of Parks and Recreation",
      contracts: 1147,
      median_basis_contracts: 540,
      median_days_to_first_payment: 72,
      median_state: "measured",
    },
    {
      agency: "Department of Information Technology and Telecommunications",
      contracts: 188,
      median_basis_contracts: 102,
      median_days_to_first_payment: null,
      median_state: "over_6_months",
    },
    {
      agency: "Fire Department",
      contracts: 127,
      median_basis_contracts: 79,
      median_days_to_first_payment: 182,
      median_state: "measured",
    },
    {
      agency: "Brooklyn Community Board # 14",
      contracts: 1,
      median_basis_contracts: 1,
      median_days_to_first_payment: null,
      median_state: "too_few_contracts",
    },
  ],
};

const buildFixture = (overrides = {}) =>
  buildAgencyDemandHierarchy({
    openSolicitations: OPEN,
    passportDiscovery: PASSPORT,
    planIndex: PLAN_INDEX,
    agencyHistory: HISTORY,
    firstPaymentTiming: PAY,
    crosswalk: CROSSWALK,
    ...overrides,
  });

test("alias merges stop duplicate agency rows: DPR-C/Parks, OTI/DoITT, Fire Department", () => {
  const built = buildFixture();
  const byId = new Map(built.agencies.map((agency) => [agency.agency_id, agency]));

  const parks = byId.get("parks-and-recreation");
  assert.equal(parks.name, "Parks and Recreation");
  assert.equal(parks.planned_fy27.total, 17);
  assert.equal(parks.planned_fy27.ll1_mwbe, 10);
  assert.equal(parks.planned_fy27.ll63, 7);
  assert.ok(parks.aliases.includes("DPR-C"));
  assert.equal(byId.has("dpr-c"), false);
  assert.equal(built.agencies.some((agency) => agency.name === "Dpr-C"), false);

  const tech = byId.get("information-technology-and-telecommunications");
  assert.equal(tech.name, "Tech & Innovation (OTI/DoITT)");
  assert.equal(tech.planned_fy27.total, 8);
  assert.equal(tech.open_pp, 2);
  assert.ok(tech.aliases.includes("DEPARTMENT OF INFORMATION TECHNOLOGY AND TELECOMMUNICATIONS"));
  assert.equal(built.agencies.some((agency) => agency.name === "Office Of Technology And Innovation"), false);

  const fire = byId.get("fire-department");
  assert.equal(fire.name, "Fire Department (FDNY)");
  assert.equal(fire.planned_fy27.total, 3);
  assert.equal(fire.open_cr, 1);
  assert.equal(fire.open_pp, 1);
  assert.ok(fire.aliases.includes("Fire Department of New York"));
  assert.equal(built.agencies.some((agency) => agency.name === "Fire Department Of New York"), false);

  for (const agency of built.agencies) assert.equal(Array.isArray(agency.aliases), true);

  const resolve = createAgencyResolver({ crosswalk: CROSSWALK, history: HISTORY, planIndex: PLAN_INDEX });
  assert.equal(resolve("Dpr-C").agency_id, "parks-and-recreation");
  assert.equal(resolve("DPRC").agency_id, "parks-and-recreation");
  assert.equal(resolve("Office Of Technology And Innovation").agency_id, "information-technology-and-telecommunications");
  assert.equal(resolve("Fire Department Of New York").agency_id, "fire-department");
  assert.equal(resolve("FIRE DEPARTMENT").agency_id, "fire-department");
});

test("discipline classification is deterministic and guards construction/goods false positives", () => {
  assert.equal(classifyDiscipline("Roofing System"), "Construction & Trades");
  assert.equal(classifyDiscipline({ short_title: "Installation of Cold Fluid Applied Reinforced Membrane Roofing System" }), "Construction & Trades");
  assert.equal(classifyDiscipline("Personal Safety System Rope Bag"), "Goods & Equipment");
  assert.equal(
    classifyDiscipline({
      short_title: "PERSONAL SAFETY SYSTEM ROPE BAG - ROUND 2",
      category: "Emergency Management Equipment and Supplies",
      industry: "Goods",
    }),
    "Goods & Equipment",
  );
  assert.equal(
    classifyDiscipline({ short_title: "PKWARE SOFTWARE SUPPORT AND MAINTENANCE", category: "Maintenance - Software", industry: "Professional Services" }),
    "Tech & IT",
  );
  assert.equal(
    classifyDiscipline({ short_title: "Computer Supplies and Equipment", industry: "Goods - IT Related" }),
    "Tech & IT",
  );
  assert.equal(
    classifyDiscipline({
      short_title: "Public Art Study on the New York City Draft Riots",
      category: "Miscellaneous Professional Services",
      industry: "Professional Services",
    }),
    "Design, Creative & Media",
  );
  assert.equal(
    classifyDiscipline({ short_title: "Specialty Investment Consultants", category_description: "Services (other than human services)" }),
    "Consulting & Prof. Services",
  );
  assert.equal(
    classifyDiscipline({ short_title: "Open-Ended Request for Proposals for Justice Involved Supportive Housing", category_description: "Human Services/Client Services" }),
    "Human Services",
  );
  assert.equal(classifyDiscipline({ short_title: "Office Supplies", category_description: "Goods" }), "Goods & Equipment");

  for (const input of ["Roofing System", "Personal Safety System Rope Bag", { short_title: "IT Consulting" }, {}]) {
    assert.ok(DISCIPLINES.includes(classifyDiscipline(input)));
  }
});

test("open City Record, PASSPort open, and FY27 plan counts reconcile exactly", () => {
  const built = buildFixture();
  const byId = new Map(built.agencies.map((agency) => [agency.agency_id, agency]));

  assert.equal(built.totals.open_cr, 8);
  assert.equal(built.totals.open_pp, 4);
  assert.equal(built.totals.open_total, 12);
  assert.equal(built.totals.open_total, 8 + 4);
  assert.equal(built.totals.planned_fy27.total, 39);
  assert.equal(built.totals.planned_fy27.ll63, 25);
  assert.equal(built.totals.planned_fy27.ll1_mwbe, 14);
  assert.equal(built.totals.planned_fy27.total, built.totals.planned_fy27.ll63 + built.totals.planned_fy27.ll1_mwbe);

  let openTotal = 0;
  let disciplinesTotal = 0;
  for (const agency of built.agencies) {
    assert.ok(DISCIPLINES.includes(Object.keys(agency.disciplines)[0]));
    assert.deepEqual(Object.keys(agency.disciplines).sort(), [...DISCIPLINES].sort());
    const disciplineSum = Object.values(agency.disciplines).reduce((sum, value) => sum + value, 0);
    assert.equal(agency.open_total, disciplineSum, agency.agency_id);
    assert.equal(agency.open_total, agency.open_cr + agency.open_pp, agency.agency_id);
    openTotal += agency.open_total;
    disciplinesTotal += disciplineSum;
  }
  assert.equal(openTotal, built.totals.open_total);
  assert.equal(disciplinesTotal, built.totals.open_total);
  assert.equal(
    Object.values(built.totals.disciplines).reduce((sum, value) => sum + value, 0),
    built.totals.open_total,
  );

  const parks = byId.get("parks-and-recreation");
  assert.equal(parks.open_cr, 3);
  assert.equal(parks.open_pp, 1);
  assert.equal(parks.open_total, 4);
  assert.equal(parks.disciplines["Construction & Trades"], 2);
  assert.equal(parks.disciplines["Goods & Equipment"], 1);
  assert.equal(parks.disciplines["Tech & IT"], 1);
  assert.equal(parks.notices_24m, 141);
  assert.equal(parks.median_window_days, 27);
  assert.equal(parks.pay_median_days, 72);
  assert.equal(parks.pay_state, "measured");

  const tech = byId.get("information-technology-and-telecommunications");
  assert.equal(tech.open_cr, 0);
  assert.equal(tech.open_pp, 2);
  assert.equal(tech.disciplines["Tech & IT"], 1);
  assert.equal(tech.disciplines["Goods & Equipment"], 1);
  assert.equal(tech.pay_median_days, null);
  assert.equal(tech.pay_state, "over_6_months");

  assert.equal(built.agencies.some((agency) => agency.agency_id === "community-boards"), false);
  assert.equal(built.sources.open_passport.state, "available");
  assert.equal(built.sources.open_passport.count, 4);
  assert.equal(built.sources.pay_speed.state, "available");
  assert.deepEqual(built.sources.pay_speed.excluded_agency_labels, ["Brooklyn Community Board # 14"]);
});

test("missing pay source stays unavailable with null medians rather than fabricated zeros", () => {
  const built = buildFixture({ firstPaymentTiming: null });
  for (const agency of built.agencies) {
    assert.equal(agency.pay_median_days, null);
    assert.equal(agency.pay_state, "unavailable");
    assert.equal(agency.pay_n, null);
    assert.equal(agency.pay_median_n, null);
  }
  assert.equal(built.sources.pay_speed.state, "unavailable");
  assert.equal(built.sources.pay_speed.agencies, null);
});

test("artifact schema validates, serialization is byte-stable, and size stays compact", () => {
  const built = buildFixture();
  assert.equal(built.schema, AGENCY_DEMAND_HIERARCHY_SCHEMA);
  assert.equal(built.as_of, "2026-12-19");
  assert.equal(built.generated_at, "2026-12-19T12:00:26.917Z");
  assert.equal(validateAgencyDemandHierarchy(built), true);
  const first = serializeAgencyDemandHierarchy(built);
  const second = serializeAgencyDemandHierarchy(buildFixture());
  assert.equal(first, second);
  assert.ok(Buffer.byteLength(first, "utf8") <= AGENCY_DEMAND_HIERARCHY_MAX_BYTES);
  assert.deepEqual(
    JSON.parse(first).disciplines ?? JSON.parse(first).discipline_names,
    JSON.parse(first).discipline_names,
  );
  const invalid = structuredClone(built);
  invalid.totals.open_total += 1;
  assert.throws(() => validateAgencyDemandHierarchy(invalid), /invalid agency demand hierarchy/);
});

test("committed artifact matches the builder from retained inputs and the registry contract", () => {
  const bytes = readFileSync(join(ROOT, DEMAND_HIERARCHY_PATH), "utf8");
  assert.ok(Buffer.byteLength(bytes, "utf8") <= AGENCY_DEMAND_HIERARCHY_MAX_BYTES);
  const committed = JSON.parse(bytes);
  assert.equal(committed.schema, AGENCY_DEMAND_HIERARCHY_SCHEMA);
  assert.equal(validateAgencyDemandHierarchy(committed), true);
  const rebuilt = serializeAgencyDemandHierarchy(buildFromRoot(ROOT));
  assert.equal(rebuilt, bytes);

  const registry = readJson("site/data/source_contracts.json");
  const artifact = registry.first_class_artifacts.find((entry) => entry.id === "agency-demand-hierarchy");
  assert.ok(artifact);
  assert.equal(artifact.public_artifact_path, DEMAND_HIERARCHY_PATH);
  assert.equal(artifact.owning_builder, "tools/build_agency_demand_hierarchy.mjs");
  assert.deepEqual(artifact.builder_command, ["node", "tools/build_agency_demand_hierarchy.mjs"]);
});

test("standing lists are flagged per open row and reconcile with totals with and without them", () => {
  const openWithStanding = {
    ...OPEN,
    count: OPEN.notices.length + 3,
    notices: [
      ...OPEN.notices,
      {
        request_id: "20261001099",
        agency_name: "Parks and Recreation",
        category_description: "Construction/Construction Services",
        short_title: "Parks General Construction PQL",
        selection_method_description: "Competitive Sealed Proposals/Pre-Qualified List",
        due_date: "2099-12-31T00:00:00.000",
      },
      {
        request_id: "20261001100",
        agency_name: "Fire Department",
        category_description: "Services (other than human services)",
        short_title: "Fire Consulting RFQ",
        selection_method_description: "Request for Qualifications",
        due_date: "2040-01-01T00:00:00.000",
      },
      {
        request_id: "20261001101",
        agency_name: "Parks and Recreation",
        category_description: "Construction/Construction Services",
        short_title: "Concrete Closing PQL Bid",
        selection_method_description: "Competitive Sealed Bids/Pre-Qualified List",
        due_date: "2027-02-01T00:00:00.000",
      },
    ],
  };
  const built = buildFixture({ openSolicitations: openWithStanding });
  assert.ok(built.standing_list_rule);
  assert.equal(typeof built.standing_list_rule.description, "string");
  assert.equal(built.totals.open_standing_cr, 2);
  assert.equal(built.totals.open_standing_pp, 0);
  assert.equal(built.totals.open_standing_total, 2);
  assert.equal(built.totals.open_closing_cr + built.totals.open_standing_cr, built.totals.open_cr);
  assert.equal(built.totals.open_closing_total + built.totals.open_standing_total, built.totals.open_total);
  assert.equal(built.open_rows.length, built.totals.open_total);
  const byId = new Map(built.open_rows.map((row) => [row.id, row]));
  assert.equal(byId.get("20261001099").standing_list, true);
  assert.equal(byId.get("20261001100").standing_list, true);
  assert.equal(byId.get("20261001101").standing_list, false);
  for (const discipline of DISCIPLINES) {
    assert.equal(
      built.totals.disciplines_without_standing[discipline] + built.totals.disciplines_standing[discipline],
      built.totals.disciplines[discipline],
    );
  }
});

test("24-month City Record award history reconciles per agency, discipline, and category", () => {
  const awardsFixture = {
    materialized_at: "2026-12-19T12:00:00.000Z",
    source_snapshot: { snapshot_date: "2026-12-19" },
    rows: [
      {
        request_id: "A1",
        start_date: "2026-06-01 00:00:00",
        agency_name: "Fire Department",
        type_of_notice_description: "Award",
        short_title: "Media Buying Services for Fire Safety Campaign",
        category_description: "Services (other than human services)",
        contract_amount: "2500000",
      },
      {
        request_id: "A2",
        start_date: "2025-02-15 00:00:00",
        agency_name: "Parks and Recreation",
        type_of_notice_description: "Award",
        short_title: "Playground Reconstruction Design Build",
        contract_amount: "4000000",
      },
      {
        request_id: "A3",
        start_date: "2023-01-10 00:00:00",
        agency_name: "Parks and Recreation",
        type_of_notice_description: "Award",
        short_title: "Outside 24-month window",
        contract_amount: "9999999",
      },
    ],
  };
  const built = buildFixture({ awardNotices: awardsFixture });
  assert.equal(built.sources.awards_24m.state, "available");
  assert.equal(built.totals.awards_24m.amount_basis, "award_notice_printed_amount");
  assert.match(built.totals.awards_24m.amount_label, /award notices/i);
  assert.match(built.totals.awards_24m.amount_label, /not payments/i);
  assert.equal(built.totals.awards_24m.count, 2);
  assert.equal(built.totals.awards_24m.amount_dollars, 6500000);
  assert.equal(built.totals.awards_24m.agencies, 2);
  assert.equal(built.totals.awards_24m.notices_with_category, 1);
  assert.equal(
    built.totals.awards_24m.by_category["Services (other than human services)"].count,
    1,
  );
  assert.equal(built.totals.awards_24m.by_discipline["Design, Creative & Media"].count, 1);
  assert.equal(built.totals.awards_24m.by_discipline["Construction & Trades"].count, 1);
  const fire = built.agencies.find((agency) => agency.agency_id === "fire-department");
  assert.equal(fire.awards_24m.count, 1);
  assert.equal(fire.awards_24m.amount_dollars, 2500000);
  assert.equal(fire.awards_24m.by_category["Services (other than human services)"].amount_dollars, 2500000);
});

test("committed inputs reconcile standing lists and show Creative & Media awards led by Health and Mental Hygiene", () => {
  const built = buildFromRoot(ROOT);
  assert.equal(built.totals.open_closing_total + built.totals.open_standing_total, built.totals.open_total);
  assert.equal(built.totals.open_closing_cr + built.totals.open_standing_cr, built.totals.open_cr);
  assert.ok(built.totals.open_standing_cr > 0);
  assert.equal(built.open_rows.length, built.totals.open_total);
  assert.equal(built.open_rows.filter((row) => row.standing_list).length, built.totals.open_standing_total);
  assert.ok(Buffer.byteLength(serializeAgencyDemandHierarchy(built), "utf8") <= AGENCY_DEMAND_HIERARCHY_MAX_BYTES);

  assert.equal(built.sources.awards_24m.state, "available");
  assert.ok(built.totals.awards_24m.count >= 6000);
  assert.ok(built.totals.awards_24m.by_discipline["Design, Creative & Media"].count >= 51);
  const creativeByAgency = built.agencies
    .map((agency) => ({
      id: agency.agency_id,
      count: agency.awards_24m?.by_discipline?.["Design, Creative & Media"]?.count || 0,
      amount: agency.awards_24m?.by_discipline?.["Design, Creative & Media"]?.amount_dollars || 0,
    }))
    .filter((entry) => entry.count > 0)
    .sort((left, right) => right.count - left.count || right.amount - left.amount);
  assert.equal(creativeByAgency[0].id, "health-and-mental-hygiene");
});

test("small purchase marker lists verified Checkbook labels, covers this FY and last, and omits agencies with no rows", async () => {
  const {
    SMALL_PURCHASE_METHOD_LABELS,
    summarizeSmallPurchases,
  } = await import("../tools/lib/checkbook_award_methods.mjs");

  const resolve = createAgencyResolver({ crosswalk: CROSSWALK, history: HISTORY, planIndex: PLAN_INDEX });
  const sampleRows = [
    { agency: "Department of Parks and Recreation", registration_fiscal_year: 2027, award_method: "SMALL PURCHASE - WRITTEN" },
    { agency: "Department of Parks and Recreation", registration_fiscal_year: 2027, award_method: "SMALL PURCHASE - UNDER $5,000" },
    { agency: "Department of Parks and Recreation", registration_fiscal_year: 2026, award_method: "M/WBE SMALL PURCHASE" },
    { agency: "Department of Parks and Recreation", registration_fiscal_year: 2026, award_method: "COMPETITIVE SEALED BIDDING" },
    { agency: "Department of Parks and Recreation", registration_fiscal_year: 2025, award_method: "SMALL PURCHASE - WRITTEN" },
    { agency: "Fire Department", registration_fiscal_year: 2027, award_method: "COMPETITIVE SEALED BIDDING" },
    { agency: "Brooklyn Community Board # 14", registration_fiscal_year: 2027, award_method: "SMALL PURCHASE - WRITTEN" },
  ];
  const summary = summarizeSmallPurchases({
    rows: sampleRows,
    snapshotDate: "2026-12-10",
    generatedAt: "2026-12-10T22:24:26.058Z",
    resolveAgency: resolve,
  });
  const built = buildFixture({ smallPurchases: summary });

  assert.deepEqual(built.small_purchase_rule.method_labels, [...SMALL_PURCHASE_METHOD_LABELS]);
  assert.deepEqual(built.sources.small_purchases.method_labels, [
    "M/WBE SMALL PURCHASE",
    "SMALL PURCHASE - UNDER $5,000",
    "SMALL PURCHASE - WRITTEN",
  ]);
  assert.equal(built.sources.small_purchases.snapshot_date, "2026-12-10");
  assert.deepEqual(built.sources.small_purchases.fiscal_years, [2026, 2027]);
  assert.equal(built.totals.small_purchases.contracts, 5);
  assert.equal(built.totals.small_purchases.count, 3);
  assert.equal(built.totals.small_purchases.share, 0.6);
  assert.equal(built.totals.small_purchases.source_date, "2026-12-10");

  const parks = built.agencies.find((agency) => agency.agency_id === "parks-and-recreation");
  assert.equal(parks.small_purchases.contracts, 4);
  assert.equal(parks.small_purchases.count, 3);
  assert.equal(parks.small_purchases.share, 0.75);

  const fire = built.agencies.find((agency) => agency.agency_id === "fire-department");
  assert.equal(fire.small_purchases.contracts, 1);
  assert.equal(fire.small_purchases.count, 0);
  assert.equal(fire.small_purchases.share, 0);

  // Agencies with no Checkbook rows in the window are omitted, not shown as zero.
  const oath = built.agencies.find((agency) => agency.agency_id === "administrative-trials-and-hearings");
  assert.equal(Object.hasOwn(oath, "small_purchases"), false);
  const oti = built.agencies.find((agency) => agency.agency_id === "information-technology-and-telecommunications");
  assert.equal(Object.hasOwn(oti, "small_purchases"), false);
});

test("committed hierarchy carries Checkbook small-purchase shares within the byte bound and omits unmeasured agencies", () => {
  const built = buildFromRoot(ROOT);
  assert.equal(built.sources.small_purchases.state, "available");
  assert.deepEqual(built.small_purchase_rule.method_labels, [
    "M/WBE SMALL PURCHASE",
    "SMALL PURCHASE - UNDER $5,000",
    "SMALL PURCHASE - WRITTEN",
  ]);
  assert.equal(built.sources.small_purchases.fiscal_years.length, 2);
  assert.ok(built.sources.small_purchases.snapshot_date);
  assert.ok(built.totals.small_purchases.contracts > 10000);
  assert.ok(built.totals.small_purchases.count > 5000);

  const withRows = built.agencies.filter((agency) => Object.hasOwn(agency, "small_purchases"));
  const withoutRows = built.agencies.filter((agency) => !Object.hasOwn(agency, "small_purchases"));
  assert.ok(withRows.length >= 40);
  assert.ok(withoutRows.length > 0);
  assert.equal(withRows.length, built.totals.small_purchases.agencies);
  assert.equal(
    withRows.reduce((sum, agency) => sum + agency.small_purchases.contracts, 0),
    built.totals.small_purchases.contracts,
  );
  assert.equal(
    withRows.reduce((sum, agency) => sum + agency.small_purchases.count, 0),
    built.totals.small_purchases.count,
  );
  for (const agency of withRows) {
    assert.ok(agency.small_purchases.contracts > 0, agency.agency_id);
    assert.ok(agency.small_purchases.share >= 0 && agency.small_purchases.share <= 1, agency.agency_id);
  }
  assert.ok(Buffer.byteLength(serializeAgencyDemandHierarchy(built), "utf8") <= AGENCY_DEMAND_HIERARCHY_MAX_BYTES);
});
