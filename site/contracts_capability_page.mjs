// Contracts list at /browse/contracts/ as a thin server-rendered projection.
//
// One deterministic pipeline: a query becomes a state, the state selects one
// read, the read becomes one `contracts.browse@1`-shaped result, and that single
// object feeds the HTML document, the semantic XML view and the parity checks.
//
//   Open RFPs      the committed open-solicitation snapshot (City Record
//                  solicitations still accepting responses). The browse
//                  capability's own population holds almost no solicitation
//                  rows, so the snapshot is the owner of this list.
//   Recent awards  `contracts.browse@1` over the registered population
//                  (Checkbook NYC registered expense contracts), read through
//                  the Worker adapter, newest registration first.
//
// Every active URL filter is one removable chip and one selected control, so a
// filter is never applied without being visible. The module makes no browser
// request and ships no script of its own; the optional island only swaps the
// results region for the same document the server would have returned.

import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { canonicalAgency, resolveAgencyIdentity } from "./agency_identity.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { resolveProcurementBridge } from "./external_bridge.mjs";
import { normalizeProcurementTitle } from "./procurement_title_normalizer.mjs";
import { openContractSnapshotProjection } from "./resident_snapshot_queries.mjs";

export const CONTRACTS_PAGE_SCHEMA = "cityscroll.contracts_capability_page.v1";
export const CONTRACTS_PAGE_ROUTE = "/browse/contracts/";
export const CONTRACTS_PAGE_CAPABILITY = "contracts.browse@1";
export const CONTRACTS_PAGE_LIMIT = 25;
export const CONTRACTS_ISLAND_PATH = "contracts_island.mjs";
const CONTRACTS_READ_MODEL = "https://api.cityscroll.org/contracts";
const OPEN_SNAPSHOT_PATH = "/data/money_default_open.json";
const AGENCY_SNAPSHOT_PATH = "/data/money_procurement_agencies.json";

const MIN_AMOUNTS = Object.freeze([
  [100_000, "$100K or more"],
  [1_000_000, "$1M or more"],
  [10_000_000, "$10M or more"],
  [100_000_000, "$100M or more"],
]);

const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const clean = (value, max = 300) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

// ---------------------------------------------------------------------------
// Formatting

/** Whole dollars; cents only when the amount has them, always two digits. */
export function contractsMoney(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const whole = Number.isInteger(value);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(value);
}

/** `$1.2B`, `$340M`: a large total is read at a glance and never shows half cents. */
export function contractsCompactMoney(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  if (Math.abs(value) < 1_000_000) return contractsMoney(Math.round(value));
  const [divisor, suffix] = Math.abs(value) >= 1e9 ? [1e9, "B"] : [1e6, "M"];
  const scaled = Math.round((value / divisor) * 10) / 10;
  return `$${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}${suffix}`;
}

/** `2026-11-28` or a timestamp as `Nov 28, 2026`; anything else is dropped. */
export function contractsDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${MONTHS[month - 1]} ${day}, ${match[1]}`;
}

/** A City Record due stamp is New York wall time with no zone: `Dec 2, 2026, 10:00 AM ET`. */
export function contractsDeadline(value) {
  const text = clean(value, 40);
  const day = contractsDay(text);
  if (!day) return "";
  const time = text.match(/T(\d{2}):(\d{2})/);
  if (!time) return day;
  const hour = Number(time[1]);
  const minute = time[2];
  if (hour === 0 && minute === "00") return day;
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${day}, ${twelve}:${minute} ${hour < 12 ? "AM" : "PM"} ET`;
}

const SMALL_WORDS = /\b(rfp|pqvl|m\/wbe|doe|it|npt|boe)\b/gi;

/** Publisher methods arrive upper-cased; the reader sees sentence case. */
export function readableLabel(value) {
  const text = clean(value, 200);
  if (!text) return "";
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (!letters || letters !== letters.toUpperCase()) return text;
  const lower = text.toLowerCase().replace(SMALL_WORDS, (word) => word.toUpperCase());
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

// ---------------------------------------------------------------------------
// Query state

const AWARD_ONLY_KEYS = Object.freeze({
  vendor: "ap_vendor",
  fiscal_year: "ap_fy",
  amount_band: "ap_amount_band",
  award_method: "ap_award_method",
  industry: "ap_industry",
  max_amount: "ap_max",
  city_record_match: "ap_city_record_match",
});

const CITY_RECORD_MATCH_LABEL = Object.freeze({
  exact: "an exact City Record notice was found",
  none: "no exact City Record notice was found",
  cannot_evaluate_missing_pin: "the contract has no PIN to match",
});

function first(params, ...names) {
  for (const name of names) {
    const value = clean(params.get(name), 240);
    if (value) return value;
  }
  return "";
}

function positiveNumber(value) {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function parseFacetParam(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function agencyFromFacet(facet) {
  if (!facet) return "";
  const refs = Array.isArray(facet.entity_refs_all) ? facet.entity_refs_all : [];
  for (const ref of refs) {
    const text = clean(ref, 200);
    if (!text.startsWith("agency:id:")) continue;
    const slug = text.slice("agency:id:".length);
    const resolved = resolveAgencyIdentity(slug);
    if (resolved?.canonical_name) return resolved.canonical_name;
  }
  const rawAgency = clean(facet.agency, 240);
  if (!rawAgency) return "";
  const resolved = resolveAgencyIdentity(rawAgency);
  return resolved?.canonical_name || rawAgency;
}

function keywordFromFacet(facet) {
  if (!facet) return "";
  const direct = clean(facet.q, 240);
  if (direct) return direct;
  if (Array.isArray(facet.keywords)) {
    const firstWord = facet.keywords.map((word) => clean(word, 120)).find(Boolean);
    if (firstWord) return firstWord;
  }
  return "";
}

/**
 * The state one URL describes. Award-list parameters keep their `ap_` spelling;
 * `agency` and `ap_agency` are one filter, so a link written either way lands on
 * the same selected control and the same chip. Structured `?facet=` handoffs
 * (such as Following's "See current matches") project into the same visible
 * controls so a filter is never silently dropped.
 */
export function parseContractsQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || ""));
  const facet = parseFacetParam(params.get("facet"));
  const explicitMode = clean(params.get("mode"), 20);
  const mode = explicitMode === "award" || (!explicitMode && clean(facet?.noticeType, 20) === "award")
    ? "award"
    : "open";
  const award = mode === "award";
  const fiscalYear = Number(first(params, "ap_fy", "fiscal_year"));
  const explicitAgency = award ? first(params, "ap_agency", "agency") : first(params, "agency");
  const state = {
    mode,
    q: first(params, "q", "kw") || keywordFromFacet(facet),
    agency: explicitAgency || agencyFromFacet(facet),
    // No open solicitation publishes an amount, so a value floor belongs to the
    // awards list alone; an open-list address that carries one is redirected.
    min_amount: award ? positiveNumber(first(params, "ap_min", "min_amount", "minamt")) : null,
    page: Math.max(1, Math.floor(Number(first(params, "page")) || 1)),
    after: first(params, "after"),
    context: params.get("context") === "1",
    closing: !award && (first(params, "closing") === "week" || facet?.closingWeek === true),
    vendor: "",
    fiscal_year: null,
    amount_band: "",
    award_method: "",
    industry: "",
    max_amount: null,
    retroactive: false,
    city_record_match: "",
  };
  if (award) {
    state.vendor = first(params, "ap_vendor");
    state.fiscal_year = Number.isInteger(fiscalYear) && fiscalYear > 1990 ? fiscalYear : null;
    state.amount_band = first(params, "ap_amount_band");
    state.award_method = first(params, "ap_award_method");
    state.industry = first(params, "ap_industry");
    state.max_amount = positiveNumber(first(params, "ap_max"));
    state.retroactive = first(params, "retroactive").toLowerCase() === "true";
    state.city_record_match = first(params, "ap_city_record_match");
  }
  return state;
}

