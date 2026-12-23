import assert from "node:assert/strict";
import test from "node:test";

import { parseLobbySubjects } from "../entity_resolution/officials/lobby_subjects.mjs";
import { parseTypedLobbyTargets } from "../entity_resolution/officials/lobby_targets.mjs";
import { resolveAgencyIdentity } from "../site/agency_identity.mjs";
import { buildLobbyingFilings } from "../tools/lib/lobbying_filings.mjs";

const COUNCIL_MEMBER = "NYC Council Members Julie Menin - District No. 5";
const COUNCIL_STAFF = "NYC Council - Committee Staff  Paul Scimone";
const DEP = "Environmental Protection, Department of (DEP)  Albert Kramer";
const HRA = "Human Resources Administration/Department of Social Services (HRA)  Mark Neal";
const UNKNOWN_AGENCY = "Fictional Department (ZXYZ)  Jane Doe";

test("publisher target formats preserve the printed segment and named person", () => {
  assert.deepEqual(parseTypedLobbyTargets([COUNCIL_MEMBER, COUNCIL_STAFF, DEP, HRA].join(";\n")), [
    { kind: "council_member", display: COUNCIL_MEMBER, person: "Julie Menin", district: 5 },
    { kind: "council_staff", display: COUNCIL_STAFF, person: "Paul Scimone" },
    {
      kind: "agency", display: DEP, short_name: "DEP", person: "Albert Kramer",
      agency: { canonical_id: "environmental-protection", canonical_name: "Environmental Protection" },
    },
    {
      kind: "agency", display: HRA, short_name: "HRA", person: "Mark Neal",
      agency: { canonical_id: "human-resources-administration", canonical_name: "Human Resources Administration" },
    },
  ]);
});

test("unnamed, conflicting and unknown targets keep only supported facts", () => {
  assert.deepEqual(parseTypedLobbyTargets(" ;; N/A; NYC Council Members; Mayor Jane Roe; " + UNKNOWN_AGENCY), [
    { kind: "unresolved", display: "N/A" },
    { kind: "council_member", display: "NYC Council Members" },
    { kind: "other_official", display: "Mayor Jane Roe", person: "Jane Roe" },
    { kind: "unresolved", display: UNKNOWN_AGENCY, short_name: "ZXYZ", person: "Jane Doe", agency_shaped: true },
  ]);
  assert.equal(parseTypedLobbyTargets("Department of Buildings (DEP)")[0].kind, "unresolved");
  assert.equal(parseTypedLobbyTargets("Department of City Planning")[0].agency.canonical_id, "city-planning");
  assert.equal(parseTypedLobbyTargets("Department of Buildings (DOB)")[0].person, undefined);
  assert.deepEqual(parseTypedLobbyTargets(null), []);
});

test("filing short names resolve to established identities", () => {
  const aliases = {
    DYCD: "youth-and-community-development", DOHMH: "health-and-mental-hygiene",
    HRA: "human-resources-administration", DSS: "department-of-social-services", DHS: "homeless-services",
    ACS: "administration-for-childrens-services", DFTA: "aging", DCAS: "citywide-administrative-services",
    DDC: "design-and-construction", DEP: "environmental-protection", DCP: "city-planning", DOE: "education",
    DoITT: "information-technology-and-telecommunications", OTI: "information-technology-and-telecommunications",
    "DOITT/OTI": "information-technology-and-telecommunications",
    HPD: "housing-preservation-and-development", SBS: "small-business-services", DCLA: "cultural-affairs",
    DPR: "parks-and-recreation", MOCJ: "mayors-office-of-criminal-justice", MOCS: "mayors-office-of-contract-services",
    OMB: "management-and-budget", EDC: "economic-development-corporation", NYCHA: "housing-authority",
    "H+H": "nyc-health-hospitals", SCA: "school-construction-authority", TLC: "taxi-and-limousine-commission",
    DSNY: "sanitation", FDNY: "fire-department", NYPD: "police-department", DOB: "buildings",
    DOC: "correction", DOF: "finance", DOI: "investigation", DCWP: "consumer-and-worker-protection",
    LPC: "landmarks-preservation-commission", BIC: "business-integrity-commission", Law: "law-department",
  };
  for (const [alias, id] of Object.entries(aliases)) {
    const agency = resolveAgencyIdentity(alias, { lobbyingShortNames: true });
    assert.equal(agency.matched, true, alias);
    assert.equal(agency.canonical_id, id, alias);
  }
});

