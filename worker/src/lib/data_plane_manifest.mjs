/**
 * Content-addressed R2 data-plane manifest contract shared between the
 * publisher CLI (tools/publish_data_release.mjs) and the Worker origin seam
 * (worker/src/lib/data_plane_origin.mjs).
 *
 * Layout inside the R2 bucket (or local staging store):
 *   objects/<sha256>                          immutable content-addressed blob
 *   releases/<dataset_id>/<release_id>.json   immutable per-dataset snapshot
 *   channels/<channel>.json                   atomic per-dataset pointer + route table
 *   groups/<group_name>/<group_id>.json       immutable release-group descriptor
 *   receipts/<group_name>/<receipt_id>.json   immutable stage/promotion/rollback/failure receipt
 *
 * A release group names one release per member dataset. The channel document
 * carries the active group under `groups.<group_name>`; a reader that predates
 * groups ignores that key and keeps reading `datasets` and `routes`.
 */

export const CHANNEL_SCHEMA = "cityscroll.data_plane_channel.v1";
export const RELEASE_SCHEMA = "cityscroll.data_plane_dataset_release.v1";
export const EVENT_SCHEMA = "cityscroll.data_plane_event.v1";
export const GROUP_SCHEMA = "cityscroll.data_plane_release_group.v1";
export const RECEIPT_SCHEMA = "cityscroll.data_plane_group_receipt.v1";
export const GROUP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const DATASET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Normalize and validate a public served path under `data/...`.
 * Returns null for any path outside `data/` or containing traversal segments.
 */
export function normalizeServedDataPath(rawPath) {
  const cleaned = String(rawPath || "").replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleaned.startsWith("data/")) return null;
  const segments = cleaned.split("/");
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("\0")) return null;
  }
  return cleaned;
}

export function objectKeyForHash(sha256) {
  if (!SHA256_RE.test(String(sha256 || ""))) {
    throw new Error(`invalid sha256 digest: ${sha256}`);
  }
  return `objects/${sha256}`;
}

export function releaseKeyFor(datasetId, releaseId) {
  if (!DATASET_ID_RE.test(String(datasetId || ""))) {
    throw new Error(`invalid dataset_id: ${datasetId}`);
  }
  if (!/^[a-zA-Z0-9._-]{4,128}$/.test(String(releaseId || ""))) {
    throw new Error(`invalid release_id: ${releaseId}`);
  }
  return `releases/${datasetId}/${releaseId}.json`;
}

export function eventKeyFor(datasetId, eventId) {
  if (!DATASET_ID_RE.test(String(datasetId || ""))) {
    throw new Error(`invalid dataset_id: ${datasetId}`);
  }
  if (!/^[a-zA-Z0-9._-]{4,128}$/.test(String(eventId || ""))) {
    throw new Error(`invalid event_id: ${eventId}`);
  }
  return `events/${datasetId}/${eventId}.json`;
}

export function groupKeyFor(groupName, groupId) {
  if (!GROUP_NAME_RE.test(String(groupName || ""))) {
    throw new Error(`invalid group name: ${groupName}`);
  }
  if (!/^[a-zA-Z0-9._-]{4,128}$/.test(String(groupId || ""))) {
    throw new Error(`invalid group_id: ${groupId}`);
  }
  return `groups/${groupName}/${groupId}.json`;
}

export function receiptKeyFor(groupName, receiptId) {
  if (!GROUP_NAME_RE.test(String(groupName || ""))) {
    throw new Error(`invalid group name: ${groupName}`);
  }
  if (!/^[a-zA-Z0-9._-]{4,160}$/.test(String(receiptId || ""))) {
    throw new Error(`invalid receipt_id: ${receiptId}`);
  }
  return `receipts/${groupName}/${receiptId}.json`;
}

export function channelKeyFor(channel = "production") {
  if (!CHANNEL_NAME_RE.test(String(channel || ""))) {
    throw new Error(`invalid channel name: ${channel}`);
  }
  return `channels/${channel}.json`;
}

export function contentMetadataForPath(servedPath) {
  const lower = String(servedPath || "").toLowerCase();
  if (lower.endsWith(".json.br")) return { content_type: "application/json; charset=utf-8", content_encoding: "br" };
  if (lower.endsWith(".json.gz")) return { content_type: "application/json; charset=utf-8", content_encoding: "gzip" };
  if (lower.endsWith(".json") || lower.endsWith(".geojson")) {
    return { content_type: "application/json; charset=utf-8", content_encoding: null };
  }
  if (lower.endsWith(".ndjson") || lower.endsWith(".jsonl")) {
    return { content_type: "application/x-ndjson; charset=utf-8", content_encoding: null };
  }
  if (lower.endsWith(".csv")) return { content_type: "text/csv; charset=utf-8", content_encoding: null };
  if (lower.endsWith(".txt")) return { content_type: "text/plain; charset=utf-8", content_encoding: null };
  return { content_type: "application/octet-stream", content_encoding: null };
}

