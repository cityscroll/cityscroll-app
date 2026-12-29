// Worker provider and HTTP adapter for bid_openings.browse@1. The records are
// read from the published data store: two indexes, and one small file for each
// opening on the page. A lookup never reaches an agency's site.

import {
  BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE,
  BID_OPENINGS_BROWSE_LIMITS,
  BID_OPENINGS_BROWSE_PROVIDER_ID,
  BID_OPENINGS_BROWSE_REPRESENTATIONS,
  bidNumberKey,
  bidOpeningsBrowseProvider,
  executeBidOpeningsBrowse,
  formatBidOpeningsText,
  openingsForNumber,
} from "../../capabilities/bid_openings.mjs";
import { PUBLISHED_BID_COMPETITION_SCHEMA } from "../../capabilities/procurement_oversight.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES } from "../../capabilities/research_response_limits.mjs";
import { handleDataPlaneRequest } from "./lib/data_plane_origin.mjs";
import { sha256Hex } from "./lib/vendor_payments.mjs";

export const BID_OPENINGS_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.bid-openings@1",
  capabilityReference: BID_OPENINGS_BROWSE_CAPABILITY_REFERENCE,
  providerId: BID_OPENINGS_BROWSE_PROVIDER_ID,
  route: "GET /bid-openings",
  surface: "Bid openings lookup",
  representations: BID_OPENINGS_BROWSE_REPRESENTATIONS,
});

const ORIGIN = "https://api.cityscroll.org";
const PREFIX = "/data/bid-ledger/";
const INDEX_SCHEMAS = Object.freeze({
  "index.json": "cityscroll.bid_ledger.v1", "bidders.json": "cityscroll.bid_ledger_bidders.v1", "competition.json": PUBLISHED_BID_COMPETITION_SCHEMA,
  "rivals.json": "cityscroll.bid_ledger_rivals.v1",
});
const OPENING_SCHEMA = "cityscroll.bid_ledger_opening.v1";
// The records change twice a day.
const CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";
const MCP_FIELDS = Object.freeze({ number: "number", company: "company", agency: "agency", opened_from: "openedFrom", opened_to: "openedTo", limit: "limit", cursor: "cursor" });
const HTTP_FIELDS = Object.freeze({ contract: "number", company: "company", agency: "agency", from: "openedFrom", to: "openedTo", limit: "limit", cursor: "cursor" });

/** The published records of one environment. An index is parsed once for as long as its release stands. */
export function createBidLedgerStore(env, { read = handleDataPlaneRequest, held = new Map() } = {}) {
  async function fetchFile(path, headers = {}) {
    const response = await read(new Request(`${ORIGIN}${PREFIX}${path}`, { headers }), env);
    if (response?.status !== 200 && response?.status !== 304) throw new Error(`published bid records are unavailable (${response?.status ?? "no data store"}) for ${path}`);
    return response;
  }
  async function indexFile(name) {
    const kept = held.get(name);
    const response = await fetchFile(name, kept ? { "if-none-match": kept.etag } : {});
    if (response.status === 304) return kept.document;
    const document = await response.json();
    if (document?.schema !== INDEX_SCHEMAS[name]) throw new Error(`published bid records have an unknown shape in ${name}`);
    held.set(name, { etag: response.headers.get("etag") ?? "", document });
    return document;
  }
  return {
    index: () => indexFile("index.json"),
    bidders: () => indexFile("bidders.json"),
    competition: () => indexFile("competition.json"),
    // The pairs of firms on the same openings. A reader gives a company's record without them when this throws.
    rivals: () => indexFile("rivals.json"),
    async opening(path) {
      if (!/^openings\/[A-Z0-9-]+\.json$/.test(path)) throw new Error("not the path of an opening");
      const text = await (await fetchFile(path)).text();
      const document = JSON.parse(text);
      if (document?.schema !== OPENING_SCHEMA) throw new Error(`published bid records have an unknown shape in ${path}`);
      return { document, sha256: await sha256Hex(text) };
    },
  };
}

const heldIndexes = new Map();

