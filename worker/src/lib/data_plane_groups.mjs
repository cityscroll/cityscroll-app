/**
 * Immutable release-group reads for the R2 data plane.
 *
 * The publisher stages a cohort of datasets as one release group and activates
 * it with one channel write (tools/lib/data_release_group.mjs). This module is
 * the public read side, reserved to the `/data/releases/procurement/` namespace
 * so it can never shadow a channel route or reach a Desk or admin route:
 *
 *   GET /data/releases/procurement/head.json
 *       The mutable head: the active group id and its predecessor. A caller
 *       resolves it once at the start of a request or build and then names the
 *       group in every later read. Served with revalidation, never cached.
 *   GET /data/releases/procurement/history.json
 *       A bounded newest-first list of group ids this channel promoted, read
 *       from its own promotion receipts. Used to choose a group whose sealed
 *       inputs match a checkout when the active head does not.
 *   GET /data/releases/procurement/<group_id>/descriptor.json
 *       The bounded public view of one group: member releases and, for each
 *       registered member path, its digest and length.
 *   GET /data/releases/procurement/<group_id>/<registered member path>
 *       One member file, for example `shared_procurement_read_model.json` or
 *       `shared_procurement_read_model/shard-003.json`.
 *
 * Immutable reads resolve only a group id of the shape the publisher emits that
 * the channel has promoted (the active group, its retained predecessor, or one
 * with a promotion receipt), and only a path the group's own releases list. The
 * R2 key always comes from the verified releases, never from the request. The
 * descriptor is re-verified here (derivation hash, member release digests) so a
 * tampered or half-written group is a 404, not data. Staging metadata (the
 * producer run id, receipts, object keys) is not in any public payload.
 *
 * Reads are off unless `DATA_PLANE_GROUP_READS` is "true"; public apex hosts
 * (`cityscroll.org`, `www.cityscroll.org`) additionally fail closed with 404
 * unless `DATA_PLANE_APEX_GROUP_READS` is explicitly "true". The rest of the
 * data plane is untouched either way.
 */
import {
  GROUP_SCHEMA,
  PUBLIC_GROUP_ID_RE,
  RECEIPT_SCHEMA,
  RELEASE_SCHEMA,
  groupDerivationText,
  groupIdFor,
  groupKeyFor,
  validateReleaseManifest,
} from "./data_plane_manifest.mjs";

export const GROUP_HEAD_SCHEMA = "cityscroll.procurement_group_head.v1";
export const GROUP_HISTORY_SCHEMA = "cityscroll.procurement_group_history.v1";
export const GROUP_VIEW_SCHEMA = "cityscroll.procurement_group_descriptor.v1";
export const PROCUREMENT_GROUP_NAME = "procurement";
export const GROUP_READ_PREFIX = "data/releases/procurement/";
export const GROUP_READ_NAMESPACE = "data/releases/";
/** A public view lists at most this many files; a group beyond it is not served. */
export const MAX_GROUP_VIEW_FILES = 512;
/** Bound the history scan so one read never fans out without limit. */
const MAX_HISTORY_GROUPS = 64;
const MAX_HISTORY_RECEIPT_READS = 192;
const PROMOTION_RECEIPT_KEY_RE = /^receipts\/procurement\/(\d{8}T\d{6}Z-[a-f0-9]{12})-(?:promoted|already-active)-\d{8}T\d{6}Z\.json$/;

const VIEW_CACHE_LIMIT = 4;
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_STORE = { "cache-control": "no-store", "access-control-allow-origin": "*" };
const PUBLIC_APEX_HOSTS = new Set(["cityscroll.org", "www.cityscroll.org"]);

export function isGroupReadsEnabled(env) {
  return env?.DATA_PLANE_GROUP_READS === "true" && Boolean(env?.DATA_PLANE);
}

