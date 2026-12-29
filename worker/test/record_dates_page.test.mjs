import test from "node:test";
import assert from "node:assert/strict";
import { RECORD_KINDS } from "../../capabilities/record_dates.mjs";
import { RECORD_DATE_READINGS } from "../../capabilities/record_date_readings.mjs";
import { MCP_TOOLS } from "../../capabilities/mcp_tool_declarations.mjs";
import { handleRecordDatesPage, readRecordDates, recordDateRows, renderRecordDatesPage } from "../../site/record_dates_page.mjs";
import { callTool } from "../src/mcp.mjs";
import { handleRecordDates } from "../src/record_dates.mjs";
import { createRemoteMcpFixtureEnv } from "./remote_mcp_fixture.mjs";

const pageRequest = new Request("https://cityscroll.org/data-health/");
const rowsOf = (html) => [...html.matchAll(/data-record-kind="([^"]+)" data-state="([^"]+)"/g)].map(([, kind, state]) => [kind, state]);

test("the page shows the dates the connector tools return, and nothing else", async () => {
  const fixture = createRemoteMcpFixtureEnv();
  try {
    const served = await readRecordDates((url) => handleRecordDates(new Request(url), fixture.env));
    let compared = 0;
    for (const reading of RECORD_DATE_READINGS) {
      const answer = await callTool(fixture.env, pageRequest, reading.tool, { ...reading.arguments }).catch(() => null);
      for (const date of answer?.structuredContent?.record_dates || []) {
        assert.equal(served.find((row) => row.kind === date.kind)?.last_read_at, date.last_read_at, `${reading.tool} ${date.kind}`);
        compared += 1;
      }
    }
    assert.ok(compared >= 10, `${compared} dates compared`);
  } finally { fixture.close(); }
});

test("every reading asks a tool that exists and lists kinds no other reading lists", () => {
  const kinds = RECORD_DATE_READINGS.flatMap((reading) => reading.kinds);
  assert.equal(new Set(kinds).size, kinds.length);
  for (const reading of RECORD_DATE_READINGS) {
    const tool = MCP_TOOLS.find(({ name }) => name === reading.tool);
    assert.ok(tool, reading.tool);
    for (const name of Object.keys(reading.arguments)) assert.ok(tool.inputSchema.properties[name], `${reading.tool} takes ${name}`);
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
  const ask = (id, call) => handleRecordDates(new Request(`https://api.cityscroll.org/record-dates?of=${id}`), {}, { call });
  assert.equal((await ask("nothing")).status, 404);
  const failed = await ask("exams", async () => { throw new Error("store is away"); });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("cache-control"), "no-store");
});
