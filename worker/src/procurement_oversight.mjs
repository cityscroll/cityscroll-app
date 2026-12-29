// Worker provider and HTTP adapter for procurement.oversight.get@1. The read
// model is a small committed document bundled with the Worker. Its bid figures
// come from the data store, where every refresh of the bid records publishes
// them. A read never reaches a publisher.

import committedReadModel from "../../site/data/procurement_oversight_indicators.json" with { type: "json" };
import {
  PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_PROVIDER_ID,
  PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
  executeProcurementOversight,
  formatProcurementOversightText,
  procurementOversightProvider,
  withPublishedBidCompetition,
} from "../../capabilities/procurement_oversight.mjs";
import { publishedBidCompetition } from "./bid_openings.mjs";
import { readDataPlaneJson } from "./lib/data_plane_json.mjs";
import { CONTRACT_MILESTONE_NOTE, CONTRACT_MILESTONE_TITLE, milestonesForContract } from "./contract.mjs";

export const PROPOSED_RETROACTIVE_SCHEMA = "cityscroll.retroactive_proposed_contracts.v1";
export const PROPOSED_RETROACTIVE_PATH = "data/retroactive-proposed-contracts/live.json";
const PROPOSED_RETROACTIVE_URL = `https://cityscroll.org/${PROPOSED_RETROACTIVE_PATH}`;
const PROPOSED_RETROACTIVE_CACHE = "public, max-age=300, stale-while-revalidate=600";

/** Civil day in New York, YYYY-MM-DD. Comment windows are read on this day. */
// determinism-lint: allow clock the open-comment filter is evaluated on the current New York day.
export function easternCivilDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function isoDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return match[0];
}

function dayGap(later, earlier) {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000);
}

function moneyNumber(value) {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function cleanText(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text || null;
}

function procurementClass(row) {
  if (row?.council_discretionary === true || row?.discretionary === true || row?.line_item_appropriation === true) {
    return "council_discretionary";
  }
  const raw = String(row?.procurement_class || row?.appropriation_kind || row?.kind || "").toLowerCase();
  if (/discretion|line[-_ ]?item|borough/.test(raw)) return "council_discretionary";
  return "standard";
}

function sourceRows(document) {
  if (Array.isArray(document)) return document;
  if (!document || typeof document !== "object") return null;
  if (document.schema && document.schema !== PROPOSED_RETROACTIVE_SCHEMA) return null;
  for (const key of ["contracts", "rows", "proposed_contracts", "notices"]) {
    if (Array.isArray(document[key])) return document[key];
  }
  return null;
}

/**
 * Keep proposed contracts whose start is already before `today` and whose
 * comment window has not closed. A close date equal to `today` is still open.
 * Counts are taken from the rows that remain.
 */
export function selectOpenProposedRetroactive(document, today) {
  const asOf = isoDay(today);
  const rows = sourceRows(document);
  if (!asOf || !rows) return null;
  const contracts = [];
  const seenAgencies = new Map();
  let agencyRows = [];
  let standard = 0;
  let councilDiscretionary = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const start = isoDay(row.proposed_start_date || row.proposed_start || row.start_date);
    const close = isoDay(row.comment_close_date || row.comment_closes || row.comment_deadline);
    if (!start || !close) continue;
    if (close < asOf) continue;
    if (!(start < asOf)) continue;
    const requestId = cleanText(row.request_id || row.notice_id);
    if (!requestId) continue;
    const procurement = procurementClass(row);
    const contract = {
      requestId,
      agency: cleanText(row.agency || row.agency_name) || "Agency not named",
      contractor: cleanText(row.contractor || row.vendor_name || row.vendor) || "Contractor not named",
      purpose: cleanText(row.purpose || row.description || row.title),
      epin: cleanText(row.epin || row.e_pin || row.pin),
      maxValue: moneyNumber(row.max_value ?? row.proposed_maximum ?? row.contract_amount),
      proposedStart: start,
      commentCloses: close,
      daysRetroactive: dayGap(asOf, start),
      procurementClass: procurement,
      noticePath: `/notices/${encodeURIComponent(requestId)}/`,
    };
    contracts.push(contract);
    if (procurement === "council_discretionary") councilDiscretionary += 1;
    else standard += 1;
    const bucket = seenAgencies.get(contract.agency) || { agency: contract.agency, standard: 0, councilDiscretionary: 0, open: 0 };
    if (procurement === "council_discretionary") bucket.councilDiscretionary += 1;
    else bucket.standard += 1;
    bucket.open = bucket.standard + bucket.councilDiscretionary;
    seenAgencies.set(contract.agency, bucket);
    agencyRows = [...seenAgencies.values()];
  }
  return {
    ok: true,
    schema: PROPOSED_RETROACTIVE_SCHEMA,
    asOf,
    source: PROPOSED_RETROACTIVE_PATH,
    citywide: {
      open: contracts.length,
      standard,
      councilDiscretionary,
    },
    agencies: agencyRows,
    contracts,
  };
}

