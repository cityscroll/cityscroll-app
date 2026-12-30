// Worker providers and HTTP adapter for leads.list@1, leads.get@1 and
// leads.cases.get@1. The lead file is a small committed document bundled with
// the Worker. The cases behind a lead are read from the published data store:
// one index, and one page or one case. A read never reaches a publisher.

import committedLeads from "../../site/data/leads.json" with { type: "json" };
import committedFeaturedOverride from "../../site/data/lead_featured_override.json" with { type: "json" };
import {
  LEAD_CHANGES_PATH,
  formatLeadChangesText,
  isValidLeadChangesDocument,
  summarizeLeadChanges,
} from "../../capabilities/lead_changes.mjs";
import {
  DATED_PAGE_CACHE_CONTROL,
  LEAD_HISTORY_OBJECTS_PREFIX,
  LEAD_HISTORY_PATH,
  parseCivilDay,
  resolveLeadHistoryDay,
} from "../../capabilities/lead_history.mjs";
import {
  LEAD_CASES_CAPABILITY_REFERENCE,
  LEAD_CASES_DATA_PREFIX,
  LEAD_CASE_GROUP_SCHEMA,
  LEAD_CASES_INDEX_PATH,
  LEAD_CASES_PROVIDER_ID,
  LEAD_CASES_REPRESENTATIONS,
  LEAD_GET_CAPABILITY_REFERENCE,
  LEAD_GET_PROVIDER_ID,
  LEAD_GET_REPRESENTATIONS,
  LEADS_LIST_CAPABILITY_REFERENCE,
  LEADS_LIST_PROVIDER_ID,
  LEADS_LIST_REPRESENTATIONS,
  executeLeadCases,
  formatLeadCasesText,
  formatLeadText,
  formatLeadsListText,
  getLead,
  leadCasesProvider,
  listLeads,
} from "../../capabilities/leads.mjs";
import { readDataPlaneJson } from "./lib/data_plane_json.mjs";
import { isDataPlaneEnabled } from "./lib/data_plane_origin.mjs";
import { sha256Hex } from "./lib/vendor_payments.mjs";

export const LEADS_HTTP_ADAPTER = Object.freeze({ id: "worker-http.leads@1", capabilityReference: LEADS_LIST_CAPABILITY_REFERENCE, providerId: LEADS_LIST_PROVIDER_ID, route: "GET /leads", surface: "Leads", representations: LEADS_LIST_REPRESENTATIONS });
export const LEAD_HTTP_ADAPTER = Object.freeze({ id: "worker-http.lead@1", capabilityReference: LEAD_GET_CAPABILITY_REFERENCE, providerId: LEAD_GET_PROVIDER_ID, route: "GET /leads/{slug}", surface: "One lead", representations: LEAD_GET_REPRESENTATIONS });
export const LEAD_CASES_HTTP_ADAPTER = Object.freeze({ id: "worker-http.lead-cases@1", capabilityReference: LEAD_CASES_CAPABILITY_REFERENCE, providerId: LEAD_CASES_PROVIDER_ID, route: "GET /leads/{slug}/cases", surface: "Cases of one lead", representations: LEAD_CASES_REPRESENTATIONS });
export const CASE_HTTP_ADAPTER = Object.freeze({ id: "worker-http.case@1", capabilityReference: LEAD_CASES_CAPABILITY_REFERENCE, providerId: LEAD_CASES_PROVIDER_ID, route: "GET /cases/{id}", surface: "One case", representations: LEAD_CASES_REPRESENTATIONS });

const SITE = "https://cityscroll.org/";
// The lead file changes with a deployment. The case files change once a day.
const LEADS_CACHE = "public, max-age=300, stale-while-revalidate=600";
const CASES_CACHE = "public, max-age=60, stale-while-revalidate=300";

/** The committed lead file, or one a caller injects. */
const leadFile = (env) => (env?.LEADS_READ_MODEL && typeof env.LEADS_READ_MODEL === "object" ? env.LEADS_READ_MODEL : committedLeads);
const overrideFile = (env) => (env?.LEAD_FEATURED_OVERRIDE !== undefined ? env.LEAD_FEATURED_OVERRIDE : committedFeaturedOverride);

export function workerLeadsList(env) {
  return Object.freeze({ id: LEADS_LIST_PROVIDER_ID, list: (input) => listLeads(leadFile(env), input) });
}

export function workerLeadGet(env) {
  return Object.freeze({ id: LEAD_GET_PROVIDER_ID, get: (input) => getLead(leadFile(env), input) });
}

