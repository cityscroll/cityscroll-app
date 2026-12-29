// GET /record-dates?of=<reading>: when the records behind one connector tool were
// last read from the City. The answer is the tool's own `record_dates`.

import { RECORD_DATE_READINGS } from "../../capabilities/record_date_readings.mjs";
import { callTool } from "./mcp.mjs";

export const RECORD_DATES_SCHEMA = "cityscroll.record_dates.v1";
const CACHE_CONTROL = "public, max-age=60, s-maxage=300";

const json = (body, status, cacheControl) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cacheControl, "Access-Control-Allow-Origin": "*" },
});

export async function handleRecordDates(request, env, { call = callTool } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, "no-store");
  const id = new URL(request.url).searchParams.get("of");
  const reading = RECORD_DATE_READINGS.find((candidate) => candidate.id === id);
  if (!reading) return json({ error: "unknown reading", readings: RECORD_DATE_READINGS.map((candidate) => candidate.id) }, 404, "no-store");
  try {
    const dates = (await call(env, request, reading.tool, { ...reading.arguments }))?.structuredContent?.record_dates;
    if (!dates?.length) throw new Error(`${reading.tool} gave no dates`);
    return json({ schema: RECORD_DATES_SCHEMA, reading: id, tool: reading.tool, record_dates: dates }, 200, CACHE_CONTROL);
  } catch (error) {
    console.error("record dates unavailable:", String(error?.message || error));
    return json({ schema: RECORD_DATES_SCHEMA, reading: id, tool: reading.tool, record_dates: null, error: "unavailable" }, 503, "no-store");
  }
}
