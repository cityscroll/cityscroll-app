#!/usr/bin/env node
/**
 * Publish one dataset family to the immutable content-addressed R2 data plane
 * (or a local staging store directory for tests and dry-runs), or roll back
 * a single dataset atomically to its previous release.
 *
 * Upload order guarantees atomic visibility:
 *   1. Upload only missing content-addressed blobs under objects/<sha256>.
 *      Files the live release already holds are not asked about again.
 *   2. Verify every referenced blob exists in the store.
 *   3. Write immutable releases/<dataset_id>/<release_id>.json.
 *   4. Flip channels/<channel>.json atomically for that dataset only.
 *
 * Usage:
 *   node tools/publish_data_release.mjs \
 *     --dataset open-notice-document-listings \
 *     --path site/data/open_notice_document_listings.json \
 *     --store-dir /tmp/r2-local \
 *     --channel production
 *
 *   node tools/publish_data_release.mjs \
 *     --rollback open-notice-document-listings \
 *     --store-dir /tmp/r2-local \
 *     --channel production
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EVENT_SCHEMA,
  RELEASE_SCHEMA,
  activeGroupOwning,
  applyReleaseToChannel,
  channelKeyFor,
  eventKeyFor,
  normalizeServedDataPath,
  releaseKeyFor,
  validateReleaseManifest,
} from "../worker/src/lib/data_plane_manifest.mjs";
import {
  GroupReleaseError,
  promoteReleaseGroup,
  rollbackReleaseGroup,
  stageGroupMemberAdvance,
  stageReleaseGroup,
} from "./lib/data_release_group.mjs";
import { withWriterLock } from "./lib/data_release_writer_lock.mjs";
import { pinOwnedReleases } from "./lib/held_input_release.mjs";
import { assertProcurementSourceCohort } from "./lib/procurement_release_input.mjs";
import { PUBLISHED_ACQUISITION_SOURCES } from "./lib/published_source_acquisition.mjs";
import {
  expandDatasetFiles,
  hashDatasetFiles,
  runWithConcurrency,
  sha256Hex,
} from "./lib/data_release_files.mjs";

export { expandDatasetFiles };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONCURRENCY = 4;
const RETRYABLE_R2_STATUSES = new Set([429, 500, 502, 503, 504]);

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}


/** Local filesystem object store implementing the same interface as R2. */
export function createLocalObjectStore(storeDir) {
  const root = path.resolve(storeDir);
  const pathFor = (key) => {
    const target = path.resolve(root, key);
    if (!target.startsWith(root + path.sep) && target !== root) {
      throw new Error(`store key escapes root: ${key}`);
    }
    return target;
  };
  return {
    kind: "local",
    root,
    identity: `local:${root}`,
    async has(key) {
      return existsSync(pathFor(key));
    },
    async getBytes(key) {
      const target = pathFor(key);
      if (!existsSync(target)) return null;
      return readFileSync(target);
    },
    async getJson(key) {
      const bytes = await this.getBytes(key);
      return bytes ? JSON.parse(bytes.toString("utf8")) : null;
    },
    async put(key, bytes) {
      const target = pathFor(key);
      mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
      writeFileSync(tmp, bytes);
      renameSync(tmp, target);
    },
  };
}

/**
 * Direct Cloudflare R2 REST API store (pure fetch, zero wrangler subprocess
 * overhead). Reads the Bearer token in-process; never echoes or logs it.
 */