/** The URL for a state, with the named keys removed. Parameter order is fixed. */
export function contractsHref(state, { drop = [], set = {}, route = CONTRACTS_PAGE_ROUTE } = {}) {
  const skip = new Set(drop);
  const params = new URLSearchParams();
  const put = (key, value) => {
    if (skip.has(key) || value === "" || value == null || value === false) return;
    params.set(key, String(value));
  };
  const award = (set.mode ?? state.mode) === "award";
  if (award) put("mode", "award");
  put("q", state.q);
  put(award ? "ap_agency" : "agency", state.agency);
  put(award ? "ap_min" : "min_amount", state.min_amount);
  if (award) {
    put("ap_vendor", state.vendor);
    put("ap_fy", state.fiscal_year);
    put("ap_amount_band", state.amount_band);
    put("ap_award_method", state.award_method);
    put("ap_industry", state.industry);
    put("ap_max", state.max_amount);
    put("retroactive", state.retroactive ? "true" : "");
    put("ap_city_record_match", state.city_record_match);
  } else {
    put("closing", state.closing ? "week" : "");
  }
  for (const [key, value] of Object.entries(set)) {
    if (key === "mode") continue;
    if (value === "" || value == null) params.delete(key);
    else params.set(key, String(value));
  }
  const query = params.toString();
  return `${route}${query ? `?${query}` : ""}`;
}

const OPEN_LIST_UNSUPPORTED = new Set(["min_amount", "minamt", "after", "retroactive"]);

/**
 * The address a request should be redirected to when it names a list this page
 * does not serve or a filter the open list cannot apply, or null. Showing the
 * open list under a URL that claims something else would hide the difference.
 */
export function canonicalContractsPath(url) {
  const parsed = url instanceof URL ? url : new URL(String(url), "https://cityscroll.org");
  const mode = parsed.searchParams.get("mode");
  if (mode === "award") return null;
  const params = new URLSearchParams(parsed.searchParams);
  let changed = mode !== null;
  params.delete("mode");
  for (const key of [...params.keys()]) {
    if (OPEN_LIST_UNSUPPORTED.has(key) || key.startsWith("ap_")) {
      params.delete(key);
      changed = true;
    }
  }
  if (!changed) return null;
  const query = params.toString();
  return `${parsed.pathname}${query ? `?${query}` : ""}`;
}

/** Every active filter as a removable chip, in the order the controls read. */
export function activeFilterChips(state) {
  const chips = [];
  const add = (key, label, drop) => chips.push({ key, label, href: contractsHref(state, { drop }) });
  if (state.mode === "award") {
    chips.push({ key: "mode", label: "Recent awards", href: CONTRACTS_PAGE_ROUTE });
  }
  if (state.q) add("q", `Keyword: ${state.q}`, ["q"]);
  if (state.agency) add("agency", `Agency: ${state.agency}`, ["agency", "ap_agency"]);
  if (state.vendor) add("vendor", `Vendor: ${state.vendor}`, ["ap_vendor"]);
  if (state.fiscal_year) add("fiscal_year", `Registration FY${state.fiscal_year}`, ["ap_fy"]);
  if (state.award_method) add("award_method", `Award method: ${readableLabel(state.award_method)}`, ["ap_award_method"]);
  if (state.industry) add("industry", `Industry: ${state.industry}`, ["ap_industry"]);
  if (state.amount_band) add("amount_band", `Amount: ${state.amount_band}`, ["ap_amount_band"]);
  if (state.min_amount != null) add("min_amount", `Value ${contractsCompactMoney(state.min_amount)} or more`, ["min_amount", "ap_min"]);
  if (state.max_amount != null) add("max_amount", `Value ${contractsCompactMoney(state.max_amount)} or less`, ["ap_max"]);
  if (state.retroactive) add("retroactive", "Registered after the start date", ["retroactive"]);
  if (state.city_record_match) {
    add("city_record_match", `City Record: ${CITY_RECORD_MATCH_LABEL[state.city_record_match] || state.city_record_match}`, ["ap_city_record_match"]);
  }
  if (state.closing) add("closing", "Closing this week", ["closing"]);
  return chips;
}

