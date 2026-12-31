import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { RECORD_KINDS, recordDate, recordDatesForAnswer } from "../../capabilities/record_dates.mjs";
import { BUILT_COPIES, RECORD_DATE_READINGS, ROW_INPUTS, SITE_BUILD_ONLY, SOURCE_CHECKS, SOURCE_CHECKS_PATH, UNDATED_BUILT_COPIES } from "../../capabilities/record_date_readings.mjs";
import { MCP_TOOLS } from "../../capabilities/mcp_tool_declarations.mjs";
import { handleRecordDatesPage, readRecordDates, recordDateRows, renderRecordDatesPage } from "../../site/record_dates_page.mjs";
import { GROUP_REQUIRED_MEMBERS, SERVED_PATH_TARGETS } from "../src/lib/data_plane_production_head.mjs";
import { callTool } from "../src/mcp.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";
import { handleRecordDates, readBuiltFile, readPublishedFile } from "../src/record_dates.mjs";
import { createRemoteMcpFixtureEnv } from "./remote_mcp_fixture.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";
import { committedPayrollTitleMartFloor } from "../src/lib/payroll_title_mart_kv.mjs";

// A date read from the live site would change under these tests.
globalThis.fetch = async (url) => { throw new Error(`a test asked the network for ${url}`); };

const pageRequest = new Request("https://cityscroll.org/data-health/");
const committedPath = (path) => new URL(`../../site${path}`, import.meta.url);
const committedFile = async (path) => JSON.parse(readFileSync(committedPath(path), "utf8"));
const oneCopy = async () => null;
const rowsOf = (html) => [...html.matchAll(/data-record-kind="([^"]+)" data-state="([^"]+)"/g)].map(([, kind, state]) => [kind, state]);

test("the page shows the dates the connector tools and release heads return, and nothing else", async () => {
  const fixture = createRemoteMcpFixtureEnv();
  try {
    const served = await readRecordDates((url) => handleRecordDates(new Request(url), fixture.env, { nowMs: Date.parse("2026-12-29T18:00:00Z"), readFile: committedFile, readBuilt: oneCopy }));
    let compared = 0;
    let groupCompared = 0;
    for (const reading of RECORD_DATE_READINGS) {
      if (reading.group || reading.datasets) {
        for (const kind of reading.kinds) {
          const row = served.find((candidate) => candidate.kind === kind);
          if (ROW_INPUTS[kind]) continue; // Dated by the file it is built into, which has its own test.
          assert.ok(row?.last_read_at, `${reading.id} ${kind} carries a release-head date`);
          assert.equal(row.state, "current", `${reading.id} ${kind} is current in fixture`);
          groupCompared += 1;
        }
        continue;
      }
      if (reading.files) {
        for (const kind of reading.kinds) {
          const row = served.find((candidate) => candidate.kind === kind);
          assert.ok(row?.last_read_at || row?.inputs || !existsSync(committedPath(reading.files[kind].path)), `${kind} says when its file was read`);
        }
        continue;
      }
      if (reading.pageFiles) {
        for (const kind of reading.kinds) assert.ok(served.find((candidate) => candidate.kind === kind)?.last_read_at, `${kind} is dated by its page's files`);
        continue;
      }
      if (reading.store) {
        assert.ok(served.find(({ kind }) => kind === reading.kinds[0])?.last_read_at, reading.id);
        continue;
      }
      const answer = await callTool(fixture.env, pageRequest, reading.tool, { ...reading.arguments }).catch(() => null);
      for (const date of answer?.structuredContent?.record_dates || []) {
        assert.equal(served.find((row) => row.kind === date.kind)?.last_read_at, date.last_read_at, `${reading.tool} ${date.kind}`);
        compared += 1;
      }
    }
    assert.ok(compared >= 10, `${compared} tool dates compared`);
    assert.ok(groupCompared >= 10, `${groupCompared} release-head dates compared`);
  } finally { fixture.close(); }
});

test("every reading asks a valid tool or release group and lists kinds no other reading lists", () => {
  const kinds = RECORD_DATE_READINGS.flatMap((reading) => reading.kinds);
  assert.equal(new Set(kinds).size, kinds.length);
  for (const reading of RECORD_DATE_READINGS) {
    if (reading.group) {
      assert.equal(typeof reading.group, "string", reading.id);
      assert.ok(Object.keys(reading.members || {}).length > 0, `${reading.id} names release members`);
      assert.deepEqual(reading.kinds, Object.values(reading.members), `${reading.id} kinds match members`);
    } else if (reading.datasets) {
      assert.deepEqual(reading.kinds, Object.values(reading.datasets), `${reading.id} kinds match datasets`);
    } else if (reading.files) {
      assert.deepEqual(reading.kinds, Object.keys(reading.files), `${reading.id} kinds match files`);
    } else if (reading.pageFiles) {
      assert.deepEqual(reading.kinds, Object.keys(reading.pageFiles), `${reading.id} kinds match files`);
    } else if (reading.registers) {
      assert.deepEqual(reading.kinds, Object.keys(reading.registers), `${reading.id} kinds match registers`);
    } else if (!reading.store) {
      const tool = MCP_TOOLS.find(({ name }) => name === reading.tool);
      assert.ok(tool, reading.tool);
      for (const name of Object.keys(reading.arguments)) assert.ok(tool.inputSchema.properties[name], `${reading.tool} takes ${name}`);
    }
    for (const kind of reading.kinds) assert.ok(RECORD_KINDS[kind], kind);
  }
});

