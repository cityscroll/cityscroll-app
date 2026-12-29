// Transport-neutral contract for registered City contracts by their end date:
// which contracts end within twelve months, at which agency, in which industry,
// and which vendor holds each. The records are published ones
// (data/contracts-ending/). This reads, selects and counts entries. It computes
// no figure about a contract, and an amount the file does not hold stays null.

import { RESEARCH_TOOL_PAGE_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const CONTRACTS_ENDING_BROWSE_CAPABILITY_ID = "contracts.ending.browse";
export const CONTRACTS_ENDING_BROWSE_CAPABILITY_VERSION = "1.0.0";
export const CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE = "contracts.ending.browse@1";
export const CONTRACTS_ENDING_BROWSE_PROVIDER_ID = "worker-r2.contracts-ending.browse";
export const CONTRACTS_ENDING_BROWSE_LIMITS = Object.freeze({
  filterMaximumLength: 240,
  monthsMinimum: 1,
  monthsMaximum: 12,
  monthsDefault: 3,
  minimum: 1,
  maximum: 50,
  default: 20,
  offsetMaximum: 100_000,
  filesPerRequest: 2,
  summaryAgencies: 10,
  namesInRefusal: 80,
});
export const CONTRACTS_ENDING_AVAILABILITY = Object.freeze(["complete", "unavailable"]);
export const CONTRACTS_ENDING_BROWSE_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "registered contracts in the order of their end date, with the vendor, the contract amount and the number that match" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one line for each contract, then how many match and what the list does not show" }),
]);

const INPUT_FIELDS = Object.freeze(["months", "agency", "industry", "limit", "offset"]);
// The connector adds the dates of the answer after a page is fitted, so a page leaves room for them.
const PAGE_MAX_BYTES = RESEARCH_TOOL_PAGE_MAX_BYTES - 1024;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const CONTRACTS_ENDING_BROWSE_CAPABILITY = deepFreeze({
  id: CONTRACTS_ENDING_BROWSE_CAPABILITY_ID,
  version: CONTRACTS_ENDING_BROWSE_CAPABILITY_VERSION,
  reference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-materialized-read", machineFanOut: "one-index-and-at-most-two-files" },
  bounds: { input: CONTRACTS_ENDING_BROWSE_LIMITS, output: { maximumResults: CONTRACTS_ENDING_BROWSE_LIMITS.maximum } },
  input: {
    schema: "cityscroll.capability.contracts_ending_browse.input.v1",
    filters: "months until the registered end date, one agency and one industry, each by its slug or its whole printed name",
    pagination: "offset into the matching contracts, in the order of end date, agency and contract id",
    limits: CONTRACTS_ENDING_BROWSE_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.contracts_ending_browse.output.v1",
    fields: ["capability_reference", "availability", "request", "contracts", "matched", "matched_note", "next_offset", "summary", "coverage", "source", "freshness", "error"],
    availability: CONTRACTS_ENDING_AVAILABILITY,
    representations: CONTRACTS_ENDING_BROWSE_REPRESENTATIONS,
    recordStates: "amounts are exact decimal strings as published; contract_amount is null when the file holds only changes to the contract, and is never zero-filled; matched is null, with the reason in matched_note, when counting would open more files; the figures of summary are for the whole twelve months",
  },
  provenance: {
    identity: "contract_id, with the EPIN where the source prints one",
    sourceObservation: "source: the file PASSPort Public serves, with its size, its SHA-256 and the day it was read",
    coverage: "coverage: what the list holds, the rows set aside by reason, and what it does not show",
  },
  freshness: {
    owner: "published contracts file, refreshed once a day",
    projection: "as_of, the day the months are counted from, and read_on, the day the source was read",
  },
  provider: {
    id: CONTRACTS_ENDING_BROWSE_PROVIDER_ID,
    module: "worker/src/contracts_ending.mjs",
    export: "workerContractsEndingBrowse",
    store: "published data store (R2)",
    readModel: "cityscroll.contracts_ending_index.v1",
  },
  examples: [
    {
      input: { months: 6, agency: "department-of-parks-and-recreation" },
      output: { availability: "complete" },
    },
    {
      input: { months: 3, industry: "Construction", limit: 50 },
      output: { availability: "complete" },
    },
  ],
  adapters: [
    {
      id: "worker-http.contracts-ending@1",
      module: "worker/src/contracts_ending.mjs",
      kind: "http-route",
      route: "GET /contracts-ending",
      surface: "Contracts by end date",
      representations: CONTRACTS_ENDING_BROWSE_REPRESENTATIONS,
    },
    {
      id: "mcp.browse_contracts_ending@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "browse_contracts_ending",
      route: "POST /mcp",
      surface: "MCP",
      representations: CONTRACTS_ENDING_BROWSE_REPRESENTATIONS,
    },
  ],
});

