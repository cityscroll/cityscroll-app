#!/usr/bin/env node
// Build the public bounded facility-search projection from exact, verified
// CityScroll Data facility-history release bytes. The producer bytes are read
// once at build time (never fetched by a reader); their lowercase SHA-256 is
// carried as input_sha256. A missing, corrupt, unknown-schema or zero-row
// input fails unless --keep-last-good retains an existing verified artifact.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FACILITY_SEARCH_PRODUCER_URL,
  FACILITY_SEARCH_PUBLIC_PATH,
  buildFacilitySearchConsumerBytes,
} from "../capabilities/facility_search.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_FACILITY_RELEASE = "site/data/facility_history_lookup.json";
export const DEFAULT_FACILITY_SEARCH_OUT = `site/${FACILITY_SEARCH_PUBLIC_PATH}`;

function parseArgs(argv) {
  const args = { check: false, keepLastGood: false, allowMissing: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--check") args.check = true;
    else if (token === "--keep-last-good") args.keepLastGood = true;
    else if (token === "--allow-missing") args.allowMissing = true;
    else if (token === "--input") args.input = argv[++index];
    else if (token === "--out") args.out = argv[++index];
    else if (token === "--commit-sha") args.commitSha = argv[++index];
    else if (token === "--producer-url") args.producerUrl = argv[++index];
    else if (token === "--source-dir") args.sourceDir = argv[++index];
    else throw new Error(`unknown argument: ${token}`);
  }
  return args;
}

export function buildFacilitySearchArtifact({
  root = ROOT,
  inputPath = DEFAULT_FACILITY_RELEASE,
  outPath = DEFAULT_FACILITY_SEARCH_OUT,
  commitSha = process.env.GITHUB_SHA || process.env.COMMIT_SHA || "",
  producerUrl = FACILITY_SEARCH_PRODUCER_URL,
  check = false,
  keepLastGood = false,
  allowMissing = false,
} = {}) {
  const input = resolve(root, inputPath);
  const out = resolve(root, outPath);
  if (!existsSync(input)) {
    if (allowMissing) {
      if (existsSync(out) && check) return { status: "last_good", out, input_sha256: null };
      return { status: "missing_input_allowed", out, input_sha256: null };
    }
    const error = new Error(`facility history release is missing: ${input}`);
    error.code = "missing_input";
    throw error;
  }
  let consumer;
  let serialized;
  try {
    const bytes = readFileSync(input);
    const digest = createHash("sha256").update(bytes).digest("hex");
    consumer = buildFacilitySearchConsumerBytes(bytes, { buildCommit: commitSha, producerUrl });
    if (consumer.input_sha256 !== digest) throw new Error("facility release digest mismatch");
    serialized = `${JSON.stringify(consumer, null, 2)}\n`;
  } catch (error) {
    if (keepLastGood && existsSync(out)) {
      return { status: "kept_last_good", out, error: String(error?.message || error) };
    }
    throw error;
  }
  if (check) {
    if (!existsSync(out)) {
      const error = new Error(`facility search artifact is missing: ${out}`);
      error.code = "missing_output";
      throw error;
    }
    if (readFileSync(out, "utf8") !== serialized) {
      const error = new Error(`facility search artifact is stale: ${out}`);
      error.code = "stale_output";
      throw error;
    }
    return { status: "current", out, input_sha256: consumer.input_sha256, build_commit: consumer.build_commit };
  }
  mkdirSync(dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  writeFileSync(tmp, serialized);
  renameSync(tmp, out);
  return { status: "written", out, input_sha256: consumer.input_sha256, build_commit: consumer.build_commit };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = resolve(args.sourceDir || ROOT);
  const result = buildFacilitySearchArtifact({
    root,
    inputPath: args.input || DEFAULT_FACILITY_RELEASE,
    outPath: args.out || DEFAULT_FACILITY_SEARCH_OUT,
    commitSha: args.commitSha || process.env.GITHUB_SHA || process.env.COMMIT_SHA || "",
    producerUrl: args.producerUrl || FACILITY_SEARCH_PRODUCER_URL,
    check: args.check,
    keepLastGood: args.keepLastGood,
    allowMissing: args.allowMissing,
  });
  console.log(`facility search consumer: ${result.status}${result.input_sha256 ? ` input_sha256=${result.input_sha256}` : ""}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exit(1);
  });
}
