// GET /procurement-plans — bounded FY27 MOCS plan catalog.
// The default body is the committed index (agency, quarter, industry, law
// provenance, shard pointers). Row pages are opt-in and capped. This module
// never calls a publisher.

import { readDataPlaneJson } from "./lib/data_plane_json.mjs";

export const PROCUREMENT_PLANS_SCHEMA = "cityscroll.procurement_plans.v1";
export const PROCUREMENT_PLANS_INDEX_PATH = "/data/procurement_plan_index.json";
export const PROCUREMENT_PLANS_MAX_ROWS = 40;
export const PROCUREMENT_PLANS_MAX_BYTES = 192 * 1024;
export const PROCUREMENT_PLANS_CACHE_CONTROL = "public, max-age=3600";

const PLAN_SOURCES = new Set(["mocs_ll63", "mocs_ll1"]);
const REQUIRED_ROW_KEYS = [
  "source_record_id",
  "source",
  "source_url",
  "agency",
  "description",
  "procurement_method",
  "industry",
  "term_start",
  "term_end",
  "quarter",
  "budget",
  "published_identifiers",
  "quality_flags",
];

const UTF8 = new TextEncoder();

function byteLength(value) {
  return UTF8.encode(JSON.stringify(value)).length;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(body, status, cacheControl) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}

export function planLaw(source) {
  if (source === "mocs_ll1") {
    return { plan_law: "ll1", mwbe_plan: true, provenance: "mocs_ll1" };
  }
  if (source === "mocs_ll63") {
    return { plan_law: "ll63", mwbe_plan: false, provenance: "mocs_ll63" };
  }
  return null;
}

/** Row matches procurement_planning.v1 plan fields used by the read. */
export function procurementPlanRowValid(row) {
  if (!row || typeof row !== "object") return false;
  for (const key of REQUIRED_ROW_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) return false;
  }
  if (!PLAN_SOURCES.has(row.source)) return false;
  if (typeof row.source_record_id !== "string" || !row.source_record_id) return false;
  if (row.quarter != null && ![1, 2, 3, 4].includes(row.quarter)) return false;
  if (!Array.isArray(row.published_identifiers) || !Array.isArray(row.quality_flags)) return false;
  if (row.budget == null) return true;
  const budget = row.budget;
  if (!budget || typeof budget !== "object") return false;
  if (typeof budget.amount !== "number" || !Number.isFinite(budget.amount)) return false;
  if (budget.currency !== "USD") return false;
  if (budget.basis !== "estimated_amount" && budget.basis !== "total_budget") return false;
  return true;
}