test("a register states when we checked it and when its publisher last changed it", async () => {
  const nowMs = Date.parse("2027-01-12T15:00:00Z");
  const checked = "2027-01-12T13:10:00.000Z";
  const registers = {
    // Unchanged since 2021, and checked this morning.
    council_funding: { checked_at: checked, publisher_changed_at: "2021-04-20T15:26:22.000Z", read_at: "2026-12-30T13:10:00.000Z" },
    // Its publisher changes it daily, and we read it once a week.
    state_corporations: { checked_at: checked, publisher_changed_at: "2027-01-12T09:00:00.000Z", read_at: "2027-01-07T13:10:00.000Z" },
    // Newer at its publisher, and more than a week behind.
    lobbying: { checked_at: checked, publisher_changed_at: "2027-01-02T09:00:00.000Z", read_at: "2026-12-30T13:10:00.000Z" },
    // The check itself was missed.
    tax_lots: { checked_at: "2027-01-08T13:10:00.000Z", publisher_changed_at: "2026-11-23T23:27:26.000Z", read_at: "2026-12-30T13:10:00.000Z" },
    state_debarred: { checked_at: "2027-01-11T13:10:00.000Z", publisher_changed_at: null, read_at: "2027-01-11T13:10:00.000Z", problem: { on: checked, blocked: true, reason: "HTTP 403" } },
  };
  const served = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=registers"), {}, { nowMs, readBuilt: oneCopy, readFile: async (path) => path === "/data/register-reads.json" && { registers } });
  assert.equal(served.status, 200);
  const { record_dates: dates } = await served.json();
  const stateOf = (name) => dates.find(({ kind }) => kind === `register_${name}`).state;
  assert.deepEqual(["council_funding", "state_corporations", "lobbying", "tax_lots", "state_debarred", "payroll"].map(stateOf), ["current", "current", "behind", "behind", "current", "unknown"]);
  const text = renderRecordDatesPage(recordDateRows(dates)).replace(/<br>/g, " ").replace(/<[^>]+>/g, "");
  assert.match(text, /Checked January 12, 2027 The publisher last changed it April 20, 2021\./);
  assert.match(text, /last changed it January 12, 2027\. Our copy is from January 7, 2027\. We read this file at most once a week\./);
  assert.match(text, /does not say when it last changed\. The publisher blocked automated reading on January 12, 2027\. Our copy is from January 11, 2027\./);
  // With nothing published yet, every register is listed as unchecked.
  const missing = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=registers"), {}, { nowMs, readBuilt: oneCopy, readFile: async () => null });
  assert.equal(missing.status, 503);
});

test("out-of-date records come first, then unchecked, then current, each with the City's page", async () => {
  const rows = recordDateRows([
    { kind: "notices", last_read_at: "2026-12-29T13:02:08.231Z", state: "current" },
    { kind: "exams", last_read_at: null, state: "unknown" },
    { kind: "community_board_meetings", last_read_at: "2026-12-10T22:40:52.455Z", state: "behind" },
  ]);
  const html = renderRecordDatesPage(rows);
  assert.deepEqual(rowsOf(html), [["community_board_meetings", "behind"], ["exams", "unknown"], ["notices", "current"]]);
  assert.match(html, /1 of 3 kinds of record is out of date, listed first/);
  assert.match(html, /December 10, 2026<\/time>/);
  for (const row of rows) assert.ok(html.includes(`href="${row.city_page}"`) && html.includes(row.city_updates));
});

test("a date that cannot be read is shown as unchecked, never left out, and is not kept", async () => {
  const fetchImpl = async (url) => {
    const id = new URL(url).searchParams.get("of");
    if (id === "exams") throw new Error("no answer");
    if (id === "rules") return new Response("{}", { status: 503 });
    const reading = RECORD_DATE_READINGS.find((candidate) => candidate.id === id);
    return Response.json({ record_dates: reading.kinds.map((kind) => ({ kind, last_read_at: "2026-12-29", state: "current" })) });
  };
  const response = await handleRecordDatesPage(pageRequest, { fetchImpl });
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.headers.get("cache-control"), /s-maxage/);
  const rows = rowsOf(await response.text());
  assert.deepEqual(rows.filter(([, state]) => state === "unknown").map(([kind]) => kind).sort(), ["exams", "rules"]);
  assert.equal(rows.length, RECORD_DATE_READINGS.flatMap((reading) => reading.kinds).length);
});