// ---------------------------------------------------------------------------
// Reads

const TITLE_LIMIT = 220;

const SOLICITATION_ACRONYMS = new Set([
  "SMD", "SMPD", "RFQ", "RFP", "RFPS", "RFI", "IDIQ", "JOC", "NYCHA", "PS",
  "EPIN", "PIN", "USA", "FY", "WRRF", "JISH", "HVAC", "MWBE", "M/WBE", "NYC",
]);

function solicitationCharIsAlnum(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function solicitationCharIsLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function solicitationTokenIsCode(core) {
  let hyphens = 0;
  let digit = false;
  let letter = false;
  for (let index = 0; index < core.length; index += 1) {
    const code = core.charCodeAt(index);
    if (core[index] === "-") hyphens += 1;
    else if (code >= 48 && code <= 57) digit = true;
    else if (solicitationCharIsLetter(code)) letter = true;
  }
  if (!digit || !letter || hyphens < 1) return false;
  return hyphens >= 2 || core.length >= 14;
}

function solicitationTokenEdge(token) {
  let start = 0;
  let end = token.length;
  while (start < end && !solicitationCharIsAlnum(token.charCodeAt(start))) start += 1;
  while (end > start && !solicitationCharIsAlnum(token.charCodeAt(end - 1))) end -= 1;
  return {
    prefix: token.slice(0, start),
    core: token.slice(start, end),
    suffix: token.slice(end),
    matched: start < end,
  };
}

function solicitationLettersAreAmpersandUnit(letters) {
  let partLength = 0;
  let ampersands = 0;
  for (let index = 0; index < letters.length; index += 1) {
    if (letters[index] === "&") {
      if (partLength === 0) return false;
      ampersands += 1;
      partLength = 0;
      continue;
    }
    if (!solicitationCharIsLetter(letters.charCodeAt(index))) return false;
    partLength += 1;
  }
  return ampersands >= 1 && partLength > 0;
}

function normalizeSolicitationText(value) {
  let out = "";
  let pendingSpace = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const ch = value[index];
    if (code <= 31 || code === 127 || ch === "_" || ch === " " || ch === "\t") {
      if (out) pendingSpace = true;
      continue;
    }
    if (pendingSpace) out += " ";
    out += ch;
    pendingSpace = false;
  }
  return out;
}

function tightenSolicitationSpacing(text) {
  let out = "";
  let pendingSpace = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === " ") {
      if (out) pendingSpace = true;
      continue;
    }
    if (pendingSpace && ",.;:".indexOf(ch) === -1) out += " ";
    out += ch;
    pendingSpace = false;
  }
  return out;
}

function cleanSolicitationDisplayTitle(value) {
  const text = normalizeSolicitationText(String(value ?? ""));
  if (!text) return "";
  const kept = [];
  const possessiveMark = String.fromCharCode(39);
  for (const token of text.split(" ")) {
    const edge = solicitationTokenEdge(token);
    if (!edge.matched) {
      kept.push(token);
      continue;
    }
    if (solicitationTokenIsCode(edge.core)) continue;
    const tail = edge.core.slice(-2);
    const possessive = tail.length === 2
      && tail.charCodeAt(0) === 39
      && (tail.charCodeAt(1) === 83 || tail.charCodeAt(1) === 115);
    const letters = possessive ? edge.core.slice(0, -2) : edge.core;
    if (SOLICITATION_ACRONYMS.has(letters.toUpperCase()) || solicitationLettersAreAmpersandUnit(letters)) {
      kept.push(edge.prefix + letters.toUpperCase() + (possessive ? possessiveMark + "s" : "") + edge.suffix);
    } else {
      kept.push(token);
    }
  }
  return tightenSolicitationSpacing(kept.join(" "));
}