// ---------------------------------------------------------------------------
// Published files

const INDEX_SCHEMA = "cityscroll.contracts_ending_index.v1";
const GROUPS = Object.freeze({
  month: Object.freeze({ table: "by_month", folder: "months", schema: "cityscroll.contracts_ending_month.v1", key: "month" }),
  agency: Object.freeze({ table: "by_agency", folder: "agencies", schema: "cityscroll.contracts_ending_agency.v1", key: "slug" }),
  industry: Object.freeze({ table: "by_industry", folder: "industries", schema: "cityscroll.contracts_ending_industry.v1", key: "slug" }),
});
const SOURCE_PAGE = "https://a0333-passportpublic.nyc.gov/";
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const AMOUNT = /^-?\d+\.\d{2}$/;

const isDay = (value) => typeof value === "string" && DAY.test(value);
const isText = (value) => typeof value === "string" && value !== "";
const isTextOrNull = (value) => value === null || isText(value);
const isAmountOrNull = (value) => value === null || (typeof value === "string" && AMOUNT.test(value));
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isFigures = (row) => isCount(row?.entries) && typeof row.contract_amount === "string" && AMOUNT.test(row.contract_amount) && isCount(row.entries_without_a_contract_amount);
const sum = (counts) => counts.reduce((total, count) => total + count, 0);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function groupRowProblem(row, { folder, key }) {
  if (!isFigures(row) || !isText(row[key])) return "a row is not complete";
  const file = new RegExp(`^${folder}/[a-z0-9-]+\\.json$`);
  if (!Array.isArray(row.files) || !row.files.length || !row.files.every((name) => file.test(name))) return "a row does not name its files";
  if (!Array.isArray(row.file_entries) || row.file_entries.length !== row.files.length
    || !row.file_entries.every((entries) => isCount(entries) && entries > 0) || sum(row.file_entries) !== row.entries) return "the counts of a row's files do not add up";
  return null;
}

/** What is wrong with the published index, or null. */
export function contractsEndingIndexProblem(index) {
  if (index?.schema !== INDEX_SCHEMA) return "unknown schema";
  if (!isDay(index.as_of) || index.window?.from !== index.as_of || !isDay(index.window.through) || index.window.months !== CONTRACTS_ENDING_BROWSE_LIMITS.monthsMaximum) return "the window is not complete";
  if (!isDay(index.source?.read_on) || !String(index.source.page).startsWith(SOURCE_PAGE) || !isText(index.source.name) || !isText(index.source.publisher)) return "the source is not complete";
  if (!isFigures(index.totals)) return "the totals are not complete";
  const months = index.by_months_until_end;
  if (!Array.isArray(months) || months.length !== CONTRACTS_ENDING_BROWSE_LIMITS.monthsMaximum || !months.every((row, at) => isFigures(row) && row.months_until_end === at + 1)) return "by_months_until_end is not twelve rows";
  if (sum(months.map((row) => row.entries)) !== index.totals.entries) return "by_months_until_end does not add up";
  for (const group of Object.values(GROUPS)) {
    const rows = index[group.table];
    if (!Array.isArray(rows)) return `${group.table} is missing`;
    for (const row of rows) {
      const problem = groupRowProblem(row, group);
      if (problem) return `${group.table}: ${problem}`;
    }
    if (sum(rows.map((row) => row.entries)) !== index.totals.entries) return `${group.table} does not add up`;
  }
  if (!index.by_month.every((row, at) => !at || index.by_month[at - 1].month < row.month)) return "by_month is out of order";
  if (!index.by_agency.every((row) => isText(row.agency)) || !index.by_industry.every((row) => isTextOrNull(row.industry))) return "a group has no name";
  if (!index.rows_set_aside || typeof index.rows_set_aside !== "object" || !isText(index.coverage)
    || !Array.isArray(index.does_not_show) || !index.does_not_show.length || !index.does_not_show.every(isText)) return "the limits are missing";
  return null;
}

