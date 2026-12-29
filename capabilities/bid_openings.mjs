// Transport-neutral contract for looking up bid openings: who bid on a City
// solicitation, what each of them asked, and how often one company was the
// lowest. The records are published ones (data/bid-ledger/): the bid sheets of
// DOT, DEP and DCAS as each agency prints them. A low bid is not an award, and
// a figure the sheet's reader could not settle stays null.

export const BID_OPENINGS_BROWSE_CAPABILITY_ID = "bid_openings.browse";
export const BID_OPENINGS_BROWSE_CAPABILITY_VERSION = "1.1.0";
export const BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE = "bid_openings.browse@1";
export const BID_OPENINGS_BROWSE_PROVIDER_ID = "worker-r2.bid-ledger.browse";
export const BID_OPENINGS_BROWSE_LIMITS = Object.freeze({
  filterMaximumLength: 240,
  cursorMaximumLength: 512,
  minimum: 1,
  maximum: 10,
  default: 10,
  companyRecords: 5,
  rivalsPerCompany: 10,
});
export const BID_OPENINGS_AVAILABILITY = Object.freeze(["complete", "empty", "unavailable"]);
export const BID_OPENINGS_AGENCIES = Object.freeze(["DCAS", "DEP", "DOT"]);
export const BID_OPENINGS_BROWSE_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "paged bid openings with every bidder and amount, and a company's record with the companies it bid against" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "bounded bid opening summary" }),
]);

const INPUT_FIELDS = new Set(["number", "company", "agency", "openedFrom", "openedTo", "limit", "cursor"]);
const SCOPE_NOTE = "Bids as each agency prints them. The lowest bid is not an award: the agency may reject it, and the contract may never be registered.";
const RIVALS_NOTE = "Counted on openings whose whole bidder list was read; a contract is compared only where every amount was read. Companies in one trade meet often, and the lowest bid is not an award.";

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const BID_OPENINGS_BROWSE_CAPABILITY = deepFreeze({
  id: BID_OPENINGS_BROWSE_CAPABILITY_ID,
  version: BID_OPENINGS_BROWSE_CAPABILITY_VERSION,
  reference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-materialized-read", machineFanOut: "two-indexes-and-one-file-per-result" },
  bounds: { input: BID_OPENINGS_BROWSE_LIMITS, output: { maximumResults: BID_OPENINGS_BROWSE_LIMITS.maximum } },
  input: {
    schema: "cityscroll.capability.bid_openings_browse.input.v1",
    filters: "one contract number, PIN or e-PIN, a company name, an agency, and an opening-date range",
    pagination: "opaque cursor bound to the normalized filters and the published release",
    limits: BID_OPENINGS_BROWSE_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.bid_openings_browse.output.v1",
    fields: ["capability_reference", "availability", "results", "total_matches", "company", "pagination", "filters", "coverage", "freshness", "error"],
    availability: BID_OPENINGS_AVAILABILITY,
    representations: BID_OPENINGS_BROWSE_REPRESENTATIONS,
    recordStates: "bidders_complete is false when part of a bid sheet was not read; an amount or rank that was not read is null and never zero-filled; company.records state how many openings rest on such a sheet; a record's rivals is null when the published pairs could not be read, and is counted only on openings whose whole bidder list was read",
  },
  provenance: {
    identity: "result.id, with the contract number, PIN and e-PIN printed for it",
    sourceObservation: "result.source.url, the agency's own bid file, with its SHA-256 and the day it was read",
    coverage: "coverage.sources names each agency list and the day it was last read",
  },
  freshness: {
    owner: "published bid records, refreshed twice a day",
    projection: "read_on for each agency list",
  },
  provider: {
    id: BID_OPENINGS_BROWSE_PROVIDER_ID,
    module: "worker/src/bid_openings.mjs",
    export: "workerBidOpeningsBrowse",
    store: "published data store (R2)",
    readModel: "cityscroll.bid_ledger.v1",
  },
  examples: [
    {
      input: { number: "C547B" },
      output: { availability: "complete", total_matches: 1 },
    },
    {
      input: { company: "Welsbach Electric", agency: "DOT", limit: 5 },
      output: { availability: "complete", pagination: { limit: 5 } },
    },
  ],
  adapters: [
    {
      id: "worker-http.bid-openings@1",
      module: "worker/src/bid_openings.mjs",
      kind: "http-route",
      route: "GET /bid-openings",
      surface: "Bid openings lookup",
      representations: BID_OPENINGS_BROWSE_REPRESENTATIONS,
    },
    {
      id: "mcp.browse_bid_openings@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "browse_bid_openings",
      route: "POST /mcp",
      surface: "MCP",
      representations: BID_OPENINGS_BROWSE_REPRESENTATIONS,
    },
  ],
});