/** One bounded heading: a long publisher title cuts at a word and ends in an ellipsis. */
function boundedTitle(value) {
  const text = clean(value, 1000);
  if (text.length <= TITLE_LIMIT) return text;
  const cut = text.slice(0, TITLE_LIMIT - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), TITLE_LIMIT / 2))}…`;
}

function agencyLink(name) {
  const label = clean(name, 200);
  const ref = label ? entityRouteRef("agency", label) : "";
  return { label, href: ref ? entityHref({ ref, label }) : "" };
}

function openRow(notice) {
  const identifiers = notice?.identifiers || {};
  const requestId = clean(notice?.request_id, 80);
  if (!requestId) return null;
  // Every surface reads the published title through the shared rules at display
  // time, so a snapshot written under earlier rules never keeps a shouting title.
  const normalized = normalizeProcurementTitle(clean(notice.short_title || notice.raw_title || notice.display_title, 600) || null, {
    pin: notice.pin,
    contract_id: identifiers.contract_id,
    request_id: requestId,
  });
  const displayTitle = cleanSolicitationDisplayTitle(boundedTitle(normalized.display_title || notice.display_title || notice.short_title)) || "Untitled solicitation";
  const agency = agencyLink(notice.agency_name);
  return {
    id: requestId,
    request_id: requestId,
    display_title: displayTitle,
    pin: clean(identifiers.pin || notice.pin, 60) || null,
    epin: clean(identifiers.epin, 60) || null,
    agency: agency.label || null,
    agency_href: agency.href || null,
    category: clean(notice.category_description, 120) || null,
    method: clean(notice.selection_method_description, 120) || null,
    stage: "solicitation",
    start_date: clean(notice.start_date, 40) || null,
    due_date: clean(notice.due_date, 40) || null,
    amount: typeof notice.contract_amount === "number" && Number.isFinite(notice.contract_amount) ? notice.contract_amount : null,
    vendor: clean(notice.vendor_name, 200) || null,
    href: `/notices/${encodeURIComponent(requestId)}`,
  };
}

function openCorpus(row) {
  return [row.display_title, row.agency, row.pin, row.epin, row.category, row.method, row.vendor, row.id]
    .filter(Boolean).join(" ").toLowerCase();
}

function rowHasEveryTerm(corpus, terms) {
  let index = 0;
  while (index < terms.length) {
    if (!corpus.includes(terms[index])) return false;
    index += 1;
  }
  return true;
}

function sortedUniqueLabels(values) {
  const incoming = [];
  for (const value of values) {
    if (value && incoming.indexOf(value) === -1) incoming.push(value);
  }
  const sorted = [];
  let placed = 0;
  let scan = 0;
  while (placed < incoming.length) {
    const value = incoming[placed];
    if (scan < sorted.length && sorted[scan].localeCompare(value) < 0) {
      scan += 1;
      continue;
    }
    sorted.splice(scan, 0, value);
    placed += 1;
    scan = 0;
  }
  return sorted;
}

function agencyMatchesState(rowAgency, wantedAgency) {
  if (!wantedAgency) return true;
  if (!rowAgency) return false;
  if (rowAgency.toLowerCase() === wantedAgency.toLowerCase()) return true;
  const rowId = canonicalAgency(rowAgency)?.canonical_id;
  const wantedId = canonicalAgency(wantedAgency)?.canonical_id;
  return Boolean(rowId && wantedId && rowId === wantedId);
}

/**
 * The open-solicitation list for one state, from the committed snapshot.
 * `clock` is the evaluation moment; a notice is open only while its due stamp
 * is later than it, and a snapshot older than its freshness window is named
 * stale rather than presented as the complete current set.
 */
export function buildOpenContractsResult(snapshot, state, { clock, agencies = [] } = {}) {
  const projection = openContractSnapshotProjection(snapshot, { clock });
  const unavailable = projection.freshnessState === "unavailable";
  const terms = state.q.toLowerCase().split(" ").filter(Boolean);
  const nowMs = clock instanceof Date ? clock.valueOf() : Number(clock);
  const weekMs = 7 * 86_400_000;
  const snapshotNoticeCount = Array.isArray(snapshot?.notices) ? snapshot.notices.length : null;
  const openRows = projection.rows.map(openRow).filter(Boolean);
  const matched = openRows.filter((row) => {
    if (terms.length && !rowHasEveryTerm(openCorpus(row), terms)) return false;
    if (state.agency && !agencyMatchesState(row.agency, state.agency)) return false;
    if (state.closing) {
      const due = Date.parse(`${(row.due_date || "").slice(0, 19)}Z`);
      if (!Number.isFinite(due) || !Number.isFinite(nowMs) || due - nowMs > weekMs + 5 * 3_600_000) return false;
    }
    return true;
  });
  const mergedAgencies = sortedUniqueLabels([
    ...agencies,
    ...openRows.map((row) => row.agency).filter(Boolean),
    ...(state.agency ? [state.agency] : []),
  ]);
  // A page number past the end answers the last page, never an empty list that
  // claims nothing matched.
  state.page = Math.max(1, Math.min(state.page, Math.ceil(matched.length / CONTRACTS_PAGE_LIMIT)));
  const start = (state.page - 1) * CONTRACTS_PAGE_LIMIT;
  const results = matched.slice(start, start + CONTRACTS_PAGE_LIMIT);
  const truncated = start + results.length < matched.length;
  return {
    result: {
      capability_reference: CONTRACTS_PAGE_CAPABILITY,
      schema: CONTRACTS_PAGE_SCHEMA,
      mode: "open",
      population: "open_solicitations",
      availability: unavailable ? "unavailable" : results.length ? "complete" : "empty",
      results: unavailable ? null : results,
      total_matches: unavailable ? null : matched.length,
      pagination: {
        limit: CONTRACTS_PAGE_LIMIT,
        returned: results.length,
        truncated,
        next_cursor: truncated ? String(state.page + 1) : null,
      },
      freshness: {
        as_of: projection.sourceVintage,
        state: projection.freshnessState,
        empty_state_eligible: projection.emptyStateEligible,
        source_name: "City Record default open list",
        source_id: "city-record-default-open",
        snapshot_notice_count: snapshotNoticeCount,
        still_open_in_snapshot: openRows.length,
      },
      error: unavailable ? "unavailable" : null,
    },
    options: { agencies: mergedAgencies },
  };
}

function awardRow(entry) {
  const summary = entry?.summary || {};
  const id = clean(entry?.id, 80);
  if (!id) return null;
  const normalized = normalizeProcurementTitle(clean(summary.title, 400) || null, { pin: summary.pin, contract_id: id });
  const agency = agencyLink(summary.agency);
  const href = clean(entry.href, 600).replace(/^https:\/\/cityscroll\.org/, "");
  return {
    id,
    display_title: boundedTitle(normalized.display_title || summary.title) || "Untitled contract",
    pin: clean(summary.pin, 60) || null,
    vendor: clean(summary.vendor, 200) || null,
    agency: agency.label || null,
    agency_href: agency.href || null,
    stage: "registered_contract",
    registration_date: clean(summary.registration_date, 40) || null,
    fiscal_year: Number.isInteger(summary.fiscal_year) ? summary.fiscal_year : null,
    award_method: clean(summary.award_method, 120) || null,
    industry: clean(summary.industry, 80) || null,
    amount: typeof summary.amount === "number" && Number.isFinite(summary.amount) ? summary.amount : null,
    procurement_id: clean(entry.procurement_id, 320) || null,
    href: href.startsWith("/") ? href : null,
  };
}

/** The Worker adapter query for one award state. */
export function registeredReadParams(state) {
  const params = new URLSearchParams({ population: "registered", order: "recent", limit: String(CONTRACTS_PAGE_LIMIT) });
  const set = (key, value) => { if (value !== "" && value != null) params.set(key, String(value)); };
  set("query", state.q);
  set("agency", state.agency);
  set("vendor", state.vendor);
  set("fiscal_year", state.fiscal_year);
  set("amount_band", state.amount_band);
  set("award_method", state.award_method);
  set("industry", state.industry);
  set("min_amount", state.min_amount);
  set("max_amount", state.max_amount);
  if (state.retroactive) params.set("retroactive", "true");
  set("city_record_match", state.city_record_match);
  set("cursor", state.after);
  return params;
}

/** Shape one Worker `contracts.browse@1` registered body into the page result. */
export function buildRegisteredContractsResult(body, state) {
  if (!body || body.capability_reference !== CONTRACTS_PAGE_CAPABILITY || !Array.isArray(body.results)) {
    return {
      result: {
        capability_reference: CONTRACTS_PAGE_CAPABILITY,
        schema: CONTRACTS_PAGE_SCHEMA,
        mode: "award",
        population: "registered",
        availability: "unavailable",
        results: null,
        total_matches: null,
        pagination: null,
        freshness: null,
        error: "unavailable",
      },
      options: { agencies: [] },
    };
  }
  const rows = body.results.map(awardRow).filter(Boolean);
  const coverage = body.coverage || {};
  const filterOptions = coverage.filter_options || {};
  return {
    result: {
      capability_reference: CONTRACTS_PAGE_CAPABILITY,
      schema: CONTRACTS_PAGE_SCHEMA,
      mode: "award",
      population: "registered",
      availability: rows.length ? "complete" : "empty",
      results: rows,
      total_matches: Number.isInteger(body.total_matches) ? body.total_matches : rows.length,
      matched_current_registered_amount: Number.isFinite(coverage.matched_current_registered_amount)
        ? coverage.matched_current_registered_amount : null,
      pagination: {
        limit: CONTRACTS_PAGE_LIMIT,
        returned: rows.length,
        truncated: Boolean(body.pagination?.truncated),
        next_cursor: body.pagination?.next_cursor || null,
      },
      freshness: { as_of: body.freshness?.as_of || null, state: "fresh", empty_state_eligible: true },
      error: null,
    },
    options: {
      agencies: Array.isArray(filterOptions.agency) ? filterOptions.agency : [],
      award_methods: Array.isArray(filterOptions.award_method) ? filterOptions.award_method : [],
      industries: Array.isArray(filterOptions.industry) ? filterOptions.industry : [],
      fiscal_years: Array.isArray(filterOptions.fiscal_year) ? filterOptions.fiscal_year : [],
      amount_bands: Array.isArray(filterOptions.amount_band) ? filterOptions.amount_band : [],
    },
  };
}

async function readJson(readAsset, path) {
  try {
    const response = await readAsset(path);
    return response?.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** Read the Worker's registered Contracts browse; null when it cannot answer. */
export async function readRegisteredContracts(env, state, fetchImpl = fetch) {
  const origin = String(env?.CONTRACTS_READ_MODEL || CONTRACTS_READ_MODEL).replace(/\/$/, "");
  const url = new URL(origin);
  for (const [key, value] of registeredReadParams(state)) url.searchParams.set(key, value);
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/**
 * Everything one request needs, as `{ result, options }`. `readAsset(path)`
 * answers a same-origin static asset; `clock` is the caller's evaluation time.
 */
export async function loadContractsPage(state, { env = {}, readAsset, clock, fetchImpl } = {}) {
  if (state.mode === "award") {
    return buildRegisteredContractsResult(await readRegisteredContracts(env, state, fetchImpl), state);
  }
  const [snapshot, agencyDocument] = await Promise.all([
    readJson(readAsset, OPEN_SNAPSHOT_PATH),
    readJson(readAsset, AGENCY_SNAPSHOT_PATH),
  ]);
  const agencies = Array.isArray(agencyDocument?.agencies) ? agencyDocument.agencies.map((name) => clean(name, 200)).filter(Boolean) : [];
  return buildOpenContractsResult(snapshot, state, { clock, agencies });
}

// ---------------------------------------------------------------------------
// Rendering


function renderAgency(row) {
  if (!row.agency) return "";
  return row.agency_href
    ? `<a href="${esc(row.agency_href)}">${esc(row.agency)}</a>`
    : esc(row.agency);
}

/**
 * The dated steps a row states, as one attribute the island turns into an
 * inline drawer. They repeat what the row already says, so a reader without
 * script loses nothing and the document stays inside its byte budget.
 */
function trailAttribute(row) {
  const steps = row.stage === "solicitation"
    ? [row.start_date ? `Solicitation published ${contractsDay(row.start_date)}` : "", row.due_date ? `Responses due ${contractsDeadline(row.due_date)}` : ""]
    : [row.registration_date ? `Registered ${contractsDay(row.registration_date)}` : "", row.award_method ? `Award method: ${readableLabel(row.award_method)}` : ""];
  const text = steps.filter(Boolean).join("|");
  return text ? ` data-trail="${esc(text)}"` : "";
}

/** One open solicitation as the shared record card: category and method are its facts. */
export function openContractRecordCard(row, { now = null } = {}) {
  return recordCardData({
    id: row.id,
    kind: "bid",
    kindLabel: "Bid",
    agency: row.agency,
    agencyHref: row.agency_href,
    deadline: recordCardDeadline(row.due_date, { now, time: true, label: "Responses due", mode: "left" }),
    title: row.display_title,
    href: row.href,
    facts: [row.category, row.method, row.amount != null ? contractsMoney(row.amount) : ""],
    gaps: [row.amount == null ? "Amount not published" : ""],
    primary: row.href ? { label: "See how to respond", href: row.href } : null,
  });
}

/** One registered contract as the shared record card: vendor, amount and method are its facts. */
export function awardContractRecordCard(row) {
  return recordCardData({
    id: row.id,
    kind: "award",
    kindLabel: "Contract",
    agency: row.agency,
    agencyHref: row.agency_href,
    deadline: recordCardDeadline(row.registration_date, { label: "Registered", mode: "none" }),
    title: row.display_title,
    href: row.href,
    facts: [row.vendor, row.amount != null ? contractsMoney(row.amount) : "", row.award_method ? readableLabel(row.award_method) : "", row.industry],
    gaps: [row.amount == null ? "Amount not published" : ""],
    primary: row.href ? { label: "Open the contract", href: row.href } : null,
  });
}

function renderOpenRow(row, now) {
  return renderRecordCardHTML(openContractRecordCard(row, { now }), {
    esc, heading: "h2", headingClassName: "cap-row-title", className: "cap-row", idAttribute: false, attributes: ` data-id="${esc(row.id)}"${trailAttribute(row)}`,
  });
}

function renderAwardRow(row) {
  return renderRecordCardHTML(awardContractRecordCard(row), {
    esc, heading: "h2", headingClassName: "cap-row-title", className: "cap-row", idAttribute: false, attributes: ` data-id="${esc(row.id)}"${trailAttribute(row)}`,
  });
}

function renderChips(state, chips) {
  if (!chips.length) return "";
  const items = chips.map((chip) => `<li><a class="cap-chip" href="${esc(chip.href)}" data-filter="${esc(chip.key)}" data-contracts-nav aria-label="${esc(`Remove filter: ${chip.label}`)}">${esc(chip.label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`).join("");
  const clearAll = chips.filter((chip) => chip.key !== "mode").length > 1
    ? `<li><a class="cap-chip cap-chip-clear" href="${esc(state.mode === "award" ? "/browse/contracts/?mode=award" : CONTRACTS_PAGE_ROUTE)}" data-contracts-nav>Clear all filters</a></li>`
    : "";
  return `<ul class="cap-chip-row" aria-label="Active filters">${items}${clearAll}</ul>`;
}

function option(value, label, selected) {
  // An option whose value is its label carries no `value` attribute: the
  // browser submits the text, and a long list stays small enough for the budget.
  const attr = value === "" || String(value) !== String(label) ? ` value="${esc(value)}"` : "";
  return `<option${attr}${selected ? " selected" : ""}>${esc(label)}</option>`;
}

/** A select that always carries its current value, even when the list does not. */
function renderSelect({ id, name, label, current, any, values, labelOf = (value) => value, long = false }) {
  const known = new Set(values.map(String));
  const extra = current !== "" && current != null && !known.has(String(current)) ? [current] : [];
  const options = [option("", any, current === "" || current == null), ...[...extra, ...values].map((value) => option(value, labelOf(value), String(value) === String(current)))];
  return `<div class="cap-field${long ? " cap-field-long" : ""}"><label for="${id}">${esc(label)}</label><select id="${id}" name="${esc(name)}">${options.join("")}</select></div>`;
}

function renderFilterForm(state, options) {
  const award = state.mode === "award";
  const agencies = [...new Set(options.agencies || [])];
  const minValue = state.min_amount == null ? "" : String(state.min_amount);
  const minPresets = MIN_AMOUNTS.map(([amount]) => String(amount));
  const minSelect = renderSelect({
    id: "contracts-min",
    name: award ? "ap_min" : "min_amount",
    label: "Minimum value",
    current: minValue,
    any: "Any value",
    values: minPresets,
    labelOf: (value) => (MIN_AMOUNTS.find(([amount]) => String(amount) === value)?.[1]) || `${contractsMoney(Number(value))} or more`,
  });
  const core = `<div class="cap-field cap-field-wide"><label for="contracts-q">Keyword</label><input id="contracts-q" type="search" name="q" value="${esc(state.q)}" placeholder="shelter, security, IT"></div>${renderSelect({
    id: "contracts-agency", name: award ? "ap_agency" : "agency", label: "Agency", current: state.agency, any: "All agencies", values: agencies, long: true,
  })}${award ? minSelect : ""}`;
  const extras = award
    ? `<details class="cap-more-filters"${state.fiscal_year || state.award_method || state.industry || state.amount_band || state.vendor ? " open" : ""}><summary>More filters</summary><div class="cap-filter-grid">${
      renderSelect({ id: "contracts-fy", name: "ap_fy", label: "Registration year", current: state.fiscal_year ?? "", any: "All years", values: options.fiscal_years || [], labelOf: (value) => `FY${value}` })
    }${renderSelect({ id: "contracts-industry", name: "ap_industry", label: "Industry", current: state.industry, any: "All industries", values: options.industries || [] })
    }${renderSelect({ id: "contracts-method", name: "ap_award_method", label: "Award method", current: state.award_method, any: "All award methods", values: options.award_methods || [], labelOf: readableLabel, long: true })
    }${renderSelect({ id: "contracts-band", name: "ap_amount_band", label: "Amount", current: state.amount_band, any: "All amounts", values: options.amount_bands || [] })
    }${state.vendor ? `<input type="hidden" name="ap_vendor" value="${esc(state.vendor)}">` : ""}</div></details>`
    : "";
  const hidden = [
    award ? `<input type="hidden" name="mode" value="award">` : "",
    award && state.max_amount != null ? `<input type="hidden" name="ap_max" value="${esc(state.max_amount)}">` : "",
    award && state.retroactive ? `<input type="hidden" name="retroactive" value="true">` : "",
    award && state.city_record_match ? `<input type="hidden" name="ap_city_record_match" value="${esc(state.city_record_match)}">` : "",
    !award && state.closing ? `<input type="hidden" name="closing" value="week">` : "",
  ].join("");
  return `<form class="cap-filter-bar cap-contracts-form" method="get" action="${CONTRACTS_PAGE_ROUTE}" role="search" aria-label="Filter contracts" data-contracts-filters>${hidden}<div class="cap-filter-grid">${core}<div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div></div>${extras}</form>`;
}

function renderModeBar(state) {
  const link = (label, href, current) => `<a class="cap-hub-tab" href="${esc(href)}"${current ? ' aria-current="page"' : ""} data-contracts-nav>${esc(label)}</a>`;
  return `<nav class="cap-hub-tabs cap-mode-bar" aria-label="Contract lists">${link("Open RFPs", CONTRACTS_PAGE_ROUTE, state.mode === "open")}${link("Recent awards", "/browse/contracts/?mode=award", state.mode === "award")}</nav>`;
}

function isPublicAuthority(name) {
  return /\bauthority\b|\bhousing authority\b|\bnycha\b/i.test(name);
}

/**
 * The plain account of an empty list. It names why, and offers the places the
 * reader can still look; it never suggests a keyword the reader did not enter.
 */
export function renderEmptyState(state, result, options, chips) {
  if (result.availability === "unavailable") {
    const again = esc(contractsHref(state));
    const unavailableMark = state.mode === "award" ? "" : ' data-contracts-freshness="unavailable"';
    return `<section class="cap-empty" aria-labelledby="contracts-empty-title"${unavailableMark}><h2 id="contracts-empty-title">${state.mode === "award" ? "Recent awards could not be read" : "Open RFPs could not be read"}</h2><p>The list is not available right now. <a href="${again}">Reload this page</a>${state.mode === "award" ? ` or <a href="${CONTRACTS_PAGE_ROUTE}">view open RFPs</a>` : ""}.</p></section>`;
  }
  const removals = chips.filter((chip) => chip.key !== "mode");
  const removeLinks = removals.length
    ? `<ul class="cap-empty-links">${removals.map((chip) => `<li><a href="${esc(chip.href)}" data-contracts-nav>Remove ${esc(chip.label)}</a></li>`).join("")}</ul>`
    : "";
  if (state.mode === "award") {
    const known = new Set((options.agencies || []).map((name) => name.toLowerCase()));
    if (state.agency && options.agencies?.length && !known.has(state.agency.toLowerCase())) {
      const slug = agencyLink(state.agency);
      const authority = isPublicAuthority(state.agency);
      const why = authority
        ? `Recent awards lists the city's registered expense contracts from Checkbook NYC. ${esc(state.agency)} is a public authority, so none of its contracts are registered in that list.`
        : `Recent awards lists registered expense contracts from Checkbook NYC, and that list has none under the agency name ${esc(state.agency)}.`;
      const links = [
        `<li><a href="${esc(contractsHref({ ...parseContractsQuery(""), agency: state.agency }))}">City Record solicitations from ${esc(state.agency)}</a></li>`,
        slug.href ? `<li><a href="${esc(slug.href)}">${esc(state.agency)} agency page</a></li>` : "",
      ].join("");
      return `<section class="cap-empty" aria-labelledby="contracts-empty-title" data-empty-reason="agency-not-in-checkbook"><h2 id="contracts-empty-title">No registered contracts for ${esc(state.agency)}</h2><p>${why}</p><p>Look for its procurement in the City Record and on its agency page:</p><ul class="cap-empty-links">${links}<li><a href="${esc(contractsHref(state, { drop: ["ap_agency", "agency"] }))}" data-contracts-nav>Show all agencies</a></li></ul></section>`;
    }
    return `<section class="cap-empty" aria-labelledby="contracts-empty-title" data-empty-reason="no-match"><h2 id="contracts-empty-title">No registered contracts match this selection</h2><p>The registered contracts list has no contract with every filter shown above.${state.q ? " Try a broader keyword or remove the keyword." : " Remove a filter to widen the list."}</p>${removeLinks}</section>`;
  }
  if (result.freshness && result.freshness.empty_state_eligible === false) {
    return `<section class="cap-empty" aria-labelledby="contracts-empty-title" data-empty-reason="stale" data-contracts-freshness="stale"><h2 id="contracts-empty-title">Open RFPs cannot be confirmed</h2><p>The open-solicitation data is out of date, so CityScroll cannot confirm which RFPs are accepting responses. <a href="/browse/contracts/?mode=award">Recent awards</a> is current.</p></section>`;
  }
  return `<section class="cap-empty" aria-labelledby="contracts-empty-title" data-empty-reason="no-match"><h2 id="contracts-empty-title">No open RFPs match this selection</h2><p>No solicitation accepting responses matches every filter shown above.${state.q ? " Try a broader keyword or remove the keyword." : ""}</p>${removeLinks}</section>`;
}