function entryProblem(entry, index) {
  for (const field of ["contract_id", "agency"]) if (!isText(entry?.[field])) return `${field} is missing`;
  for (const field of ["epin", "title", "vendor", "industry", "procurement_method", "contract_type", "latest_action_kind"]) if (!isTextOrNull(entry[field])) return `${field} is not text`;
  if (!isDay(entry.end_date) || entry.end_date < index.window.from || entry.end_date > index.window.through) return "end_date is not a day in the window";
  if (!["contract", "revision"].includes(entry.end_date_source)) return "end_date_source is not known";
  for (const field of ["start_date", "registration_date"]) if (entry[field] !== null && !isDay(entry[field])) return `${field} is not a day`;
  for (const field of ["contract_amount", "latest_action_amount"]) if (!isAmountOrNull(entry[field])) return `${field} is not an exact amount`;
  if (!Number.isInteger(entry.months_until_end) || entry.months_until_end < 1 || entry.months_until_end > CONTRACTS_ENDING_BROWSE_LIMITS.monthsMaximum) return "months_until_end is out of range";
  if (!isCount(entry.rows_folded) || entry.rows_folded < 1) return "rows_folded is not a count";
  const held = entry.holder_contracts_with_agency;
  if (held === null ? entry.vendor !== null : !isCount(held) || held < 1) return "holder_contracts_with_agency is not a count";
  if (entry.registered_as_renewal !== null && typeof entry.registered_as_renewal !== "boolean") return "registered_as_renewal is not true, false or null";
  if (!Array.isArray(entry.action_kinds) || !entry.action_kinds.every(isText)) return "action_kinds is not a list";
  return null;
}

const outOfOrder = (a, b) => (byText(a.end_date, b.end_date) || byText(a.agency, b.agency) || byText(a.contract_id, b.contract_id)) >= 0
  || a.months_until_end > b.months_until_end;