/** The published case files of one environment. `index` gives the SHA-256 of the exact bytes it parsed. */
export function createLeadCasesStore(env) {
  // The data store answers nothing for a path that no release holds. With the store switched on, that is a file not published.
  const read = async (path, options) => {
    try {
      return await readDataPlaneJson(env, `${SITE}${path}`, options);
    } catch (error) {
      if (error?.status === null && isDataPlaneEnabled(env)) error.status = 404;
      throw error;
    }
  };
  return {
    async index() {
      const { payload, bytes } = await read(LEAD_CASES_INDEX_PATH, { keepBytes: true });
      return { document: payload, sha256: await sha256Hex(bytes) };
    },
    page: async (slug, number) => (await read(`${LEAD_CASES_DATA_PREFIX}cases/${slug}/${number}.json`)).payload,
    // The cases are in 256 files. A case is in the one named by the start of the SHA-256 of its id.
    async caseFile(id) {
      const { payload } = await read(`${LEAD_CASES_DATA_PREFIX}case/${(await sha256Hex(id)).slice(0, 2)}.json`);
      if (payload?.schema !== LEAD_CASE_GROUP_SCHEMA || !payload.cases) return null;
      if (!Object.hasOwn(payload.cases, id)) throw Object.assign(new Error(`no case ${id}`), { status: 404 });
      return payload.cases[id];
    },
  };
}

/** Explicit provider for the cases behind a lead, over the published files or a store a caller injects. */
export function workerLeadCases(env) {
  return leadCasesProvider(leadFile(env), env?.LEAD_CASES_STORE ?? createLeadCasesStore(env));
}

const corsHeaders = () => ({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type",
});

function reply(body, { status = 200, cache = "no-store", text = false } = {}) {
  return new Response(text ? body : JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), "Content-Type": `${text ? "text/plain" : "application/json"}; charset=utf-8`, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" },
  });
}

function onlyParameters(params, allowed) {
  const unknown = [...params.keys()].find((name) => name !== "format" && !allowed.includes(name));
  if (unknown) throw new TypeError(`unknown parameter: ${unknown}. Use ${allowed.join(", ") || "no parameters"}`);
  return Object.fromEntries([...params].filter(([name, value]) => name !== "format" && value !== ""));
}

const STATUS = Object.freeze({ complete: 200, not_found: 404, unavailable: 503 });

async function readDatedLead(env, slug, requestedAsOf) {
  const validDay = parseCivilDay(requestedAsOf);
  if (!validDay) throw new TypeError("invalid as_of date; use YYYY-MM-DD");
  const read = async (path) => {
    try {
      return (await readDataPlaneJson(env, `${SITE}${path}`)).payload;
    } catch (error) {
      if (error?.status === null && isDataPlaneEnabled(env)) error.status = 404;
      throw error;
    }
  };
  let history;
  try {
    history = env?.LEAD_HISTORY_STORE ? await env.LEAD_HISTORY_STORE.history() : await read(LEAD_HISTORY_PATH);
  } catch (error) {
    if (error?.status === 404) {
      return { availability: "not_found", lead: null, error: "not-found", as_of: { requested_day: validDay, resolved_day: null, exact: false } };
    }
    throw error;
  }
  const resolved = resolveLeadHistoryDay(history, validDay);
  if (resolved.status === "before_first") {
    return { availability: "not_found", lead: null, error: "before-first-read", as_of: { requested_day: validDay, resolved_day: null, exact: false, first_day: resolved.first_day } };
  }
  if (resolved.status !== "ok") {
    throw new Error("lead history file is unreadable");
  }
  const datedDoc = env?.LEAD_HISTORY_STORE
    ? await env.LEAD_HISTORY_STORE.object(resolved.row.lead_file)
    : await read(`${LEAD_HISTORY_OBJECTS_PREFIX}${resolved.row.lead_file}`);
  const result = getLead(datedDoc, { slug });
  let latestLead = null;
  try {
    const latestDoc = resolved.latest_row.lead_file === resolved.row.lead_file
      ? datedDoc
      : (env?.LEAD_HISTORY_STORE
        ? await env.LEAD_HISTORY_STORE.object(resolved.latest_row.lead_file)
        : await read(`${LEAD_HISTORY_OBJECTS_PREFIX}${resolved.latest_row.lead_file}`));
    latestLead = getLead(latestDoc, { slug }).lead;
  } catch {
    latestLead = getLead(leadFile(env), { slug }).lead;
  }
  return {
    ...result,
    as_of: {
      requested_day: resolved.requested_day,
      resolved_day: resolved.resolved_day,
      exact: resolved.exact,
      latest_day: resolved.latest_row.day,
      count_then: result.lead?.count ?? null,
      count_now: latestLead?.count ?? null,
      plain_url: `https://cityscroll.org/leads/${slug}`,
    },
  };
}