export function isPublicApexHost(request) {
  try {
    return PUBLIC_APEX_HOSTS.has(new URL(request.url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isApexGroupReadsEnabled(env) {
  return String(env?.DATA_PLANE_APEX_GROUP_READS || "").trim().toLowerCase() === "true";
}

/** True for any path in the reserved release namespace, enabled or not. */
export function isGroupReadPath(servedPath) {
  return typeof servedPath === "string" && servedPath.startsWith(GROUP_READ_NAMESPACE);
}

/**
 * Parse a served path inside the procurement namespace. Returns
 * `{ kind: "head" | "descriptor" | "member", groupId?, memberPath? }` or null.
 */
export function parseGroupReadPath(servedPath) {
  if (!servedPath?.startsWith(GROUP_READ_PREFIX)) return null;
  const rest = servedPath.slice(GROUP_READ_PREFIX.length);
  if (rest === "head.json") return { kind: "head" };
  if (rest === "history.json") return { kind: "history" };
  const slash = rest.indexOf("/");
  if (slash < 1) return null;
  const groupId = rest.slice(0, slash);
  if (!PUBLIC_GROUP_ID_RE.test(groupId)) return null;
  const memberPath = rest.slice(slash + 1);
  if (memberPath === "descriptor.json") return { kind: "descriptor", groupId };
  if (!memberPath) return null;
  return { kind: "member", groupId, memberPath };
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readJsonObject(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  return { bytes, json: JSON.parse(new TextDecoder().decode(bytes)) };
}

/**
 * Load and verify one group: descriptor integrity, every member release against
 * the digest the descriptor records, and the bounded file list they declare.
 * Returns null when the group is absent or fails verification.
 */
export async function loadVerifiedGroupView(bucket, groupId) {
  if (!PUBLIC_GROUP_ID_RE.test(String(groupId || ""))) return null;
  let loaded;
  try {
    loaded = await readJsonObject(bucket, groupKeyFor(PROCUREMENT_GROUP_NAME, groupId));
  } catch {
    return null;
  }
  const descriptor = loaded?.json;
  if (!descriptor || descriptor.schema !== GROUP_SCHEMA || descriptor.group_name !== PROCUREMENT_GROUP_NAME
    || descriptor.group_id !== groupId || !Array.isArray(descriptor.members) || descriptor.members.length === 0
    || !Number.isInteger(descriptor.schema_major) || descriptor.schema_major < 1) return null;

  const derivation = await sha256Hex(new TextEncoder().encode(groupDerivationText({
    groupName: descriptor.group_name,
    schemaMajor: descriptor.schema_major,
    producerCommit: descriptor.producer?.commit ?? null,
    members: descriptor.members,
  })));
  if (derivation !== descriptor.derivation_hash
    || groupIdFor({ derivationHash: derivation, members: descriptor.members }) !== groupId) return null;

  const members = [];
  const files = new Map();
  for (const member of descriptor.members) {
    let release;
    try {
      const loadedRelease = await readJsonObject(bucket, member.release_key);
      if (!loadedRelease) return null;
      if (await sha256Hex(loadedRelease.bytes) !== member.release_doc_sha256) return null;
      release = validateReleaseManifest(loadedRelease.json);
    } catch {
      return null;
    }
    if (release.schema !== RELEASE_SCHEMA || release.dataset_id !== member.dataset_id
      || release.release_id !== member.release_id || release.manifest_sha256 !== member.manifest_sha256) return null;
    const listed = [];
    for (const file of release.files) {
      const memberPath = file.served_path.slice("data/".length);
      if (isGroupReadPath(file.served_path)) return null;
      files.set(memberPath, {
        dataset_id: release.dataset_id,
        release_id: release.release_id,
        object_key: file.object_key,
        sha256: file.sha256,
        bytes: file.bytes,
        content_type: file.content_type || "application/octet-stream",
        content_encoding: file.content_encoding || null,
      });
      listed.push({ path: memberPath, sha256: file.sha256, bytes: file.bytes });
    }
    listed.sort((a, b) => a.path.localeCompare(b.path));
    members.push({
      dataset_id: member.dataset_id,
      release_id: member.release_id,
      manifest_sha256: member.manifest_sha256,
      observed_at: member.observed_at,
      files: listed,
    });
  }
  if (files.size > MAX_GROUP_VIEW_FILES) return null;
  members.sort((a, b) => a.dataset_id.localeCompare(b.dataset_id));
  return {
    groupId,
    files,
    view: {
      schema: GROUP_VIEW_SCHEMA,
      group_name: descriptor.group_name,
      group_id: groupId,
      schema_major: descriptor.schema_major,
      derivation_hash: descriptor.derivation_hash,
      producer_commit: descriptor.producer?.commit ?? null,
      members,
    },
  };
}

/**
 * A small per-isolate memo. A verified group is immutable, so a hit never goes
 * stale; it is kept per bucket binding so two stores never share an answer.
 */
export function createGroupViewLoader({ limit = VIEW_CACHE_LIMIT } = {}) {
  const byBucket = new WeakMap();
  return async function loadView(bucket, groupId) {
    let cache = byBucket.get(bucket);
    if (!cache) {
      cache = new Map();
      byBucket.set(bucket, cache);
    }
    if (cache.has(groupId)) return cache.get(groupId);
    const loaded = await loadVerifiedGroupView(bucket, groupId);
    if (!loaded) return null;
    cache.set(groupId, loaded);
    while (cache.size > limit) cache.delete(cache.keys().next().value);
    return loaded;
  };
}

const defaultLoadView = createGroupViewLoader();

/** The group the channel serves now, or null. Never cached: this is the mutable head. */
async function readActiveGroup(bucket, channel, loadChannel) {
  const manifest = await loadChannel(bucket, channel);
  const entry = manifest?.groups?.[PROCUREMENT_GROUP_NAME];
  return entry && PUBLIC_GROUP_ID_RE.test(String(entry.group_id || "")) ? entry : null;
}

/** Promotion receipts examined for one group; a group is promoted a handful of times, never hundreds. */
const MAX_RECEIPTS_PER_GROUP = 25;

/**
 * A group is public on a channel once that channel has promoted it: it is the
 * active group, it is the retained predecessor, or a promotion receipt for this
 * very channel names it. The receipt is read, not just listed: receipts of every
 * channel share one prefix, so a group promoted only on a rehearsal channel must
 * not become readable on the production route.
 */
async function isPromotedGroup(bucket, groupId, active, channel) {
  if (active?.group_id === groupId || active?.previous_group_id === groupId) return true;
  const listed = await bucket.list({ prefix: `receipts/${PROCUREMENT_GROUP_NAME}/${groupId}-promoted-`, limit: MAX_RECEIPTS_PER_GROUP });
  for (const object of Array.isArray(listed?.objects) ? listed.objects : []) {
    const stored = await bucket.get(object.key);
    let receipt = null;
    try { receipt = stored ? await stored.json() : null; } catch { receipt = null; }
    if (receipt?.schema === RECEIPT_SCHEMA
      && receipt.kind === "promote"
      && receipt.status === "promoted"
      && receipt.group_name === PROCUREMENT_GROUP_NAME
      && receipt.group_id === groupId
      && receipt.channel === channel) return true;
  }
  return false;
}

async function promotionReceiptMatchesChannel(bucket, key, groupId, channel) {
  let stored;
  try { stored = await bucket.get(key); } catch { return false; }
  let receipt = null;
  try { receipt = stored ? await stored.json() : null; } catch { receipt = null; }
  return receipt?.schema === RECEIPT_SCHEMA
    && receipt.kind === "promote"
    && receipt.status === "promoted"
    && receipt.group_name === PROCUREMENT_GROUP_NAME
    && receipt.group_id === groupId
    && receipt.channel === channel;
}

async function promotedGroupHistory(bucket, active, channel) {
  const keysByGroup = new Map();
  const addCandidate = (groupId, key = null) => {
    if (!PUBLIC_GROUP_ID_RE.test(String(groupId || ""))) return;
    const keys = keysByGroup.get(groupId) || [];
    if (key) keys.push(key);
    keysByGroup.set(groupId, keys);
  };
  addCandidate(active?.group_id);
  if (active?.previous_group_id !== active?.group_id) addCandidate(active?.previous_group_id);
  let listed = null;
  try {
    listed = await bucket.list({ prefix: `receipts/${PROCUREMENT_GROUP_NAME}/`, limit: 1000 });
  } catch {
    listed = null;
  }
  for (const object of Array.isArray(listed?.objects) ? listed.objects : []) {
    const key = object?.key;
    if (typeof key !== "string") continue;
    const match = PROMOTION_RECEIPT_KEY_RE.exec(key);
    if (match) addCandidate(match[1], key);
  }
  const newestFirst = [...keysByGroup.keys()].sort((a, b) => b.localeCompare(a)).slice(0, MAX_HISTORY_GROUPS);
  let reads = 0;
  const promoted = [];
  for (const groupId of newestFirst) {
    const listedKeys = keysByGroup.get(groupId) || [];
    let valid = groupId === active?.group_id || groupId === active?.previous_group_id;
    for (const key of listedKeys) {
      if (valid || reads >= MAX_HISTORY_RECEIPT_READS) break;
      reads += 1;
      if (await promotionReceiptMatchesChannel(bucket, key, groupId, channel)) valid = true;
    }
    if (valid) promoted.push(groupId);
  }
  return promoted.sort((a, b) => b.localeCompare(a));
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  });
}

function notFound(error, extra = {}) {
  return jsonResponse({ error, ...extra }, 404, NO_STORE);
}

function revalidates(request, etag) {
  const header = request.headers.get("if-none-match");
  return Boolean(header && header.split(",").map((tag) => tag.trim()).includes(etag));
}

function documentResponse(request, body, etag, cacheControl, extra = {}) {
  const headers = {
    "cache-control": cacheControl,
    etag,
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2",
    ...extra,
  };
  if (revalidates(request, etag)) return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: { ...headers, "content-type": "application/json; charset=utf-8" } });
  }
  return jsonResponse(body, 200, headers);
}