test("every release a row is dated by belongs to the group that is asked for it", () => {
  for (const { id, group, members } of RECORD_DATE_READINGS.filter((reading) => reading.group)) {
    assert.deepEqual(Object.keys(members).filter((member) => !GROUP_REQUIRED_MEMBERS[group]?.includes(member)), [], id);
  }
});

test("a row built from several sources is as old as the oldest, and each source is held to its own schedule", async () => {
  const nowMs = Date.parse("2026-12-31T18:00:00Z");
  const rowAt = async (day, checks = { "agency-lobbying-funding": { checked_at: "2026-12-31T02:34:47.656Z", publisher_changed_at: "2026-12-01T17:35:16.000Z" } }, readBuilt = oneCopy) => {
    const env = vendorPaymentsDataPlane({ payments: false, releases: { "agency-lobbying-funding": "20261231T015426Z-9ebf24b3285c" } });
    const readFile = async (path) => (path === "/data/city-table-checks.json" ? { checks } : path === "/data/agency_lobbying_funding_by_agency.json" ? { agencies: { parks: { as_of: day } } } : null);
    const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=background-files"), env, { nowMs, readFile, readBuilt });
    return (await response.json()).record_dates.find(({ kind }) => kind === "council_funding");
  };
  // The dates the file served on December 31, 2026. The lobbying table was asked that morning; the other two are read weekly.
  const served = { lobbying: "2026-12-25", council_funding: "2026-12-25", awards: "2026-12-24" };
  const row = await rowAt(served);
  assert.deepEqual([row.last_read_at, row.state], ["2026-12-24", "current"]);
  assert.match(renderRecordDatesPage(recordDateRows([row])), /Built from Lobbying reports \(December 30, 2026\), Council funding list \(December 25, 2026\), Contract awards \(December 24, 2026\)\./);
  // Only one source is past its own limit, and it is enough.
  assert.equal((await rowAt({ ...served, awards: "2026-12-20" })).state, "behind");
  assert.equal((await rowAt(served, {})).state, "behind", "the daily source was not asked");
  // A source with no day of its own leaves the row unchecked, even when the rest are fresh.
  const undated = await rowAt({ ...served, awards: undefined });
  assert.deepEqual([undated.last_read_at, undated.state], [null, "unknown"]);
  const shown = renderRecordDatesPage(recordDateRows([undated])).split("<tr ").find((part) => part.includes('data-record-kind="council_funding"'));
  assert.match(shown, /Not known<br>Built from Lobbying reports \(December 30, 2026\), .*Contract awards \(no date yet\)\..*Could not check/s);
  assert.doesNotMatch(shown, /<time/);
  // The site build holds an older copy: each source takes its older day, and the page is named as the one behind.
  const page = { agencies: { parks: { as_of: { ...served, awards: "2026-12-10" } } } };
  const twice = await rowAt(served, undefined, async (path) => (path === "/data/agency_lobbying_funding_by_agency.json" ? page : null));
  assert.deepEqual([twice.last_read_at, twice.state, twice.newer_copy], ["2026-12-10", "behind", { behind: "page", read_at: "2026-12-24" }]);
});

test("no source of a row is held to a looser limit than the schedule it is read on", () => {
  for (const [kind, { path, inputs }] of Object.entries(ROW_INPUTS)) {
    assert.ok(RECORD_KINDS[kind] && path.startsWith("/data/") && inputs.length > 1, kind);
    assert.ok(inputs.some((input) => input.read_every_hours === RECORD_KINDS[kind].read_every_hours), `${kind} is still held to its own limit`);
    assert.ok(inputs.every((input) => [24, 168].includes(input.read_every_hours)), kind);
  }
});

