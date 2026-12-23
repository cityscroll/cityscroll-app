/**
 * Route-scoped, content-addressed KV warehouse materialization (cc-06 / cs-urc1.1).
 *
 * Loads one immutable shard per lookup route on demand and caches it per
 * isolate. Production deploys publish (or reuse unchanged) SHA-256-keyed shards
 * and enable WAREHOUSE_ROUTE_SCOPED_SHARDS=enabled via deploy-time --var
 * bindings; the three static JSON baseline modules remain imported for flag-off
 * and abort-retain-baseline fallback until a later cutover, so no bundle-size
 * or cold-start saving is claimed here.
 *
 * cache_state is only index-cold-reset or isolate-reuse-hit. Never invents
 * semantic cold/warm or startup_time_ms. Absent/failed/invalid shards abort to
 * retain-baseline. WORKER_COST_ENFORCEMENT is unrelated and stays inactive.
 */

export const WAREHOUSE_ROUTE_SCOPED_FLAG = "WAREHOUSE_ROUTE_SCOPED_SHARDS";
export const WAREHOUSE_ROUTE_SCOPED_ENABLED = "enabled";
export const WAREHOUSE_ROUTE_SCOPED_DIAGNOSTIC_TAG = "warehouse_route_scoped";

export const WAREHOUSE_ROUTE_SCOPED_SHARD_SCHEMA = "cityscroll.warehouse_route_scoped_shard.v1";
export const WAREHOUSE_ROUTE_SCOPED_KEY_PREFIX = "warehouse:route-scoped:v1";

/** Deploy-time env vars carrying the 64-hex SHA-256 payload digest per lookup route. */
export const WAREHOUSE_ROUTE_SCOPED_DIGEST_ENV_VARS = Object.freeze({
  "zap-bbl": "WAREHOUSE_SHARD_SHA256_ZAP_BBL",
  "zap-project": "WAREHOUSE_SHARD_SHA256_ZAP_PROJECT",
  "doing-business": "WAREHOUSE_SHARD_SHA256_DOING_BUSINESS",
});

/** Lookup routes that own versioned shards. Health/browse are controls only. */
export const WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES = Object.freeze([
  "zap-bbl",
  "zap-project",
  "doing-business",
]);

export const WAREHOUSE_ROUTE_SCOPED_CACHE_STATES = Object.freeze([
  "index-cold-reset",
  "isolate-reuse-hit",
]);

const REVISION_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

/** @type {Map<string, { token: string, revision: string, payload_sha256: string|null, doc: object }>} */
const isolateShardCache = new Map();

export function warehouseRouteScopedShardsEnabled(env) {
  return env?.[WAREHOUSE_ROUTE_SCOPED_FLAG] === WAREHOUSE_ROUTE_SCOPED_ENABLED;
}

/** Normalize env.GIT_COMMIT_SHA to a 40-hex revision, or null when unusable. */
export function warehouseRouteScopedRevisionFromEnv(env, revision = env?.GIT_COMMIT_SHA) {
  const text = String(revision || "").trim().toLowerCase();
  return REVISION_RE.test(text) ? text : null;
}

/** Normalize the deploy-time 64-hex payload SHA-256 env var for a route, or null. */
export function warehouseRouteScopedDigestFromEnv(env, route, digest = undefined) {
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(route)) return null;
  const raw = digest !== undefined ? digest : env?.[WAREHOUSE_ROUTE_SCOPED_DIGEST_ENV_VARS[route]];
  const text = String(raw || "").trim().toLowerCase();
  return SHA256_RE.test(text) ? text : null;
}

export function warehouseRouteScopedShardKey(route, revision) {
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(route)) {
    throw new Error(`route-scoped shard route must be one of ${WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.join(", ")}`);
  }
  if (!REVISION_RE.test(String(revision || ""))) {
    throw new Error("route-scoped shard revision must be a full commit SHA");
  }
  return `${WAREHOUSE_ROUTE_SCOPED_KEY_PREFIX}:${route}:${revision}`;
}

