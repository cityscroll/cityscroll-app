#!/usr/bin/env node
// Assigns test/*.test.mjs files to the site-node CI shards by measured duration.
// ci.yml runs the assignment and ops/unit_history prefetches history for it, so
// both must use this module. Stale weights affect balance only: every file is
// always assigned to exactly one shard.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SITE_NODE_SHARD_WEIGHTS_RELATIVE = "tools/site_node_shard_weights.json";
const WEIGHTS_SCHEMA = "cityscroll.site_node_shard_weights.v1";

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isDuration = (value) => Number.isFinite(value) && value >= 0;

export function loadSiteNodeShardWeights(root = ROOT) {
  const weights = JSON.parse(readFileSync(join(root, SITE_NODE_SHARD_WEIGHTS_RELATIVE), "utf8"));
  if (weights?.schema !== WEIGHTS_SCHEMA) {
    throw new Error(`unexpected site-node shard weights schema: ${weights?.schema ?? "missing"}`);
  }
  return weights;
}

export function listSiteNodeTestFiles(root = ROOT) {
  return readdirSync(join(root, "test"))
    .filter((name) => name.endsWith(".test.mjs") && !name.startsWith("."))
    .map((name) => `test/${name}`)
    .sort(byCodeUnit);
}

/**
 * Longest file first, each onto the currently lightest shard.
 * Returns one `{ shard, files, seconds }` per shard; `seconds` sums per-file
 * durations plus the reserve, so it is not wall time when files run concurrently.
 */
export function assignSiteNodeShards(files, weights, shardCount, {
  reserveFirstSeconds = weights.reserve_first_seconds,
} = {}) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new Error(`invalid shard count: ${shardCount}`);
  if (new Set(files).size !== files.length) throw new Error("site-node test files must be unique");
  if (!isDuration(reserveFirstSeconds)) throw new Error(`invalid first-shard reserve: ${reserveFirstSeconds}`);

  const weighted = files.map((file) => {
    const seconds = Object.hasOwn(weights.seconds, file) ? weights.seconds[file] : weights.default_seconds;
    if (!isDuration(seconds)) throw new Error(`invalid weight for ${file}: ${seconds}`);
    return { file, seconds };
  }).sort((a, b) => b.seconds - a.seconds || byCodeUnit(a.file, b.file));

  const shards = Array.from({ length: shardCount }, (_, index) => ({
    shard: index + 1,
    files: [],
    seconds: index === 0 ? reserveFirstSeconds : 0,
  }));
  for (const { file, seconds } of weighted) {
    const lightest = shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best));
    lightest.files.push(file);
    lightest.seconds += seconds;
  }
  for (const { shard, files: assigned } of shards) {
    if (!assigned.length) throw new Error(`site-node shard ${shard}/${shardCount} selected no test files`);
    assigned.sort(byCodeUnit);
  }
  return shards;
}

function positiveInteger(name, value) {
  if (!/^[1-9]\d*$/.test(value ?? "")) throw new Error(`--${name} must be a positive integer`);
  return Number(value);
}

function main() {
  const { values } = parseArgs({
    options: {
      shard: { type: "string" },
      "shard-count": { type: "string" },
      summary: { type: "boolean", default: false },
    },
  });
  const shardCount = positiveInteger("shard-count", values["shard-count"]);
  const shard = values.summary ? null : positiveInteger("shard", values.shard);
  if (shard > shardCount) throw new Error(`--shard ${shard} exceeds --shard-count ${shardCount}`);

  const shards = assignSiteNodeShards(listSiteNodeTestFiles(), loadSiteNodeShardWeights(), shardCount);
  const lines = values.summary
    ? shards.map(({ shard: number, files, seconds }) =>
      `shard ${number}/${shardCount}: ${files.length} files, ${seconds.toFixed(1)} predicted file-seconds${number === 1 ? " (including reserve)" : ""}`)
    : shards[shard - 1].files;
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