test("a board we cannot read is named beside the date, with the refusal and the day of our copy", async () => {
  const reads = { oldest_read_at: "2026-12-31T04:43:09Z", boards_read: 58, not_read: [{ board: "Manhattan Community Board 5", copy_from: "2026-01-17T21:49:15.000Z", measured_at: "2026-12-31T05:26:50.000Z", reason: "an anti-bot check" }] };
  const nowMs = Date.parse("2026-12-31T06:00:00Z");
  const dated = "2026-12-31T04:43:09Z";
  const model = { sources: { community_board: { generated_at: dated, reads }, city_record: { generated_at: dated }, nyc_legistar_events: { generated_at: dated } } };
  const readings = { readFile: async (path) => (path === "/data/shared_meeting_read_model.json" ? model : null), readBuilt: async () => null };
  const answered = async (at) => (await (await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=meetings"), {}, { nowMs: at, ...readings })).json()).record_dates
    .filter(({ kind }) => kind === "community_board_meetings");
  const html = renderRecordDatesPage(recordDateRows(await answered(nowMs)));
  assert.deepEqual(rowsOf(html), [["community_board_meetings", "current"]]);
  // A refusal measured more than a week ago no longer excuses the board, so its old copy dates the row.
  const [lapsed] = await answered(nowMs + 8 * 86_400_000);
  assert.deepEqual([lapsed.last_read_at, lapsed.state], ["2026-01-17T21:49:15.000Z", "behind"]);
  assert.match(html, /Not counting Manhattan Community Board 5: its site answered with an anti-bot check on December 31, 2026\. Our copy is from January 17, 2026\./);
});

test("an answer that dates every kind of organization leaves no row unchecked", async () => {
  const { kinds } = RECORD_DATE_READINGS.find(({ id }) => id === "organizations");
  const inputs = ["council-members", "council-committees", "agencies", "vendors", "community-board-places", "community-board-people", "community-board-committees", "appointments"];
  const dates = recordDatesForAnswer("browse_organizations", { freshness: { input_dates: inputs.map((id) => ({ id, read_at: "2026-12-30" })) } }, { nowMs: Date.parse("2026-12-30T18:00:00Z") });
  assert.deepEqual(dates.map(({ kind }) => kind).sort(), [...kinds].sort());
});

test("a kind the answer leaves out is listed as unchecked", async () => {
  const rows = await readRecordDates(async (url) => {
    const reading = RECORD_DATE_READINGS.find(({ id }) => id === new URL(url).searchParams.get("of"));
    const kinds = reading.id === "meetings" ? reading.kinds.slice(1) : reading.kinds;
    return Response.json({ record_dates: kinds.map((kind) => ({ kind, last_read_at: "2026-12-29", state: "current" })) });
  });
  assert.deepEqual(rows.filter(({ state }) => state === "unknown").map(({ kind }) => kind), ["community_board_meetings"]);
});

test("City property actions are dated by our reading, beside the day the City Record last changed", async () => {
  const at = async (acquired) => (await (await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=property-actions"), {}, {
    nowMs: Date.parse("2027-01-04T15:00:00Z"),
    readBuilt: oneCopy,
    readFile: async (path) => (path === "/data/property_domain_observations.json" ? { acquired_at: acquired, source_generated_at: "2026-12-31T13:34:14.000Z" } : null),
  })).json()).record_dates[0];
  // A long weekend at the publisher is not a stopped job.
  const read = await at("2027-01-04T12:38:50.292Z");
  assert.deepEqual([read.last_read_at, read.state, read.register.publisher_changed_at], ["2027-01-04T12:38:50.292Z", "current", "2026-12-31T13:34:14.000Z"]);
  assert.equal((await at("2027-01-01T12:38:50.292Z")).state, "behind");
});

test("the dates address refuses a reading it does not know and never caches a failure", async () => {
  const ask = (id, call, readHead) => handleRecordDates(new Request(`https://api.cityscroll.org/record-dates?of=${id}`), {}, { call, readHead });
  assert.equal((await ask("nothing")).status, 404);
  const failed = await ask("exams", async () => { throw new Error("store is away"); });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  const missingHead = await ask("agency-hearings", undefined, async () => null);
  assert.equal(missingHead.status, 503);
  assert.equal(missingHead.headers.get("cache-control"), "no-store");
});

test("a file published on its own carries the time in its release, and a missing one is unchecked", async () => {
  const at = async (releases) => {
    const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=background-files"),
      vendorPaymentsDataPlane({ payments: false, releases }), { nowMs: Date.parse("2026-12-30T00:00:00Z"), readBuilt: oneCopy, readFile: async () => null });
    return Object.fromEntries((await response.json()).record_dates.map(({ kind, last_read_at: read, state }) => [kind, [read, state]]));
  };
  const rows = await at({
    "dob-cofo-lookup": "20261130T093014Z-77782ba4351b",
    "mih-project-lookup": "20261229T235246Z-a7455df21816",
  });
  assert.deepEqual(rows.certificates_of_occupancy, ["2026-11-30T09:30:14Z", "behind"]);
  assert.deepEqual(rows.inclusionary_housing, ["2026-12-29T23:52:46Z", "current"]);
  assert.deepEqual(rows.exam_certifications, [null, "unknown"]);
});