export function warehouseRouteScopedDigestKey(route, payloadSha256) {
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(route)) {
    throw new Error(`route-scoped shard route must be one of ${WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.join(", ")}`);
  }
  const digest = String(payloadSha256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(digest)) {
    throw new Error("route-scoped shard payload_sha256 must be a 64-hex SHA-256 digest");
  }
  return `${WAREHOUSE_ROUTE_SCOPED_KEY_PREFIX}:${route}:sha256:${digest}`;
}

export function warehouseRouteScopedCanonicalPayload(materialization) {
  if (!materialization || typeof materialization !== "object" || Array.isArray(materialization)) {
    throw new Error("materialization must be an object");
  }
  const rows = Array.isArray(materialization.rows) ? materialization.rows : null;
  if (!rows) throw new Error("materialization.rows must be an array");
  return {
    schema_version: materialization.schema_version ?? null,
    mode: materialization.mode || null,
    materialized_at: materialization.materialized_at || null,
    dataset_id: materialization.dataset_id || null,
    phase: materialization.phase || null,
    rows,
    ...(materialization.project_count != null ? { project_count: materialization.project_count } : {}),
    ...(materialization.bbl_row_count != null ? { bbl_row_count: materialization.bbl_row_count } : {}),
    ...(materialization.row_count != null ? { row_count: materialization.row_count } : {}),
  };
}

export function resetWarehouseRouteScopedShardCache(route = null) {
  if (route == null) {
    isolateShardCache.clear();
    return { cleared: "all" };
  }
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(route)) {
    throw new Error(`route-scoped shard route must be one of ${WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.join(", ")}`);
  }
  isolateShardCache.delete(route);
  return { cleared: route };
}

export function warehouseRouteScopedShardCacheSnapshot() {
  return Object.freeze(
    Object.fromEntries(
      [...isolateShardCache.entries()].map(([route, entry]) => [
        route,
        Object.freeze({
          revision: entry.revision,
          payload_sha256: entry.payload_sha256 || null,
          row_count: Array.isArray(entry.doc?.rows)
            ? entry.doc.rows.length
            : Array.isArray(entry.doc?.materialization?.rows)
              ? entry.doc.materialization.rows.length
              : 0,
        }),
      ]),
    ),
  );
}

/**
 * Build an immutable route shard document from a materialization-shaped doc.
 * Used by deploy-time publication and fixtures; never writes KV by itself.
 */
export function buildWarehouseRouteScopedShardDocument(route, materialization, {
  deployed_revision,
  materialized_at = null,
  payload_sha256 = null,
} = {}) {
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(route)) {
    throw new Error(`route-scoped shard route must be one of ${WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.join(", ")}`);
  }
  if (!REVISION_RE.test(String(deployed_revision || ""))) {
    throw new Error("deployed_revision must be a full commit SHA");
  }
  const canonical = warehouseRouteScopedCanonicalPayload(materialization);
  if (payload_sha256 != null && !SHA256_RE.test(String(payload_sha256))) {
    throw new Error("payload_sha256 must be a 64-hex SHA-256 digest");
  }
  return {
    schema: WAREHOUSE_ROUTE_SCOPED_SHARD_SCHEMA,
    kind: "route-scoped-shards",
    route,
    deployed_revision,
    ...(payload_sha256 != null ? { payload_sha256 } : {}),
    materialized_at: materialized_at || materialization.materialized_at || null,
    materialization: canonical,
  };
}

