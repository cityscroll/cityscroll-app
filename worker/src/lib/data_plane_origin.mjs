/**
 * Zero-downtime Worker origin seam for serving immutable content-addressed
 * datasets from Cloudflare R2 (`env.DATA_PLANE`) with automatic fallback to
 * Cloudflare Pages for any dataset not yet migrated to the data plane.
 *
 * Fail-closed / opt-in: returns `null` whenever `DATA_PLANE_R2_ENABLED !== "true"`
 * or `env.DATA_PLANE` is absent, so enabling the code has zero behavioral impact
 * until the bucket is provisioned and enabled.
 */
import {
  CHANNEL_SCHEMA,
  channelKeyFor,
  isAgencyRelationshipsDataPath,
  normalizeServedDataPath,
} from "./data_plane_manifest.mjs";
import { handleGroupReadRequest, isGroupReadPath } from "./data_plane_groups.mjs";
import { handleDocumentCorpusRequest, isDocumentCorpusPath, isWithheldCorpusObject } from "./document_corpus.mjs";
import {
  handleProductionHeadDataRequest,
  handlePublicGroupReleaseRead,
} from "./data_plane_production_head.mjs";
import { handleCapitalProjectRequest } from "./capital_project_history.mjs";
import { handleMtaContractRequest } from "./mta_contracts.mjs";
import { handleVendorPaymentRequest } from "./vendor_payments.mjs";
import { handleVendorContractRecordRequest } from "./vendor_contract_record.mjs";

const DEFAULT_CHANNEL_CACHE_TTL_MS = 30_000;

export function isDataPlaneEnabled(env) {
  return (env?.DATA_PLANE_ENABLED === "true" || env?.DATA_PLANE_R2_ENABLED === "true") && Boolean(env?.DATA_PLANE);
}

/**
 * The mutable head of the active release group must revalidate on every read,
 * so it uses a loader with no memo of its own.
 */
const loadFreshChannel = (...args) => createChannelManifestLoader({ ttlMs: 0 })(...args);

export function createChannelManifestLoader({ ttlMs = DEFAULT_CHANNEL_CACHE_TTL_MS, now = () => Date.now() } = {}) {
  let cached = null;
  let cachedKey = null;
  let expiresAt = 0;

  return async function loadChannelManifest(bucket, channel = "production") {
    const key = channelKeyFor(channel);
    const currentMs = now();
    if (cached && cachedKey === key && currentMs < expiresAt) {
      return cached;
    }
    const obj = await bucket.get(key);
    if (!obj) return null;
    const parsed = await obj.json();
    if (parsed?.schema !== CHANNEL_SCHEMA || !parsed.routes || typeof parsed.routes !== "object") {
      return null;
    }
    cached = parsed;
    cachedKey = key;
    expiresAt = currentMs + Math.max(0, ttlMs);
    return parsed;
  };
}

const defaultLoadChannel = createChannelManifestLoader();

// A missing or unverifiable procurement group must say so for the planned
// project collections. The last accepted rows stay with the reader; this
// response does not replace them with an empty success.
export async function annotatePlannedGroupMiss(servedPath, response) {
  if (!servedPath?.endsWith("planned_project_evidence.json") || !response || response.status !== 404) return response;
  let body = {};
  try { body = await response.clone().json(); } catch { body = {}; }
  if (body.error !== "no_active_group" && body.error !== "group_unavailable" && body.error !== "group_not_promoted") return response;
  const status = body.error === "group_unavailable" ? "stale" : "missing";
  return Response.json({
    schema: "cityscroll.planned_project_evidence.v1",
    status,
    sca_forecasts: { status: "unavailable" },
    icap_leads: { status: "unavailable" },
    cause: body.error,
  }, { status: 200, headers: { "cache-control": "no-store", "x-cityscroll-planned-evidence": status } });
}

/**
 * Attempt to serve a `/data/...` GET or HEAD request from the R2 data plane.
 * Returns a Response if the path is owned by the active R2 channel manifest,
 * or `null` if the data plane is disabled, the path is not a `/data/` route,
 * or the dataset has not yet been migrated (caller falls back to Pages).
 */