/** The competition figures published with the records. */
export const publishedBidCompetition = (env) => (env?.BID_LEDGER_STORE ?? createBidLedgerStore(env, { held: heldIndexes })).competition();

/** Explicit provider over the published records, or over a store a caller injects. */
export function workerBidOpeningsBrowse(env, options = {}) {
  return bidOpeningsBrowseProvider(env?.BID_LEDGER_STORE ?? createBidLedgerStore(env, { held: heldIndexes }), { origin: ORIGIN, ...options });
}

export const mcpBidOpeningsBrowse = (env) => workerBidOpeningsBrowse(env, { maximumBytes: RESEARCH_STRUCTURED_MAX_BYTES - 6 * 1024 });

export function mcpBidOpeningsBrowseInput(args = {}) {
  const given = Object.entries(args || {}).filter(([field]) => !["identifier_path", "identifier_offset", "identifier_limit"].includes(field));
  const unknown = given.find(([field]) => !Object.hasOwn(MCP_FIELDS, field));
  if (unknown) throw new TypeError(`browse_bid_openings does not accept field: ${unknown[0]}`);
  return Object.fromEntries(given.map(([field, value]) => [MCP_FIELDS[field], value]));
}

/**
 * For a contracts search that found nothing: the bid openings whose number is
 * the text searched for, or null. A bid opening comes before the contract.
 */
export async function bidOpeningsBesideContracts(env, query) {
  if (!query || !/\d/.test(query) || bidNumberKey(query).length < 4) return null;
  try {
    const store = env?.BID_LEDGER_STORE ?? createBidLedgerStore(env, { held: heldIndexes });
    const found = openingsForNumber(await store.index(), query);
    if (!found.length) return null;
    return {
      tool: "browse_bid_openings",
      arguments: { number: query },
      openings_found: found.length,
      message: `No contract has the number ${query}, but we have ${found.length === 1 ? "a bid opening" : `${found.length} bid openings`} with it. Use browse_bid_openings with number "${query}" to see the bidders and their amounts.`,
    };
  } catch {
    return null;
  }
}

const corsHeaders = () => ({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type",
});

function json(body, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": cacheControl, "X-Content-Type-Options": "nosniff" },
  });
}

function httpInput(params) {
  const given = [...params].filter(([name]) => name !== "format");
  const unknown = given.find(([name]) => !Object.hasOwn(HTTP_FIELDS, name));
  if (unknown) throw new TypeError(`unknown parameter: ${unknown[0]}. Use ${Object.keys(HTTP_FIELDS).join(", ")}`);
  return Object.fromEntries(given.filter(([, value]) => value !== "").map(([name, value]) => [HTTP_FIELDS[name], name === "limit" ? Number(value) : value]));
}

/**
 * GET /bid-openings. With `contract`, the newest opening that has the number is
 * also at the top of the answer: `bids`, and `input_sha256`, the SHA-256 of the
 * published file they were read from. `build_commit` is the commit of the
 * deployed service that answered.
 */
export async function handleBidOpenings(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  const url = new URL(request.url);
  try {
    const input = httpInput(url.searchParams);
    const result = await executeBidOpeningsBrowse(workerBidOpeningsBrowse(env), input);
    if (result.availability === "unavailable") return json(result, 503);
    if (url.searchParams.get("format") === "text") {
      return new Response(formatBidOpeningsText(result), {
        status: 200,
        headers: { ...corsHeaders(), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": CACHE_CONTROL, "X-Content-Type-Options": "nosniff" },
      });
    }
    const named = input.number ? result.results[0] : null;
    return json({
      build_commit: env?.GIT_COMMIT_SHA ?? null,
      ...(named ? { input_sha256: named.record_sha256, input_url: named.record_url, bids: named.bids } : {}),
      ...result,
    }, 200, CACHE_CONTROL);
  } catch (error) {
    if (error instanceof TypeError) return json({ ok: false, reason: "invalid-request", message: error.message }, 400);
    console.error("Bid openings request failed:", String(error?.message || error));
    return json({ ok: false, reason: "unavailable" }, 503);
  }
}

export { BID_OPENINGS_BROWSE_LIMITS, executeBidOpeningsBrowse, formatBidOpeningsText };