function fold(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function filterProcurementPlanRows(rows, filters) {
  return rows.filter((row) => {
    if (!procurementPlanRowValid(row)) return false;
    const law = planLaw(row.source);
    if (filters.mwbe === true && !law.mwbe_plan) return false;
    if (filters.mwbe === false && law.mwbe_plan) return false;
    if (filters.agency) {
      const wanted = fold(filters.agency);
      const candidates = [row.agency, row.agency_key, row.agency_raw, filters.agencyCode].map(fold);
      if (!candidates.includes(wanted) && fold(row.agency_key) !== wanted && fold(row.agency) !== wanted) {
        return false;
      }
    }
    if (filters.procurementMethod && fold(row.procurement_method) !== fold(filters.procurementMethod)) return false;
    if (filters.industry) {
      if (filters.industry === "not_published") {
        if (row.industry != null && String(row.industry).trim() !== "") return false;
      } else if (fold(row.industry) !== fold(filters.industry)) return false;
    }
    if (filters.quarter != null && row.quarter !== filters.quarter) return false;
    if (filters.minAmount != null || filters.maxAmount != null) {
      const amount = row.budget?.amount;
      if (typeof amount !== "number") return false;
      if (filters.minAmount != null && amount < filters.minAmount) return false;
      if (filters.maxAmount != null && amount > filters.maxAmount) return false;
    }
    return true;
  });
}

function projectRow(row) {
  const law = planLaw(row.source);
  return {
    source_record_id: row.source_record_id,
    source: row.source,
    plan_law: law.plan_law,
    mwbe_plan: law.mwbe_plan,
    provenance: law.provenance,
    source_url: row.source_url,
    agency: row.agency ?? null,
    agency_key: row.agency_key ?? null,
    description: row.description ?? null,
    procurement_method: row.procurement_method ?? null,
    industry: row.industry ?? null,
    quarter: row.quarter ?? null,
    estimated_amount: row.budget?.amount ?? null,
    amount_basis: row.budget?.basis ?? null,
    term_start: row.term_start ?? null,
    term_end: row.term_end ?? null,
  };
}

function provenanceBlock(index) {
  const bySource = index?.totals?.by_source || {};
  return {
    ll63: {
      law: "Local Law 63",
      role: "standard_professional_services",
      source: "mocs_ll63",
      rows_listable: bySource.ll63?.rows_listable ?? 0,
      workbooks: bySource.ll63?.workbooks ?? 0,
    },
    ll1: {
      law: "Local Law 1",
      role: "mwbe",
      source: "mocs_ll1",
      rows_listable: bySource.ll1?.rows_listable ?? 0,
      workbooks: bySource.ll1?.workbooks ?? 0,
    },
  };
}

function agencyMatches(agency, filters) {
  if (!filters.agency && filters.mwbe == null) return true;
  if (filters.agency) {
    const wanted = fold(filters.agency);
    if (!agencyFoldNames(agency).includes(wanted)) return false;
  }
  if (filters.mwbe === true && !(agency.by_source?.ll1?.rows_listable > 0)) return false;
  if (filters.mwbe === false && !(agency.by_source?.ll63?.rows_listable > 0)) return false;
  return true;
}

function parseFilters(url) {
  const filters = {};
  const agency = url.searchParams.get("agency");
  if (agency) filters.agency = agency;
  const method = url.searchParams.get("procurement_method");
  if (method) filters.procurementMethod = method;
  const industry = url.searchParams.get("industry");
  if (industry) filters.industry = industry;
  const mwbe = url.searchParams.get("mwbe");
  if (mwbe != null) {
    if (mwbe !== "0" && mwbe !== "1") return { error: "mwbe must be 0 or 1" };
    filters.mwbe = mwbe === "1";
  }
  const quarter = url.searchParams.get("quarter");
  if (quarter != null) {
    if (!/^[1-4]$/.test(quarter)) return { error: "quarter must be 1, 2, 3, or 4" };
    filters.quarter = Number(quarter);
  }
  for (const [key, target] of [["min_amount", "minAmount"], ["max_amount", "maxAmount"]]) {
    const raw = url.searchParams.get(key);
    if (raw == null) continue;
    if (!/^\d+(\.\d+)?$/.test(raw)) return { error: `${key} must be a non-negative number` };
    filters[target] = Number(raw);
  }
  if (filters.minAmount != null && filters.maxAmount != null && filters.minAmount > filters.maxAmount) {
    return { error: "min_amount cannot exceed max_amount" };
  }
  const rows = url.searchParams.get("rows");
  if (rows != null && rows !== "0" && rows !== "1") return { error: "rows must be 0 or 1" };
  const limitRaw = url.searchParams.get("limit");
  const offsetRaw = url.searchParams.get("offset");
  const limit = limitRaw == null ? PROCUREMENT_PLANS_MAX_ROWS : Number(limitRaw);
  const offset = offsetRaw == null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > PROCUREMENT_PLANS_MAX_ROWS) {
    return { error: "limit must be an integer from 1 to 40" };
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 20000) {
    return { error: "offset must be an integer from 0 to 20000" };
  }
  return { filters, rows: rows === "1", limit, offset };
}

function publicFilters(filters) {
  return {
    agency: filters.agency ?? null,
    procurement_method: filters.procurementMethod ?? null,
    industry: filters.industry ?? null,
    mwbe: filters.mwbe ?? null,
    quarter: filters.quarter ?? null,
    min_amount: filters.minAmount ?? null,
    max_amount: filters.maxAmount ?? null,
  };
}

function shardPublicPath(path) {
  const text = String(path || "");
  if (text.startsWith("site/data/")) return `/${text.slice("site/".length)}`;
  if (text.startsWith("/data/")) return text;
  return text;
}

function publicShardPaths(shards) {
  return (shards || []).map(shardPublicPath);
}

function agencyFoldNames(agency) {
  return [agency.agency_code, agency.agency_id, ...(agency.published_names || [])].map(fold);
}

export function buildProcurementPlansCatalog(index, filters = {}) {
  const agencies = (index.agencies || []).filter((agency) => agencyMatches(agency, filters));
  const shardPaths = new Set(agencies.flatMap((agency) => agency.shards || []));
  const shards = (index.shards || []).filter((shard) => !filters.agency && filters.mwbe == null || shardPaths.has(shard.path));
  return {
    schema: PROCUREMENT_PLANS_SCHEMA,
    fiscal_year: index.fiscal_year ?? null,
    source_manifest: index.source_manifest ?? null,
    provenance: provenanceBlock(index),
    bounds: {
      max_rows: PROCUREMENT_PLANS_MAX_ROWS,
      max_bytes: PROCUREMENT_PLANS_MAX_BYTES,
      rows_included: false,
    },
    population: {
      state: "catalog",
      reasons: [],
      source_rows: index.totals?.rows_held ?? null,
      published_rows: 0,
      rejected_rows: 0,
    },
    filters: publicFilters(filters),
    shards: shards.map((shard) => ({
      path: shardPublicPath(shard.path),
      sha256: shard.sha256,
      rows: shard.rows,
      agency_codes: shard.agency_codes,
    })),
    agencies: agencies.map((agency) => ({
      agency_code: agency.agency_code,
      agency_id: agency.agency_id,
      published_names: agency.published_names,
      rows_listable: agency.rows_listable,
      by_source: agency.by_source,
      quarters: agency.quarters,
      industries: agency.industries,
      estimated_amount: agency.estimated_amount,
      shards: publicShardPaths(agency.shards),
    })),
    plans: [],
  };
}