/** What is wrong with one part of a group, read for a row of the index, or null. */
export function contractsEndingPartProblem(document, { index, kind, row, part }) {
  const { schema, key } = GROUPS[kind];
  if (document?.schema !== schema) return "unknown schema";
  if (document.as_of !== index.as_of) return "it is of another day than the index";
  if (document[key] !== row[key] || document.part !== part + 1 || document.parts !== row.files.length) return "it is another part or group";
  const { entries } = document;
  if (!Array.isArray(entries) || !entries.length || entries.length !== document.count) return "count is not the number of entries";
  if (entries.length !== row.file_entries[part]) return "the index counts other entries";
  for (const [at, entry] of entries.entries()) {
    const problem = entryProblem(entry, index);
    if (problem) return `entry ${at}: ${problem}`;
    if ((kind === "month" ? entry.end_date.slice(0, 7) : entry[kind]) !== row[kind]) return `entry ${at}: belongs to another group`;
    if (at && outOfOrder(entries[at - 1], entry)) return `entry ${at}: out of order`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Input

function wholeNumber(value, name, fallback, minimum, maximum) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new TypeError(`${name} must be a whole number from ${minimum} through ${maximum}`);
  return value;
}

function filterText(value, name) {
  if (value == null) return null;
  if (typeof value !== "string" || !value.trim() || value.length > CONTRACTS_ENDING_BROWSE_LIMITS.filterMaximumLength) {
    throw new TypeError(`${name} must be a slug or a whole printed name of at most ${CONTRACTS_ENDING_BROWSE_LIMITS.filterMaximumLength} characters`);
  }
  return value.trim();
}

export function normalizeContractsEndingBrowseInput(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("contracts.ending.browse must be an object");
  const unknown = Object.keys(input).find((field) => !INPUT_FIELDS.includes(field));
  if (unknown) throw new TypeError(`contracts.ending.browse does not accept field: ${unknown}. Use ${INPUT_FIELDS.join(", ")}`);
  const limits = CONTRACTS_ENDING_BROWSE_LIMITS;
  return {
    months: wholeNumber(input.months, "months", limits.monthsDefault, limits.monthsMinimum, limits.monthsMaximum),
    agency: filterText(input.agency, "agency"),
    industry: filterText(input.industry, "industry"),
    limit: wholeNumber(input.limit, "limit", limits.default, limits.minimum, limits.maximum),
    offset: wholeNumber(input.offset, "offset", 0, 0, limits.offsetMaximum),
  };
}

/** The index row whose slug or whole printed name is the text asked for. A near name is refused, not guessed. */
function rowFor(index, kind, wanted) {
  if (wanted === null) return null;
  const rows = index[GROUPS[kind].table];
  const name = wanted.toLowerCase();
  const found = rows.find((row) => row.slug === wanted) ?? rows.find((row) => row[kind]?.toLowerCase() === name);
  if (found) return found;
  const listed = rows.slice(0, CONTRACTS_ENDING_BROWSE_LIMITS.namesInRefusal).map((row) => row.slug);
  const more = rows.length - listed.length;
  throw new TypeError(`${kind} must be one of these slugs, or the whole name as printed: ${listed.join(", ")}${more ? `, and ${more} more` : ""}`);
}

// ---------------------------------------------------------------------------
// Read

/** The files of some rows in reading order, each with the place of its first entry in the whole list. */
function filesOf(kind, rows) {
  const files = [];
  let start = 0;
  for (const row of rows) {
    for (const [part, entries] of row.file_entries.entries()) {
      files.push({ kind, row, part, start, end: start + entries });
      start += entries;
    }
  }
  return files;
}

/**
 * The entries [offset, offset + limit) of a list kept in the order of end date,
 * as far as two files reach. Entries past `months` end the list. The index
 * counts every file, so only files that hold part of the slice are opened.
 */
async function readSlice(readPart, files, { months, offset, limit }) {
  const taken = [];
  let matched = null;
  const holding = files.filter((file) => Math.max(file.start, offset) < Math.min(file.end, offset + limit)).slice(0, CONTRACTS_ENDING_BROWSE_LIMITS.filesPerRequest);
  for (const file of holding) {
    const entries = await readPart(file);
    const past = entries.findIndex((entry) => entry.months_until_end > months);
    const within = past === -1 ? entries : entries.slice(0, past);
    taken.push(...within.slice(Math.max(0, offset - file.start), offset + limit - file.start));
    if (past === -1 && file === files.at(-1)) matched = file.end;
    // When the first file opened starts past `months`, the list ended in a file before it, at a place not read.
    if (past > 0 || (past === 0 && (file.start === 0 || file !== holding[0]))) matched = file.start + past;
    if (past !== -1) break;
  }
  return { taken, matched };
}

/** One industry at one agency: a single pass over the agency's files, which are already in order. */
async function readBoth(readPart, files, industry, { months, offset, limit }) {
  const opened = files.slice(0, CONTRACTS_ENDING_BROWSE_LIMITS.filesPerRequest);
  const found = [];
  let past = false;
  for (const file of opened) {
    const entries = await readPart(file);
    found.push(...entries.filter((entry) => entry.industry === industry.industry && entry.months_until_end <= months));
    past = entries.at(-1).months_until_end > months;
    if (past) break;
  }
  const whole = past || opened.length === files.length;
  return { taken: found.slice(offset, offset + limit), matched: whole ? found.length : null };
}

const unavailable = (request) => ({
  capability_reference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE, availability: "unavailable", request, contracts: null, matched: null, matched_note: null,
  next_offset: null, summary: null, coverage: null, source: null, freshness: null, error: "unavailable",
});

const figuresOf = ({ entries, contract_amount, entries_without_a_contract_amount }) => ({ entries, contract_amount, entries_without_a_contract_amount });

/** The index's own rows. It counts agencies and industries over the whole window and not month by month, so these say so. */
function summaryOf(index) {
  const mostFirst = (rows) => [...rows].sort((a, b) => b.entries - a.entries || byText(a.slug, b.slug));
  const agencies = mostFirst(index.by_agency).slice(0, CONTRACTS_ENDING_BROWSE_LIMITS.summaryAgencies);
  return {
    figures_are_for: `all twelve months, from ${index.window.from} through ${index.window.through}, whatever number of months was asked for`,
    totals: index.totals,
    by_months_until_end: index.by_months_until_end,
    agencies_with_the_most_contracts: agencies.map((row) => ({ agency: row.agency, slug: row.slug, ...figuresOf(row) })),
    agencies_in_all: index.by_agency.length,
    industries: mostFirst(index.by_industry).map((row) => ({ industry: row.industry, slug: row.slug, ...figuresOf(row) })),
  };
}

/**
 * The lookup over the published files. `store.index()` returns the index and
 * `store.part(path)` one part file. Both are checked here before use.
 */
export async function contractsEndingFromStore(store, input = {}, { maximumBytes = PAGE_MAX_BYTES } = {}) {
  const wanted = normalizeContractsEndingBrowseInput(input);
  const asked = { ...wanted, agency_slug: null, industry_slug: null };
  let index;
  try {
    index = await store.index();
  } catch {
    return unavailable(asked);
  }
  if (contractsEndingIndexProblem(index)) return unavailable(asked);
  const agency = rowFor(index, "agency", wanted.agency);
  const industry = rowFor(index, "industry", wanted.industry);
  const request = {
    months: wanted.months, agency: agency?.agency ?? null, agency_slug: agency?.slug ?? null, industry: industry?.industry ?? null, industry_slug: industry?.slug ?? null,
    limit: wanted.limit, offset: wanted.offset,
  };

  let failed = false;
  const readPart = async ({ kind, row, part }) => {
    let document = null;
    try { document = await store.part(row.files[part]); } catch { failed = true; }
    if (failed || contractsEndingPartProblem(document, { index, kind, row, part })) {
      failed = true;
      throw new Error("a published file could not be used");
    }
    return document.entries;
  };
  let read;
  let uncounted = "the contracts end in a file this request did not open";
  try {
    if (agency && industry) {
      read = await readBoth(readPart, filesOf("agency", [agency]), industry, wanted);
      uncounted = `only the first ${CONTRACTS_ENDING_BROWSE_LIMITS.filesPerRequest} of the ${agency.files.length} files of this agency were read; ask for the industry alone to see the rest`;
    } else if (agency || industry) {
      const row = agency ?? industry;
      read = await readSlice(readPart, filesOf(agency ? "agency" : "industry", [row]), wanted);
      if (wanted.months === CONTRACTS_ENDING_BROWSE_LIMITS.monthsMaximum) read.matched = row.entries;
    } else {
      const matched = sum(index.by_months_until_end.slice(0, wanted.months).map((row) => row.entries));
      const limit = Math.max(0, Math.min(wanted.limit, matched - wanted.offset));
      read = { ...await readSlice(readPart, filesOf("month", index.by_month), { ...wanted, limit }), matched };
    }
  } catch (error) {
    if (failed) return unavailable(request);
    throw error;
  }

  const { taken, matched } = read;
  const { page, name, publisher, url, read_on, bytes, sha256, rows } = index.source;
  const summary = !agency && !industry && wanted.offset === 0 ? summaryOf(index) : null;
  const answer = (count) => {
    const next = wanted.offset + count;
    const more = count > 0 && (count < taken.length || matched === null || next < matched);
    return {
      capability_reference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE,
      availability: "complete",
      request,
      contracts: taken.slice(0, count).map((entry) => ({ ...entry, source_url: page })),
      matched,
      matched_note: matched === null ? `Not counted: ${uncounted}.` : null,
      next_offset: more ? next : null,
      summary,
      coverage: { note: index.coverage, does_not_show: index.does_not_show, window: index.window, rows_set_aside: index.rows_set_aside },
      source: { name, publisher, page, url, read_on, bytes, sha256, rows },
      freshness: { as_of: index.as_of, read_on },
      error: null,
    };
  };
  // A long page is cut after a whole contract, and next_offset goes on from there.
  let count = taken.length;
  let result = answer(count);
  while (count > 1 && researchResponseBytes({ content: formatContractsEndingText(result), structuredContent: result }) > maximumBytes) result = answer(count -= 1);
  return result;
}

function browseResult(result, input) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("contracts.ending.browse provider must return an object");
  if (result.capability_reference !== CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE) throw new TypeError("contracts.ending.browse capability reference drifted");
  if (!CONTRACTS_ENDING_AVAILABILITY.includes(result.availability)) throw new TypeError("contracts.ending.browse availability is invalid");
  if (result.availability === "unavailable") {
    if (result.contracts !== null || result.error !== "unavailable") throw new TypeError("unavailable contracts.ending.browse output is inconsistent");
    return result;
  }
  if (!Array.isArray(result.contracts) || result.contracts.length > input.limit) throw new TypeError("contracts.ending.browse contracts are invalid");
  if (result.matched === null ? !result.matched_note : !isCount(result.matched)) throw new TypeError("contracts.ending.browse count is invalid");
  if (result.next_offset !== null && result.next_offset !== input.offset + result.contracts.length) throw new TypeError("contracts.ending.browse next_offset is invalid");
  if (!result.coverage || !result.source || !result.freshness) throw new TypeError("contracts.ending.browse coverage, source and freshness are required");
  return result;
}