export function createCloudflareR2ApiStore({
  accountId,
  bucketName,
  apiToken,
  fetchImpl = fetch,
  apiBase = "https://api.cloudflare.com/client/v4",
  maxRetries = 6,
  baseDelayMs = 500,
  maxDelayMs = 15_000,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!accountId) throw new Error("accountId is required for Cloudflare R2 API store");
  if (!bucketName) throw new Error("bucketName is required for Cloudflare R2 API store");
  if (!apiToken) throw new Error("apiToken is required for Cloudflare R2 API store");
  const base = `${apiBase.replace(/\/+$/, "")}/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucketName)}/objects`;
  const urlFor = (key) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const authHeaders = (extra = {}) => ({
    Authorization: `Bearer ${apiToken}`,
    "User-Agent": "cityscroll-data-plane-publisher/1.0",
    ...extra,
  });

  const retryLimit = Math.max(0, Number.isFinite(maxRetries) ? Math.floor(maxRetries) : 6);
  const fetchWithRetry = async (url, init) => {
    let lastError = null;
    for (let attempt = 0; attempt <= retryLimit; attempt += 1) {
      let res;
      try {
        res = await fetchImpl(url, init);
      } catch (error) {
        lastError = error;
        if (attempt >= retryLimit) throw error;
        const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
        await sleepImpl(delayMs);
        continue;
      }
      if (!RETRYABLE_R2_STATUSES.has(res.status) || attempt >= retryLimit) {
        return res;
      }
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"));
      await res.body?.cancel?.().catch(() => {});
      const backoffMs = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      const delayMs = retryAfterMs !== null
        ? Math.min(Math.max(retryAfterMs, baseDelayMs), maxDelayMs * 4)
        : backoffMs;
      await sleepImpl(delayMs);
    }
    throw lastError || new Error(`R2 request failed after ${retryLimit + 1} attempts`);
  };

  return {
    kind: "r2-api",
    identity: `r2:${accountId}:${bucketName}`,
    accountId,
    bucketName,
    async has(key) {
      // Cloudflare's v4 R2 objects REST endpoint rejects HEAD (405); a 1-byte
      // ranged GET checks existence cleanly without downloading the blob.
      const res = await fetchWithRetry(urlFor(key), {
        method: "GET",
        headers: authHeaders({ Range: "bytes=0-0" }),
      });
      if (res.status === 200 || res.status === 206 || res.status === 416) {
        await res.body?.cancel?.().catch(() => {});
        return true;
      }
      if (res.status === 404) {
        await res.body?.cancel?.().catch(() => {});
        return false;
      }
      throw new Error(`R2 existence check ${key} failed with HTTP ${res.status}`);
    },
    async getBytes(key) {
      const res = await fetchWithRetry(urlFor(key), { method: "GET", headers: authHeaders() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 GET ${key} failed with HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async getJson(key) {
      const bytes = await this.getBytes(key);
      return bytes ? JSON.parse(bytes.toString("utf8")) : null;
    },
    async put(key, bytes, metadata = {}) {
      const headers = authHeaders({
        "Content-Type": metadata.contentType || "application/octet-stream",
      });
      if (metadata.contentEncoding) headers["Content-Encoding"] = metadata.contentEncoding;
      const res = await fetchWithRetry(urlFor(key), {
        method: "PUT",
        headers,
        body: bytes,
      });
      if (!res.ok) {
        const snippet = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`R2 PUT ${key} failed with HTTP ${res.status}: ${snippet}`);
      }
    },
  };
}

/** Cloudflare R2 store backed by `wrangler r2 object get/put --remote`. */
export function createWranglerR2Store(bucketName, { wranglerBin = "npx", cwd = ROOT } = {}) {
  const runWrangler = (args, { allowMissing = false } = {}) => {
    const cmd = wranglerBin === "npx" ? ["wrangler", ...args] : args;
    const res = spawnSync(wranglerBin, cmd, { cwd, encoding: "utf8" });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      if (allowMissing && /not found|NoSuchKey|404/i.test(`${res.stderr}\n${res.stdout}`)) return null;
      throw new Error(`wrangler ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    return res;
  };
  return {
    kind: "r2",
    identity: `r2:wrangler:${bucketName}`,
    bucketName,
    async has(key) {
      const tmp = path.join(os.tmpdir(), `r2-probe-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
      try {
        const res = runWrangler(["r2", "object", "get", `${bucketName}/${key}`, "--remote", "--file", tmp], { allowMissing: true });
        return res !== null && existsSync(tmp);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    async getBytes(key) {
      const tmp = path.join(os.tmpdir(), `r2-get-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
      try {
        const res = runWrangler(["r2", "object", "get", `${bucketName}/${key}`, "--remote", "--file", tmp], { allowMissing: true });
        if (!res || !existsSync(tmp)) return null;
        return readFileSync(tmp);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    async getJson(key) {
      const bytes = await this.getBytes(key);
      return bytes ? JSON.parse(bytes.toString("utf8")) : null;
    },
    async put(key, bytes, metadata = {}) {
      const tmp = path.join(os.tmpdir(), `r2-put-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
      try {
        writeFileSync(tmp, bytes);
        const args = ["r2", "object", "put", `${bucketName}/${key}`, "--remote", "--file", tmp];
        if (metadata.contentType) args.push("--content-type", metadata.contentType);
        if (metadata.contentEncoding) args.push("--content-encoding", metadata.contentEncoding);
        runWrangler(args);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
  };
}

/**
 * A dataset that belongs to an active release group moves only with its group;
 * a lone publish or rollback would split the group's coherent cohort.
 */
function assertNotGroupMember(channelDoc, datasetId, verb) {
  const owner = activeGroupOwning(channelDoc, datasetId);
  if (owner) {
    throw new Error(
      `cannot ${verb} ${datasetId} alone: it is a member of active release group ${owner.name}@${owner.group_id}; promote or roll back the whole group`,
    );
  }
}

// A reader may still hold the preceding agency manifest when the channel
// flips. Carry its immutable pages forward from the active release so a fresh
// checkout does not need to hydrate the previous generation to republish it.
async function previousProcurementEvidencePages({ hashedFiles, channelDoc, previous, store, concurrency }) {
  if (!previous) return [];
  const prefix = "data/procurement_evidence/";
  const activeRoutes = new Map(Object.entries(channelDoc.routes).filter(([route, entry]) =>
    route.startsWith(prefix) && entry.dataset_id === "procurement-evidence" && entry.release_id === previous.release_id,
  ));
  const nextPaths = new Set(hashedFiles.map(({ entry }) => entry.served_path));
  const manifests = hashedFiles.filter(({ entry }) => /^data\/procurement_evidence\/[a-z0-9-]+\/manifest\.json$/.test(entry.served_path));
  const routeLists = await runWithConcurrency(manifests, concurrency, async ({ entry }) => {
    const active = activeRoutes.get(entry.served_path);
    if (!active) return [];
    const agencyPrefix = entry.served_path.slice(0, -"manifest.json".length);
    if (active.sha256 === entry.sha256) {
      // A publish with unchanged agency data keeps the already retained pages.
      return [...activeRoutes.keys()].filter((route) =>
        route.startsWith(agencyPrefix) && /^[a-f0-9]{64}\/[a-z0-9-]+\.json$/.test(route.slice(agencyPrefix.length)),
      );
    }
    const body = await store.getBytes(active.object_key);
    if (!body || sha256Hex(body) !== active.sha256) {
      throw new Error(`cannot retain pages from ${entry.served_path}: active manifest failed verification`);
    }
    const manifest = JSON.parse(body.toString("utf8"));
    if (manifest.schema !== "cityscroll.procurement_evidence_manifest.v1"
      || manifest.agency_id !== agencyPrefix.slice(prefix.length, -1)
      || !/^[a-f0-9]{64}$/.test(manifest.version)) {
      throw new Error(`cannot retain pages from invalid manifest ${entry.served_path}`);
    }
    return Object.values(manifest.families).flatMap(({ pages }) => pages.map((page) => {
      const route = normalizeServedDataPath(page.path);
      if (!route?.startsWith(agencyPrefix + manifest.version + "/")
        || activeRoutes.get(route)?.sha256 !== page.sha256) {
        throw new Error(`cannot retain invalid page from ${entry.served_path}`);
      }
      return route;
    }));
  });
  const needed = [...new Set(routeLists.flat())].filter((route) => !nextPaths.has(route));
  return runWithConcurrency(needed, concurrency, async (served_path) => {
    const { object_key, sha256, bytes, content_type } = activeRoutes.get(served_path);
    if (!(await store.has(object_key))) throw new Error(`cannot retain missing procurement evidence page ${served_path}`);
    return { served_path, object_key, sha256, bytes, content_type };
  });
}

export function registryDatasetSkipReason(entry, { rootDir = ROOT, channelDoc = null } = {}) {
  if (!entry || entry.publish === false) return "publish_disabled";
  if (!Array.isArray(entry.paths) || entry.paths.length === 0) return "publish_disabled";
  const retained = new Set(entry.retained_paths || []);
  const sourcePaths = entry.paths.filter((file) => !retained.has(file));
  const absent = sourcePaths.every((file) => !existsSync(path.resolve(rootDir, file)));
  if (absent && entry.git_commit === false && channelDoc?.datasets?.[entry.dataset_id]) return "source_absent";
  return null;
}

/**
 * When a file says its source was read, for datasets whose registry row names
 * the field (`*` is the first entry of a map). A release is named by its read
 * time, and Data health shows that time, so publishing an August copy in
 * December must not date it December.
 */
export function documentReadAt(entry, rootDir = ROOT, readText = (file) => readFileSync(file, "utf8")) {
  if (!entry.read_date) return null;
  const document = JSON.parse(readText(path.resolve(rootDir, entry.read_date.document)));
  const said = entry.read_date.field.split(".")
    .reduce((value, key) => (key === "*" ? Object.values(value || {})[0] : value?.[key]), document);
  const at = Date.parse(said);
  if (typeof said !== "string" || !Number.isFinite(at)) throw new Error(`${entry.dataset_id} does not say when it was read (${entry.read_date.field})`);
  return new Date(at).toISOString();
}

export function duplicatePublishedRoutes(registry) {
  const owners = new Map();
  const duplicates = [];
  for (const entry of registry?.datasets || []) {
    if (entry.publish === false) continue;
    for (const input of new Set(entry.paths || [])) {
      const route = input.replace(/^site\//, "").replace(/\/+$/, "");
      for (const [claimed, owner] of owners) {
        if (owner !== entry.dataset_id && (route === claimed || route.startsWith(`${claimed}/`) || claimed.startsWith(`${route}/`))) {
          duplicates.push({ path: route, datasets: [owner, entry.dataset_id].sort() });
        }
      }
      owners.set(route, entry.dataset_id);
    }
  }
  return duplicates;
}

const LAND_POINTER = "data/land-place-generations/ACTIVE";
const LAND_PREFIX = "data/land-place-generations/";
const GENERATION_ID = /^[a-f0-9]{64}$/;

function requireLandGeneration(generation, routes) {
  if (!GENERATION_ID.test(generation || "")) throw new Error("invalid Land generation ID");
  const prefix = `${LAND_PREFIX}${generation}/`;
  const expected = ["manifest.json", "index.json", "reverse.json", "evidence.json"];
  for (let index = 0; index < 256; index++) {
    expected.push(`land-place-evidence/${index.toString(16).padStart(2, "0")}.json`);
  }
  const missing = expected.find((file) => !routes.has(prefix + file));
  if (missing) throw new Error(`Land generation ${generation} is missing ${missing}`);
}

// A fresh staging checkout can build the next Land generation without the
// previous tree. Pin the predecessor from the active channel under the writer
// lock, and keep its immutable routes through the next release.
async function prepareLandPlaceRelease({ expanded, channelDoc, previous, store, concurrency }) {
  const pointerFile = expanded.find(({ servedPath }) => servedPath === LAND_POINTER);
  if (!pointerFile) throw new Error("land-place-generations release is missing ACTIVE");
  const pointer = JSON.parse(readFileSync(pointerFile.diskPath, "utf8"));
  const proposed = pointer.active_generation;
  const localRoutes = new Set(expanded.map(({ servedPath }) => servedPath));
  requireLandGeneration(proposed, localRoutes);
  const liveEntry = channelDoc?.routes?.[LAND_POINTER];
  if (liveEntry && (liveEntry.dataset_id !== "land-place-generations" || liveEntry.release_id !== previous?.release_id)) {
    throw new Error("Land ACTIVE does not belong to the current release");
  }
  if (previous && !liveEntry) throw new Error("current Land release has no ACTIVE");
  if (liveEntry) {
    const live = await store.getJson(liveEntry.object_key);
    if (!GENERATION_ID.test(live?.active_generation || "")) throw new Error("invalid current Land ACTIVE");
    pointer.previous_generation = live.active_generation === proposed ? live.previous_generation : live.active_generation;
  }
  const predecessor = pointer.previous_generation;
  pointerFile.bytes = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`);
  if (!predecessor || predecessor === proposed) return [];
  requireLandGeneration(predecessor, new Set([...localRoutes, ...Object.keys(channelDoc?.routes || {})]));
  const prefix = `${LAND_PREFIX}${predecessor}/`;
  const routes = Object.entries(channelDoc?.routes || {}).filter(([route]) => route.startsWith(prefix) && !localRoutes.has(route));
  const retained = await runWithConcurrency(routes, concurrency, async ([served_path, entry]) => {
    if (entry.dataset_id !== "land-place-generations" || entry.release_id !== previous?.release_id
      || !(await store.has(entry.object_key))) {
      throw new Error(`cannot retain missing or foreign Land generation file ${served_path}`);
    }
    const { object_key, sha256, bytes, content_type, content_encoding } = entry;
    return { served_path, object_key, sha256, bytes, content_type, ...(content_encoding ? { content_encoding } : {}) };
  });
  return retained;
}

export async function publishDatasetRelease({
  datasetId,
  paths,
  retainedPaths = [],
  rootDir = ROOT,
  store,
  channel = "production",
  observedAt = new Date().toISOString(),
  now = () => new Date(),
  concurrency = DEFAULT_CONCURRENCY,
  dryRun = false,
  expectedPreviousRelease = null,
}) {
  if (!store) throw new Error("store is required");
  if (retainedPaths.some((file) => !paths.includes(file))) {
    throw new Error(`retained paths must be listed in the dataset paths for ${datasetId}`);
  }
  const expanded = expandDatasetFiles(rootDir, paths.filter((file) => !retainedPaths.includes(file)))
    .filter(({ servedPath }) => datasetId !== "land-place-generations"
      || (!servedPath.startsWith(`${LAND_PREFIX}.staging/`) && servedPath !== `${LAND_PREFIX}refresh-receipt.json`));
  if (!expanded.length) throw new Error(`no files matched for dataset ${datasetId}`);

  const existingChannel = await store.getJson(channelKeyFor(channel));
  assertNotGroupMember(existingChannel, datasetId, "publish");
  const previous = existingChannel?.datasets?.[datasetId] || null;
  if (expectedPreviousRelease && previous?.release_id !== expectedPreviousRelease) {
    throw new Error(`active release of ${datasetId} changed during acquisition`);
  }

  const landRetained = datasetId === "land-place-generations"
    ? await prepareLandPlaceRelease({ expanded, channelDoc: existingChannel, previous, store, concurrency })
    : [];
  const hashedFiles = hashDatasetFiles(expanded);
  for (const { servedPath } of hashedFiles) {
    const owner = existingChannel?.routes?.[servedPath]?.dataset_id;
    if (owner && owner !== datasetId) throw new Error(`cannot publish ${servedPath}: owned by ${owner}`);
  }

  // A reviewed historical route can keep the bytes already published by this
  // dataset when its builder no longer emits it. Refuse a missing or foreign
  // route so a release cannot accidentally drop it or take over its content.
  const retained = await runWithConcurrency(retainedPaths, concurrency, async (file) => {
    const servedPath = normalizeServedDataPath(file.replace(/^site\//, ""));
    const entry = servedPath && existingChannel?.routes?.[servedPath];
    if (!entry || entry.dataset_id !== datasetId || entry.release_id !== previous?.release_id
      || !(await store.has(entry.object_key))) {
      throw new Error(`cannot retain ${file} from the active release of ${datasetId}`);
    }
    const { object_key, sha256, bytes, content_type, content_encoding } = entry;
    return { served_path: servedPath, object_key, sha256, bytes, content_type, ...(content_encoding ? { content_encoding } : {}) };
  });
  if (datasetId === "procurement-evidence") {
    retained.push(...await previousProcurementEvidencePages({
      hashedFiles, channelDoc: existingChannel, previous, store, concurrency,
    }));
  }
  retained.push(...landRetained);
  const fileEntries = [...hashedFiles.map((item) => item.entry), ...retained]
    .sort((a, b) => a.served_path.localeCompare(b.served_path));
  const contentDigest = sha256Hex(Buffer.from(JSON.stringify(fileEntries)));
  const unchanged = previous?.manifest_sha256 === contentDigest;

  // Fast path: if the dataset manifest digest matches the live channel pointer,
  // avoid probing every individual object key over the network.
  if (unchanged && !dryRun) {
    const totalBytes = fileEntries.reduce((sum, item) => sum + item.bytes, 0);
    return {
      dataset_id: datasetId,
      release_id: previous.release_id,
      channel,
      dry_run: false,
      changed: false,
      file_count: fileEntries.length,
      uploaded_objects: 0,
      deduplicated_objects: fileEntries.length,
      uploaded_bytes: 0,
      deduplicated_bytes: totalBytes,
    };
  }

  // Deduplicate identical sha256 blobs within the same dataset release too.
  const uniqueBlobs = new Map();
  for (const item of hashedFiles) {
    if (!uniqueBlobs.has(item.objectKey)) uniqueBlobs.set(item.objectKey, item);
  }
  const uniqueList = [...uniqueBlobs.values()];
  // The live release was checked file by file when it was published, and a stored file never changes.
  // Asking again would spend the store's allowance, 1,200 requests in five minutes, on files that did not.
  const live = new Set(Object.values(existingChannel?.routes || {})
    .filter((route) => previous && route.dataset_id === datasetId && route.release_id === previous.release_id)
    .map((route) => route.object_key));
  const presenceFlags = await runWithConcurrency(uniqueList, concurrency, (item) => live.has(item.objectKey) || store.has(item.objectKey));
  const presentKeys = new Set();
  uniqueList.forEach((item, idx) => {
    if (presenceFlags[idx]) presentKeys.add(item.objectKey);
  });

  const blobsToUpload = [];
  let deduplicatedObjects = retained.length;
  let deduplicatedBytes = retained.reduce((sum, entry) => sum + entry.bytes, 0);
  let uploadedBytes = 0;
  for (const item of uniqueList) {
    if (presentKeys.has(item.objectKey)) {
      deduplicatedObjects += 1;
      deduplicatedBytes += item.bytes.byteLength;
    } else {
      blobsToUpload.push({ objectKey: item.objectKey, bytes: item.bytes, meta: item.meta });
      uploadedBytes += item.bytes.byteLength;
    }
  }

  const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const releaseId = `${stamp}-${contentDigest.slice(0, 12)}`;
  const releaseKey = releaseKeyFor(datasetId, releaseId);
  const releaseManifest = validateReleaseManifest({
    schema: RELEASE_SCHEMA,
    dataset_id: datasetId,
    release_id: releaseId,
    observed_at: observedAt,
    manifest_sha256: contentDigest,
    files: fileEntries,
  });

  if (dryRun) {
    return {
      dataset_id: datasetId,
      release_id: unchanged ? previous.release_id : releaseId,
      channel,
      dry_run: true,
      changed: !unchanged,
      file_count: fileEntries.length,
      uploaded_objects: blobsToUpload.length,
      deduplicated_objects: deduplicatedObjects,
      uploaded_bytes: uploadedBytes,
      deduplicated_bytes: deduplicatedBytes,
    };
  }

  // Step 1: Upload only missing immutable content-addressed blobs concurrently.
  await runWithConcurrency(blobsToUpload, concurrency, ({ objectKey, bytes, meta }) => store.put(objectKey, bytes, {
    contentType: meta.contentType || meta.content_type,
    contentEncoding: meta.contentEncoding || meta.content_encoding,
  }));

  // Step 2: Verify every newly uploaded blob is present before writing manifests.
  const uploadedKeys = blobsToUpload.map((blob) => blob.objectKey);
  const verifiedFlags = await runWithConcurrency(uploadedKeys, concurrency, (key) => store.has(key));
  for (let i = 0; i < uploadedKeys.length; i += 1) {
    if (!verifiedFlags[i]) {
      throw new Error(`refusing channel flip: missing object ${uploadedKeys[i]} for ${datasetId}`);
    }
  }

  // Step 3: Write immutable per-dataset release manifest and append-only event record.
  const publishedAt = now().toISOString();
  await store.put(
    releaseKey,
    Buffer.from(`${JSON.stringify(releaseManifest, null, 2)}\n`, "utf8"),
    { contentType: "application/json; charset=utf-8" },
  );
  const eventKey = eventKeyFor(datasetId, `${releaseId}-published`);
  const eventRecord = {
    schema: EVENT_SCHEMA,
    event_type: "dataset_release_published",
    at: publishedAt,
    channel,
    dataset_id: datasetId,
    release_id: releaseId,
    previous_release_id: previous?.release_id ?? null,
    release_key: releaseKey,
    observed_at: observedAt,
    manifest_sha256: contentDigest,
    file_count: fileEntries.length,
    uploaded_objects: blobsToUpload.length,
    deduplicated_objects: deduplicatedObjects,
    uploaded_bytes: uploadedBytes,
    deduplicated_bytes: deduplicatedBytes,
  };
  await store.put(
    eventKey,
    Buffer.from(`${JSON.stringify(eventRecord, null, 2)}\n`, "utf8"),
    { contentType: "application/json; charset=utf-8" },
  );

  // Step 4: Flip channel pointer atomically for this dataset only.
  const nextChannel = applyReleaseToChannel(existingChannel, releaseManifest, {
    updatedAt: publishedAt,
  });
  await store.put(
    channelKeyFor(channel),
    Buffer.from(`${JSON.stringify(nextChannel, null, 2)}\n`, "utf8"),
    { contentType: "application/json; charset=utf-8" },
  );

  return {
    dataset_id: datasetId,
    release_id: releaseId,
    release_key: releaseKey,
    event_key: eventKey,
    channel,
    dry_run: false,
    changed: true,
    file_count: fileEntries.length,
    uploaded_objects: blobsToUpload.length,
    deduplicated_objects: deduplicatedObjects,
    uploaded_bytes: uploadedBytes,
    deduplicated_bytes: deduplicatedBytes,
    previous_release_id: previous?.release_id ?? null,
  };
}

export async function rollbackDatasetRelease({
  datasetId,
  targetReleaseId = null,
  store,
  channel = "production",
  now = () => new Date(),
}) {
  const existingChannel = await store.getJson(channelKeyFor(channel));
  if (!existingChannel?.datasets?.[datasetId]) {
    throw new Error(`dataset ${datasetId} is not present in channel ${channel}`);
  }
  assertNotGroupMember(existingChannel, datasetId, "roll back");
  const current = existingChannel.datasets[datasetId];
  const releaseId = targetReleaseId || current.previous_release_id;
  if (!releaseId) {
    throw new Error(`dataset ${datasetId} has no previous_release_id to roll back to`);
  }
  const releaseDoc = await store.getJson(releaseKeyFor(datasetId, releaseId));
  if (!releaseDoc) {
    throw new Error(`release manifest not found: ${releaseKeyFor(datasetId, releaseId)}`);
  }
  validateReleaseManifest(releaseDoc);
  for (const entry of releaseDoc.files) {
    if (!(await store.has(entry.object_key))) {
      throw new Error(`cannot roll back: object ${entry.object_key} is missing`);
    }
  }
  const rolledBackAt = now().toISOString();
  const stamp = rolledBackAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const eventKey = eventKeyFor(datasetId, `${stamp}-rollback`);
  await store.put(
    eventKey,
    Buffer.from(`${JSON.stringify({
      schema: EVENT_SCHEMA,
      event_type: "dataset_release_rolled_back",
      at: rolledBackAt,
      channel,
      dataset_id: datasetId,
      rolled_back_from: current.release_id,
      rolled_back_to: releaseId,
      file_count: releaseDoc.files.length,
    }, null, 2)}\n`, "utf8"),
    { contentType: "application/json; charset=utf-8" },
  );
  const nextChannel = applyReleaseToChannel(existingChannel, releaseDoc, {
    updatedAt: rolledBackAt,
  });
  await store.put(
    channelKeyFor(channel),
    Buffer.from(`${JSON.stringify(nextChannel, null, 2)}\n`, "utf8"),
    { contentType: "application/json; charset=utf-8" },
  );
  return {
    dataset_id: datasetId,
    rolled_back_from: current.release_id,
    rolled_back_to: releaseId,
    event_key: eventKey,
    channel,
    file_count: releaseDoc.files.length,
  };
}

/**
 * Production-channel writes through a remote store are restricted to the one
 * warehouse refresh host. The runner (or an operator running a manual promote
 * or rollback on that host) names itself in CITYSCROLL_R2_PRODUCTION_WRITER;
 * hosted CI can never be a production writer. Local stores and other channels
 * stay callable so tests and previews can rehearse the same code.
 */
export function assertProductionWriterAuthority({ channel, store, env = process.env }) {
  if (channel !== "production" || store.kind === "local") return null;
  if (env.GITHUB_ACTIONS === "true") {
    throw new Error("hosted CI is not a production data-plane writer; run this from the warehouse refresh host");
  }
  const writer = String(env.CITYSCROLL_R2_PRODUCTION_WRITER || "").trim();
  if (!writer) {
    throw new Error("production channel writes require CITYSCROLL_R2_PRODUCTION_WRITER (set by the warehouse refresh runner or the operator on that host)");
  }
  return writer;
}

function parseCli(argv) {
  const parsed = {
    datasetId: null,
    rollbackDatasetId: null,
    targetReleaseId: null,
    rootDir: null,
    stageGroup: null,
    promoteGroup: null,
    rollbackGroup: null,
    groupId: null,
    toGroup: null,
    producerCommit: null,
    runId: null,
    appCommit: null,
    verifyBytes: false,
    skipGroupMembers: false,
    skipPublishedSourceAcquisitions: false,
    includePinOwnedDatasets: false,
    advanceOwnedGroup: false,
    expectedPreviousRelease: null,
    receiptOut: null,
    lockDir: null,
    lockWaitMs: 0,
    paths: [],
    registryPath: null,
    tier: null,
    storeDir: null,
    r2Bucket: null,
    r2ApiBucket: null,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || null,
    tokenFile: null,
    concurrency: DEFAULT_CONCURRENCY,
    channel: "production",
    observedAt: null,
    dryRun: false,
    skipDatasets: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dataset") parsed.datasetId = argv[++i];
    else if (arg === "--rollback") parsed.rollbackDatasetId = argv[++i];
    else if (arg === "--to-release") parsed.targetReleaseId = argv[++i];
    else if (arg === "--root-dir") parsed.rootDir = argv[++i];
    else if (arg === "--stage-group") parsed.stageGroup = argv[++i];
    else if (arg === "--promote-group") parsed.promoteGroup = argv[++i];
    else if (arg === "--rollback-group") parsed.rollbackGroup = argv[++i];
    else if (arg === "--group-id") parsed.groupId = argv[++i];
    else if (arg === "--to-group") parsed.toGroup = argv[++i];
    else if (arg === "--producer-commit") parsed.producerCommit = argv[++i];
    else if (arg === "--run-id") parsed.runId = argv[++i];
    else if (arg === "--app-commit") parsed.appCommit = argv[++i];
    else if (arg === "--verify-bytes") parsed.verifyBytes = true;
    else if (arg === "--skip-group-members") parsed.skipGroupMembers = true;
    else if (arg === "--skip-dataset") {
      const datasetId = argv[++i];
      if (!datasetId || datasetId.startsWith("--")) throw new Error("--skip-dataset requires a dataset id");
      parsed.skipDatasets.push(datasetId);
    }
    else if (arg === "--skip-published-source-acquisitions") parsed.skipPublishedSourceAcquisitions = true;
    else if (arg === "--include-pin-owned-datasets") parsed.includePinOwnedDatasets = true;
    else if (arg === "--advance-owned-group") parsed.advanceOwnedGroup = true;
    else if (arg === "--expected-previous-release") {
      parsed.expectedPreviousRelease = argv[++i];
      if (!parsed.expectedPreviousRelease || parsed.expectedPreviousRelease.startsWith("--")) {
        throw new Error("--expected-previous-release requires a release id");
      }
    }
    else if (arg === "--receipt-out") parsed.receiptOut = argv[++i];
    else if (arg === "--lock-dir") parsed.lockDir = argv[++i];
    else if (arg === "--lock-wait-ms") parsed.lockWaitMs = Number.parseInt(argv[++i], 10) || 0;
    else if (arg === "--path") parsed.paths.push(argv[++i]);
    else if (arg === "--registry") parsed.registryPath = argv[++i];
    else if (arg === "--tier") parsed.tier = argv[++i];
    else if (arg === "--store-dir") parsed.storeDir = argv[++i];
    else if (arg === "--r2-bucket") parsed.r2Bucket = argv[++i];
    else if (arg === "--r2-api-bucket") parsed.r2ApiBucket = argv[++i];
    else if (arg === "--account-id") parsed.accountId = argv[++i];
    else if (arg === "--token-file") parsed.tokenFile = argv[++i];
    else if (arg === "--concurrency") parsed.concurrency = Number.parseInt(argv[++i], 10) || DEFAULT_CONCURRENCY;
    else if (arg === "--channel") parsed.channel = argv[++i];
    else if (arg === "--observed-at") parsed.observedAt = argv[++i];
    else if (arg === "--dry-run") parsed.dryRun = true;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  return parsed;
}

function emit(value, receiptOut) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (receiptOut) writeFileSync(receiptOut, text);
  process.stdout.write(text);
}

async function emitGroupResult(promise, receiptOut) {
  try {
    emit(await promise, receiptOut);
  } catch (error) {
    if (error instanceof GroupReleaseError && error.receipt) {
      emit(error.receipt, receiptOut);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  let store = null;
  if (opts.storeDir) {
    store = createLocalObjectStore(opts.storeDir);
  } else if (opts.r2ApiBucket) {
    const apiToken = opts.tokenFile
      ? readFileSync(opts.tokenFile, "utf8").trim()
      : (process.env.CLOUDFLARE_API_TOKEN || "").trim();
    store = createCloudflareR2ApiStore({
      accountId: opts.accountId,
      bucketName: opts.r2ApiBucket,
      apiToken,
    });
  } else if (opts.r2Bucket) {
    store = createWranglerR2Store(opts.r2Bucket);
  }
  if (!store) throw new Error("specify --store-dir <dir>, --r2-api-bucket <name>, or --r2-bucket <name>");
  const writer = assertProductionWriterAuthority({ channel: opts.channel, store });
  const lockOptions = {
    storeIdentity: store.identity,
    channel: opts.channel,
    lockDir: opts.lockDir ? path.resolve(opts.lockDir) : undefined,
    repoRoot: ROOT,
    waitMs: opts.lockWaitMs,
  };
  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : ROOT;
  const readRegistry = () => JSON.parse(readFileSync(path.resolve(opts.registryPath), "utf8"));

  // Release groups lock internally, from the first pointer read through readback.
  if (opts.stageGroup) {
    if (!opts.registryPath) throw new Error("--stage-group requires --registry <json>");
    const commit = opts.producerCommit
      || spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    if (opts.stageGroup === "procurement") assertProcurementSourceCohort(rootDir);
    await emitGroupResult(stageReleaseGroup({
      store, rootDir, registry: readRegistry(), groupName: opts.stageGroup,
      producerCommit: commit, runId: opts.runId, concurrency: opts.concurrency,
    }), opts.receiptOut);
    return;
  }
  const groupSwitch = {
    store, channel: opts.channel, lockDir: lockOptions.lockDir, repoRoot: ROOT, waitMs: opts.lockWaitMs,
    verifyBytes: opts.verifyBytes, concurrency: opts.concurrency, appCommit: opts.appCommit, writer,
  };
  if (opts.promoteGroup) {
    if (!opts.groupId) throw new Error("--promote-group requires --group-id <id>");
    await emitGroupResult(promoteReleaseGroup({ ...groupSwitch, groupName: opts.promoteGroup, groupId: opts.groupId }), opts.receiptOut);
    return;
  }
  if (opts.rollbackGroup) {
    await emitGroupResult(rollbackReleaseGroup({ ...groupSwitch, groupName: opts.rollbackGroup, targetGroupId: opts.toGroup }), opts.receiptOut);
    return;
  }

  // Single-dataset publication and rollback write the channel pointer too, so
  // they run under the same exclusive writer lock (a dry run changes nothing).
  const underLock = (fn) => (opts.dryRun ? fn() : withWriterLock({ ...lockOptions, purpose: opts.datasetId ? `publishing ${opts.datasetId}` : "dataset-publish" }, fn));

  if (opts.rollbackDatasetId) {
    const receipt = await underLock(() => rollbackDatasetRelease({
      datasetId: opts.rollbackDatasetId,
      targetReleaseId: opts.targetReleaseId,
      store,
      channel: opts.channel,
    }));
    emit(receipt, opts.receiptOut);
    return;
  }

  if (opts.registryPath) {
    const registry = readRegistry();
    const duplicates = duplicatePublishedRoutes(registry);
    if (duplicates.length) throw new Error(`multiple R2 route owners: ${JSON.stringify(duplicates)}`);
    const grouped = new Set(Object.values(registry.release_groups || {}).flatMap((g) => g.members.map((m) => m.dataset_id)));
    const separatelyRefreshed = new Set(Object.values(PUBLISHED_ACQUISITION_SOURCES).map(({ datasetId }) => datasetId));
    const datasets = (registry.datasets || []).filter((entry) => !opts.tier || opts.tier === "all" || entry.tier === opts.tier);
    // A release an installed pin step publishes is that step's alone: the step
    // publishes it with --dataset and advances its pin row in the same pull
    // request. A registry pass writes no pin and runs from a tree holding the
    // generation main pins, so publishing the release here too puts that
    // generation back over the one the step published and leaves a release
    // active that no pin names. The registry pass therefore leaves each one
    // out and says so in its receipt. --include-pin-owned-datasets is for
    // filling a store that has never held them.
    const pinOwners = opts.includePinOwnedDatasets ? new Map() : pinOwnedReleases();
    const receipts = await underLock(async () => {
      const channelDoc = await store.getJson(channelKeyFor(opts.channel));
      const out = [];
      for (const entry of datasets) {
        if (pinOwners.has(entry.dataset_id)) {
          out.push({ dataset_id: entry.dataset_id, changed: false, skipped: "pin_owned", owner: pinOwners.get(entry.dataset_id) });
          continue;
        }
        if (opts.skipDatasets.includes(entry.dataset_id)) {
          out.push({ dataset_id: entry.dataset_id, changed: false, skipped: "linked_generation" });
          continue;
        }
        if (opts.skipPublishedSourceAcquisitions && separatelyRefreshed.has(entry.dataset_id)) {
          out.push({ dataset_id: entry.dataset_id, changed: false, skipped: "published_source_acquisition" });
          continue;
        }
        // A member of an active group moves only with its group. Until a group
        // is active (or when the caller hands members to groups), members that
        // are not claimed publish alone exactly as they always have.
        const owner = activeGroupOwning(channelDoc, entry.dataset_id);
        if (owner || (opts.skipGroupMembers && grouped.has(entry.dataset_id))) {
          out.push({ dataset_id: entry.dataset_id, changed: false, skipped: "release_group_member", group: owner ? `${owner.name}@${owner.group_id}` : null });
          continue;
        }
        const skip = registryDatasetSkipReason(entry, { rootDir, channelDoc });
        if (skip) {
          out.push({ dataset_id: entry.dataset_id, changed: false, skipped: skip });
          continue;
        }
        let readAt = null;
        try {
          readAt = documentReadAt(entry, rootDir);
        } catch (error) {
          console.error(`registry pass kept the served release of ${entry.dataset_id}: ${error.message}`);
          out.push({ dataset_id: entry.dataset_id, changed: false, skipped: "read_date_unknown" });
          continue;
        }
        out.push(await publishDatasetRelease({
          datasetId: entry.dataset_id,
          paths: entry.paths,
          retainedPaths: entry.retained_paths,
          rootDir,
          store,
          channel: opts.channel,
          observedAt: opts.observedAt || readAt || new Date().toISOString(),
          concurrency: opts.concurrency,
          dryRun: opts.dryRun,
        }));
      }
      return out;
    });
    const leftToPinSteps = receipts.filter((row) => row.skipped === "pin_owned").map((row) => row.dataset_id);
    if (leftToPinSteps.length) {
      console.error(`registry pass left ${leftToPinSteps.length} pin-owned release(s) to their pin steps: ${leftToPinSteps.join(", ")}`);
    }
    emit({ channel: opts.channel, tier: opts.tier || "all", datasets: receipts }, opts.receiptOut);
    return;
  }

  if (!opts.datasetId || !opts.paths.length) {
    throw new Error("specify --dataset <id> and at least one --path <file-or-dir>, or --registry <json>");
  }
  if (opts.advanceOwnedGroup) {
    const channelDoc = await store.getJson(channelKeyFor(opts.channel));
    const owner = activeGroupOwning(channelDoc, opts.datasetId);
    if (owner) {
      const producerCommit = opts.producerCommit
        || spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
      const staged = await stageGroupMemberAdvance({
        store,
        rootDir,
        channel: opts.channel,
        datasetId: opts.datasetId,
        paths: opts.paths,
        observedAt: opts.observedAt || new Date().toISOString(),
        expectedPreviousRelease: opts.expectedPreviousRelease,
        producerCommit,
        runId: opts.runId,
      });
      if (!staged.changed) {
        emit({
          dataset_id: opts.datasetId,
          release_id: staged.release_id,
          group_name: staged.group_name,
          group_id: staged.group_id,
          changed: false,
        }, opts.receiptOut);
        return;
      }
      try {
        const promoted = await promoteReleaseGroup({
          ...groupSwitch,
          groupName: staged.group_name,
          groupId: staged.group_id,
        });
        emit({
          dataset_id: opts.datasetId,
          release_id: staged.release_id,
          group_name: staged.group_name,
          group_id: promoted.group_id,
          changed: true,
          status: promoted.status,
        }, opts.receiptOut);
      } catch (error) {
        if (error instanceof GroupReleaseError && error.receipt) {
          emit({ ...error.receipt, dataset_id: opts.datasetId }, opts.receiptOut);
          process.exitCode = 1;
          return;
        }
        throw error;
      }
      return;
    }
  }
  const receipt = await underLock(() => publishDatasetRelease({
    datasetId: opts.datasetId,
    paths: opts.paths,
    rootDir,
    store,
    channel: opts.channel,
    observedAt: opts.observedAt || new Date().toISOString(),
    concurrency: opts.concurrency,
    dryRun: opts.dryRun,
    expectedPreviousRelease: opts.expectedPreviousRelease,
  }));
  emit(receipt, opts.receiptOut);
}

function isMainEntry(argv1, metaUrl) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(selfPath);
  } catch {
    return path.resolve(argv1) === path.resolve(selfPath);
  }
}

if (isMainEntry(process.argv[1], import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error);
    if (error?.receipt) process.stderr.write(`${JSON.stringify(error.receipt, null, 2)}\n`);
    // 75 (temporary failure): another writer holds the channel; staged work is kept for retry.
    process.exitCode = error?.code === "WRITER_BLOCKED" ? 75 : 1;
  });
}