function renderMarketContext(state, result) {
  if (state.mode !== "award" || !result.total_matches) return "";
  const value = result.matched_current_registered_amount;
  const count = result.total_matches.toLocaleString("en-US");
  const contractNoun = result.total_matches === 1 ? "registered contract" : "registered contracts";
  const summary = value != null
    ? `${count} ${contractNoun} with ${esc(contractsCompactMoney(value))} in current registered value for this selection.`
    : `${count} ${contractNoun} for this selection.`;
  return `<details class="cap-market"${state.context ? " open" : ""}><summary>Market context</summary><p>${summary} Registered value is the amount each contract authorizes. Counts come from the complete Checkbook NYC registered population.</p></details>`;
}

function renderPagination(state, result) {
  const page = result.pagination;
  if (!page) return "";
  const links = [];
  if (state.mode === "open") {
    if (state.page > 1) links.push(`<a href="${esc(contractsHref(state, { set: { page: state.page > 2 ? state.page - 1 : "" } }))}" rel="prev" data-contracts-nav>Previous ${CONTRACTS_PAGE_LIMIT}</a>`);
    if (page.next_cursor) links.push(`<a href="${esc(contractsHref(state, { set: { page: page.next_cursor } }))}" rel="next" data-contracts-nav>Next ${CONTRACTS_PAGE_LIMIT}</a>`);
  } else {
    if (state.after) links.push(`<a href="${esc(contractsHref(state))}" data-contracts-nav>Back to the newest ${CONTRACTS_PAGE_LIMIT}</a>`);
    if (page.next_cursor) links.push(`<a href="${esc(contractsHref(state, { set: { after: page.next_cursor } }))}" rel="next" data-contracts-nav>Next ${CONTRACTS_PAGE_LIMIT}</a>`);
  }
  return links.length ? `<nav class="cap-pagination" aria-label="More contracts">${links.join("")}</nav>` : "";
}

