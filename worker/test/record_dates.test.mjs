import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DATED_TOOLS, OVERSIGHT_SOURCES, RECORD_KINDS, oversightKind, oldCopyNotice, recordDate, recordDatesForAnswer, withRecordDates } from "../../capabilities/record_dates.mjs";
import { MCP_TOOLS } from "../../capabilities/mcp_tool_declarations.mjs";
import { procurementSourceReadDates } from "../../tools/build_shared_procurement_read_model.mjs";
import { executeContractsBrowse } from "../../capabilities/contracts.mjs";
import { workerContractsBrowse } from "../src/contracts.mjs";
import { handleMcp } from "../src/mcp.mjs";
import { resetNoticeMirrorAsOfCacheForTests } from "../src/search.mjs";
import { CAPABILITY_TOOL_CASES, createRemoteMcpFixtureEnv } from "./remote_mcp_fixture.mjs";

const NOW = Date.parse("2026-12-29T06:00:00.000Z");
const dates = (tool, result, context = {}) => recordDatesForAnswer(tool, result, { nowMs: NOW, ...context })
  .map(({ kind, last_read_at: at, state }) => [kind, at, state]);

test("every connector tool that returns records says when they were last read", async () => {
  const record = MCP_TOOLS.filter((tool) => tool.outputSchema && tool.name !== "list_capability_gaps").map((tool) => tool.name);
  assert.deepEqual([...DATED_TOOLS].sort(), record.sort(), "name the kind of record a new tool answers from in capabilities/record_dates.mjs");
  for (const tool of MCP_TOOLS.filter(({ name }) => DATED_TOOLS.includes(name))) {
    assert.equal(tool.outputSchema.properties.record_dates.type, "array", tool.name);
  }
  for (const { name, arguments: args } of CAPABILITY_TOOL_CASES.filter((item) => item.name !== "get_contract")) {
    resetNoticeMirrorAsOfCacheForTests();
    const fixture = createRemoteMcpFixtureEnv();
    try {
      const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
        method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }), fixture.env);
      const { structuredContent: result, content } = (await response.json()).result;
      assert.ok(result.record_dates?.length, `${name} carries a date`);
      const behind = result.record_dates.filter((date) => date.state === "behind");
      if (behind.length) assert.ok(content[0].text.startsWith(`Out of date: ${behind[0].label}.`) && content[0].text.includes(behind[0].city_page), `${name} says so first`);
      else assert.doesNotMatch(content[0].text, /Out of date/, name);
    } finally { fixture.close(); }
  }
});

test("a kind of record is never allowed to be older than its source's own limit", () => {
  const contracts = new Map(JSON.parse(readFileSync(new URL("../../site/data/source_contracts.json", import.meta.url), "utf8"))
    .contracts.map((contract) => [contract.id, contract.freshness_contract]));
  for (const [id, kind] of Object.entries(RECORD_KINDS)) {
    if (!kind.source_contract_id) continue;
    assert.ok(contracts.has(kind.source_contract_id), `${id} names a registered source`);
    // A closed record has no limit of its own; the one given here is stricter.
    const { mode, max_stale_days: limit } = contracts.get(kind.source_contract_id) ?? {};
    assert.ok(mode === "historical" ? limit === null : kind.limit_days <= limit, `${id} allows ${kind.limit_days} days`);
  }
});

test("every source behind an oversight finding is dated, by a kind no looser than that source's own limit", () => {
  const model = JSON.parse(readFileSync(new URL("../../site/data/procurement_oversight_indicators.json", import.meta.url), "utf8"));
  const named = new Set(Object.values(model.indicators).flatMap(({ source_reads: reads }) => reads.sources).filter(({ read_on: on }) => on).map(({ source }) => source));
  assert.deepEqual([...named].filter((source) => !RECORD_KINDS[oversightKind(source)]), []);
  assert.equal(oversightKind("DEP bid results"), "oversight_bids", "the bid ledger names each agency");
  const limits = new Map(JSON.parse(readFileSync(new URL("../../site/data/source_contracts.json", import.meta.url), "utf8"))
    .contracts.map((contract) => [contract.id, contract.freshness_contract.max_stale_days]));
  for (const [source, contract] of Object.entries({
    "Checkbook NYC contracts": "checkbook-contracts", "Checkbook NYC payments": "checkbook-spending", "Checkbook NYC contract history": "checkbook-contracts",
    "City Record notices": "city-record", "City Record award notices": "ocp-recent-contract-awards", "Bid documents in PASSPort": "passport-public-rfx",
    "Federal and State exclusion lists": "nys-dol-contractor-registry", "Doing Business database": "doing-business-entities",
    "State, IRS, federal and campaign finance registers": "dos-active-entities", "Lobbying reports": "city-clerk-elobbyist", "City payroll": "citywide-payroll",
    "IRS nonprofit records": "irs-eo-bmf-ny", "Council discretionary funding": "council-expense-funding",
  })) assert.ok(RECORD_KINDS[OVERSIGHT_SOURCES[source]].limit_days <= limits.get(contract), source);
});