export async function executeContractsEndingBrowse(provider, input = {}) {
  const normalized = normalizeContractsEndingBrowseInput(input);
  if (!provider || provider.capabilityReference !== CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE
      || provider.providerId !== CONTRACTS_ENDING_BROWSE_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("contracts.ending.browse requires the registered explicit provider");
  }
  return browseResult(await provider.execute(normalized), normalized);
}

export function contractsEndingBrowseProvider(store, options = {}) {
  return Object.freeze({
    capabilityReference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE,
    providerId: CONTRACTS_ENDING_BROWSE_PROVIDER_ID,
    execute: (input) => contractsEndingFromStore(store, input, options),
  });
}

// ---------------------------------------------------------------------------
// Text

/** An exact decimal string in dollars, without passing through a number. */
function dollars(amount) {
  if (amount === null) return "amount not in the file";
  const [, sign, whole, cents] = /^(-?)(\d+)\.(\d{2})$/.exec(amount);
  return `${sign}$${whole.replace(/\B(?=(\d{3})+$)/g, ",")}${cents === "00" ? "" : `.${cents}`}`;
}

const count = (value) => value.toLocaleString("en-US");

function contractLine(entry) {
  return [
    entry.end_date, entry.agency, entry.vendor ?? "vendor not printed", entry.title ?? "title not printed", dollars(entry.contract_amount), entry.contract_id,
    entry.registered_as_renewal === true ? "registered as a renewal" : null,
    entry.holder_contracts_with_agency > 1 ? `holder has ${count(entry.holder_contracts_with_agency)} registered contracts with this agency in the file` : null,
  ].filter(Boolean).join(" · ");
}

