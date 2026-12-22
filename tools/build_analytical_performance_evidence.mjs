#!/usr/bin/env node
/** Build AP-10's source-bounded public performance-evidence coverage.

 * The scheduled refresh workspace does not keep this document in Git. When
 * the registered-contract projection is in the workspace the builder writes a
 * fresh document. Otherwise it copies the release the public data plane is
 * serving, and accepts those bytes only when the response digest matches.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PERFORMANCE_EVIDENCE_ANALYTICAL_PROJECTION_URL,
  PERFORMANCE_EVIDENCE_SOURCE_COVERAGE,
  assertNoPerformanceOverclaim,
  projectPerformanceEvidenceCoverage,
} from "../site/analytical_performance_evidence.mjs";
import { readAnalyticalProjectionDocument } from "./lib/analytical_projection_io.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PERFORMANCE_EVIDENCE_DATASET_ID = "analytics-performance-evidence";
export const PERFORMANCE_EVIDENCE_SCHEMA = "cityscroll.analytics_performance_evidence.v1";
export const SERVED_PERFORMANCE_EVIDENCE_RECEIPT_SCHEMA = "cityscroll.served_performance_evidence_receipt.v1";
export const DEFAULT_SERVED_ORIGIN = "https://cityscroll.org";
const RELATIVE_OUTPUT = `site/${PERFORMANCE_EVIDENCE_ANALYTICAL_PROJECTION_URL}`;
const RELATIVE_CONTRACTS = "site/data/analytics_registered_contracts.json";
const RELATIVE_EVIDENCE = "site/data/performance_evidence_sources.json";

function workspaceRoot(sourceDir) {
  return sourceDir ? resolve(sourceDir) : ROOT;
}

function defaultContracts(sourceDir) {
  return resolve(workspaceRoot(sourceDir), RELATIVE_CONTRACTS);
}

function defaultEvidence(sourceDir) {
  return resolve(workspaceRoot(sourceDir), RELATIVE_EVIDENCE);
}

function defaultOutput(sourceDir) {
  return resolve(workspaceRoot(sourceDir), RELATIVE_OUTPUT);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function usageError(message) {
  const error = new Error(message);
  error.code = "usage";
  return error;
}

function dataError(message) {
  const error = new Error(message);
  error.code = "data_condition";
  return error;
}

function args(argv) {
  let check = false;
  let restoreServed = false;
  let disposableTree = false;
  let help = false;
  let contracts;
  let evidence;
  let output;
  let sourceDir;
  let origin;
  let receiptOut;
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--check") check = true;
    else if (key === "--restore-served") restoreServed = true;
    else if (key === "--disposable-tree") disposableTree = true;
    else if (key === "--help" || key === "-h") help = true;
    else if (key === "--contracts") contracts = argv[++i];
    else if (key === "--evidence") evidence = argv[++i];
    else if (key === "--output") output = argv[++i];
    else if (key === "--source-dir") sourceDir = argv[++i];
    else if (key === "--origin") origin = argv[++i];
    else if (key === "--receipt-out") receiptOut = argv[++i];
    else throw usageError(`unknown argument: ${key}`);
  }
  const result = {};
  if (check) result.check = true;
  if (restoreServed) result.restoreServed = true;
  if (disposableTree) result.disposableTree = true;
  if (help) result.help = true;
  if (sourceDir !== undefined) result.sourceDir = sourceDir ? resolve(sourceDir) : sourceDir;
  if (contracts !== undefined) result.contracts = contracts ? resolve(contracts) : contracts;
  if (evidence !== undefined) result.evidence = evidence ? resolve(evidence) : evidence;
  if (output !== undefined) result.output = output ? resolve(output) : output;
  if (origin !== undefined) result.origin = origin;
  if (receiptOut !== undefined) result.receiptOut = receiptOut;
  return result;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function headerGet(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name);
  return found ? String(headers[found]) : "";
}

/**
 * Copy the performance-evidence document the data plane currently serves.
 *
 * The response is accepted only when the data plane served it, the release id
 * names this dataset, and the entity tag equals the SHA-256 of the body.
 */