// ---------------------------------------------------------------------------
// Matching

/** A contract number, PIN or e-PIN without its punctuation: `C-547B` and `c547b` are one number. */
export function bidNumberKey(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const nameWords = (value) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase()
  .replace(/&/g, " AND ").replace(/['’.]/g, "").replace(/[^A-Z0-9]+/g, " ").trim();
const compact = (value) => nameWords(value).replaceAll(" ", "");

/**
 * True when a printed name holds the words asked for, in order and from the
 * start of a word, or starts with them once spaces and hyphens are dropped:
 * "EJ Electric" finds "E-J Electric Installation Co." and "Ace" does not find
 * "Place".
 */
export function companyNameMatches(printed, query) {
  const wanted = nameWords(query);
  if (!wanted) return false;
  return ` ${nameWords(printed)}`.includes(` ${wanted}`) || compact(printed).startsWith(compact(query));
}

/** The openings that one number names, newest first. */
export function openingsForNumber(index, number) {
  const key = bidNumberKey(number);
  if (!key) return [];
  return (index?.openings ?? []).filter((opening) => (
    [opening.contract_number, opening.pin, opening.epin, opening.pin_on_sheet].some((printed) => printed && bidNumberKey(printed) === key)
  ));
}

// ---------------------------------------------------------------------------
// Input

function day(value) {
  const match = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})$/);
  if (!match) return null;
  const parsed = new Date(`${match[1]}T00:00:00Z`);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== match[1] ? null : match[1];
}

function filterText(value, name) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > BID_OPENINGS_BROWSE_LIMITS.filterMaximumLength) throw new TypeError(`${name} must be a bounded string`);
  return value.trim() || null;
}

export function normalizeBidOpeningsBrowseInput(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("bid_openings.browse must be an object");
  for (const field of Object.keys(input)) {
    if (!INPUT_FIELDS.has(field)) throw new TypeError(`bid_openings.browse does not accept field: ${field}`);
  }
  const number = filterText(input.number, "number");
  if (number && !bidNumberKey(number)) throw new TypeError("number must hold a letter or a digit");
  const company = filterText(input.company, "company");
  if (company && compact(company).length < 2) throw new TypeError("company must hold at least two letters or digits");
  const agency = filterText(input.agency, "agency")?.toUpperCase() ?? null;
  if (agency && !BID_OPENINGS_AGENCIES.includes(agency)) throw new TypeError(`agency must be one of ${BID_OPENINGS_AGENCIES.join(", ")}`);
  const dates = {};
  for (const field of ["openedFrom", "openedTo"]) {
    const given = input[field] == null || input[field] === "" ? null : input[field];
    dates[field] = given === null ? null : day(given);
    if (given !== null && !dates[field]) throw new TypeError(`${field} must be a valid ISO date`);
  }
  if (dates.openedFrom && dates.openedTo && dates.openedFrom > dates.openedTo) throw new TypeError("openedFrom must not be after openedTo");
  const limit = input.limit == null ? BID_OPENINGS_BROWSE_LIMITS.default : input.limit;
  if (!Number.isInteger(limit) || limit < BID_OPENINGS_BROWSE_LIMITS.minimum || limit > BID_OPENINGS_BROWSE_LIMITS.maximum) {
    throw new TypeError(`limit must be an integer from ${BID_OPENINGS_BROWSE_LIMITS.minimum} through ${BID_OPENINGS_BROWSE_LIMITS.maximum}`);
  }
  const cursor = input.cursor == null ? null : input.cursor;
  if (cursor !== null && (typeof cursor !== "string" || cursor.length > BID_OPENINGS_BROWSE_LIMITS.cursorMaximumLength)) throw new TypeError("cursor must be a bounded string");
  return { number, company, agency, ...dates, limit, cursor };
}

