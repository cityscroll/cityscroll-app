import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { RECORD_KINDS } from "../../capabilities/record_dates.mjs";
import { RECORD_DATE_READINGS } from "../../capabilities/record_date_readings.mjs";
import { MCP_TOOLS } from "../../capabilities/mcp_tool_declarations.mjs";
import { handleRecordDatesPage, readRecordDates, recordDateRows, renderRecordDatesPage } from "../../site/record_dates_page.mjs";
import { callTool } from "../src/mcp.mjs";
import { handleRecordDates, readServedFile } from "../src/record_dates.mjs";
import { createRemoteMcpFixtureEnv } from "./remote_mcp_fixture.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";
import { committedPayrollTitleMartFloor } from "../src/lib/payroll_title_mart_kv.mjs";

const pageRequest = new Request("https://cityscroll.org/data-health/");
const committedPath = (path) => new URL(`../../site${path}`, import.meta.url);
const committedFile = async (path) => JSON.parse(readFileSync(committedPath(path), "utf8"));
const rowsOf = (html) => [...html.matchAll(/data-record-kind="([^"]+)" data-state="([^"]+)"/g)].map(([, kind, state]) => [kind, state]);

test("the page shows the dates the connector tools and release heads return, and nothing else", async () => {
  const fixture = createRemoteMcpFixtureEnv();
  try {
    const served = await readRecordDates((url) => handleRecordDates(new Request(url), fixture.env, { nowMs: Date.parse("2026-12-29T18:00:00Z"), readFile: committedFile }));
    let compared = 0;
    let groupCompared = 0;
    for (const reading of RECORD_DATE_READINGS) {
      if (reading.group || reading.datasets) {
        for (const kind of reading.kinds) {
          const row = served.find((candidate) => candidate.kind === kind);
          assert.ok(row?.last_read_at, `${reading.id} ${kind} carries a release-head date`);
          assert.equal(row.state, "current", `${reading.id} ${kind} is current in fixture`);
          groupCompared += 1;
        }
        continue;
      }
      if (reading.files) {
        for (const kind of reading.kinds) {
          const row = served.find((candidate) => candidate.kind === kind);
          assert.ok(row?.last_read_at || !existsSync(committedPath(reading.files[kind].path)), `${kind} says when its file was read`);
        }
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
    } else if (!reading.store) {
      const tool = MCP_TOOLS.find(({ name }) => name === reading.tool);
      assert.ok(tool, reading.tool);
      for (const name of Object.keys(reading.arguments)) assert.ok(tool.inputSchema.properties[name], `${reading.tool} takes ${name}`);
    }
    for (const kind of reading.kinds) assert.ok(RECORD_KINDS[kind], kind);
  }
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
      vendorPaymentsDataPlane({ payments: false, releases }), { nowMs: Date.parse("2026-12-30T00:00:00Z") });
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

test("payroll by job title is dated by the daily read, not by the copy built into the Worker", async () => {
  const record = { ...committedPayrollTitleMartFloor(), materialized_at: "2026-12-29T13:00:05.000Z" };
  const response = await handleRecordDates(new Request("https://api.cityscroll.org/record-dates?of=payroll-titles"),
    { ALERT_STATE: { get: async () => JSON.stringify(record) } }, { nowMs: Date.parse("2026-12-30T00:00:00Z") });
  assert.deepEqual((await response.json()).record_dates.map(({ last_read_at: read, state }) => [read, state]), [["2026-12-29T13:00:05.000Z", "current"]]);
});

test("a published file is dated from the data store, and any other from the site", async () => {
  const asked = [];
  const fetchImpl = async (url) => { asked.push(url); return Response.json({ as_of: "2026-09-06" }); };
  const readReleased = async (_env, url) => {
    if (url.endsWith("/data/award_registration_dwell_lookup.json")) return { payload: { generated_at: "2026-08-04T02:27:32.315Z" } };
    throw new Error("not published");
  };
  assert.equal((await readServedFile("/data/award_registration_dwell_lookup.json", {}, { readReleased, fetchImpl })).generated_at, "2026-08-04T02:27:32.315Z");
  assert.deepEqual(asked, [], "the site does not hold it");
  assert.equal((await readServedFile("/data/community_board_minutes_gap.json", {}, { readReleased, fetchImpl })).as_of, "2026-09-06");
  assert.deepEqual(asked, ["https://cityscroll.org/data/community_board_minutes_gap.json"]);
});

test("the sale estimate is dated by the estimate the site serves, not by the notices behind it", async () => {
  const request = new Request("https://api.cityscroll.org/record-dates?of=site-files");
  const readFile = async (path) => {
    if (path === "/data/property_disposition_timing_model.json") return { generated_at: "2026-08-03T12:00:00Z" };
    if (path === "/data/property_sources/property_disposition_history.json") return { observed_at: "2026-12-30" };
    throw new Error("not served");
  };
  const response = await handleRecordDates(request, {}, { readFile, nowMs: Date.parse("2026-12-30T12:00:00Z") });
  const row = (await response.json()).record_dates.find(({ kind }) => kind === "property_sale_estimate");
  assert.deepEqual([row.last_read_at.slice(0, 10), row.state], ["2026-08-03", "behind"]);
});

test("a file kept with the site gives the date written in it, and one that is missing stays unchecked", async () => {
  const request = new Request("https://api.cityscroll.org/record-dates?of=site-files");
  const readFile = async (path) => {
    if (path.includes("minutes")) return { as_of: "2026-09-06" };
    if (path.includes("context")) return { source_scope: { solicitations: { extract_date: "2026-12-30" } } };
    throw new Error("not served");
  };
  const response = await handleRecordDates(request, {}, { readFile, nowMs: Date.parse("2026-12-30T12:00:00Z") });
  const states = Object.fromEntries((await response.json()).record_dates.map((row) => [row.kind, [row.last_read_at, row.state]]));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(states.board_minutes_check, ["2026-09-06", "behind"]);
  assert.deepEqual(states.construction_notice_projects, ["2026-12-30", "current"]);
  assert.deepEqual(states.rule_timing_estimate, [null, "unknown"]);
});