function resultCount(state, result) {
  if (!result.total_matches) return "";
  const total = result.total_matches.toLocaleString("en-US");
  const noun = state.mode === "award"
    ? (result.total_matches === 1 ? "registered contract" : "registered contracts")
    : result.freshness?.state === "stale"
      ? (result.total_matches === 1 ? "solicitation still before its deadline in this extract" : "solicitations still before their deadline in this extract")
      : (result.total_matches === 1 ? "open RFP" : "open RFPs");
  const shown = result.pagination?.returned || 0;
  const offset = state.mode === "open" ? (state.page - 1) * CONTRACTS_PAGE_LIMIT : 0;
  const range = result.total_matches > CONTRACTS_PAGE_LIMIT && shown
    ? (state.mode === "open" ? `Showing ${offset + 1}–${offset + shown} of ${total} ${noun}` : `${total} ${noun}, newest ${state.after ? "next" : "first"} ${shown}`)
    : `${total} ${noun}`;
  return `<p class="cap-result-count" role="status">${esc(range)}</p>`;
}

function renderProvenance(state, result) {
  const asOf = contractsDay(result.freshness?.as_of);
  const source = state.mode === "award"
    ? "Registered contracts from Checkbook NYC, the Comptroller's contract registry."
    : "Open solicitations from City Record Online.";
  const mta = state.mode === "award" ? ' See also <a href="/mta-contracts/">MTA contracts since 2018</a>.' : "";
  return `<p class="cap-provenance">${esc(source)}${asOf ? ` As of ${esc(asOf)}.` : ""}${mta}</p>`;
}

