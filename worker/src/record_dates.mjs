// GET /record-dates?of=<reading>: when the records behind one connector tool
// or a published release were last read from the City.

import { checkedDate, inputsDate, oldestPerKind, recordDate, registerDate } from "../../capabilities/record_dates.mjs";
import { RECORD_DATE_READINGS, ROW_INPUTS, SOURCE_CHECKS, SOURCE_CHECKS_PATH } from "../../capabilities/record_date_readings.mjs";
import { readDataPlaneJson } from "./lib/data_plane_json.mjs";
import { createChannelManifestLoader } from "./lib/data_plane_origin.mjs";
import { loadEntityIntelligenceMeta } from "./lib/entity_intelligence_read_model.mjs";
import { loadPayrollTitleMart } from "./lib/payroll_title_mart_kv.mjs";
import { callTool } from "./mcp.mjs";

export const RECORD_DATES_SCHEMA = "cityscroll.record_dates.v1";
const SITE_ORIGIN = "https://cityscroll.org";
const CACHE_CONTROL = "public, max-age=60, s-maxage=300";

const json = (body, status, cacheControl) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cacheControl, "Access-Control-Allow-Origin": "*" },
});

const loadChannel = createChannelManifestLoader();
const channelOf = (env) => String(env?.DATA_PLANE_CHANNEL || "production").trim() || "production";

async function readGroupHead(env, group) {
  const bucket = env?.DATA_PLANE;
  if (!bucket || typeof bucket.get !== "function") return null;
  const obj = await bucket.get(`${channelOf(env)}/heads/${group}.json`);
  if (!obj) return null;
  const parsed = typeof obj.json === "function" ? await obj.json() : JSON.parse(await obj.text());
  return parsed && typeof parsed === "object" ? parsed : null;
}

function releaseIdTimestamp(releaseId) {
  const raw = String(releaseId || "").trim();
  const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\b/.exec(raw);
  if (compact) {
    const [, y, m, d, H, M, S] = compact;
    return `${y}-${m}-${d}T${H}:${M}:${S}Z`;
  }
  return raw || null;
}

/**
 * The served copy of a file. A published one is read from the data store: this
 * Worker's own request for its address would be answered by the site instead,
 * which does not hold it.
 */
