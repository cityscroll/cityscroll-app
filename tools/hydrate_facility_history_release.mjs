#!/usr/bin/env node
// Fetch the exact public facility-history release bytes at build time and keep
// them under site/data/facility_history_lookup.json. The response bytes are
// never reserialized; provenance and the content seal are checked with the
// facility-search consumer before the bytes replace the last good copy.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FACILITY_SEARCH_PRODUCER_URL,
  buildFacilitySearchConsumerBytes,
} from "../capabilities/facility_search.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MAX_FACILITY_RELEASE_BYTES = 2_000_000;
export const DEFAULT_RELEASE_PATH = "site/data/facility_history_lookup.json";
export const RECEIPT_SCHEMA = "cityscroll.facility_history_release_input_receipt.v1";

function parseArgs(argv) {
  const args = { keepLastGood: false, offline: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--keep-last-good") args.keepLastGood = true;
    else if (token === "--offline") args.offline = true;
    else if (token === "--allow-missing") args.allowMissing = true;
    else if (token === "--source-dir") args.sourceDir = argv[++index];
    else if (token === "--origin") args.origin = argv[++index];
    else if (token === "--out") args.out = argv[++index];
    else if (token === "--receipt-out") args.receiptOut = argv[++index];
    else if (token === "--commit-sha") args.commitSha = argv[++index];
    else throw new Error(`unknown argument: ${token}`);
  }
  return args;
}

function validate(bytes, { commitSha, url }) {
  const sha = createHash("sha256").update(bytes).digest("hex");
  const consumer = buildFacilitySearchConsumerBytes(bytes, { buildCommit: commitSha, producerUrl: url });
  if (consumer.input_sha256 !== sha) throw new Error("release digest changed during validation");
  return { sha, consumer };
}

export async function hydrateFacilityHistoryRelease({
  root = ROOT,
  outPath = DEFAULT_RELEASE_PATH,
  origin = "https://api.cityscroll.org",
  commitSha = process.env.GITHUB_SHA || process.env.COMMIT_SHA || "",
  receiptOut = ".artifacts/facility-history-release-input-receipt.json",
  keepLastGood = false,
  offline = false,
  allowMissing = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const dest = resolve(root, outPath);
  const url = `${String(origin || "https://api.cityscroll.org").replace(/\/$/, "")}/data/facility_history_lookup.json`;
  const readLastGood = () => {
    if (!existsSync(dest)) return null;
    try {
      const bytes = readFileSync(dest);
      const checked = validate(bytes, { commitSha, url });
      return { bytes, ...checked };
    } catch {
      return null;
    }
  };
  let source = "last_good";
  let bytes;
  let checked;
  if (offline) {
    const local = readLastGood();
    if (!local && allowMissing) {
      return { schema: RECEIPT_SCHEMA, source: "missing", input_sha256: null, input_bytes: 0, producer_build_commit: null, producer_url: url, lookups: 0, facilities: 0 };
    }
    if (!local) throw new Error(`no verified facility history release at ${dest}`);
    ({ bytes, ...checked } = local);
    source = "local";
  } else {
    try {
      if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
      const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
      const status = Number.isInteger(response?.status) ? response.status : (response?.ok ? 200 : 0);
      if (status !== 200) throw new Error(`facility history release returned HTTP ${status}`);
      const fetched = Buffer.from(await response.arrayBuffer());
      if (fetched.length > MAX_FACILITY_RELEASE_BYTES) throw new Error("facility history release exceeds the 2,000,000 byte ceiling");
      checked = validate(fetched, { commitSha, url });
      bytes = fetched;
      source = "public_origin";
    } catch (error) {
      const local = (keepLastGood || allowMissing) ? readLastGood() : null;
      if (!local && allowMissing) {
        return { schema: RECEIPT_SCHEMA, source: "missing", input_sha256: null, input_bytes: 0, producer_build_commit: null, producer_url: url, lookups: 0, facilities: 0, error: String(error?.message || error) };
      }
      if (!local) throw error;
      bytes = local.bytes;
      checked = { sha: local.sha, consumer: local.consumer };
      source = "kept_last_good";
    }
  }
  if (!existsSync(dest) || createHash("sha256").update(readFileSync(dest)).digest("hex") !== checked.sha) {
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, dest);
  }
  const receipt = {
    schema: RECEIPT_SCHEMA,
    source,
    input_sha256: checked.sha,
    input_bytes: bytes.length,
    producer_build_commit: checked.consumer.producer_build_commit,
    producer_url: url,
    lookups: checked.consumer.lookups.length,
    facilities: checked.consumer.facilities.length,
  };
  const receiptPath = resolve(root, receiptOut);
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const receipt = await hydrateFacilityHistoryRelease({
    root: resolve(args.sourceDir || ROOT),
    outPath: args.out || DEFAULT_RELEASE_PATH,
    origin: args.origin || "https://api.cityscroll.org",
    commitSha: args.commitSha || process.env.GITHUB_SHA || process.env.COMMIT_SHA || "",
    receiptOut: args.receiptOut || ".artifacts/facility-history-release-input-receipt.json",
    keepLastGood: args.keepLastGood,
    offline: args.offline,
    allowMissing: args.allowMissing,
  });
  console.log(`facility history release: ${receipt.source} input_sha256=${receipt.input_sha256} bytes=${receipt.input_bytes}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exit(1);
  });
}