test("an oversight finding goes out of date when one of its sources is old, whatever day it was published", () => {
  const indicators = [
    { records_read: { "City Record notices": "2026-12-04", "Checkbook NYC payments": "2026-12-26", "Tax lots": "MapPLUTO 25v4" } },
    { records_read: { "Checkbook NYC contracts": "2026-12-25" } },
  ];
  assert.deepEqual(dates("get_procurement_oversight", { indicators, freshness: { as_of: "2026-12-04", published_on: "2026-12-29" } }), [
    ["oversight_notices", "2026-12-04", "behind"], ["oversight_contracts", "2026-12-25", "current"],
  ]);
});

test("audit recommendations and M/WBE reports are dated apart, so neither read hides the other", () => {
  const indicators = [
    { records_read: { "Comptroller audit recommendations": "2026-12-29" } },
    { records_read: { "M/WBE plans and reports": "2026-11-01" } },
  ];
  assert.deepEqual(dates("get_procurement_oversight", { indicators }), [
    ["oversight_audits", "2026-12-29", "current"], ["oversight_mwbe_reports", "2026-11-01", "behind"],
  ]);
});

test("a missed weekly read of Checkbook NYC shows, and older contract lists do not hide a fresh one", () => {
  const indicators = [
    { records_read: { "Checkbook NYC contract history": "2026-12-18" } },
    { records_read: { "Contracts and awards on CityScroll": "2026-12-27", "Checkbook NYC payments of fiscal year 2026": "closed year, read December 29, 2026" } },
  ];
  assert.deepEqual(dates("get_procurement_oversight", { indicators }), [
    ["oversight_contracts", "2026-12-18", "behind"], ["oversight_contract_lists", "2026-12-27", "current"],
  ]);
});

test("community board meetings read December 10 are behind, and the answer opens with the City's page", () => {
  const result = {
    availability: "complete", results: [], applied_filters: {},
    coverage: { sources: {
      city_record: { generated_at: "2026-12-28T13:04:17.307Z" },
      community_board: { generated_at: "2026-12-10T22:40:52.455Z" },
      nyc_legistar_events: { generated_at: "2026-12-28T08:00:09.123Z" },
    } },
  };
  assert.deepEqual(dates("browse_meetings", result), [
    ["hearings", "2026-12-28T13:04:17.307Z", "current"],
    ["community_board_meetings", "2026-12-10T22:40:52.455Z", "behind"],
    ["council_meetings", "2026-12-28T08:00:09.123Z", "current"],
  ]);
  const answer = withRecordDates({ content: [{ type: "text", text: "No meetings match." }], structuredContent: result },
    recordDatesForAnswer("browse_meetings", result, { nowMs: NOW }));
  assert.equal(answer.content[0].text, [
    `Out of date: Community board meetings. We last read these on December 10, 2026. Check the City's page: ${RECORD_KINDS.community_board_meetings.city_page}`,
    "No meetings match.",
    "Last read from the City: City Record hearings December 28, 2026; City Council meetings December 28, 2026.",
  ].join("\n\n"));
});

test("bid openings are dated by the agency read longest ago", () => {
  const read = (...days) => ({ availability: "complete", results: [], coverage: { sources: days.map((read_on) => ({ agency: "DOT", read_on })) } });
  assert.deepEqual(dates("browse_bid_openings", read("2026-12-29", "2026-12-20")), [["bid_openings", "2026-12-20", "behind"]]);
  assert.deepEqual(dates("browse_bid_openings", read("2026-12-29", "2026-12-28")), [["bid_openings", "2026-12-28", "current"]]);
  assert.deepEqual(dates("browse_bid_openings", read("2026-12-29", null)), [["bid_openings", null, "unknown"]]);
});

test("one board's meetings carry the day that board was last read", () => {
  const sources = { community_board: { generated_at: "2026-12-29T04:00:00.000Z" } };
  const row = { source_system: "community_board", source_receipt: { observed_at: "2026-11-13T14:16:52.000Z" } };
  assert.deepEqual(dates("browse_meetings", { applied_filters: { community_board: "manhattan-cb-11" }, results: [row], coverage: { sources } }),
    [["community_board_meetings", "2026-11-13T14:16:52.000Z", "behind"]]);
  assert.deepEqual(dates("get_meeting", {
    availability: "available", coverage: { source_system: "community_board", sources },
    meeting: { source_observation: { observed_at: "2026-11-13T14:16:52.000Z" } },
  }), [["community_board_meetings", "2026-11-13T14:16:52.000Z", "behind"]]);
});

