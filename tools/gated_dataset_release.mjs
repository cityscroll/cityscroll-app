#!/usr/bin/env node
/**
 * Publish one gated dataset and attach the stored release manifest, or print
 * a release the pin already names. Pin rows are rewritten from that manifest,
 * never from the local file alone.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { releaseKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";
import { withWriterLock } from "./lib/data_release_writer_lock.mjs";
import {
  assertProductionWriterAuthority,
  createCloudflareR2ApiStore,
  createLocalObjectStore,
  createWranglerR2Store,
  publishDatasetRelease,
} from "./publish_data_release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const parsed = {
    datasetId: null,
    paths: [],
    rootDir: null,
    observedAt: null,
    includeManifestFiles: false,
    receiptOut: null,
    showRelease: null,
    releaseId: null,
    storeDir: null,
    r2Bucket: null,
    r2ApiBucket: null,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || null,
    tokenFile: null,
    channel: "production",
    dryRun: false,
    concurrency: 4,
    lockDir: null,
    lockWaitMs: 0,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dataset") parsed.datasetId = argv[++index];
    else if (arg === "--path") parsed.paths.push(argv[++index]);
    else if (arg === "--root-dir") parsed.rootDir = argv[++index];
    else if (arg === "--observed-at") parsed.observedAt = argv[++index];
    else if (arg === "--include-manifest-files") parsed.includeManifestFiles = true;
    else if (arg === "--receipt-out") parsed.receiptOut = argv[++index];
    else if (arg === "--show-release") parsed.showRelease = argv[++index];
    else if (arg === "--release-id") parsed.releaseId = argv[++index];
    else if (arg === "--store-dir") parsed.storeDir = argv[++index];
    else if (arg === "--r2-bucket") parsed.r2Bucket = argv[++index];
    else if (arg === "--r2-api-bucket") parsed.r2ApiBucket = argv[++index];
    else if (arg === "--account-id") parsed.accountId = argv[++index];
    else if (arg === "--token-file") parsed.tokenFile = argv[++index];
    else if (arg === "--channel") parsed.channel = argv[++index];
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--concurrency") parsed.concurrency = Number.parseInt(argv[++index], 10) || 4;
    else if (arg === "--lock-dir") parsed.lockDir = argv[++index];
    else if (arg === "--lock-wait-ms") parsed.lockWaitMs = Number.parseInt(argv[++index], 10) || 0;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  return parsed;
}

function openStore(opts) {
  if (opts.storeDir) return createLocalObjectStore(opts.storeDir);
  if (opts.r2ApiBucket) {
    const apiToken = opts.tokenFile
      ? readFileSync(opts.tokenFile, "utf8").trim()
      : (process.env.CLOUDFLARE_API_TOKEN || "").trim();
    return createCloudflareR2ApiStore({
      accountId: opts.accountId,
      bucketName: opts.r2ApiBucket,
      apiToken,
    });
  }
  if (opts.r2Bucket) return createWranglerR2Store(opts.r2Bucket);
  return null;
}

function emit(value, receiptOut) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (receiptOut) writeFileSync(receiptOut, text);
  process.stdout.write(text);
}

async function showRelease(store, opts) {
  if (!opts.releaseId) throw new Error("--show-release requires --release-id");
  const manifest = await store.getJson(releaseKeyFor(opts.showRelease, opts.releaseId));
  if (!manifest) throw new Error(`release not in the store: ${opts.showRelease}@${opts.releaseId}`);
  emit(manifest, opts.receiptOut);
}

async function publishWithManifest(store, opts) {
  if (!opts.datasetId || !opts.paths.length) {
    throw new Error("specify --dataset <id> and at least one --path <file-or-dir>");
  }
  assertProductionWriterAuthority({ channel: opts.channel, store });
  const run = () => publishDatasetRelease({
    datasetId: opts.datasetId,
    paths: opts.paths,
    rootDir: opts.rootDir ? path.resolve(opts.rootDir) : ROOT,
    store,
    channel: opts.channel,
    observedAt: opts.observedAt || new Date().toISOString(),
    concurrency: opts.concurrency,
    dryRun: opts.dryRun,
  });
  const receipt = opts.dryRun
    ? await run()
    : await withWriterLock({
      storeIdentity: store.identity,
      channel: opts.channel,
      lockDir: opts.lockDir ? path.resolve(opts.lockDir) : undefined,
      repoRoot: ROOT,
      waitMs: opts.lockWaitMs,
      purpose: `publishing ${opts.datasetId}`,
    }, run);
  if (opts.includeManifestFiles) {
    const stored = await store.getJson(releaseKeyFor(opts.datasetId, receipt.release_id));
    if (!stored?.files?.length || stored.release_id !== receipt.release_id) {
      throw new Error(`stored release manifest does not match the active release of ${opts.datasetId}`);
    }
    receipt.manifest_files = stored.files;
  }
  emit(receipt, opts.receiptOut);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const store = openStore(opts);
  if (!store) throw new Error("specify --store-dir <dir>, --r2-api-bucket <name>, or --r2-bucket <name>");
  if (opts.showRelease) {
    await showRelease(store, opts);
    return;
  }
  await publishWithManifest(store, opts);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
