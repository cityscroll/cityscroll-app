#!/usr/bin/env node
/**
 * Publish one dataset family to the immutable content-addressed R2 data plane
 * (or a local staging store directory for tests and dry-runs), or roll back
 * a single dataset atomically to its previous release.
 *
 * Upload order guarantees atomic visibility:
 *   1. Upload only missing content-addressed blobs under objects/<sha256>.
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
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  RELEASE_SCHEMA,
  applyReleaseToChannel,
  channelKeyFor,
  contentMetadataForPath,
  normalizeServedDataPath,
  objectKeyForHash,
  releaseKeyFor,
  validateReleaseManifest,
} from "../worker/src/lib/data_plane_manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Expand a list of file or directory paths (relative to rootDir, under `site/data/...`
 * or `data/...`) into deterministic sorted `{ diskPath, servedPath }` descriptors.
 */
export function expandDatasetFiles(rootDir, rawPaths) {
  const expanded = [];
  const visit = (absPath) => {
    const stat = statSync(absPath);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        visit(path.join(absPath, entry.name));
      }
      return;
    }
    if (!stat.isFile()) return;
    const rel = path.relative(rootDir, absPath).replaceAll("\\", "/");
    const stripped = rel.startsWith("site/") ? rel.slice("site/".length) : rel;
    const servedPath = normalizeServedDataPath(stripped);
    if (!servedPath) {
      throw new Error(`dataset path must map under data/: ${rel}`);
    }
    expanded.push({ diskPath: absPath, servedPath });
  };
  for (const input of rawPaths) {
    const abs = path.isAbsolute(input) ? input : path.resolve(rootDir, input);
    if (!existsSync(abs)) throw new Error(`dataset input path does not exist: ${input}`);
    visit(abs);
  }
  return expanded.sort((a, b) => a.servedPath.localeCompare(b.servedPath));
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

export async function publishDatasetRelease({
  datasetId,
  paths,
  rootDir = ROOT,
  store,
  channel = "production",
  observedAt = new Date().toISOString(),
  now = () => new Date(),
  dryRun = false,
}) {
  if (!store) throw new Error("store is required");
  const expanded = expandDatasetFiles(rootDir, paths);
  if (!expanded.length) throw new Error(`no files matched for dataset ${datasetId}`);

  const fileEntries = [];
  const blobsToUpload = [];
  let deduplicatedObjects = 0;
  let deduplicatedBytes = 0;
  let uploadedBytes = 0;

  for (const { diskPath, servedPath } of expanded) {
    const bytes = readFileSync(diskPath);
    const sha256 = sha256Hex(bytes);
    const objectKey = objectKeyForHash(sha256);
    const meta = contentMetadataForPath(servedPath);
    fileEntries.push({
      served_path: servedPath,
      object_key: objectKey,
      sha256,
      bytes: bytes.byteLength,
      content_type: meta.content_type,
      ...(meta.content_encoding ? { content_encoding: meta.content_encoding } : {}),
    });
    if (await store.has(objectKey)) {
      deduplicatedObjects += 1;
      deduplicatedBytes += bytes.byteLength;
    } else {
      blobsToUpload.push({ objectKey, bytes, meta });
      uploadedBytes += bytes.byteLength;
    }
  }

  const contentDigest = sha256Hex(Buffer.from(JSON.stringify(fileEntries)));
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

  const existingChannel = await store.getJson(channelKeyFor(channel));
  const previous = existingChannel?.datasets?.[datasetId] || null;
  const unchanged = previous?.manifest_sha256 === contentDigest;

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

  if (unchanged) {
    return {
      dataset_id: datasetId,
      release_id: previous.release_id,
      channel,
      dry_run: false,
      changed: false,
      file_count: fileEntries.length,
      uploaded_objects: 0,
      deduplicated_objects: deduplicatedObjects,
      uploaded_bytes: 0,
      deduplicated_bytes: deduplicatedBytes,
    };
  }

  // Step 1: Upload only missing immutable content-addressed blobs.
  for (const { objectKey, bytes, meta } of blobsToUpload) {
    await store.put(objectKey, bytes, {
      contentType: meta.content_type,
      contentEncoding: meta.content_encoding,
    });
  }

  // Step 2: Verify every referenced object is present before writing manifests.
  for (const entry of fileEntries) {
    if (!(await store.has(entry.object_key))) {
      throw new Error(`refusing channel flip: missing object ${entry.object_key} for ${entry.served_path}`);
    }
  }

  // Step 3: Write immutable per-dataset release manifest.
  await store.put(
    releaseKey,
    Buffer.from(`${JSON.stringify(releaseManifest, null, 2)}\n`, "utf8"),
    { contentType: "application/json; charset=utf-8" },
  );

  // Step 4: Flip channel pointer atomically for this dataset only.
  const nextChannel = applyReleaseToChannel(existingChannel, releaseManifest, {
    updatedAt: now().toISOString(),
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
  const nextChannel = applyReleaseToChannel(existingChannel, releaseDoc, {
    updatedAt: now().toISOString(),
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
    channel,
    file_count: releaseDoc.files.length,
  };
}

function parseCli(argv) {
  const parsed = {
    datasetId: null,
    rollbackDatasetId: null,
    targetReleaseId: null,
    paths: [],
    storeDir: null,
    r2Bucket: null,
    channel: "production",
    observedAt: null,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dataset") parsed.datasetId = argv[++i];
    else if (arg === "--rollback") parsed.rollbackDatasetId = argv[++i];
    else if (arg === "--to-release") parsed.targetReleaseId = argv[++i];
    else if (arg === "--path") parsed.paths.push(argv[++i]);
    else if (arg === "--store-dir") parsed.storeDir = argv[++i];
    else if (arg === "--r2-bucket") parsed.r2Bucket = argv[++i];
    else if (arg === "--channel") parsed.channel = argv[++i];
    else if (arg === "--observed-at") parsed.observedAt = argv[++i];
    else if (arg === "--dry-run") parsed.dryRun = true;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  return parsed;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const store = opts.storeDir
    ? createLocalObjectStore(opts.storeDir)
    : opts.r2Bucket
      ? createWranglerR2Store(opts.r2Bucket)
      : null;
  if (!store) throw new Error("specify either --store-dir <dir> or --r2-bucket <name>");

  if (opts.rollbackDatasetId) {
    const receipt = await rollbackDatasetRelease({
      datasetId: opts.rollbackDatasetId,
      targetReleaseId: opts.targetReleaseId,
      store,
      channel: opts.channel,
    });
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return;
  }

  if (!opts.datasetId || !opts.paths.length) {
    throw new Error("specify --dataset <id> and at least one --path <file-or-dir>");
  }
  const receipt = await publishDatasetRelease({
    datasetId: opts.datasetId,
    paths: opts.paths,
    store,
    channel: opts.channel,
    observedAt: opts.observedAt || new Date().toISOString(),
    dryRun: opts.dryRun,
  });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