test("organizations carry the date of each input", () => {
  assert.deepEqual(dates("browse_organizations", { freshness: { as_of: "2026-08-04", input_dates: [
    { id: "council-members", read_at: "2026-12-28T22:00:00.000Z" },
    { id: "community-board-places", read_at: "2026-12-15T04:53:48.612Z" },
    { id: "community-board-people", read_at: "2026-10-27" },
  ] } }), [
    ["council_members", "2026-12-28T22:00:00.000Z", "current"],
    // The boards are read once a month and their members once a week, so neither hides the other.
    ["community_boards", "2026-12-15T04:53:48.612Z", "current"],
    ["community_board_members", "2026-10-27", "behind"],
  ]);
});

test("a rebuilt contracts model keeps the day each source was read", () => {
  const read = procurementSourceReadDates({
    spine: { generated_at: "2026-12-29T05:58:57.699Z", sources: {
      passport_contracts: { population: { pulled_on: "2026-08-06" } },
      checkbook_contracts: { pulled_at: "2026-12-29T05:58:57.699Z" },
    } },
    awards: { materialized_at: "2026-12-29T05:26:03.923Z" },
    mta: { retrieval: { annual_contracts: "2026-08-28T15:58:00.000Z", cd_awards: "2026-08-28T15:59:00.000Z" } },
  });
  assert.equal(read.passport_public_contracts.generated_at, "2026-08-06");
  assert.equal(read.checkbook_contracts.generated_at, "2026-12-29T05:58:57.699Z");
  assert.equal(read.mta_cd_awards.generated_at, "2026-08-28T15:59:00.000Z");
  const envelopes = Object.fromEntries(Object.entries(read).map(([source, entry]) => [source, { ...entry, state: "observed" }]));
  assert.deepEqual(dates("get_contract", { availability: "available", contract: { coverage: { source_envelopes: {
    passport_public_contracts: envelopes.passport_public_contracts, checkbook_contracts: envelopes.checkbook_contracts,
    mta_cd_awards: { ...envelopes.mta_cd_awards, state: "not_published" },
  } } } }), [["passport_contracts", "2026-08-06", "behind"], ["registered_contracts", "2026-12-29T05:58:57.699Z", "current"]]);
});

test("payments on contract records are dated by the payments file they are looked up in", () => {
  const spine = { sources: { checkbook_spending: { pulled_at: "2026-08-11T00:00:00.000Z" } } };
  const read = procurementSourceReadDates({ spine, analyticsPayments: { snapshot_date: "2026-12-10T11:18:47.150Z", generated_at: "2026-12-29T05:00:00.000Z" } });
  assert.equal(read.checkbook_spending.generated_at, "2026-12-10T11:18:47.150Z");
});

test("Board of Standards and Appeals hearings carry the day their calendar was read", () => {
  const at = (generatedAt) => dates("browse_meetings", { coverage: { sources: { bsa_calendar: { available: true, generated_at: generatedAt } } } });
  assert.deepEqual(at("2026-12-16T03:06:15.842Z"), [["standards_appeals_hearings", "2026-12-16T03:06:15.842Z", "behind"]]);
  assert.deepEqual(at("2026-12-28T06:00:00.000Z"), [["standards_appeals_hearings", "2026-12-28T06:00:00.000Z", "current"]]);
});

test("a date that is not a date is unknown, not current", () => {
  assert.equal(recordDate("agencies", "12796|2026-08-06T00:00:00Z", { nowMs: NOW }).state, "unknown");
});

