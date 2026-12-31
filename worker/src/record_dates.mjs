// GET /record-dates?of=<reading>: when the records behind one connector tool
// or a published release were last read from the City.

import { checkedDate, inputsDate, oldestPerKind, recordDate, registerDate } from "../../capabilities/record_dates.mjs";
import { BUILT_COPIES, RECORD_DATE_READINGS, ROW_INPUTS, SITE_BUILD_ONLY, SOURCE_CHECKS, SOURCE_CHECKS_PATH } from "../../capabilities/record_date_readings.mjs";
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
 * The published copy of a file, or null when the data store does not hold it. Only its clean "not held" counts
 * as that. A store that is away, slow or answers with something else is a failure: the site's own copy never
 * stands in for the published one. For a file only the site build holds, the store has no answer at all.
 */
export async function readPublishedFile(path, env, { readReleased = readDataPlaneJson } = {}) {
  try {
    return (await readReleased(env, `${SITE_ORIGIN}${path}`)).payload;
  } catch (error) {
    if (error?.status === 404 || (error?.status === null && SITE_BUILD_ONLY.includes(path))) return null;
    throw error;
  }
}

/**
 * The copy the site was built with, or null where the build does not hold the file and answers with a page.
 * This Worker's request for the site's address is answered by the build. A resident's is answered by the data
 * store, which names its release: an answer that names one is the published copy again, not a second one.
 */
