// Worker provider and HTTP adapter for contracts.ending.browse@1. The records
// are read from the published data store: one index and at most two files for a
// request. A lookup never reaches the City's site.

import {
  CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE,
  CONTRACTS_ENDING_BROWSE_PROVIDER_ID,
  CONTRACTS_ENDING_BROWSE_REPRESENTATIONS,
  contractsEndingBrowseProvider,
  executeContractsEndingBrowse,
  formatContractsEndingText,
} from "../../capabilities/contracts_ending.mjs";
import { readPublished } from "./lib/vendor_payments.mjs";

export const CONTRACTS_ENDING_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.contracts-ending@1",
  capabilityReference: CONTRACTS_ENDING_BROWSE_CAPABILITY_REFERENCE,
  providerId: CONTRACTS_ENDING_BROWSE_PROVIDER_ID,
  route: "GET /contracts-ending",
  surface: "Contracts by end date",
  representations: CONTRACTS_ENDING_BROWSE_REPRESENTATIONS,
});

const PREFIX = "/data/contracts-ending/";
// The records change once a day.
const CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";
const WHOLE_NUMBERS = Object.freeze(["months", "limit", "offset"]);

let heldIndex = null;

/** The published files of one environment. The index is parsed once for as long as its release stands. */
export function createContractsEndingStore(env) {
  return {
    async index() {
      const store = env?.DATA_PLANE;
      const known = heldIndex?.store === store ? heldIndex : null;
      const response = await readPublished(env, `${PREFIX}index.json`, known ? { "if-none-match": known.etag } : {});
      if (!response) throw new Error("the list of contracts by end date is not published");
      if (response.status === 304) return known.index;
      const index = await response.json();
      heldIndex = { store, etag: response.headers.get("etag") ?? "", index };
      return index;
    },
    async part(path) {
      const response = await readPublished(env, `${PREFIX}${path}`);
      if (!response) throw new Error(`the list of contracts by end date is missing ${path}`);
      return response.json();
    },
  };
}

export const workerContractsEndingBrowse = (env) => contractsEndingBrowseProvider(createContractsEndingStore(env));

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

/** The query as the capability's input. An empty value is left out, and a number that is not digits is refused there. */
function httpInput(params) {
  const given = Object.fromEntries([...params].filter(([name, value]) => name !== "format" && value !== ""));
  for (const name of WHOLE_NUMBERS) if (/^\d+$/.test(given[name] ?? "")) given[name] = Number(given[name]);
  return given;
}

/** GET /contracts-ending. `build_commit` is the commit of the deployed service that answered. */
export async function handleContractsEnding(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, { status: 405 });
  const url = new URL(request.url);
  try {
    const result = await executeContractsEndingBrowse(workerContractsEndingBrowse(env), httpInput(url.searchParams));
    if (result.availability === "unavailable") return reply(result, { status: 503 });
    if (url.searchParams.get("format") === "text") return reply(formatContractsEndingText(result), { cache: CACHE_CONTROL, text: true });
    return reply({ build_commit: env?.GIT_COMMIT_SHA ?? null, ...result }, { cache: CACHE_CONTROL });
  } catch (error) {
    if (error instanceof TypeError) return reply({ ok: false, reason: "invalid-request", message: error.message }, { status: 400 });
    console.error("Contracts by end date request failed:", String(error?.message || error));
    return reply({ ok: false, reason: "unavailable" }, { status: 503 });
  }
}
