// Worker providers and HTTP adapter for leads.list@1, leads.get@1 and
// leads.cases.get@1. The lead file is a small committed document bundled with
// the Worker. The cases behind a lead are read from the published data store:
// one index, and one page or one case. A read never reaches a publisher.

import committedLeads from "../../site/data/leads.json" with { type: "json" };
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

/**
 * GET /leads, /leads/{slug}, /leads/{slug}/cases and /cases/{id}.
 * `build_commit` is the commit of the deployed service that answered. On the
 * cases of a lead, `input_sha256` is the SHA-256 of the case index it read.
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
    } else if (root === "leads" && parts.length === 2) {
      onlyParameters(url.searchParams, []);
      result = workerLeadGet(env).get({ slug: name });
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