function renderStaleNote(result, opts) {
  if (result.mode !== "open" || result.freshness?.state !== "stale") return "";
  const bridge = resolveProcurementBridge(opts);
  const liveBids = bridge && !/[?#]/.test(bridge.basePath)
    ? ` <a href="${esc(bridge.basePath.replace(/\/+$/, ""))}/live#discover">Open all live bids in ${esc(bridge.label)} -&gt;</a>`
    : "";
  const label = contractsDay(result.freshness.as_of);
  const source = result.freshness.source_name || "City Record default open list";
  const stillOpen = Number.isInteger(result.freshness.still_open_in_snapshot) ? result.freshness.still_open_in_snapshot : null;
  const snapshotCount = Number.isInteger(result.freshness.snapshot_notice_count) ? result.freshness.snapshot_notice_count : null;
  const counts = stillOpen != null && snapshotCount != null
    ? ` · ${stillOpen.toLocaleString("en-US")} of ${snapshotCount.toLocaleString("en-US")} still open`
    : stillOpen != null
      ? ` · ${stillOpen.toLocaleString("en-US")} still open`
      : snapshotCount != null
        ? ` · ${snapshotCount.toLocaleString("en-US")} notices`
        : "";
  const sourceId = result.freshness.source_id || "city-record-default-open";
  return `<p class="cap-note" role="status" data-contracts-freshness="stale" data-contracts-source="${esc(sourceId)}"${snapshotCount != null ? ` data-contracts-snapshot-count="${snapshotCount}"` : ""}${stillOpen != null ? ` data-contracts-still-open="${stillOpen}"` : ""}>${esc(source)}${label ? `, updated ${esc(label)}` : ""}${counts}.${liveBids}</p>`;
}

/**
 * The whole document for one result. `opts.state` is the parsed query,
 * `opts.options` the control values the read supplied.
 */
export function renderContractsCapabilityPage(browseResult, opts = {}) {
  const state = opts.state || parseContractsQuery("");
  const options = opts.options || { agencies: [] };
  const chips = activeFilterChips(state);
  const href = contractsHref(state);
  const xmlHref = `${href}${href.includes("?") ? "&" : "?"}format=xml`;
  const rows = Array.isArray(browseResult.results) ? browseResult.results : [];
  const list = rows.length
    ? `<ul class="cap-list" data-contracts-list>${rows.map((row) => (state.mode === "award" ? renderAwardRow(row) : renderOpenRow(row, opts.now || null))).join("")}</ul>`
    : renderEmptyState(state, browseResult, options, chips);
  const deck = state.mode === "award"
    ? "Registered contracts, including small purchases and PASSPort-only registrations."
    : "Solicitations still accepting responses. Registered contracts are in Recent awards.";
  const body = `<link rel="stylesheet" href="${esc(`${opts.assetPrefix || "/"}contracts-capability.css`)}"><header class="cap-header"><div><h1>Contracts</h1><p class="cap-subtitle">${esc(deck)}</p></div>${renderModeBar(state)}</header><div data-contracts-region data-browse-facet="contracts">${renderFilterForm(state, options)}${renderChips(state, chips)}${renderStaleNote(browseResult, opts)}${resultCount(state, browseResult)}${list}${rows.length ? renderMarketContext(state, browseResult) : ""}${renderPagination(state, browseResult)}${renderProvenance(state, browseResult)}</div>`;
  return renderCapabilityPageShell({
    route: CONTRACTS_PAGE_ROUTE,
    title: state.mode === "award" ? "Recent awards · Contracts" : "Open RFPs · Contracts",
    description: state.mode === "award"
      ? "Registered New York City contracts, newest first, with vendor, agency, amount and award method."
      : "New York City solicitations still accepting responses, with deadlines, agencies and identifiers.",
    capabilityRef: CONTRACTS_PAGE_CAPABILITY,
    activeNav: "browse",
    activeTab: "contracts",
    canonicalHref: `https://cityscroll.org${href}`,
    currentHref: href,
    xmlHref,
    externalReturn: opts.externalReturn || null,
    externalBridge: opts.externalBridge || null,
    bodyHtml: body,
    islandScript: `${opts.assetPrefix || "/"}${CONTRACTS_ISLAND_PATH}`,
    assetPrefix: opts.assetPrefix || "/",
  });
}

/** The semantic XML view of the same result the document renders. */
export function renderContractsCapabilityXml(browseResult, { state } = {}) {
  return serializeCapabilityXml(CONTRACTS_PAGE_CAPABILITY, browseResult, {
    route: state ? contractsHref(state) : CONTRACTS_PAGE_ROUTE,
    generatedAt: browseResult.freshness?.as_of || null,
  });
}