export function parseWarehouseRouteScopedShardRecord(raw, { route, revision, payloadSha256 } = {}) {
  if (raw == null || raw === "") {
    return { status: "absent", reason: "empty", doc: null };
  }
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { status: "failed", reason: "unparseable", doc: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: "not-object", doc: null };
  }
  if (parsed.schema !== WAREHOUSE_ROUTE_SCOPED_SHARD_SCHEMA) {
    return { status: "invalid", reason: "schema", doc: null };
  }
  if (parsed.kind !== "route-scoped-shards") {
    return { status: "invalid", reason: "kind", doc: null };
  }
  if (route != null && parsed.route !== route) {
    return { status: "invalid", reason: "route-mismatch", doc: null };
  }
  if (payloadSha256 != null) {
    if (String(parsed.payload_sha256 || "").toLowerCase() !== String(payloadSha256).toLowerCase()) {
      return { status: "invalid", reason: "digest-mismatch", doc: null };
    }
  } else if (revision != null && parsed.deployed_revision !== revision) {
    return { status: "invalid", reason: "revision-mismatch", doc: null };
  }
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(parsed.route)) {
    return { status: "invalid", reason: "route", doc: null };
  }
  if (!REVISION_RE.test(String(parsed.deployed_revision || ""))) {
    return { status: "invalid", reason: "revision", doc: null };
  }
  const materialization = parsed.materialization;
  if (!materialization || typeof materialization !== "object" || Array.isArray(materialization)) {
    return { status: "invalid", reason: "materialization", doc: null };
  }
  if (!Array.isArray(materialization.rows)) {
    return { status: "invalid", reason: "rows", doc: null };
  }
  return { status: "ok", reason: null, doc: parsed };
}

function abortRetainBaseline(status, reason, extras = {}) {
  return {
    status,
    reason,
    doc: null,
    materialization: null,
    cache_state: null,
    kv_reads: extras.kv_reads ?? 0,
    abort: true,
    operation_recommendation: "retain-baseline",
    financial_savings_confirmed: false,
    shipped_savings_claimed: false,
    ...extras,
  };
}

function emitWarehouseRouteScopedDiagnostic(log, {
  route,
  path,
  status,
  reason = null,
  cache_state = null,
  key_mode = null,
  kv_reads = 0,
}) {
  if (typeof log !== "function") return;
  try {
    log(`${WAREHOUSE_ROUTE_SCOPED_DIAGNOSTIC_TAG}:`, JSON.stringify({
      event: "warehouse-route-scoped-lookup",
      route,
      path,
      status,
      reason,
      cache_state,
      key_mode,
      kv_reads,
    }));
  } catch {
    // Diagnostic logging must never break a lookup.
  }
}

/**
 * Load one versioned route shard (content-addressed SHA-256 or legacy revision).
 * Explicit cache reset then load yields index-cold-reset; a hit in the isolate
 * cache yields isolate-reuse-hit.
 */