export async function handleDataPlaneRequest(request, env, {
  loadChannel = defaultLoadChannel,
  groupLoadChannel = loadFreshChannel,
  corpusReader,
} = {}) {
  if (!isDataPlaneEnabled(env)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const url = new URL(request.url);
  if (!url.pathname.startsWith("/data/") && !isAgencyRelationshipsDataPath(url.pathname)) return null;
  const servedPath = normalizeServedDataPath(url.pathname);
  if (!servedPath) return new Response("Invalid data path", { status: 400 });

  const corpusOptions = corpusReader ? { reader: corpusReader } : undefined;
  const objectRead = await handleContentAddressedObjectRead(request, env, servedPath, corpusOptions);
  if (objectRead) return objectRead;

  // One verified Documents release answers its whole namespace. It returns
  // null only until a release has passed its prerequisites, so the routes that
  // exist today stay in place until then and are never mixed with it after.
  if (isDocumentCorpusPath(servedPath)) {
    const corpusResponse = await handleDocumentCorpusRequest(request, env, servedPath, corpusOptions);
    if (corpusResponse) return corpusResponse;
  }

  // The release namespace is answered here and never falls through to the
  // static mirror: a path in it is a group read or an honest 404.
  if (isGroupReadPath(servedPath)) {
    const publicGroupRead = await handlePublicGroupReleaseRead(request, env, servedPath);
    if (publicGroupRead) return publicGroupRead;
    const groupResponse = await handleGroupReadRequest(request, env, servedPath, { loadChannel: groupLoadChannel });
    return annotatePlannedGroupMiss(servedPath, groupResponse);
  }

  const productionHeadResponse = await handleProductionHeadDataRequest(request, env, servedPath);
  if (productionHeadResponse) return productionHeadResponse;

  const channel = env.DATA_PLANE_CHANNEL || "production";
  const manifest = await loadChannel(env.DATA_PLANE, channel);
  if (!manifest) return null;

  const route = manifest.routes[servedPath];
  if (!route) {
    return (await handleVendorPaymentRequest(request, env, servedPath, manifest))
      ?? (await handleVendorContractRecordRequest(request, env, servedPath, manifest))
      ?? (await handleCapitalProjectRequest(request, env, servedPath, manifest))
      ?? handleMtaContractRequest(request, env, servedPath, manifest);
  }

  const etag = `"${route.sha256}"`;
  const headers = new Headers({
    "content-type": route.content_type || "application/octet-stream",
    etag,
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2",
    "x-cityscroll-data-release": `${route.dataset_id}@${route.release_id}`,
  });
  if (route.content_encoding) {
    headers.set("content-encoding", route.content_encoding);
  }
  if (Number.isInteger(route.bytes)) {
    headers.set("content-length", String(route.bytes));
  }

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").map((tag) => tag.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers });
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const blob = await env.DATA_PLANE.get(route.object_key);
  if (!blob) {
    return Response.json(
      {
        error: "data_plane_object_missing",
        served_path: servedPath,
        dataset_id: route.dataset_id,
        release_id: route.release_id,
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  return new Response(blob.body, { status: 200, headers });
}

/**
 * Immutable object read for a pinned release. The channel path moves; the
 * object key does not. A missing object is a 404, not a channel fallback.
 */
export async function handleContentAddressedObjectRead(request, env, servedPath, corpusOptions) {
  const match = /^data\/objects\/([^/]+)$/.exec(servedPath);
  if (!match) return null;
  const sha256 = match[1];
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return new Response("Invalid object digest", { status: 400 });
  }
  // A withdrawn Documents export stays withdrawn when asked for by its saved digest.
  if (await isWithheldCorpusObject(env, sha256, corpusOptions)) {
    return Response.json({ error: "object_withdrawn" }, { status: 410, headers: { "cache-control": "no-store" } });
  }
  const headers = new Headers({
    "content-type": "application/octet-stream",
    etag: `"${sha256}"`,
    "cache-control": "public, max-age=31536000, immutable",
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2",
  });
  const blob = await env.DATA_PLANE.get(`objects/${sha256}`);
  if (!blob) {
    return Response.json(
      { error: "data_plane_object_missing", sha256 },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(blob.body, { status: 200, headers });
}