export function formatContractsEndingText(result) {
  if (result.availability === "unavailable") return "The list of contracts by end date is unavailable right now.";
  const { request, contracts, matched, next_offset: next, coverage, source, freshness } = result;
  const industry = request.industry_slug && (request.industry ?? "industry not stated");
  const scope = [request.agency, industry].filter(Boolean).join(", ");
  const head = `Registered City contracts${scope ? ` (${scope})` : ""} with a registered end date within ${request.months} ${request.months === 1 ? "month" : "months"} of ${freshness.as_of}. Each line gives the registered end date, agency, vendor, title, contract amount and contract id.`;
  const shown = contracts.length ? ` This page shows ${count(request.offset + 1)} to ${count(request.offset + contracts.length)}.` : " This page shows none.";
  const matches = matched === null ? result.matched_note : `${count(matched)} ${matched === 1 ? "contract matches" : "contracts match"}.`;
  return [
    head,
    contracts.map(contractLine).join("\n"),
    `${matches}${shown}${next === null ? "" : ` For the next page, repeat the same request with offset ${next}.`}`,
    `What this does not show: ${coverage.does_not_show.join(" ")}`,
    `Source: ${source.name}, ${source.publisher}, read ${source.read_on}. ${source.page}`,
  ].filter(Boolean).join("\n\n");
}