export async function loadWarehouseRouteScopedShard(env, {
  route,
  revision = null,
  payloadSha256 = null,
  kv = env?.ALERT_STATE,
} = {}) {
  if (!WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.includes(route)) {
    throw new Error(`route-scoped shard route must be one of ${WAREHOUSE_ROUTE_SCOPED_LOOKUP_ROUTES.join(", ")}`);
  }
  const normalizedDigest = payloadSha256 != null ? String(payloadSha256).trim().toLowerCase() : null;
  let key;
  let token;
  let keyMode;
  if (normalizedDigest) {
    if (!SHA256_RE.test(normalizedDigest)) {
      throw new Error("route-scoped shard payload_sha256 must be a 64-hex SHA-256 digest");
    }
    key = warehouseRouteScopedDigestKey(route, normalizedDigest);
    token = `sha256:${normalizedDigest}`;
    keyMode = "sha256";
  } else {
    if (!REVISION_RE.test(String(revision || ""))) {
      throw new Error("route-scoped shard revision must be a full commit SHA");
    }
    key = warehouseRouteScopedShardKey(route, revision);
    token = `rev:${revision}`;
    keyMode = "revision";
  }

  const cached = isolateShardCache.get(route);
  if (cached && cached.token === token) {
    return {
      status: "ok",
      reason: null,
      doc: cached.doc,
      materialization: cached.doc.materialization,
      cache_state: "isolate-reuse-hit",
      kv_reads: 0,
      abort: false,
      operation_recommendation: null,
      financial_savings_confirmed: false,
      shipped_savings_claimed: false,
      key,
      key_mode: keyMode,
    };
  }

  if (!kv || typeof kv.get !== "function") {
    return abortRetainBaseline("absent", "no-kv", { key_mode: keyMode });
  }

  // Call kv.get directly so thrown store errors stay failed/kv-read-error.
  // preset_fallback_kv.readKvValue swallows errors as null and would collapse
  // failed into absent.
  let raw;
  try {
    raw = await kv.get(key);
  } catch {
    return abortRetainBaseline("failed", "kv-read-error", { kv_reads: 1, key_mode: keyMode });
  }

  const parsed = parseWarehouseRouteScopedShardRecord(
    raw,
    normalizedDigest ? { route, payloadSha256: normalizedDigest } : { route, revision },
  );
  if (parsed.status !== "ok") {
    return abortRetainBaseline(parsed.status, parsed.reason, { kv_reads: 1, key_mode: keyMode });
  }

  isolateShardCache.set(route, {
    token,
    revision: parsed.doc.deployed_revision,
    payload_sha256: normalizedDigest || parsed.doc.payload_sha256 || null,
    doc: parsed.doc,
  });
  return {
    status: "ok",
    reason: null,
    doc: parsed.doc,
    materialization: parsed.doc.materialization,
    cache_state: "index-cold-reset",
    kv_reads: 1,
    abort: false,
    operation_recommendation: null,
    financial_savings_confirmed: false,
    shipped_savings_claimed: false,
    key,
    key_mode: keyMode,
  };
}

/**
 * Candidate-facing resolve: static baseline unless the explicit enable flag is
 * set. Flag-off never reads KV and never claims route-scoped materialization.
 * When enabled, prefers the deploy-time SHA-256 digest binding for `route`,
 * falling back to env.GIT_COMMIT_SHA for legacy revision-keyed shards. Missing
 * or invalid identity aborts to retain-baseline (never invents an identity).
 * Emits a structured diagnostic line distinguishing shard vs baseline serving.
 */
export async function resolveWarehouseRouteScopedLookup(env, {
  route,
  revision = env?.GIT_COMMIT_SHA,
  payloadSha256 = undefined,
  kv = env?.ALERT_STATE,
  log = console.log,
} = {}) {
  if (!warehouseRouteScopedShardsEnabled(env)) {
    const result = {
      path: "static-baseline",
      status: "disabled",
      reason: "flag-off",
      doc: null,
      materialization: null,
      cache_state: null,
      key_mode: null,
      kv_reads: 0,
      abort: false,
      operation_recommendation: null,
      financial_savings_confirmed: false,
      shipped_savings_claimed: false,
    };
    emitWarehouseRouteScopedDiagnostic(log, { route, ...result });
    return result;
  }
  const normalizedDigest = warehouseRouteScopedDigestFromEnv(env, route, payloadSha256);
  const normalizedRevision = normalizedDigest
    ? null
    : warehouseRouteScopedRevisionFromEnv(env, revision);
  if (!normalizedDigest && !normalizedRevision) {
    const result = {
      path: "abort-retain-baseline",
      key_mode: null,
      ...abortRetainBaseline("failed", "revision-missing-or-invalid"),
    };
    emitWarehouseRouteScopedDiagnostic(log, { route, ...result });
    return result;
  }
  const loaded = await loadWarehouseRouteScopedShard(env, {
    route,
    revision: normalizedRevision,
    payloadSha256: normalizedDigest,
    kv,
  });
  const result = loaded.abort
    ? { path: "abort-retain-baseline", ...loaded }
    : { path: "route-scoped-shards", ...loaded };
  emitWarehouseRouteScopedDiagnostic(log, { route, ...result });
  return result;
}