function fingerprint(value) {
  let hash = 2166136261;
  for (const character of JSON.stringify(value)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const encodeCursor = (offset, stamp) => `${offset}.${stamp}`;

function decodeCursor(value, stamp) {
  const match = /^(\d{1,6})\.([0-9a-f]{8})$/.exec(value);
  if (!match || match[2] !== stamp) throw new TypeError("cursor is invalid or stale");
  return Number(match[1]);
}

// ---------------------------------------------------------------------------
// Read

const unavailable = () => ({
  capability_reference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE, availability: "unavailable", results: null, total_matches: null, company: null,
  pagination: null, filters: null, coverage: null, freshness: null, error: "unavailable",
});

const recordOf = (firm, rivals) => ({
  name: firm.name, names_printed: firm.names_printed, openings: firm.openings, openings_with_an_incomplete_list: firm.openings_with_an_incomplete_list,
  low_openings: firm.low_openings, lots: firm.lots, low_lots: firm.low_lots, by_agency: firm.by_agency, first_on: firm.first_on, last_on: firm.last_on,
  rivals,
});

const isCount = (value) => Number.isInteger(value) && value >= 0;
const isPair = (pair) => pair && typeof pair === "object" && Array.isArray(pair.bidders) && pair.bidders.length === 2 && pair.bidders.every((id) => typeof id === "string" && id !== "")
  && Array.isArray(pair.low_lots) && pair.low_lots.length === 2 && pair.low_lots.every(isCount)
  && [pair.shared_openings, pair.shared_lots, pair.lots_with_a_low_bid, pair.lots_another_bidder_was_low].every(isCount);

/**
 * The companies a firm bid against, from the published pairs: the one it met
 * on the most openings first. `total` counts them all and `listed` holds the
 * first `rivalsPerCompany`. The counts are the published ones. A pair that
 * names a firm the bidder file does not hold is left out. Null when the pairs
 * were not read, so that "none" is never said for "not known".
 */
export function rivalsOfFirm(firm, pairs, firms, { origin = "https://api.cityscroll.org", limit = BID_OPENINGS_BROWSE_LIMITS.rivalsPerCompany } = {}) {
  if (!Array.isArray(pairs) || typeof firm?.id !== "string") return null;
  const nameOf = new Map(firms.filter((one) => typeof one?.id === "string").map((one) => [one.id, one.name]));
  const rows = [];
  for (const pair of pairs) {
    if (!isPair(pair)) return null;
    const at = pair.bidders.indexOf(firm.id);
    const other = at === -1 ? null : pair.bidders[1 - at];
    if (other === null || other === firm.id || !nameOf.has(other)) continue;
    rows.push({
      name: nameOf.get(other), shared_openings: pair.shared_openings, shared_lots: pair.shared_lots, lots_with_a_low_bid: pair.lots_with_a_low_bid,
      low_lots_of_this_company: pair.low_lots[at], low_lots_of_the_other_company: pair.low_lots[1 - at], lots_another_bidder_was_low: pair.lots_another_bidder_was_low,
    });
  }
  rows.sort((a, b) => b.shared_openings - a.shared_openings || b.lots_with_a_low_bid - a.lots_with_a_low_bid || a.name.localeCompare(b.name));
  return { total: rows.length, listed: rows.slice(0, limit), truncated: rows.length > limit, note: RIVALS_NOTE, all_pairs_url: `${origin}/data/bid-ledger/rivals.json` };
}

/** Names that are the query, then those that begin with it, then the rest; the firm with more openings first. */
function byCloseness(query) {
  const wanted = compact(query);
  const rank = (firm) => Math.min(...firm.names_printed.map((name) => (compact(name) === wanted ? 0 : compact(name).startsWith(wanted) ? 1 : 2)));
  return (a, b) => rank(a) - rank(b) || b.openings - a.openings || a.name.localeCompare(b.name);
}

function resultOf(row, { document, sha256 }, origin) {
  const { schema, build_commit: buildCommit, ...opening } = document;
  return { ...opening, record_url: `${origin}/data/bid-ledger/${row.path}`, record_sha256: sha256, record_build_commit: buildCommit };
}

/**
 * The lookup over the published records. `store.index()` and `store.bidders()`
 * return the two indexes and `store.opening(path)` returns
 * `{ document, sha256 }`, the hash being that of the served bytes. A page over
 * `maximumBytes` is cut after a whole opening and its cursor continues there.
 */
export async function bidOpeningsFromStore(store, input = {}, { origin = "https://api.cityscroll.org", maximumBytes = Infinity } = {}) {
  const wanted = normalizeBidOpeningsBrowseInput(input);
  let index;
  let firms = null;
  try {
    index = await store.index();
    if (!Array.isArray(index?.openings) || !index.openings.length) return unavailable();
    if (wanted.company) {
      firms = (await store.bidders())?.bidders;
      if (!Array.isArray(firms)) return unavailable();
    }
  } catch {
    return unavailable();
  }

  const filters = { number: wanted.number, company: wanted.company, agency: wanted.agency, opened_from: wanted.openedFrom, opened_to: wanted.openedTo };
  const stamp = fingerprint({ filters, build: index.build_commit, count: index.openings.length, first: index.openings[0]?.id, sources: index.sources });
  let company = null;
  let rows = wanted.number ? openingsForNumber(index, wanted.number) : index.openings;
  if (firms) {
    const found = firms.filter((firm) => firm.names_printed.some((name) => companyNameMatches(name, wanted.company))).sort(byCloseness(wanted.company));
    const ids = new Set(found.flatMap((firm) => firm.opening_ids));
    rows = rows.filter((row) => ids.has(row.id));
    // The pairs are a file of their own: a company's record is given without them when it cannot be read.
    let pairs = null;
    if (found.length && typeof store.rivals === "function") {
      try {
        pairs = (await store.rivals())?.pairs ?? null;
      } catch {
        pairs = null;
      }
    }
    company = { query: wanted.company, companies_found: found.length, records: found.slice(0, BID_OPENINGS_BROWSE_LIMITS.companyRecords).map((firm) => recordOf(firm, rivalsOfFirm(firm, pairs, firms, { origin }))) };
  }
  // A sheet that prints no opening date is placed by the day bids were due.
  const dayOf = (row) => row.opened_on ?? row.bids_due_on;
  rows = rows.filter((row) => (!wanted.agency || row.agency === wanted.agency)
    && (!wanted.openedFrom || (dayOf(row) && dayOf(row) >= wanted.openedFrom))
    && (!wanted.openedTo || (dayOf(row) && dayOf(row) <= wanted.openedTo)));

  const offset = wanted.cursor ? decodeCursor(wanted.cursor, stamp) : 0;
  if (offset > rows.length) throw new TypeError("cursor is invalid or stale");
  const page = rows.slice(offset, offset + wanted.limit);
  let results;
  try {
    results = await Promise.all(page.map(async (row) => resultOf(row, await store.opening(row.path), origin)));
  } catch {
    return unavailable();
  }
  const size = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  // What a company's record takes is taken from the room the openings have.
  const room = maximumBytes - (company ? size(company) : 0);
  while (results.length > 1 && size(results) > room) results.pop();
  const next = offset + results.length;
  return {
    capability_reference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE,
    availability: rows.length ? "complete" : "empty",
    results,
    total_matches: rows.length,
    company,
    pagination: {
      limit: wanted.limit, returned: results.length, offset, truncated: next < rows.length,
      next_cursor: next < rows.length ? encodeCursor(next, stamp) : null,
    },
    filters,
    coverage: {
      state: "observed", note: SCOPE_NOTE, openings: index.counts?.openings ?? index.openings.length, by_agency: index.counts?.by_agency ?? null,
      sources: (index.sources ?? []).map((source) => ({ agency: source.agency, publisher: source.publisher, page: source.page, read_on: source.read_on, last_read_failed: Boolean(source.last_run) })),
    },
    freshness: { read_on: (index.sources ?? []).map((source) => source.read_on).filter(Boolean).sort().at(-1) ?? null, build_commit: index.build_commit ?? null },
    error: null,
  };
}

function browseResult(result, input) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("bid_openings.browse provider must return an object");
  if (result.capability_reference !== BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE) throw new TypeError("bid_openings.browse capability reference drifted");
  if (!BID_OPENINGS_AVAILABILITY.includes(result.availability)) throw new TypeError("bid_openings.browse availability is invalid");
  if (result.availability === "unavailable") {
    if (result.results !== null || result.error !== "unavailable") throw new TypeError("unavailable bid_openings.browse output is inconsistent");
    return result;
  }
  if (!Array.isArray(result.results) || result.results.length > input.limit || !Number.isInteger(result.total_matches) || result.total_matches < result.results.length) {
    throw new TypeError("bid_openings.browse results are invalid");
  }
  if ((result.availability === "empty") !== (result.total_matches === 0)) throw new TypeError("bid_openings.browse availability does not match its results");
  const page = result.pagination;
  if (!page || page.returned !== result.results.length || page.truncated !== Boolean(page.next_cursor)) throw new TypeError("bid_openings.browse pagination is invalid");
  if (!result.coverage || !result.freshness) throw new TypeError("bid_openings.browse coverage and freshness are required");
  return result;
}

export async function executeBidOpeningsBrowse(provider, input = {}) {
  const normalized = normalizeBidOpeningsBrowseInput(input);
  if (!provider || provider.capabilityReference !== BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE
      || provider.providerId !== BID_OPENINGS_BROWSE_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("bid_openings.browse requires the registered explicit provider");
  }
  return browseResult(await provider.execute(normalized), normalized);
}

export function bidOpeningsBrowseProvider(store, options = {}) {
  return Object.freeze({
    capabilityReference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE,
    providerId: BID_OPENINGS_BROWSE_PROVIDER_ID,
    execute: (input) => bidOpeningsFromStore(store, input, options),
  });
}

// ---------------------------------------------------------------------------
// Text

const dollars = (amount) => `$${Number(amount).toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(amount) ? 0 : 2, maximumFractionDigits: 2 })}`;
const times = (count) => (count === 1 ? "once" : `${count} times`);

function openingText(opening) {
  const numbers = [opening.contract_number, opening.pin, opening.epin].filter(Boolean);
  const date = opening.opened_on ? `opened ${opening.opened_on}` : opening.bids_due_on ? `bids due ${opening.bids_due_on}` : "date not printed";
  const lines = [`${opening.agency} ${[...new Set(numbers)].join(" / ")} · ${opening.title ?? "title not printed"} · ${date}`];
  if (opening.lots) {
    for (const lot of opening.lots.slice(0, 6)) lines.push(`  ${lot.name}: ${lot.low_amount_usd === null ? "lowest bid not read" : `lowest ${dollars(lot.low_amount_usd)}${lot.low_bidder ? ` from ${lot.low_bidder}` : ""}`}`);
    if (opening.lots.length > 6) lines.push(`  and ${opening.lots.length - 6} more contracts or options`);
  } else {
    for (const bid of opening.bids.slice(0, 12)) lines.push(`  ${bid.bidder}: ${bid.amount_usd === null ? "amount not read" : dollars(bid.amount_usd)}`);
    if (opening.bids.length > 12) lines.push(`  and ${opening.bids.length - 12} more bidders`);
  }
  if (typeof opening.engineers_estimate_usd === "number") lines.push(`  Engineer's estimate: ${dollars(opening.engineers_estimate_usd)}`);
  if (!opening.bidders_complete) lines.push("  Part of this bid sheet was not read, so a bidder or an amount may be missing.");
  lines.push(`  City file: ${opening.source.url}`);
  return lines.join("\n");
}

/** The companies a firm met most often, in words. Nothing when the pairs were not read. */
function rivalsText(firm) {
  const rivals = firm.rivals;
  if (!rivals) return "";
  if (!rivals.total) return "\n  No other company is on an opening with it whose whole bidder list was read.";
  const lines = rivals.listed.slice(0, 5).map((row) => (
    `  ${row.name}: ${row.shared_openings} openings with both; of ${row.lots_with_a_low_bid} contracts compared, ${firm.name} was lowest on ${row.low_lots_of_this_company}, ${row.name} on ${row.low_lots_of_the_other_company}, a third bidder on ${row.lots_another_bidder_was_low}.`
  ));
  return `\n  It bid against ${rivals.total} other ${rivals.total === 1 ? "company" : "companies"}. Met most often:\n${lines.join("\n")}\n  ${rivals.note}`;
}

export function formatBidOpeningsText(result) {
  if (result.availability === "unavailable") return "Bid openings are unavailable right now.";
  const firms = (result.company?.records ?? []).map((firm) => (
    `${firm.name}: on ${firm.openings} bid openings${firm.first_on ? ` from ${firm.first_on} to ${firm.last_on}` : ""}, lowest on at least one contract ${times(firm.low_openings)}. ${firm.openings_with_an_incomplete_list} of these rest on a sheet read only in part.${rivalsText(firm)}`
  ));
  const read = result.freshness?.read_on ? ` Last read from the agencies on ${result.freshness.read_on}.` : "";
  const head = result.total_matches
    ? `Showing ${result.results.length} of ${result.total_matches} bid openings at DOT, DEP and DCAS.${read} ${result.coverage.note}`
    : `We have no bid opening that matches. We hold ${result.coverage.openings} openings from DOT, DEP and DCAS.${read}`;
  return [head, ...firms, ...result.results.map(openingText)].join("\n\n");
}