export async function restoreServedPerformanceEvidence({
  root,
  origin = DEFAULT_SERVED_ORIGIN,
  disposableTree = false,
  fetchImpl = globalThis.fetch,
  receiptOut = null,
} = {}) {
  if (!disposableTree) {
    throw usageError("restoring served performance evidence requires --disposable-tree");
  }
  if (!root) throw usageError("source dir is required");
  const base = String(origin || DEFAULT_SERVED_ORIGIN).replace(/\/$/, "");
  let response;
  try {
    response = await fetchImpl(`${base}/data/analytics_performance_evidence.json`, {
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw dataError(`served performance evidence is unreadable: ${error?.message || error}`);
  }
  const status = Number.isInteger(response?.status) ? response.status : (response?.ok ? 200 : 0);
  const body = status === 200
    ? Buffer.from(typeof response.arrayBuffer === "function" ? await response.arrayBuffer() : (response.body || []))
    : Buffer.alloc(0);
  if (status !== 200) throw dataError(`served performance evidence returned HTTP ${status || "no response"}`);
  const plane = headerGet(response.headers, "x-cityscroll-data-plane").toLowerCase();
  if (plane !== "r2" && plane !== "r2-group-head") {
    throw dataError("served performance evidence was not served by the data plane");
  }
  const release = headerGet(response.headers, "x-cityscroll-data-release");
  if (!release.startsWith(`${PERFORMANCE_EVIDENCE_DATASET_ID}@`) || release === `${PERFORMANCE_EVIDENCE_DATASET_ID}@`) {
    throw dataError(`served performance evidence release ${release || "(missing)"} is not a ${PERFORMANCE_EVIDENCE_DATASET_ID} release`);
  }
  const digest = sha256(body);
  const etag = headerGet(response.headers, "etag").replace(/^W\//, "");
  if (etag !== `"${digest}"`) {
    throw dataError("served performance evidence digest does not match the response");
  }
  let payload;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    throw dataError("served performance evidence is not JSON");
  }
  if (payload?.schema !== PERFORMANCE_EVIDENCE_SCHEMA) {
    throw dataError(`served performance evidence schema ${payload?.schema || "(missing)"} is not ${PERFORMANCE_EVIDENCE_SCHEMA}`);
  }
  const output = defaultOutput(root);
  const previous = existsSync(output) ? readFileSync(output) : null;
  const action = previous && previous.equals(body) ? "current" : "restored";
  if (action === "restored") {
    mkdirSync(dirname(output), { recursive: true });
    const staging = `${output}.hydrate-${process.pid}`;
    rmSync(staging, { force: true });
    writeFileSync(staging, body);
    renameSync(staging, output);
  }
  const receipt = {
    schema: SERVED_PERFORMANCE_EVIDENCE_RECEIPT_SCHEMA,
    origin: base,
    release,
    sha256: digest,
    bytes: body.length,
    action,
    output: RELATIVE_OUTPUT,
  };
  if (receiptOut) {
    const receiptPath = resolve(root, receiptOut);
    mkdirSync(dirname(receiptPath), { recursive: true });
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  }
  return receipt;
}

function rowsFrom(payload) {
  return Array.isArray(payload) ? payload : Array.isArray(payload?.rows) ? payload.rows : [];
}

function build({ contracts, evidence, output, sourceDir, check = false } = {}) {
  contracts = contracts || defaultContracts(sourceDir);
  evidence = evidence || defaultEvidence(sourceDir);
  output = output || defaultOutput(sourceDir);
  const contractPayload = readAnalyticalProjectionDocument(contracts);
  const evidencePayload = existsSync(evidence) ? readJson(evidence) : { rows: [] };
  const projection = projectPerformanceEvidenceCoverage(
    rowsFrom(contractPayload),
    rowsFrom(evidencePayload),
    {
      generated_at: contractPayload.generated_at || null,
      snapshot_date: contractPayload.snapshot_date || null,
      source_coverage: evidencePayload.source_coverage || PERFORMANCE_EVIDENCE_SOURCE_COVERAGE,
    },
  );
  projection.inputs = {
    registered_contract_projection: "site/data/analytics_registered_contracts.json",
    accepted_evidence_rows: rowsFrom(evidencePayload).length,
    evidence_input: evidence === defaultEvidence(sourceDir) ? RELATIVE_EVIDENCE : evidence,
  };
  assertNoPerformanceOverclaim(projection);
  mkdirSync(dirname(output), { recursive: true });
  const serialized = `${JSON.stringify(projection, null, 2)}\n`;
  if (check) {
    const current = readFileSync(output, "utf8");
    if (current !== serialized) throw new Error(`stale analytical performance evidence projection: ${output}`);
  } else {
    writeFileSync(output, serialized);
  }
  return projection;
}

export { build };

async function main(argv = process.argv.slice(2)) {
  const parsed = args(argv);
  if (parsed.help) {
    console.log("Usage: node tools/build_analytical_performance_evidence.mjs [--source-dir path] [--contracts path] [--evidence path] [--output path] [--check] [--restore-served --disposable-tree --origin url]");
    return;
  }
  if (parsed.restoreServed) {
    const receipt = await restoreServedPerformanceEvidence({
      root: workspaceRoot(parsed.sourceDir),
      origin: parsed.origin || DEFAULT_SERVED_ORIGIN,
      disposableTree: parsed.disposableTree,
      receiptOut: parsed.receiptOut || null,
    });
    console.log(`served performance evidence ${receipt.action} ${receipt.release}`);
    return;
  }
  const projection = build(parsed);
  console.log(`${parsed.check ? "analytical performance evidence current" : "wrote analytical performance evidence"}: contracts=${projection.rows.length}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exit(error?.code === "usage" ? 2 : error?.code === "data_condition" ? 3 : 1);
  });
}
