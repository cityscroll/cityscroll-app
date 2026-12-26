#!/usr/bin/env node
// Write the release each named dataset has active on a channel, as the channel
// document records it.
//
// A step that replaces a release compares its upload against this, read before
// it publishes, and not against the id a pin names. A pin records the release
// the repository last proposed. Another installed publisher, or an earlier run
// whose pull request did not merge, may have replaced that release since; an
// upload compared with the pin is then refused every night.
//
// Usage:
//   node tools/read_active_releases.mjs --r2-api-bucket <name> [--channel <name>]
//     [--token-file <path>] [--account-id <id>] --datasets <id>[,<id>...] --out <file>
//   node tools/read_active_releases.mjs --store-dir <dir> --datasets <id> --out <file>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { channelKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";
import { createCloudflareR2ApiStore, createLocalObjectStore } from "./publish_data_release.mjs";

export const ACTIVE_RELEASES_SCHEMA = "cityscroll.active_releases.v1";

// A dataset the channel does not list has no active release: null.
export async function readActiveReleases({ store, channel = "production", datasetIds }) {
  const document = await store.getJson(channelKeyFor(channel));
  if (!document) throw new Error(`channel ${channel} has no document`);
  return {
    schema: ACTIVE_RELEASES_SCHEMA,
    channel,
    datasets: Object.fromEntries(datasetIds.map((datasetId) => [
      datasetId,
      document.datasets?.[datasetId]?.release_id ?? null,
    ])),
  };
}

function valuesOf(argv, flag) {
  return argv.flatMap((arg, index) => (arg === flag ? [argv[index + 1]] : []));
}

function valueOf(argv, flag) {
  return valuesOf(argv, flag).at(-1) ?? null;
}

function storeFrom(argv, env) {
  const storeDir = valueOf(argv, "--store-dir");
  if (storeDir) return createLocalObjectStore(storeDir);
  const bucketName = valueOf(argv, "--r2-api-bucket");
  if (!bucketName) throw new Error("specify --store-dir <dir> or --r2-api-bucket <name>");
  const tokenFile = valueOf(argv, "--token-file");
  return createCloudflareR2ApiStore({
    accountId: valueOf(argv, "--account-id") || env.CLOUDFLARE_ACCOUNT_ID || null,
    bucketName,
    apiToken: tokenFile ? readFileSync(tokenFile, "utf8").trim() : (env.CLOUDFLARE_API_TOKEN || "").trim(),
  });
}

async function main(argv, env) {
  const datasetIds = String(valueOf(argv, "--datasets") || "").split(",").filter(Boolean);
  const out = valueOf(argv, "--out");
  if (!datasetIds.length) throw new Error("--datasets <id>[,<id>...] is required");
  if (!out) throw new Error("--out <file> is required");
  const active = await readActiveReleases({
    store: storeFrom(argv, env),
    channel: valueOf(argv, "--channel") || "production",
    datasetIds,
  });
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(active, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
}