test("a table the City leaves alone is dated by the day it was last asked, and a stopped job turns it out of date", async () => {
  const nowMs = Date.parse("2027-02-20T18:00:00Z");
  const env = vendorPaymentsDataPlane({ payments: false, releases: {
    "legal-code": "20270210T010000Z-77782ba4351b",
    "tax-lien-sale-bbl": "20261230T010000Z-77782ba4351b",
    "official-committee-memberships-lookup": "20270102T010000Z-77782ba4351b",
    "ulurp-recommendations-lookup": "20261230T010000Z-77782ba4351b",
  } });
  const asked = "2027-02-20T16:25:00.000Z";
  const checks = {
    "legal-code": { checked_at: asked, publisher_changed_at: "2026-12-14T10:00:00.000Z" },
    // The job stopped asking for this one.
    "tax-lien-sale-bbl": { checked_at: "2027-02-17T16:25:00.000Z", publisher_changed_at: "2025-12-01T10:00:00.000Z" },
    // Asked, and newer at the publisher than the copy we still serve.
    "official-committee-memberships-lookup": { checked_at: asked, publisher_changed_at: "2027-02-15T10:00:00.000Z" },
  };
  const readAt = async (file) => {
    const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=background-files"), env, { nowMs, readBuilt: oneCopy, readFile: async (path) => (path === "/data/city-table-checks.json" ? file : null) });
    return Object.fromEntries((await response.json()).record_dates.map((row) => [row.kind, row]));
  };
  const rows = await readAt({ checks });
  assert.deepEqual([rows.legal_code.last_read_at, rows.legal_code.state], [asked, "current"]);
  assert.equal(rows.tax_lien_sales.last_read_at, "2027-02-17T16:25:00.000Z");
  assert.equal(rows.council_committee_memberships.register.newer_at_publisher, true);
  assert.equal(rows.council_committee_memberships.state, "behind");
  const text = renderRecordDatesPage(recordDateRows(Object.values(rows))).replace(/<br>/g, " ").replace(/<[^>]+>/g, "");
  assert.match(text, /Checked February 20, 2027 The publisher last changed it December 14, 2026\./);
  assert.match(text, /last changed it February 15, 2027\. Our copy is from January 1, 2027\. We ask every day and read it again when it changes\./);
  // Before the checks are published, a row keeps the day its copy was read.
  assert.equal((await readAt(null)).borough_president_recommendations.last_read_at, "2026-12-30T01:00:00Z");
});

test("a file kept with the site is dated by the day its source was last asked, and by a newer source it does not hold", async () => {
  const nowMs = Date.parse("2027-02-20T18:00:00Z");
  const rowAt = async (checks) => {
    const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=site-files"), {}, { nowMs, readBuilt: oneCopy, readFile: async (path) => {
      if (path === "/data/city-table-checks.json") return { checks };
      if (path === "/data/procurement_project_context.json") return { source_scope: { solicitations: { extract_date: "2027-02-10" }, registered_contracts: { observed_on: "2027-02-20" }, capital_projects: { extract_date: "2027-02-20" } } };
      throw new Error("not served");
    } });
    const row = (await response.json()).record_dates.find(({ kind }) => kind === "construction_notice_projects");
    return [row.last_read_at, row.state];
  };
  const asked = "2027-02-20T00:45:00.000Z";
  // The contracts and the capital projects were read later that day, so the notices are the oldest of the three.
  assert.deepEqual(await rowAt({ "capital-project-beside-a-notice": { checked_at: "2027-02-19T23:45:00.000Z", publisher_changed_at: "2027-02-09T18:00:00.000Z" } }), ["2027-02-19T23:45:00.000Z", "current"]);
  assert.equal((await rowAt({ "capital-project-beside-a-notice": { checked_at: asked, publisher_changed_at: "2027-02-15T18:00:00.000Z" } }))[1], "behind");
  assert.deepEqual(await rowAt({}), ["2027-02-10", "behind"]);
});

test("payroll by job title is dated by the daily read, not by the copy built into the Worker", async () => {
  const record = { ...committedPayrollTitleMartFloor(), materialized_at: "2026-12-29T13:00:05.000Z" };
  const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=payroll-titles"),
    { ALERT_STATE: { get: async () => JSON.stringify(record) } }, { nowMs: Date.parse("2026-12-30T00:00:00Z") });
  assert.deepEqual((await response.json()).record_dates.map(({ last_read_at: read, state }) => [read, state]), [["2026-12-29T13:00:05.000Z", "current"]]);
});

test("the links between companies, agencies and records are late a day after the copy the pages ask, and two days after the file", async () => {
  const nowMs = Date.parse("2026-12-30T16:00:00Z");
  const copyOf = (generatedAt) => ({ prepare: () => ({ bind: () => ({ first: async () => generatedAt && { generated_at: generatedAt, summary_json: "{}" }, all: async () => ({ results: generatedAt ? [{ generated_at: generatedAt, summary_json: "{}" }] : [] }) }) }) });
  const dated = async (generatedAt) => {
    const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=record-links"), { DB: copyOf(generatedAt) }, { nowMs });
    return (await response.json()).record_dates.map(({ kind, state }) => [kind, state]);
  };
  assert.deepEqual(await dated("2026-12-30T03:00:00.000Z"), [["record_links", "current"]]);
  assert.deepEqual(await dated("2026-12-27T23:48:55.000Z"), [["record_links", "behind"]]);
  assert.deepEqual(await dated(null), [["record_links", "unknown"]]);
  assert.equal(recordDate("record_link_file", "2026-12-27T16:44:51Z", { nowMs }).state, "behind");
});