export async function readServedFile(path, env, { readReleased = readDataPlaneJson, fetchImpl = fetch } = {}) {
  const released = await readReleased(env, `${SITE_ORIGIN}${path}`).catch(() => null);
  if (released?.payload) return released.payload;
  const response = await fetchImpl(`${SITE_ORIGIN}${path}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  return response.ok ? response.json() : null;
}

function statedDate(document, field) {
  let value = document;
  for (const key of field.split(".")) value = value?.[key];
  return value;
}

/** The date a file states. One that cannot be read leaves its own row unchecked. */
async function fileDate(kind, { path, field, changed }, check, readFile, env, nowMs) {
  const document = await readFile(path, env).catch(() => null);
  const readAt = statedDate(document, field);
  return checkedDate(kind, readAt, changed ? { checked_at: readAt, publisher_changed_at: statedDate(document, changed) } : check, { nowMs });
}

/** A row built from several sources, dated by the file it is built into and by the check of each source. */
async function rowFromInputs(kind, checks, readFile, env, nowMs) {
  const { path, inputs } = ROW_INPUTS[kind];
  const document = await readFile(path, env).catch(() => null);
  return inputsDate(kind, inputs.map((input) => ({ ...input, read_at: document && input.read_at(document), check: checks?.[input.check] })), { nowMs });
}

export async function handleRecordDates(request, env, { call = callTool, readHead = readGroupHead, readFile = readServedFile, nowMs = Date.now() } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, "no-store");
  const id = new URL(request.url).searchParams.get("of");
  const reading = RECORD_DATE_READINGS.find((candidate) => candidate.id === id);
  if (!reading) return json({ error: "unknown reading", readings: RECORD_DATE_READINGS.map((candidate) => candidate.id) }, 404, "no-store");
  // Until the checks are published, or when they cannot be read, a row keeps the day its copy was read.
  const checks = reading.kinds.some((kind) => SOURCE_CHECKS[kind] || ROW_INPUTS[kind]) ? (await readFile(SOURCE_CHECKS_PATH, env).catch(() => null))?.checks : null;
  const releaseDate = (kind, releaseId) => checkedDate(kind, releaseIdTimestamp(releaseId), checks?.[SOURCE_CHECKS[kind]], { nowMs });
  try {
    if (reading.files) {
      const dates = await Promise.all(Object.entries(reading.files).map(([kind, file]) => ROW_INPUTS[kind] ? rowFromInputs(kind, checks, readFile, env, nowMs) : fileDate(kind, file, checks?.[SOURCE_CHECKS[kind]], readFile, env, nowMs)));
      const complete = dates.every((date) => date.last_read_at);
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: dates }, 200, complete ? CACHE_CONTROL : "no-store");
    }
    if (reading.registers) {
      const held = (await readFile(reading.path, env))?.registers;
      if (!held) throw new Error("the check of the registers is not published");
      const dates = Object.entries(reading.registers).map(([kind, name]) => registerDate(kind, held[name], { nowMs }));
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: dates }, 200, CACHE_CONTROL);
    }
    if (reading.datasets) {
      const published = (await loadChannel(env.DATA_PLANE, channelOf(env)))?.datasets;
      if (!published) throw new Error("published dataset list unavailable");
      const dates = await Promise.all(Object.entries(reading.datasets).map(([dataset, kind]) => (
        ROW_INPUTS[kind] ? rowFromInputs(kind, checks, readFile, env, nowMs) : releaseDate(kind, published[dataset]?.release_id))));
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: dates }, 200, CACHE_CONTROL);
    }
    if (reading.store === "payroll_titles") {
      const readAt = (await loadPayrollTitleMart(env)).record?.materialized_at;
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: [recordDate("payroll_titles", readAt, { nowMs })] }, 200, CACHE_CONTROL);
    }
    if (reading.store === "record_links") {
      const readAt = (await loadEntityIntelligenceMeta(env.DB))?.generated_at;
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: [recordDate("record_links", readAt, { nowMs })] }, 200, readAt ? CACHE_CONTROL : "no-store");
    }
    if (reading.group) {
      const head = await readHead(env, reading.group);
      const members = head?.members && typeof head.members === "object" ? head.members : null;
      if (!members) throw new Error(`${reading.group} release head unavailable`);
      const dates = Object.entries(reading.members).map(([member, kind]) => releaseDate(kind, members[member]));
      if (!dates.length) throw new Error(`${reading.group} gave no dates`);
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, group: reading.group, record_dates: dates }, 200, CACHE_CONTROL);
    }
    const pages = [];
    let boards = [];
    for (const page of reading.pages ?? [reading.arguments]) {
      const answer = (await call(env, request, reading.tool, { ...page }))?.structuredContent;
      const found = answer?.record_dates;
      boards = answer?.coverage?.sources?.community_board?.reads?.not_read ?? boards;
      if (!found?.length) throw new Error(`${reading.tool} gave no dates`);
      pages.push(found);
    }
    // The page names each board that is left out of the date, with the day of our copy.
    const dates = oldestPerKind(pages.flat()).map((date) => (date.kind === "community_board_meetings" && boards.length ? { ...date, not_read: boards } : date));
    return json({ schema: RECORD_DATES_SCHEMA, reading: id, tool: reading.tool, record_dates: dates }, 200, CACHE_CONTROL);
  } catch (error) {
    console.error("record dates unavailable:", String(error?.message || error));
    return json({ schema: RECORD_DATES_SCHEMA, reading: id, ...(reading.group ? { group: reading.group } : { tool: reading.tool }), record_dates: null, error: "unavailable" }, 503, "no-store");
  }
}
