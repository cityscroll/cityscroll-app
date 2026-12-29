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