test("no two rows of the page carry the same name", async () => {
  const fixture = createRemoteMcpFixtureEnv();
  try {
    const served = await readRecordDates((url) => handleRecordDates(new Request(url), fixture.env, { nowMs: Date.parse("2026-12-29T18:00:00Z"), readFile: committedFile, readBuilt: oneCopy }));
    const labels = recordDateRows(served).map(({ label }) => label);
    assert.deepEqual(labels.filter((label, at) => labels.indexOf(label) !== at), []);
  } finally { fixture.close(); }
});

test("only the data store's own answer that it does not hold a file lets the site's copy date a row alone", async () => {
  const built = rulesFile("2026-12-31");
  const stateWhen = async (id, readReleased) => {
    const rows = await datesOf(id, { readFile: (path, env) => readPublishedFile(path, env, { readReleased }), readBuilt: async () => built });
    return rows?.find(({ kind }) => ["rules", "rule_timing_estimate"].includes(kind))?.state ?? "unknown";
  };
  const failing = (status, message = "away") => async () => { throw Object.assign(new Error(message), status === undefined ? {} : { status }); };
  assert.equal(await stateWhen("rules", failing(404)), "current");
  assert.equal(await stateWhen("rules", failing(503)), "unknown");
  assert.equal(await stateWhen("rules", failing(null)), "unknown", "no data store, or no answer");
  assert.equal(await stateWhen("rules", async () => { throw new DOMException("too slow", "TimeoutError"); }), "unknown", "a timeout");
  assert.equal(await stateWhen("rules", async () => { throw new Error("data store read expected JSON"); }), "unknown", "the wrong kind of file, or a body that does not parse");
  // The same through the reader itself, over a store that holds the file.
  const path = "/data/award_registration_dwell_lookup.json";
  const store = (body, type) => ({ DATA_PLANE_ENABLED: "true", DATA_PLANE_CHANNEL: `record-dates-${type.replace("/", "-")}-${body.length}`, DATA_PLANE: { get: async (key) => (
    key.startsWith("channels/")
      ? { json: async () => ({ schema: CHANNEL_SCHEMA, channel: `record-dates-${type.replace("/", "-")}-${body.length}`, routes: { [path.slice(1)]: { dataset_id: "award-registration-dwell-lookup", release_id: "r", object_key: "objects/x", sha256: "a".repeat(64), bytes: body.length, content_type: type } } }) }
      : key === "objects/x" ? { body } : null
  ) } });
  assert.deepEqual(await readPublishedFile(path, store('{"generated_at":"2026-12-30"}', "application/json")), { generated_at: "2026-12-30" });
  await assert.rejects(readPublishedFile(path, store("<!doctype html>", "text/html")), /expected JSON/);
  await assert.rejects(readPublishedFile(path, store("{", "application/json")), /expected JSON/);
});