/**
 * Serve a `/data/releases/` read. Always returns a Response: this namespace is
 * never handed to the static mirror, where an unknown path could answer as a
 * page. Callers pass the already-normalized served path.
 */
export async function handleGroupReadRequest(request, env, servedPath, { loadChannel, loadView = defaultLoadView } = {}) {
  if (!isGroupReadsEnabled(env)) return notFound("group_reads_disabled");
  if (isPublicApexHost(request) && !isApexGroupReadsEnabled(env)) return notFound("group_reads_disabled");
  const parsed = parseGroupReadPath(servedPath);
  if (!parsed) return notFound("unknown_release_path");

  const channel = env.DATA_PLANE_CHANNEL || "production";
  const active = await readActiveGroup(env.DATA_PLANE, channel, loadChannel);

  if (parsed.kind === "head") {
    if (!active) return notFound("no_active_group");
    const body = {
      schema: GROUP_HEAD_SCHEMA,
      group_name: PROCUREMENT_GROUP_NAME,
      group_id: active.group_id,
      schema_major: active.schema_major,
      derivation_hash: active.derivation_hash,
      activated_at: active.activated_at,
      previous_group_id: PUBLIC_GROUP_ID_RE.test(String(active.previous_group_id || "")) ? active.previous_group_id : null,
      descriptor_path: `/${GROUP_READ_PREFIX}${active.group_id}/descriptor.json`,
    };
    return documentResponse(request, body, `"head-${active.group_id}-${body.previous_group_id || "none"}"`,
      "public, max-age=0, must-revalidate");
  }

  if (parsed.kind === "history") {
    if (!active) return notFound("no_active_group");
    const body = {
      schema: GROUP_HISTORY_SCHEMA,
      group_name: PROCUREMENT_GROUP_NAME,
      channel,
      group_ids: await promotedGroupHistory(env.DATA_PLANE, active, channel),
    };
    const headers = {
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "x-cityscroll-data-plane": "r2",
    };
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers: { ...headers, "content-type": "application/json; charset=utf-8" } });
    }
    return jsonResponse(body, 200, headers);
  }

  if (!await isPromotedGroup(env.DATA_PLANE, parsed.groupId, active, channel)) return notFound("group_not_promoted");
  const group = await loadView(env.DATA_PLANE, parsed.groupId);
  if (!group) return notFound("group_unavailable");

  if (parsed.kind === "descriptor") {
    return documentResponse(request, group.view, `"group-${group.groupId}"`, IMMUTABLE_CACHE,
      { "x-cityscroll-data-group": group.groupId });
  }

  const file = group.files.get(parsed.memberPath);
  if (!file) return notFound("path_not_in_group", { group_id: group.groupId });
  const etag = `"${file.sha256}"`;
  const headers = new Headers({
    "content-type": file.content_type,
    etag,
    "cache-control": IMMUTABLE_CACHE,
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2",
    "x-cityscroll-data-group": group.groupId,
    "x-cityscroll-data-release": `${file.dataset_id}@${file.release_id}`,
    "x-cityscroll-data-sha256": file.sha256,
    "x-content-type-options": "nosniff",
  });
  if (file.content_encoding) headers.set("content-encoding", file.content_encoding);
  if (Number.isInteger(file.bytes)) headers.set("content-length", String(file.bytes));
  if (revalidates(request, etag)) return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });

  const blob = await env.DATA_PLANE.get(file.object_key);
  if (!blob) {
    return jsonResponse({
      error: "data_plane_object_missing",
      group_id: group.groupId,
      path: parsed.memberPath,
    }, 503, NO_STORE);
  }
  return new Response(blob.body, { status: 200, headers });
}