async function readLeadChanges(env) {
  const read = async () => {
    try {
      return await readDataPlaneJson(env, `${SITE}${LEAD_CHANGES_PATH}`, { keepBytes: true });
    } catch (error) {
      if (error?.status === null && isDataPlaneEnabled(env)) error.status = 404;
      throw error;
    }
  };
  let payload;
  let sha;
  try {
    if (env?.LEAD_CHANGES_STORE) {
      const loaded = await env.LEAD_CHANGES_STORE.changes();
      payload = loaded.document;
      sha = loaded.sha256;
    } else {
      const { payload: parsed, bytes } = await read();
      payload = parsed;
      sha = await sha256Hex(bytes);
    }
  } catch (error) {
    if (error?.status === 404) {
      return {
        availability: "not_found",
        input_path: LEAD_CHANGES_PATH,
        input_sha256: null,
        featured: null,
        leads: [],
      };
    }
    throw error;
  }
  if (!isValidLeadChangesDocument(payload)) {
    throw new Error("lead changes file is unreadable");
  }
  const summary = summarizeLeadChanges(leadFile(env), payload, {
    override: overrideFile(env),
    asOfDay: env?.LEAD_CHANGES_AS_OF ?? null,
  });
  return {
    availability: "complete",
    input_path: LEAD_CHANGES_PATH,
    input_sha256: sha,
    generated_at: summary.generated_at,
    compared: summary.compared,
    read_before: summary.read_before,
    read_after: summary.read_after,
    reference_day: summary.reference_day,
    featured: summary.featured
      ? {
        slug: summary.featured.slug,
        reason: summary.featured.reason,
        reason_text: summary.featured.reason_text,
        new_count: summary.featured.new_count,
        newest_case_date: summary.featured.newest_case_date,
        override_active: summary.featured.override_active,
        override_until: summary.featured.override_until,
      }
      : null,
    leads: summary.leads.map(({ slug, new_count, left_count, cases_available, newest_case_date }) => ({
      slug,
      new_count,
      left_count,
      cases_available,
      newest_case_date,
    })),
  };
}

/**
 * GET /leads, /leads/changes, /leads/{slug}, /leads/{slug}?as_of=YYYY-MM-DD, /leads/{slug}/cases and /cases/{id}.
 * `build_commit` is the commit of the deployed service that answered. On the
 * cases of a lead, `input_sha256` is the SHA-256 of the case index it read.
 * On `/leads/changes`, `input_sha256` is the SHA-256 of `data/leads/changes.json`.
 */
export async function handleLeads(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, { status: 405 });
  const url = new URL(request.url);
  const wantsText = url.searchParams.get("format") === "text";
  const parts = url.pathname.split("/").filter(Boolean).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
  const [root, name, tail, ...rest] = parts;
  try {
    let result;
    let format;
    let cache = LEADS_CACHE;
    if (root === "leads" && parts.length === 1) {
      result = workerLeadsList(env).list(onlyParameters(url.searchParams, ["cross", "mismatch", "limit", "offset"]));
      format = formatLeadsListText;
    } else if (root === "leads" && parts.length === 2 && name === "changes") {
      onlyParameters(url.searchParams, []);
      result = await readLeadChanges(env);
      format = formatLeadChangesText;
      cache = CASES_CACHE;
    } else if (root === "leads" && parts.length === 2) {
      const { as_of: asOf } = onlyParameters(url.searchParams, ["as_of"]);
      if (asOf !== undefined) {
        result = await readDatedLead(env, name, asOf);
        cache = DATED_PAGE_CACHE_CONTROL;
      } else {
        result = workerLeadGet(env).get({ slug: name });
      }
      format = formatLeadText;
    } else if (root === "leads" && tail === "cases" && !rest.length) {
      const { page } = onlyParameters(url.searchParams, ["page"]);
      result = await executeLeadCases(workerLeadCases(env), { lead: name, ...(page === undefined ? {} : { page }) });
      format = formatLeadCasesText;
      cache = CASES_CACHE;
    } else if (root === "cases" && parts.length === 2) {
      onlyParameters(url.searchParams, []);
      result = await executeLeadCases(workerLeadCases(env), { id: name });
      format = formatLeadCasesText;
      cache = CASES_CACHE;
    } else {
      return reply({ ok: false, reason: "not-found" }, { status: 404 });
    }
    const status = STATUS[result.availability];
    const kept = status === 200 ? cache : "no-store";
    if (wantsText) return reply(format(result), { status, cache: kept, text: true });
    return reply({ build_commit: env?.GIT_COMMIT_SHA ?? null, ...result }, { status, cache: kept });
  } catch (error) {
    if (error instanceof TypeError) return reply({ ok: false, reason: "invalid-request", message: error.message }, { status: 400 });
    console.error("Leads request failed:", String(error?.message || error));
    return reply({ ok: false, reason: "unavailable" }, { status: 503 });
  }
}