test("a file only the site build holds is dated by the build, unless the data store fails", async () => {
  const { datasets } = JSON.parse(readFileSync(new URL("../../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url), "utf8"));
  const published = new Set([...datasets.flatMap(({ paths = [] }) => paths), ...Object.keys(SERVED_PATH_TARGETS).map((path) => `site/${path}`)]);
  const dated = RECORD_DATE_READINGS.flatMap((reading) => [
    ...Object.values(reading.files ?? {}).map(({ path }) => path),
    ...Object.values(reading.pageFiles ?? {}).flat().map(({ path }) => path),
    ...(reading.path ? [reading.path] : []),
  ]);
  const unpublished = [...new Set([...dated, SOURCE_CHECKS_PATH, ...Object.values(BUILT_COPIES)])].filter((path) => !published.has(`site${path}`));
  assert.deepEqual([...SITE_BUILD_ONLY].sort(), unpublished.sort(), "name each dated file the publication record does not hold, and no other");

  const answer = (status) => async () => { throw Object.assign(new Error("no answer"), { status }); };
  for (const path of SITE_BUILD_ONLY) {
    assert.equal(await readPublishedFile(path, {}, { readReleased: answer(null) }), null);
    await assert.rejects(readPublishedFile(path, {}, { readReleased: answer(503) }), /no answer/);
    await assert.rejects(readPublishedFile(path, {}, { readReleased: answer(undefined) }), /no answer/);
  }
});

test("an answer that names a release is not the site's own copy", async () => {
  const from = (headers) => readBuiltFile("/data/rules_domain_observations.json", {}, { fetchImpl: async () => Response.json(rulesFile("2026-12-31"), { headers }) });
  assert.equal((await from({})).retrieved_at, rulesFile("2026-12-31").retrieved_at);
  await assert.rejects(from({ "x-cityscroll-data-release": "rules-domain@20261227T154012Z-20c505671ed9" }), /data store answered/);
  const page = async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
  assert.equal(await readBuiltFile("/data/staffing_exams.json", {}, { fetchImpl: page }), null, "the build does not hold it");
});

test("the sale estimate is dated by the estimate the site serves, not by the notices behind it", async () => {
  const request = new Request("https://api.cityscroll.org/record-dates?of=site-files");
  const readFile = async (path) => {
    if (path === "/data/property_disposition_timing_model.json") return { generated_at: "2026-08-03T12:00:00Z" };
    if (path === "/data/property_sources/property_disposition_history.json") return { observed_at: "2026-12-30" };
    throw new Error("not served");
  };
  const response = await handleRecordDates(request, {}, { readFile, readBuilt: oneCopy, nowMs: Date.parse("2026-12-30T12:00:00Z") });
  const row = (await response.json()).record_dates.find(({ kind }) => kind === "property_sale_estimate");
  assert.deepEqual([row.last_read_at.slice(0, 10), row.state], ["2026-08-03", "behind"]);
});

// On December 31, 2026 the tax lots row said December 31 beside "Could not check". That was the time its file was put together.
test("the tax lots row shows no date until every source behind it has one", () => {
  const row = (sourceChecks) => renderRecordDatesPage(recordDateRows(recordDatesForAnswer("search_federated",
    { coverage: { by_lens: { parcels: { lens: "parcels", matched_count: 1, state: "matched", as_of: "2026-12-31T18:46:44.250Z" } } } },
    { nowMs: Date.parse("2026-12-31T21:33:00Z"), sourceChecks }))).split("<tr ").find((part) => part.includes('data-record-kind="parcels"'));
  assert.match(row({}), /Not known.*Could not check/s);
  assert.doesNotMatch(row({}), /<time/);
  assert.match(row({ "city-garden-lots": { checked_at: "2026-12-31T01:00:00Z" } }), /<time datetime="2026-12-31T01:00:00Z">December 30, 2026<\/time>.*Current/s);
});

test("a file kept with the site gives the date written in it, and one that is missing stays unchecked", async () => {
  const request = new Request("https://api.cityscroll.org/record-dates?of=site-files");
  const readFile = async (path) => {
    if (path.includes("minutes")) return { as_of: "2026-09-06" };
    if (path.includes("context")) return { source_scope: { solicitations: { extract_date: "2026-12-30" } } };
    throw new Error("not served");
  };
  const response = await handleRecordDates(request, {}, { readFile, readBuilt: oneCopy, nowMs: Date.parse("2026-12-30T12:00:00Z") });
  const states = Object.fromEntries((await response.json()).record_dates.map((row) => [row.kind, [row.last_read_at, row.state]]));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(states.board_minutes_check, ["2026-09-06", "behind"]);
  assert.deepEqual(states.construction_notice_projects, [null, "unknown"], "two of its three sources have no day yet");
  assert.deepEqual(states.rule_timing_estimate, [null, "unknown"]);
});

const rulesFile = (day) => ({ retrieved_at: `${day}T07:20:10.198Z`, rows: [] });
const datesOf = async (id, options) => (await (await handleRecordDates(new Request(`https://api.cityscroll.org/record-dates?of=${id}`), {}, {
  nowMs: Date.parse("2026-12-31T19:00:00Z"),
  call: async (_env, _request, tool) => ({ structuredContent: { record_dates: [{ kind: id, last_read_at: "2026-12-31T18:00:00.000Z", state: "current", tool }] } }),
  readBuilt: oneCopy,
  ...options,
})).json()).record_dates ?? null;

test("a newer copy in the site build or behind the connector does not make a row current while the download is old", async () => {
  const [row] = await datesOf("rules", { readFile: async () => rulesFile("2026-12-27"), readBuilt: async () => rulesFile("2026-12-31") });
  assert.deepEqual([row.last_read_at, row.state], ["2026-12-27T07:20:10.198Z", "behind"]);
  assert.deepEqual(row.newer_copy, { behind: "download", read_at: "2026-12-31T07:20:10.198Z" });
  assert.match(renderRecordDatesPage(recordDateRows([row])), /The page shows a newer copy, read December 31, 2026\. The file you download is the one behind\./);
});

test("a newer download does not make a row current while the page is old", async () => {
  const property = (day) => ({ acquired_at: `${day}T12:55:41.801Z`, source_generated_at: "2026-12-10T14:01:00.000Z" });
  const [row] = await datesOf("property-actions", { readFile: async () => property("2026-12-31"), readBuilt: async () => property("2026-12-10") });
  assert.deepEqual([row.last_read_at, row.state], ["2026-12-10T12:55:41.801Z", "behind"]);
  assert.match(renderRecordDatesPage(recordDateRows([row])), /The file you download is newer, read December 31, 2026\. The page is the one behind\./);
});

test("two copies of the same day say nothing about a second copy, and a file with one copy keeps its date", async () => {
  const [same] = await datesOf("rules", { readFile: async () => rulesFile("2026-12-31"), readBuilt: async () => rulesFile("2026-12-31") });
  assert.deepEqual([same.last_read_at, same.state, same.newer_copy], ["2026-12-31T07:20:10.198Z", "current", undefined]);
  const [one] = await datesOf("rules", { readFile: async () => rulesFile("2026-12-31") });
  assert.deepEqual([one.last_read_at, one.state], ["2026-12-31T07:20:10.198Z", "current"]);
});

test("a copy that cannot be read leaves the row unchecked, not current", async () => {
  const noAnswer = async () => { throw new Error("no answer"); };
  assert.equal(await datesOf("rules", { readFile: async () => rulesFile("2026-12-31"), readBuilt: noAnswer }), null);
  const oneFileAway = async (path) => { if (path.includes("ulurp")) throw new Error("no answer"); return null; };
  const rows = await datesOf("land", { readFile: async () => ({ generated_at: "2026-12-31", materialized_at: "2026-12-31" }), readBuilt: oneFileAway });
  assert.deepEqual(rows.map(({ kind, state }) => [kind, state]), [["rezonings", "unknown"], ["completed_land_projects", "current"]]);
});

test("rules, exams, meetings and land projects are dated by the files their pages show, never by the connector's own copy", async () => {
  const files = {
    "/data/rules_domain_observations.json": rulesFile("2026-12-27"),
    "/data/staffing_exams.json": { generated_at: "2026-12-29", sources: [{ id: "dcas-annual-schedule", name: "Exam notices", verified_at: "2026-08-03" }] },
    "/data/shared_meeting_read_model.json": { sources: {
      city_record: { generated_at: "2026-12-31T11:55:06.180Z" }, community_board: { generated_at: "2026-12-31T11:47:19.827Z" }, nyc_legistar_events: { generated_at: "2026-12-31T11:47:11.268Z" },
    } },
    "/data/land_project_catalog.json": { generated_at: "2026-12-31T12:03:54.321Z", materialized_at: "2026-12-31T12:04:03.407Z" },
    "/data/land_default_ulurp.json": { generated_at: "2026-12-31T12:03:54.321Z" },
  };
  const served = {};
  for (const id of ["rules", "exams", "meetings", "land"]) {
    const call = async () => { throw new Error(`${id} asked the connector`); };
    for (const row of await datesOf(id, { call, readFile: async (path) => files[path] ?? null }) ?? []) served[row.kind] = row.last_read_at;
  }
  assert.deepEqual(served, {
    rules: "2026-12-27T07:20:10.198Z",
    exams: "2026-08-03",
    community_board_meetings: "2026-12-31T11:47:19.827Z",
    council_meetings: "2026-12-31T11:47:11.268Z",
    hearings: "2026-12-31T11:55:06.180Z",
    rezonings: "2026-12-31T12:03:54.321Z",
    completed_land_projects: "2026-12-31T12:04:03.407Z",
  });
});

test("a row dated by a publication takes the copy in the site build when that one is older", async () => {
  const options = { readHead: async () => ({ members: { "bsa-calendar": "20261231T114708Z-9fdef7597f2e" } }) };
  const [row] = await datesOf("appeals-hearings", { ...options, readBuilt: async () => ({ generated_at: "2026-12-16T07:21:00.000Z" }) });
  assert.deepEqual([row.last_read_at, row.state, row.newer_copy], ["2026-12-16T07:21:00.000Z", "behind", { behind: "page", read_at: "2026-12-31T11:47:08Z" }]);
  const [away] = await datesOf("appeals-hearings", { ...options, readBuilt: async () => { throw new Error("no answer"); } });
  assert.equal(away.state, "unknown");
});

test("every published file the site is also built with is named, so no row rests on one of two copies", () => {
  const config = readFileSync(new URL("../../site/_config.yml", import.meta.url), "utf8");
  const leftOut = [...config.matchAll(/^\s+- (data\/\S+?)\/?$/gm)].map(([, path]) => path);
  const twoCopies = [];
  for (const { members, datasets } of RECORD_DATE_READINGS) {
    for (const [dataset, kind] of Object.entries(members ?? datasets ?? {})) {
      const paths = Object.entries(SERVED_PATH_TARGETS).filter(([path, target]) => target.datasetId === dataset && !leftOut.some((out) => path === out || path.startsWith(`${out}/`)));
      if (paths.length) twoCopies.push(kind);
    }
  }
  assert.deepEqual(twoCopies.sort(), [...Object.keys(BUILT_COPIES), ...UNDATED_BUILT_COPIES].sort());
  for (const kind of UNDATED_BUILT_COPIES) assert.ok(SOURCE_CHECKS[kind], `${kind} is dated by the daily question to its publisher`);
});