export async function readBuiltFile(path, _env, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${SITE_ORIGIN}${path}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  if (response.headers.get("x-cityscroll-data-release")) throw new Error(`the data store answered for the site's copy of ${path}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`site copy of ${path}: ${response.status}`);
  return /json/i.test(response.headers.get("content-type") || "") ? response.json() : null;
}

/**
 * What both copies of a file say. A small file is on the page from the site build, as soon as a change is
 * merged, and at its download address from the last publication. The older copy counts. The date of the newer
 * one is kept, with the name of the copy that is behind. A copy that cannot be read leaves no date at all.
 */
async function olderCopy(path, read, readFile, readBuilt, env) {
  const [download, page] = await Promise.all([readFile(path, env), readBuilt(path, env)]);
  return olderOf(download, page, read);
}

const olderRead = (a, b = a) => (Date.parse(b.read_at) < Date.parse(a.read_at) ? b : a);

function olderOf(download, page, read) {
  const copies = [["download", download], ["page", page]].filter(([, document]) => document).map(([copy, document]) => ({ copy, ...read(document) }));
  if (!copies.length || copies.some((copy) => !Date.parse(copy.read_at))) return null;
  const older = olderRead(...copies);
  const newer = copies.find((copy) => copy !== older);
  return { ...older, newer: newer && String(newer.read_at).slice(0, 10) !== String(older.read_at).slice(0, 10) ? { behind: older.copy, read_at: newer.read_at } : null };
}

/** A row dated by a publication, or by the copy in the site build when that one is older. */
async function publishedDate(kind, releaseId, dated, readBuilt, env) {
  const path = BUILT_COPIES[kind];
  if (!path) return dated(kind, releaseId);
  const page = await readBuilt(path, env).catch(() => ({}));
  const held = olderOf({ generated_at: releaseIdTimestamp(releaseId) }, page, (document) => ({ read_at: document.generated_at }));
  return withNewerCopy(dated(kind, held?.read_at), held);
}

const withNewerCopy = (date, held) => (held?.newer && date.last_read_at ? { ...date, newer_copy: held.newer } : date);

function statedDate(document, field) {
  let value = document;
  for (const key of field.split(".")) value = value?.[key];
  return value;
}

/** The date a file states. One that cannot be read leaves its own row unchecked. */
async function fileDate(kind, { path, field, changed }, check, readFile, readBuilt, env, nowMs) {
  const read = (document) => ({ read_at: statedDate(document, field), changed_at: changed && statedDate(document, changed) });
  const held = await olderCopy(path, read, readFile, readBuilt, env).catch(() => null);
  return withNewerCopy(checkedDate(kind, held?.read_at, changed && held ? { checked_at: held.read_at, publisher_changed_at: held.changed_at } : check, { nowMs }), held);
}

const olderDay = (a, b) => (a && b ? (Date.parse(b) < Date.parse(a) ? b : a) : null);

/**
 * A row built from several sources, dated by the file it is built into and by the check of each source. Where
 * the site is also built with that file, each source takes its older day of the two copies.
 */
async function rowFromInputs(kind, checks, readFile, readBuilt, env, nowMs) {
  const { path, inputs } = ROW_INPUTS[kind];
  const [download, page] = await Promise.all([readFile(path, env), readBuilt(path, env)]).catch(() => []);
  const copies = [download, page].filter(Boolean);
  const dayOf = (input) => (copies.length ? copies.map((document) => input.read_at(document)).reduce(olderDay) : null);
  const date = inputsDate(kind, inputs.map((input) => ({ ...input, check: checks?.[input.check], read_at: dayOf(input) })), { nowMs });
  return withNewerCopy(date, olderOf(download, page, (document) => ({ read_at: inputs.map((input) => input.read_at(document)).reduce(olderDay) })));
}

/** The oldest of the files behind a page. One that cannot be read leaves the row unchecked. */
async function pageFilesDate(kind, files, readFile, readBuilt, env, nowMs) {
  const held = await Promise.all(files.map(({ path, read }) => olderCopy(path, (document) => read(document, nowMs), readFile, readBuilt, env).catch(() => null)));
  if (held.some((copy) => !copy)) return recordDate(kind, null, { nowMs });
  const oldest = held.reduce(olderRead);
  const date = withNewerCopy(recordDate(kind, oldest.read_at, { nowMs, behind: held.some((copy) => copy.behind) }), oldest);
  // The page names each source that is left out of the date, with the day of our copy.
  return oldest.not_read?.length ? { ...date, not_read: oldest.not_read } : date;
}

export async function handleRecordDates(request, env, { call = callTool, readHead = readGroupHead, readFile = readPublishedFile, readBuilt = readBuiltFile, nowMs = Date.now() } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, "no-store");
  const id = new URL(request.url).searchParams.get("of");
  const reading = RECORD_DATE_READINGS.find((candidate) => candidate.id === id);
  if (!reading) return json({ error: "unknown reading", readings: RECORD_DATE_READINGS.map((candidate) => candidate.id) }, 404, "no-store");
  // Until the checks are published, or when they cannot be read, a row keeps the day its copy was read.
  const checks = reading.kinds.some((kind) => SOURCE_CHECKS[kind] || ROW_INPUTS[kind]) ? (await readFile(SOURCE_CHECKS_PATH, env).catch(() => null))?.checks : null;
  const releaseDate = (kind, releaseId) => checkedDate(kind, releaseIdTimestamp(releaseId), checks?.[SOURCE_CHECKS[kind]], { nowMs });
  try {
    if (reading.files) {
      const dates = await Promise.all(Object.entries(reading.files).map(([kind, file]) => ROW_INPUTS[kind] ? rowFromInputs(kind, checks, readFile, readBuilt, env, nowMs) : fileDate(kind, file, checks?.[SOURCE_CHECKS[kind]], readFile, readBuilt, env, nowMs)));
      const complete = dates.every((date) => date.last_read_at);
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: dates }, 200, complete ? CACHE_CONTROL : "no-store");
    }
    if (reading.pageFiles) {
      const dates = await Promise.all(Object.entries(reading.pageFiles).map(([kind, files]) => pageFilesDate(kind, files, readFile, readBuilt, env, nowMs)));
      if (!dates.some((date) => date.last_read_at)) throw new Error(`the files behind ${id} could not be read`);
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, record_dates: dates }, 200, dates.every((date) => date.last_read_at) ? CACHE_CONTROL : "no-store");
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
        ROW_INPUTS[kind] ? rowFromInputs(kind, checks, readFile, readBuilt, env, nowMs) : releaseDate(kind, published[dataset]?.release_id))));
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
      const dates = await Promise.all(Object.entries(reading.members).map(([member, kind]) => publishedDate(kind, members[member], releaseDate, readBuilt, env)));
      if (!dates.length) throw new Error(`${reading.group} gave no dates`);
      return json({ schema: RECORD_DATES_SCHEMA, reading: id, group: reading.group, record_dates: dates }, 200, CACHE_CONTROL);
    }
    const pages = [];
    for (const page of reading.pages ?? [reading.arguments]) {
      const found = (await call(env, request, reading.tool, { ...page }))?.structuredContent?.record_dates;
      if (!found?.length) throw new Error(`${reading.tool} gave no dates`);
      pages.push(found);
    }
    const dates = oldestPerKind(pages.flat());
    return json({ schema: RECORD_DATES_SCHEMA, reading: id, tool: reading.tool, record_dates: dates }, 200, CACHE_CONTROL);
  } catch (error) {
    console.error("record dates unavailable:", String(error?.message || error));
    return json({ schema: RECORD_DATES_SCHEMA, reading: id, ...(reading.group ? { group: reading.group } : { tool: reading.tool }), record_dates: null, error: "unavailable" }, 503, "no-store");
  }
}