export function emptyChannelManifest(channel = "production", updatedAt = new Date().toISOString()) {
  return {
    schema: CHANNEL_SCHEMA,
    channel,
    updated_at: updatedAt,
    datasets: {},
    routes: {},
  };
}

export function validateReleaseManifest(release) {
  if (!release || release.schema !== RELEASE_SCHEMA) {
    throw new Error(`invalid release schema: ${release?.schema}`);
  }
  if (!DATASET_ID_RE.test(String(release.dataset_id || ""))) {
    throw new Error(`invalid release dataset_id: ${release.dataset_id}`);
  }
  if (!release.release_id) throw new Error("release_id is required");
  if (!Array.isArray(release.files) || release.files.length === 0) {
    throw new Error(`release ${release.dataset_id}@${release.release_id} has no files`);
  }
  const seen = new Set();
  for (const file of release.files) {
    const normalized = normalizeServedDataPath(file?.served_path);
    if (!normalized) throw new Error(`invalid served_path in release: ${file?.served_path}`);
    if (seen.has(normalized)) throw new Error(`duplicate served_path in release: ${normalized}`);
    seen.add(normalized);
    if (!SHA256_RE.test(String(file.sha256 || ""))) {
      throw new Error(`invalid sha256 for ${normalized}`);
    }
    if (file.object_key !== objectKeyForHash(file.sha256)) {
      throw new Error(`object_key mismatch for ${normalized}`);
    }
    if (!Number.isInteger(file.bytes) || file.bytes < 0) {
      throw new Error(`invalid byte length for ${normalized}`);
    }
  }
  return release;
}

/**
 * Return a new channel manifest with `dataset_id` atomically updated to `release`,
 * removing stale routes previously owned by `dataset_id` while leaving every
 * other dataset untouched. Refuses cross-dataset route collisions.
 */
export function applyReleaseToChannel(existingChannel, release, { updatedAt = new Date().toISOString() } = {}) {
  validateReleaseManifest(release);
  const channelName = existingChannel?.channel || "production";
  const base = existingChannel && existingChannel.schema === CHANNEL_SCHEMA
    ? existingChannel
    : emptyChannelManifest(channelName, updatedAt);

  const nextDatasets = { ...(base.datasets || {}) };
  const previous = nextDatasets[release.dataset_id] || null;
  const nextRoutes = {};

  for (const [routePath, entry] of Object.entries(base.routes || {})) {
    if (entry?.dataset_id !== release.dataset_id) {
      nextRoutes[routePath] = entry;
    }
  }

  for (const file of release.files) {
    const normalized = normalizeServedDataPath(file.served_path);
    const existingOwner = nextRoutes[normalized];
    if (existingOwner && existingOwner.dataset_id !== release.dataset_id) {
      throw new Error(
        `route collision on ${normalized}: already owned by ${existingOwner.dataset_id}, cannot assign to ${release.dataset_id}`,
      );
    }
    nextRoutes[normalized] = {
      dataset_id: release.dataset_id,
      release_id: release.release_id,
      object_key: file.object_key,
      sha256: file.sha256,
      bytes: file.bytes,
      content_type: file.content_type || "application/octet-stream",
      ...(file.content_encoding ? { content_encoding: file.content_encoding } : {}),
    };
  }

  const totalBytes = release.files.reduce((sum, file) => sum + file.bytes, 0);
  nextDatasets[release.dataset_id] = {
    release_id: release.release_id,
    release_key: releaseKeyFor(release.dataset_id, release.release_id),
    published_at: updatedAt,
    observed_at: release.observed_at || updatedAt,
    manifest_sha256: release.manifest_sha256 || null,
    file_count: release.files.length,
    total_bytes: totalBytes,
    previous_release_id: previous && previous.release_id !== release.release_id
      ? previous.release_id
      : (previous?.previous_release_id ?? null),
  };

  const sortedDatasets = Object.fromEntries(
    Object.keys(nextDatasets).sort().map((key) => [key, nextDatasets[key]]),
  );
  const sortedRoutes = Object.fromEntries(
    Object.keys(nextRoutes).sort().map((key) => [key, nextRoutes[key]]),
  );

  return {
    schema: CHANNEL_SCHEMA,
    channel: channelName,
    updated_at: updatedAt,
    datasets: sortedDatasets,
    routes: sortedRoutes,
    // A single-dataset update never rewrites the group pointer it does not own.
    ...(base.groups && Object.keys(base.groups).length ? { groups: base.groups } : {}),
  };
}

/**
 * The active release group, by name, that lists `datasetId` as a member (or
 * null). A member dataset moves only with its group, never alone.
 */
export function activeGroupOwning(channelDoc, datasetId) {
  for (const [name, group] of Object.entries(channelDoc?.groups || {})) {
    if (group?.members && Object.hasOwn(group.members, datasetId)) return { name, ...group };
  }
  return null;
}