function proposedRetroactiveAsOf(env) {
  const pinned = env?.PROPOSED_RETROACTIVE_AS_OF;
  if (typeof pinned === "string" && isoDay(pinned)) return isoDay(pinned);
  // determinism-lint: allow clock request time, not a fixture date.
  return easternCivilDay(new Date());
}

async function readProposedRetroactiveDocument(env) {
  if (env?.PROPOSED_RETROACTIVE_LIVE && typeof env.PROPOSED_RETROACTIVE_LIVE === "object") {
    return env.PROPOSED_RETROACTIVE_LIVE;
  }
  const { payload } = await readDataPlaneJson(env, PROPOSED_RETROACTIVE_URL);
  return payload;
}

export const CONTRACT_CLOCK_SCHEMA = "cityscroll.contract_lifecycle_clock.v1";
export const CONTRACT_CLOCK_PATH = "data/retroactive-proposed-contracts/pending-clock.json";
const CONTRACT_CLOCK_URL = `https://cityscroll.org/${CONTRACT_CLOCK_PATH}`;
const CONTRACT_CLOCK_CACHE = "public, max-age=300, stale-while-revalidate=600";

const STAGE_LABELS = Object.freeze({
  solicitation_open_window: "Solicitation open",
  solicitation_close_to_comment_or_award: "Award / public comment",
  comment_or_award_to_pending_receipt: "Comptroller pending",
  pending_receipt_to_registration: "Registered",
  start_date_to_registration: "Start date to registration",
});

const STRATUM_KEYS = Object.freeze({
  standard: "standard",
  council_or_borough_discretionary: "discretionary",
  master_agreement_pool: "pool",
});

function wholeNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function usdAmount(value) {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function checkbookHref(row) {
  const term = cleanText(row.contract_id || row.contractId || row.pin);
  if (!term) return null;
  return `https://www.checkbooknyc.com/smart_search/citywide?search_term=${encodeURIComponent(term)}`;
}

function epinHref(row) {
  const pin = cleanText(row.pin || row.epin);
  if (!pin) return null;
  return `/browse/contracts/?q=${encodeURIComponent(pin)}`;
}

function stratumBlock(document, name) {
  const block = document?.pending_past_start?.by_stratum?.[name];
  return block && typeof block === "object" ? block : null;
}

function projectPendingContract(row) {
  if (!row || typeof row !== "object") return null;
  const pin = cleanText(row.pin || row.epin);
  const startDate = isoDay(row.start_date);
  const daysPastStart = wholeNumber(row.days_past_start);
  if (!pin || !startDate || daysPastStart == null) return null;
  return {
    pin,
    agency: cleanText(row.agency) || "Agency not named",
    vendor: cleanText(row.vendor) || "Contractor not named",
    contractId: cleanText(row.contract_id || row.contractId),
    amountUsd: usdAmount(row.current_amount_usd ?? row.amount_usd),
    startDate,
    daysPastStart,
    stratum: STRATUM_KEYS[row.stratum] || (STRATUM_KEYS[row.stratum] === undefined && row.stratum ? String(row.stratum) : "standard"),
    checkbookUrl: checkbookHref(row),
    epinUrl: epinHref(row),
  };
}

/**
 * Public view of the published lifecycle clock. Counts keep standard
 * contracts apart from discretionary awards and master-agreement pools.
 * Returns null when the document is not the published schema.
 */
export function projectContractClock(document) {
  if (!document || typeof document !== "object") return null;
  if (document.schema && document.schema !== CONTRACT_CLOCK_SCHEMA) return null;
  if (!document.pending_past_start || !Array.isArray(document.stages)) return null;
  const asOf = isoDay(document.as_of || document.pending_past_start.as_of);
  if (!asOf) return null;
  const citywide = { standard: 0, discretionary: 0, pool: 0, total: 0 };
  const agencies = new Map();
  const contracts = [];
  const seen = new Set();
  for (const [sourceName, publicName] of Object.entries(STRATUM_KEYS)) {
    const block = stratumBlock(document, sourceName);
    const count = wholeNumber(block?.count) ?? 0;
    citywide[publicName] = count;
    citywide.total += count;
    for (const agencyRow of block?.by_agency || []) {
      const agency = cleanText(agencyRow?.agency) || "Agency not named";
      const bucket = agencies.get(agency) || { agency, standard: 0, discretionary: 0, pool: 0 };
      bucket[publicName] += wholeNumber(agencyRow.count) ?? 0;
      agencies.set(agency, bucket);
    }
    for (const row of block?.top || []) {
      const projected = projectPendingContract({ ...row, stratum: row?.stratum || sourceName });
      if (!projected) continue;
      const key = `${projected.pin}|${projected.contractId || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      contracts.push(projected);
    }
  }
  contracts.sort((a, b) => (b.amountUsd ?? -1) - (a.amountUsd ?? -1) || b.daysPastStart - a.daysPastStart || a.pin.localeCompare(b.pin));
  const stages = document.stages.map((stage) => {
    const id = cleanText(stage?.id) || "";
    return {
      id,
      label: STAGE_LABELS[id] || cleanText(stage?.statutory_name) || id || "Stage",
      from: cleanText(stage?.from),
      to: cleanText(stage?.to),
      medianDays: wholeNumber(stage?.p50 ?? stage?.median_days),
      p75Days: wholeNumber(stage?.p75 ?? stage?.p75_days),
      p90Days: wholeNumber(stage?.p90 ?? stage?.p90_days),
      benchmarkDays: wholeNumber(stage?.coge_benchmark_days ?? stage?.benchmark_days),
      matched: wholeNumber(stage?.count ?? stage?.matched) ?? 0,
    };
  });
  return {
    ok: true,
    schema: CONTRACT_CLOCK_SCHEMA,
    asOf,
    source: CONTRACT_CLOCK_PATH,
    pendingPastStart: {
      citywide,
      agencies: [...agencies.values()].sort((a, b) => (b.standard + b.discretionary + b.pool) - (a.standard + a.discretionary + a.pool) || a.agency.localeCompare(b.agency)),
      contracts: contracts.slice(0, 25),
    },
    stages,
    note: "An observed percentile beside a City Comptroller benchmark is a comparison with that published line. It is not a finding that a contract met or missed a legal deadline.",
  };
}

async function readContractClockDocument(env) {
  if (env?.CONTRACT_CLOCK_LIVE && typeof env.CONTRACT_CLOCK_LIVE === "object") return env.CONTRACT_CLOCK_LIVE;
  const { payload } = await readDataPlaneJson(env, CONTRACT_CLOCK_URL);
  return payload;
}

export async function handleContractClock(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  try {
    const document = await readContractClockDocument(env);
    const projected = projectContractClock(document);
    if (!projected) return json({ ok: false, reason: "unavailable" }, 503);
    const url = new URL(request.url);
    const pin = url.searchParams.get("pin") || url.searchParams.get("epin");
    const contractId = url.searchParams.get("contract_id") || url.searchParams.get("contractId");
    if (pin || contractId) {
      const milestones = milestonesForContract(document, { pin, contractId, epin: pin });
      return json({
        ok: true,
        schema: CONTRACT_CLOCK_SCHEMA,
        asOf: projected.asOf,
        milestones,
        title: milestones.length ? CONTRACT_MILESTONE_TITLE : null,
        note: milestones.length ? CONTRACT_MILESTONE_NOTE : null,
      }, 200, CONTRACT_CLOCK_CACHE);
    }
    return json(projected, 200, CONTRACT_CLOCK_CACHE);
  } catch (error) {
    console.error("Contract lifecycle clock was not read:", String(error?.message || error));
    return json({ ok: false, reason: "unavailable" }, 503);
  }
}

export async function handleProposedRetroactive(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  try {
    const selected = selectOpenProposedRetroactive(await readProposedRetroactiveDocument(env), proposedRetroactiveAsOf(env));
    if (!selected) return json({ ok: false, reason: "unavailable" }, 503);
    return json(selected, 200, PROPOSED_RETROACTIVE_CACHE);
  } catch (error) {
    console.error("Proposed retroactive contracts were not read:", String(error?.message || error));
    return json({ ok: false, reason: "unavailable" }, 503);
  }
}

export const PROCUREMENT_OVERSIGHT_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.procurement-oversight@1",
  capabilityReference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  providerId: PROCUREMENT_OVERSIGHT_PROVIDER_ID,
  route: "GET /procurement/oversight",
  surface: "Procurement oversight indicators",
  representations: PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
});

// The bid figures change twice a day.
const CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=600";
const MCP_INPUT_FIELDS = new Set(["indicator", "identifier_path", "identifier_offset", "identifier_limit"]);

/**
 * Explicit provider for the oversight indicators over the committed read model
 * with the published bid figures, or over a model a caller injects. The
 * committed figures stand in, under their own date, when the published ones
 * cannot be read.
 */
export function workerProcurementOversight(env, modelOverride = null) {
  return procurementOversightProvider(async () => {
    if (modelOverride) return modelOverride;
    if (env?.PROCUREMENT_OVERSIGHT_READ_MODEL && typeof env.PROCUREMENT_OVERSIGHT_READ_MODEL === "object") return env.PROCUREMENT_OVERSIGHT_READ_MODEL;
    try {
      return withPublishedBidCompetition(committedReadModel, await publishedBidCompetition(env));
    } catch (error) {
      console.error("Published bid competition figures were not read:", String(error?.message || error));
      return committedReadModel;
    }
  });
}

export function mcpProcurementOversightInput(args = {}) {
  for (const field of Object.keys(args || {})) {
    if (!MCP_INPUT_FIELDS.has(field)) throw new TypeError(`get_procurement_oversight does not accept field: ${field}`);
  }
  return args?.indicator == null ? {} : { indicator: String(args.indicator).trim() };
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Accept, Content-Type",
  };
}

function json(body, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleProcurementOversight(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);
  const url = new URL(request.url);
  const wantsText = url.searchParams.get("format") === "text" || (request.headers.get("accept") || "").includes("text/plain");
  const indicator = (url.searchParams.get("indicator") || "").trim();
  if (indicator && !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator)) {
    return json({ ok: false, reason: "invalid-request", field: "indicator", accepted: PROCUREMENT_OVERSIGHT_INDICATORS }, 400);
  }
  try {
    const result = await executeProcurementOversight(workerProcurementOversight(env), indicator ? { indicator } : {});
    if (result.availability === "unavailable") return json(result, 503);
    if (!wantsText) return json(result, 200, CACHE_CONTROL);
    return new Response(formatProcurementOversightText(result), {
      status: 200,
      headers: { ...corsHeaders(), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": CACHE_CONTROL, "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    console.error("Procurement oversight request failed:", String(error?.message || error));
    return json({ ok: false, reason: "unavailable" }, 503);
  }
}