test("activities use nine stable keys and preserve commas and dashes in details", () => {
  const cases = [
    ["Budget", "budget", "Libraries, parks and pools"],
    ["Procurement", "procurement", "RFP 123-45"],
    ["Local Legislation", "local_legislation", "Intro 101"],
    ["Determination regarding real property", "real_property", "1 Main St, Queens"],
    ["Determination of Board or Commission", "board_or_commission", "Vote 6"],
    ["Rule", "rule", "Proposed amendment"],
    ["Resolution", "resolution", "Res. 15"],
    ["State Issue", "state_issue", "Funding"],
    ["City Council Oversight Hearing", "oversight_hearing", "Library hours"],
  ];
  assert.deepEqual(
    parseLobbySubjects(cases.map(([label, , detail]) => label + " - " + detail).join(", ")),
    cases.map(([, key, detail]) => ({ key, detail })),
  );
  assert.deepEqual(parseLobbySubjects("Budget - Libraries, Federal Issue - Grants, Rule - Hours"), [
    { key: "budget", detail: "Libraries" },
    { key: "rule", detail: "Hours" },
  ]);
  assert.deepEqual(parseLobbySubjects("N/A"), []);
});

test("the build keeps both sets of classifications and rolls up retained filings", () => {
  const rows = [
    {
      client_name: "Example Organization", report_year: "2025", period: "1",
      registration_id: "10", periodic_id: "20",
      lobbyist_targets: "Department of City Planning", lobbyist_activities: "Rule - Superseded text",
    },
    {
      client_name: "Example Organization", report_year: "2025", period: "1",
      registration_id: "10", periodic_id: "21",
      lobbyist_targets: DEP + "; " + COUNCIL_MEMBER,
      periodic_targets: DEP + "; " + UNKNOWN_AGENCY,
      lobbyist_activities: "Budget - Libraries, Procurement - RFP 123-45",
      periodic_activities: "Budget - Capital",
    },
    {
      client_name: "Example Organization", report_year: "2026",
      lobbyist_targets: "N/A", lobbyist_activities: "N/A", periodic_activities: "State Issue - Grants",
    },
    {
      client_name: "Staff Only", report_year: "2026", periodic_targets: COUNCIL_STAFF + "; NYC Council Members",
    },
  ];
  const { manifest, files, index } = buildLobbyingFilings({
    rows, sourceRowCount: rows.length, asOf: "2026-12-22T12:00:00.000Z",
  });
  assert.equal(manifest.filings_kept, 3);
  assert.deepEqual(manifest.target_coverage, {
    agency_resolved: 2, agency_unresolved: 1, unresolved: 2,
    agency_shaped: 3, agency_resolved_share: 2 / 3,
  });
  const client = index.find((row) => row.display_name === "Example Organization");
  assert.deepEqual(client.agency_ids, ["environmental-protection"]);
  assert.equal(client.council_members_named, true);
  assert.deepEqual(client.subjects_by_year, { 2025: ["budget", "procurement"], 2026: ["state_issue"] });
  assert.equal(index.find((row) => row.display_name === "Staff Only").council_members_named, false);

  const [filed, unavailable] = JSON.parse(files.get(client.shard)).organizations[client.org_key];
  assert.equal(filed.lobbyist_targets, rows[1].lobbyist_targets);
  assert.equal(filed.lobbyist_activities, rows[1].lobbyist_activities);
  assert.deepEqual(filed.lobbyist_typed_targets.map(({ kind }) => kind), ["agency", "council_member"]);
  assert.deepEqual(filed.periodic_typed_targets.map(({ kind }) => kind), ["agency", "unresolved"]);
  assert.deepEqual(filed.lobbyist_subjects, [
    { key: "budget", detail: "Libraries" },
    { key: "procurement", detail: "RFP 123-45" },
  ]);
  assert.deepEqual(filed.periodic_subjects, [{ key: "budget", detail: "Capital" }]);
  assert.deepEqual(unavailable.lobbyist_typed_targets, [{ kind: "unresolved", display: "N/A" }]);
  assert.deepEqual(unavailable.lobbyist_subjects, []);
  assert.deepEqual(unavailable.periodic_typed_targets, []);
});

test("agency resolution share is unavailable without any agency-shaped targets", () => {
  const { manifest } = buildLobbyingFilings({
    rows: [{ lobbyist_targets: "N/A" }], sourceRowCount: 1, asOf: "2026-12-22T12:00:00.000Z",
  });
  assert.equal(manifest.target_coverage.agency_shaped, 0);
  assert.equal(manifest.target_coverage.agency_resolved_share, null);
});
