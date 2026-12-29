// Provider and HTTP adapter for mta.contracts.get@1. Every read is of the
// published list in the data store; the State is never asked while a reader waits.

import {
  MTA_CONTRACTS_CAPABILITY_REFERENCE,
  MTA_CONTRACTS_PROVIDER_ID,
  MTA_CONTRACTS_REPRESENTATIONS,
  answerMtaContracts,
  executeMtaContracts,
  formatMtaContractsText,
  mtaContractsAnswer,
  normalizeMtaContractsInput,
} from "../../capabilities/mta_contracts.mjs";
import { fetchMtaContractEntry, fetchMtaContractIndex } from "./lib/mta_contracts.mjs";

export const MTA_CONTRACTS_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.mta-contracts@1",
  capabilityReference: MTA_CONTRACTS_CAPABILITY_REFERENCE,
  providerId: MTA_CONTRACTS_PROVIDER_ID,
  route: "GET /mta-contracts",
  surface: "MTA contracts since 2018",
  representations: MTA_CONTRACTS_REPRESENTATIONS,
});

const CACHE_CONTROL = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";

export function workerMtaContracts(env) {
  return Object.freeze({
    capabilityReference: MTA_CONTRACTS_CAPABILITY_REFERENCE,
    providerId: MTA_CONTRACTS_PROVIDER_ID,
    async execute(asked) {
      try {
        return await answerMtaContracts(await fetchMtaContractIndex(env), asked, (id) => fetchMtaContractEntry(env, id));
      } catch (error) {
        console.error("MTA contract list unavailable:", String(error?.message || error));
        return mtaContractsAnswer(asked, { availability: "unavailable", error: "unavailable" });
      }
    },
  });
}

export function mcpMtaContractsInput(args = {}) {
  return { company: args?.company, words: args?.words, contract: args?.contract };
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Accept, Content-Type" };

function reply(body, { status = 200, type = "application/json; charset=utf-8", cache = "no-store" } = {}) {
  return new Response(type.startsWith("application/json") ? JSON.stringify(body) : body, {
    status,
    headers: { ...CORS, "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" },
  });
}

export async function handleMtaContracts(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, { status: 405 });
  const url = new URL(request.url);
  let input;
  try {
    input = normalizeMtaContractsInput(Object.fromEntries(["company", "words", "contract"].map((field) => [field, url.searchParams.get(field) || ""])));
  } catch (error) {
    return reply({ ok: false, reason: "invalid-request", message: error.message }, { status: 400 });
  }
  const result = await executeMtaContracts(workerMtaContracts(env), input);
  const status = { not_found: 404, unavailable: 503 }[result.availability] || 200;
  const cache = status === 200 ? CACHE_CONTROL : "no-store";
  const wantsText = url.searchParams.get("format") === "text" || (request.headers.get("accept") || "").includes("text/plain");
  return wantsText
    ? reply(formatMtaContractsText(result), { status, cache, type: "text/plain; charset=utf-8" })
    : reply(result, { status, cache });
}