test("a search that finds nothing says how old the copies it looked in are", () => {
  const lens = (id, count, at, state = "empty") => ({ lens: id, matched_count: count, as_of: at, state });
  const search = (...lenses) => dates("search_federated", { coverage: { by_lens: Object.fromEntries(lenses.map((entry) => [entry.lens, entry])) } });
  assert.deepEqual(search(lens("consultations", 0, "2026-09-14T00:00:00.000Z"), lens("exams", 0, "2026-11-01", "out_of_scope")),
    [["consultations", "2026-09-14", "behind"]]);
  assert.deepEqual(search(lens("consultations", 0, "2026-09-14T00:00:00.000Z"), lens("exams", 2, "2026-12-23", "matched")),
    [["exams", "2026-12-23", "behind"]]);
  // The City's last change is not the day we read the schedule.
  const exams = { coverage: { by_lens: { exams: lens("exams", 2, "2026-12-23", "matched") } } };
  const files = (day) => Object.fromEntries(["exam-schedule-history", "exam-notice-details", "exam-notice-fees"].map((id) => [id, { checked_at: day }]));
  assert.deepEqual(dates("search_federated", exams, { examsReadOn: "2026-12-28", sourceChecks: files("2026-12-29") }), [["exams", "2026-12-28", "current"]]);
  // Each file behind the exam pages counts, and one with no day of its own leaves the answer undated.
  assert.deepEqual(dates("search_federated", exams, { examsReadOn: "2026-12-28", sourceChecks: { ...files("2026-12-28"), "exam-notice-details": { checked_at: "2026-08-03" } } }), [["exams", "2026-08-03", "behind"]]);
  assert.deepEqual(dates("search_federated", exams, { examsReadOn: "2026-12-28" }), [["exams", null, "unknown"]]);
  const lots = { coverage: { by_lens: { parcels: lens("parcels", 1, "2026-12-28T07:00:00Z", "matched") } } };
  assert.deepEqual(dates("search_federated", lots, { sourceChecks: { "city-garden-lots": { checked_at: "2026-12-29T01:00:00Z", publisher_changed_at: "2025-09-17T19:32:38Z" } } }), [["parcels", "2026-12-28T07:00:00Z", "current"]]);
  assert.deepEqual(dates("search_federated", lots), [["parcels", null, "unknown"]]);
  // A code the City has not changed since December 14 is dated by the day it was last asked.
  const code = { coverage: { by_lens: { legal_code: lens("legal_code", 1, "2026-12-20T00:39:28Z", "matched") } } };
  assert.deepEqual(dates("search_federated", code), [["legal_code", "2026-12-20T00:39:28Z", "behind"]]);
  const asked = { checked_at: "2026-12-28T16:25:00.000Z", publisher_changed_at: "2026-12-14T10:00:00.000Z" };
  assert.deepEqual(dates("search_federated", code, { sourceChecks: { "legal-code": asked } }), [["legal_code", "2026-12-28T16:25:00.000Z", "current"]]);
});

test("a day without an hour lasts until midnight in New York", () => {
  const at = (now) => recordDate("oversight_notices", "2026-12-27", { nowMs: Date.parse(now) }).state;
  assert.equal(at("2026-12-30T04:59:00Z"), "current");
  assert.equal(at("2026-12-30T05:01:00Z"), "behind");
});

test("a source can say it is behind before its limit, and never that it is current after it", () => {
  const exams = (checked, stale) => dates("browse_exams", { source_check: { checked_on: "2026-12-29", oldest_file_read_on: checked, stale } })[0][2];
  assert.deepEqual([exams("2026-12-28", true), exams("2026-12-28", false), exams("2026-12-20", false)], ["behind", "current", "behind"]);
  const land = (as_of, stale) => dates("get_land_project", { project: { freshness: { population: "warehouse_floor", as_of, stale } } })[0][2];
  assert.deepEqual([land("2026-12-28T12:00:00Z", true), land("2026-12-10T23:16:39Z", false)], ["behind", "behind"]);
});

test("a list of registered contracts is dated by the day its source was read, not the day it was built", async () => {
  const result = await executeContractsBrowse(workerContractsBrowse({

    ANALYTICAL_PROJECTION: { rows: [], generated_at: "2026-12-29T05:28:29.114Z", source_population: { observed_at: "2026-11-01T04:00:00.000Z" } },
  }), { population: "registered", limit: 1 });
  assert.deepEqual(dates("browse_contracts", result), [["contract_totals", "2026-11-01T04:00:00.000Z", "behind"]]);
});

test("a read recorded by day alone keeps its day", () => {
  // City consultations were last read September 14. The file stores that as midnight UTC, which is still September 13 in New York.
  const date = recordDate("consultations", "2026-09-14T00:00:00.000Z", { nowMs: Date.parse("2026-12-29T08:50:00Z") });
  assert.equal(date.last_read_at, "2026-09-14");
  assert.match(oldCopyNotice([date]), /September 14, 2026/);
  assert.equal(recordDate("payments", "2026-12-29T04:35:39.293Z").last_read_at, "2026-12-29T04:35:39.293Z");
});

test("single-row contract sources like NYCHA still report their read date", () => {
  const result = {
    availability: "complete",
    results: [],
    coverage: {
      sources: {
        checkbook_nycha_contracts: { row_count: 1, generated_at: "2026-12-29T00:00:00.000Z" },
      },
    },
  };
  assert.deepEqual(dates("browse_contracts", result), [["nycha_contracts", "2026-12-29", "current"]]);
});