export function buildProcurementPlansPage(index, rows, { filters, limit, offset, shardErrors = 0 } = {}) {
  const valid = [];
  let rejected = 0;
  for (const row of rows) {
    if (!procurementPlanRowValid(row)) {
      rejected += 1;
      continue;
    }
    valid.push(row);
  }
  const matched = filterProcurementPlanRows(valid, filters);
  const page = matched.slice(offset, offset + limit).map(projectRow);
  const reasons = [];
  if (rejected) reasons.push("invalid_rows");
  if (shardErrors) reasons.push("shard_unavailable");
  if (offset > 0 || page.length < matched.length - offset) {
    if (matched.length > offset + page.length) reasons.push("page");
  }
  const catalog = buildProcurementPlansCatalog(index, filters);
  const finish = (plans, stateReasons) => ({
    ...catalog,
    bounds: {
      ...catalog.bounds,
      rows_included: true,
      limit,
      offset,
    },
    population: {
      state: stateReasons.length ? "partial" : "complete",
      reasons: stateReasons,
      source_rows: index.totals?.rows_held ?? null,
      matched_rows: matched.length,
      published_rows: plans.length,
      rejected_rows: rejected,
    },
    agencies: [],
    plans,
  });
  let payload = finish(page, reasons);
  if (byteLength(payload) > PROCUREMENT_PLANS_MAX_BYTES) {
    const trimmed = page.slice();
    const byteReasons = reasons.includes("byte_cap") ? reasons : [...reasons, "byte_cap"];
    while (trimmed.length && byteLength(finish(trimmed, byteReasons)) > PROCUREMENT_PLANS_MAX_BYTES) trimmed.pop();
    payload = finish(trimmed, byteReasons);
  }
  return payload;
}

// The published files: the data store first (it holds the row shards), then the
// public site (it holds the index). The Worker has no static-asset binding.
async function publishedReader(env, path) {
  const url = `https://cityscroll.org${path}`;
  try {
    return (await readDataPlaneJson(env, url)).payload;
  } catch {
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    return response.ok ? response.json() : null;
  }
}

export async function handleProcurementPlans(request, env, deps = {}) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...corsHeaders(), "Cache-Control": "no-store" } });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method not allowed" }, 405, "no-store");
  }
  const url = new URL(request.url);
  const parsed = parseFilters(url);
  if (parsed.error) return json({ schema: PROCUREMENT_PLANS_SCHEMA, error: parsed.error }, 400, "no-store");
  const readJson = deps.readJson || ((path) => publishedReader(env, path));
  let index;
  try {
    index = await readJson(PROCUREMENT_PLANS_INDEX_PATH);
  } catch {
    index = null;
  }
  if (!index || index.schema !== "cityscroll.procurement_plan_index.v1") {
    return json({ schema: PROCUREMENT_PLANS_SCHEMA, error: "plan index unavailable" }, 503, "no-store");
  }
  if (parsed.filters.agency) {
    const wanted = fold(parsed.filters.agency);
    const hit = (index.agencies || []).find((agency) => agencyFoldNames(agency).includes(wanted));
    if (hit) parsed.filters = { ...parsed.filters, agency: hit.agency_code };
  }
  let document;
  if (!parsed.rows) {
    document = buildProcurementPlansCatalog(index, parsed.filters);
    if (byteLength(document) > PROCUREMENT_PLANS_MAX_BYTES) {
      document = {
        ...document,
        agencies: [],
        population: {
          ...document.population,
          state: "partial",
          reasons: ["byte_cap"],
        },
      };
    }
  } else {
    const catalog = buildProcurementPlansCatalog(index, parsed.filters);
    const collected = [];
    let shardErrors = 0;
    for (const shard of catalog.shards) {
      let payload = null;
      try {
        payload = await readJson(shard.path);
      } catch {
        payload = null;
      }
      const shardRows = payload?.rows;
      if (!Array.isArray(shardRows) || payload?.schema !== "cityscroll.procurement_planning.shard.v1") {
        shardErrors += 1;
        continue;
      }
      collected.push(...shardRows);
    }
    document = buildProcurementPlansPage(index, collected, {
      filters: parsed.filters,
      limit: parsed.limit,
      offset: parsed.offset,
      shardErrors,
    });
  }
  const body = JSON.stringify(document);
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": PROCUREMENT_PLANS_CACHE_CONTROL,
    },
  });
}
