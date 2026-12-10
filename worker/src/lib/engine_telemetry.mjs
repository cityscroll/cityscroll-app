// Pilot E — Structured Strangler Fig engine telemetry helper for Workers
// Analytics Engine (`env.USAGE_ANALYTICS`, dataset `crol_usage_events_v1`).
//
// Privacy & public-stats isolation contract:
// - Never writes query text, IP, user-agent, visitor id, entity name, or PII.
// - Always sets blob7 = "developer" and blob1 = "engine_telemetry" so public
//   `/stats` queries (which filter `blob7 = 'production'` and allowlisted user
//   event types) remain 100% unaffected.
// - Opt-in via `ENGINE_TELEMETRY_ENABLED === "true"`; fails silently on missing
//   binding or write errors so telemetry never impacts request latency.

export const ENGINE_TELEMETRY_EVENT = "engine_telemetry";
export const ENGINE_TELEMETRY_VERSION = "1.0.0";

function safeEnum(value, fallback = "none") {
  const s = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9_.:-]/g, "");
  return s ? s.slice(0, 64) : fallback;
}

export function buildEngineTelemetryPoint({
  engine,
  surface = "worker",
  family = "all",
  mode = "primary",
  outcome = "ok",
  durationMs = 0,
  rows = 0,
  bytes = 0,
} = {}) {
  const safeEngine = safeEnum(engine, "unknown");
  const safeSurface = safeEnum(surface, "worker");
  const safeFamily = safeEnum(family, "all");
  const safeMode = safeEnum(mode, "primary");
  const safeOutcome = safeEnum(outcome, "ok");

  const dMs = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Number(durationMs) : 0;
  const rCount = Number.isFinite(Number(rows)) && Number(rows) >= 0 ? Number(rows) : 0;
  const bCount = Number.isFinite(Number(bytes)) && Number(bytes) >= 0 ? Number(bytes) : 0;

  return {
    blobs: [
      ENGINE_TELEMETRY_EVENT,      // blob1: distinct event discriminator
      safeSurface,                 // blob2: worker | site | procurement
      safeEngine,                  // blob3: keyword_matcher_wasm | search_index_wasm | ...
      safeFamily,                  // blob4: family / route slice
      safeMode,                    // blob5: primary | shadow | fallback
      safeOutcome,                 // blob6: ok | match | mismatch | fallback_error
      "developer",                 // blob7: isolated from production /stats traffic_class
      ENGINE_TELEMETRY_VERSION,    // blob8: schema version
    ],
    doubles: [1, dMs, rCount, bCount],
    indexes: [`${safeEngine}:${safeMode}`],
  };
}

export function emitEngineTelemetry(env, fields = {}) {
  if (String(env?.ENGINE_TELEMETRY_ENABLED || "").trim().toLowerCase() !== "true") {
    return false;
  }
  if (!env?.USAGE_ANALYTICS || typeof env.USAGE_ANALYTICS.writeDataPoint !== "function") {
    return false;
  }
  try {
    env.USAGE_ANALYTICS.writeDataPoint(buildEngineTelemetryPoint(fields));
    return true;
  } catch {
    return false;
  }
}
