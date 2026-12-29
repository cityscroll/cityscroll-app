#!/usr/bin/env node
/*
 * Pinned real-data replay for the Worker Rust/WebAssembly modules.
 *
 * One command (`npm run replay:rust`) freezes the published contracts and
 * awards release named in ops/first-class-refresh/contracts-awards-release-pin.json
 * by content hash (read from the shared offline pin cache seeded by
 * `make seed-pins`, or fetched when CITYSCROLL_PIN_MODE=live, and verified by
 * the same code path as tools/hydrate_contracts_awards_release.mjs, then staged
 * outside the repository) and runs the two shipped Rust modules against their
 * JavaScript references over the real solicitation and contract text, offline:
 *
 *   keyword_matcher_wasm  Runs site/keyword_matcher.mjs (JavaScript reference)
 *                         and worker/src/lib/keyword_matcher_wasm over the same
 *                         documents with the committed real query list and
 *                         compares every match and every match explanation.
 *                         Zero differences is the pass condition.
 *
 *   search_index_wasm     Builds the compact inverted index from the same
 *                         documents the way tools/publish_r2_search_index.mjs
 *                         does ({family, text} delta-varint postings), runs the
 *                         committed real queries through it and through the
 *                         repository's reference keyword search over the same
 *                         records, and reports per-query counts and overlap.
 *                         The module ranks differently from the reference
 *                         search by design, so ranking never fails the run;
 *                         only a crash, a result that is not in the input, or
 *                         output that changes between two runs on the same
 *                         input fails this module.
 *
 * The JSON receipt is printed and written to a file. Exit code is non-zero
 * when any module verdict fails.
 *
 * What the replay does NOT establish (recorded in the receipt):
 *   - Behaviour inside the Workers runtime (workerd): the modules run under
 *     Node.js here, not in a deployed Worker's isolate, V8 flags, or memory
 *     ceiling.
 *   - Cost and latency under real traffic: no concurrency, no cold-start
 *     distribution, no R2/D1 reads, no billing dimensions are exercised.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { hydrateContractsAwardsRelease } from "./hydrate_contracts_awards_release.mjs";
import { encodeDocsRangeArchive } from "./publish_r2_search_index.mjs";
import {
  resolveKeywordQuery,
  searchKeywordDocuments,
} from "../site/keyword_matcher.mjs";
import { loadDefaultKeywordMatcherWasm } from "../worker/src/lib/keyword_matcher_wasm.mjs";
import { loadDefaultSearchIndexWasm } from "../worker/src/lib/search_index_wasm.mjs";
import {
  buildWasmQueryGroups,
  hydrateDocsByRange,
  openDocsRangeIndex,
} from "../worker/src/lib/search_index_r2.mjs";
import { loadManifest } from "./rust_modules.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASE_PIN_PATH = "ops/first-class-refresh/contracts-awards-release-pin.json";
export const INPUT_PIN_PATH = "test/pinned-replay/input-pin.json";
export const QUERIES_PATH = "test/pinned-replay/queries.json";
export const DEFAULT_RECEIPT_OUT = ".artifacts/pinned-replay/receipt.json";

export const RECEIPT_SCHEMA = "cityscroll.pinned_replay_receipt.v1";
export const INPUT_PIN_SCHEMA = "cityscroll.pinned_replay_input_pin.v1";
export const QUERIES_SCHEMA = "cityscroll.pinned_replay_queries.v1";

export const SEARCH_RESULT_LIMIT = 100;
const EXAMPLE_LIMIT = 10;

export const NOT_ESTABLISHED = Object.freeze([
  "Behaviour inside the Workers runtime (workerd): both modules execute under Node.js in this replay, "
    + "not inside a deployed Worker isolate, so workerd-specific V8 behaviour, isolate memory ceilings, "
    + "and WebAssembly compilation details are not exercised.",
  "Cost and latency under real traffic: the replay runs single-threaded offline with no concurrency, "
    + "no cold-start distribution, no R2 or D1 reads, and no billing dimensions, so it says nothing "
    + "about production cost or tail latency.",
]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

/* ---------------------------------------------------------------- inputs */

/** Frozen-input record derived from the release pin: names, digests, sizes. */
export function buildInputPin(releasePin) {
  const datasets = (releasePin.datasets || []).map((dataset) => ({
    dataset_id: dataset.dataset_id,
    release_id: dataset.release_id,
    files: (dataset.files || []).map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
  }));
  const flat = datasets.flatMap((dataset) => dataset.files.map((file) => ({
    dataset_id: dataset.dataset_id,
    release_id: dataset.release_id,
    path: file.path,
    sha256: file.sha256,
    bytes: file.bytes,
  })));
  const inputDigest = sha256Hex(Buffer.from(JSON.stringify(flat), "utf8"));
  return {
    schema: INPUT_PIN_SCHEMA,
    origin: releasePin.origin || null,
    datasets,
    input_digest: inputDigest,
  };
}

/** Problems between the committed input pin and the release pin (empty = in sync). */
export function verifyInputPin(releasePin, committed) {
  const expected = buildInputPin(releasePin);
  const problems = [];
  if (!committed || committed.schema !== INPUT_PIN_SCHEMA) {
    problems.push(`${INPUT_PIN_PATH} is missing or not a ${INPUT_PIN_SCHEMA} document; regenerate with --write-input-pin`);
    return problems;
  }
  if (JSON.stringify(committed.datasets) !== JSON.stringify(expected.datasets)
    || committed.input_digest !== expected.input_digest
    || committed.origin !== expected.origin) {
    problems.push(`${INPUT_PIN_PATH} is stale against ${RELEASE_PIN_PATH}; regenerate with --write-input-pin`);
  }
  return problems;
}

/** Load and validate the committed real-query list. */
export function loadReplayQueries(queriesPath = path.join(ROOT, QUERIES_PATH)) {
  const doc = readJson(queriesPath);
  if (!doc || doc.schema !== QUERIES_SCHEMA || !Array.isArray(doc.queries)) {
    throw new Error(`${QUERIES_PATH} is not a ${QUERIES_SCHEMA} document`);
  }
  const seen = new Set();
  const queries = doc.queries.map((entry, index) => {
    const query = String(entry?.query ?? "");
    if (!query) throw new Error(`${QUERIES_PATH} entry ${index} has no query text`);
    if (seen.has(query)) throw new Error(`${QUERIES_PATH} repeats query: ${query}`);
    seen.add(query);
    return {
      id: String(entry.id || `q${index}`),
      query,
      source: String(entry.source || ""),
    };
  });
  if (queries.length < 50) {
    throw new Error(`${QUERIES_PATH} carries ${queries.length} queries; the replay requires at least 50`);
  }
  return queries;
}

/* -------------------------------------------------- document derivation */

function joinText(parts) {
  return parts.filter((part) => typeof part === "string" && part.trim()).join(" ");
}

function passportContractDocument(row) {
  const id = String(row.ctr_id || row.epin || "");
  return {
    object_ref: `release:passport:${id}`,
    title: row.title || row.epin || "",
    summary: [row.agency, row.vendor].filter(Boolean).join(" · "),
    search_text: joinText([row.title, row.agency, row.vendor, row.industry, row.program, row.procurement_method, row.status]),
    source_observation_refs: [`passport:${id}`],
  };
}

function checkbookContractDocument(row) {
  const id = String(row.prime_contract_id || row.contract_id || "");
  return {
    object_ref: `release:checkbook:${id}`,
    title: row.purpose || row.prime_contract_id || "",
    summary: [row.agency, row.prime_vendor].filter(Boolean).join(" · "),
    search_text: joinText([row.purpose, row.agency, row.prime_vendor, row.industry, row.award_method, row.contract_type, row.status]),
    source_observation_refs: [`checkbook:${id}`],
  };
}

function cityRecordAwardDocument(row) {
  const id = String(row.request_id || "");
  return {
    object_ref: `release:cityrecord:${id}`,
    title: row.short_title || row.pin || "",
    summary: [row.agency_name, row.vendor_name, row.type_of_notice_description].filter(Boolean).join(" · "),
    search_text: joinText([row.short_title, row.agency_name, row.vendor_name, row.type_of_notice_description, row.pin]),
    source_observation_refs: [`notice:${id}`],
  };
}

function registeredContractDocument(row) {
  const id = String(row.prime_contract_id || "");
  return {
    object_ref: `release:registered:${id}`,
    title: row.contract_purpose || row.prime_contract_id || "",
    summary: [row.agency, row.prime_vendor].filter(Boolean).join(" · "),
    search_text: joinText([row.contract_purpose, row.agency, row.prime_vendor, row.industry, row.award_method, row.document_code]),
    source_observation_refs: [`registered:${id}`],
  };
}

function capRows(rows, limit) {
  if (!Number.isInteger(limit) || limit <= 0) return rows;
  return rows.slice(0, limit);
}

/**
 * Derive the replay document families from the hydrated release. The release
 * carries solicitation and contract text in four row populations; the
 * payments projection (agency/payee/amount groupings) carries no free-text
 * solicitation or contract fields and derives no documents.
 */
export function deriveReplayFamilies(releaseRoot, { limit = 0 } = {}) {
  const dataDir = path.join(releaseRoot, "site", "data");
  const spine = readJson(path.join(dataDir, "procurement_spine_sources.json"));
  const ocp = readJson(path.join(dataDir, "ocp_awards_warehouse_lookup.json"));

  const passportRows = capRows(spine.rows?.passport_contracts || [], limit);
  const checkbookRows = capRows(spine.rows?.checkbook_contracts || [], limit);
  const awardRows = capRows(ocp.rows || [], limit);

  const registeredRows = [];
  const registeredDir = path.join(dataDir, "analytics_registered_contracts");
  for (const name of ["shard-000.json", "shard-001.json", "shard-002.json"]) {
    const shardPath = path.join(registeredDir, name);
    if (!existsSync(shardPath)) continue;
    const shard = readJson(shardPath);
    for (const row of shard.rows || []) registeredRows.push(row);
  }
  const cappedRegistered = capRows(registeredRows, limit);

  return [
    {
      family_id: "passport_contracts",
      source: "PASSPort registered contract rows (procurement_spine_sources.json)",
      source_row_count: (spine.rows?.passport_contracts || []).length,
      documents: passportRows.map(passportContractDocument),
    },
    {
      family_id: "checkbook_contracts",
      source: "Checkbook NYC registered contract rows (procurement_spine_sources.json)",
      source_row_count: (spine.rows?.checkbook_contracts || []).length,
      documents: checkbookRows.map(checkbookContractDocument),
    },
    {
      family_id: "city_record_awards",
      source: "City Record contract award notices (ocp_awards_warehouse_lookup.json)",
      source_row_count: (ocp.rows || []).length,
      documents: awardRows.map(cityRecordAwardDocument),
    },
    {
      family_id: "registered_contracts",
      source: "Normalized Checkbook registered contracts (analytics_registered_contracts shards)",
      source_row_count: registeredRows.length,
      documents: cappedRegistered.map(registeredContractDocument),
    },
  ];
}

/* ---------------------------------------------------- comparison helpers */

function recordDifference(differences, field, example) {
  let bucket = differences[field];
  if (!bucket) {
    bucket = { count: 0, examples: [] };
    differences[field] = bucket;
  }
  bucket.count += 1;
  if (bucket.examples.length < EXAMPLE_LIMIT) bucket.examples.push(example);
}

/* ----------------------------------------------- keyword matcher module */

export function compareMatchLists(jsHits, wasmHits) {
  const problems = [];
  if (jsHits.length !== wasmHits.length) {
    problems.push(`hit count ${jsHits.length} (javascript) != ${wasmHits.length} (rust)`);
  }
  const shared = Math.min(jsHits.length, wasmHits.length);
  let firstRefDivergence = -1;
  for (let i = 0; i < shared; i += 1) {
    if (jsHits[i]?.object_ref !== wasmHits[i]?.object_ref) {
      firstRefDivergence = i;
      break;
    }
  }
  if (firstRefDivergence >= 0) {
    problems.push(
      `first result-order divergence at rank ${firstRefDivergence}: `
      + `${jsHits[firstRefDivergence]?.object_ref} (javascript) != ${wasmHits[firstRefDivergence]?.object_ref} (rust)`,
    );
  }
  return problems;
}

export function compareMatchEvidence(jsHits, wasmHits) {
  const problems = [];
  const shared = Math.min(jsHits.length, wasmHits.length);
  for (let i = 0; i < shared; i += 1) {
    const jsEvidence = JSON.stringify(jsHits[i]?.match_evidence ?? null);
    const wasmEvidence = JSON.stringify(wasmHits[i]?.match_evidence ?? null);
    if (jsEvidence !== wasmEvidence) {
      problems.push(
        `explanation divergence at rank ${i} for ${jsHits[i]?.object_ref}: `
        + `javascript ${jsEvidence.slice(0, 300)} != rust ${wasmEvidence.slice(0, 300)}`,
      );
      if (problems.length >= 3) break;
    }
  }
  return problems;
}

export function runKeywordMatcherReplay({
  documents,
  queries,
  wasmMatcher,
  jsSearch = searchKeywordDocuments,
  resolve = resolveKeywordQuery,
  onReferenceHits = null,
}) {
  const differences = {};
  const perQuery = [];
  let jsMs = 0;
  let rustMs = 0;
  let matchesCompared = 0;
  for (const entry of queries) {
    const resolved = resolve(entry.query);
    const limit = documents.length;

    const tJs = performance.now();
    const jsHits = jsSearch(documents, resolved, { limit });
    const jsElapsed = performance.now() - tJs;
    jsMs += jsElapsed;
    if (onReferenceHits) onReferenceHits(entry, jsHits);

    const tRust = performance.now();
    const wasmHits = wasmMatcher.searchKeywordDocumentsCached(documents, resolved, { limit });
    const rustElapsed = performance.now() - tRust;
    rustMs += rustElapsed;

    matchesCompared += Math.max(jsHits.length, wasmHits.length);

    const listProblems = compareMatchLists(jsHits, wasmHits);
    for (const problem of listProblems) {
      recordDifference(differences, "results", { query: entry.query, detail: problem });
    }
    const evidenceProblems = compareMatchEvidence(jsHits, wasmHits);
    for (const problem of evidenceProblems) {
      recordDifference(differences, "match_evidence", { query: entry.query, detail: problem });
    }
    perQuery.push({
      query: entry.query,
      javascript_matches: jsHits.length,
      rust_matches: wasmHits.length,
      match: listProblems.length === 0 && evidenceProblems.length === 0,
    });
  }
  const differenceCount = Object.values(differences).reduce((sum, bucket) => sum + bucket.count, 0);
  return {
    items_compared: {
      unit: "ordered match list and match explanation per query over the release documents",
      queries: queries.length,
      documents: documents.length,
      matches_compared: matchesCompared,
    },
    differences,
    run_time_ms: {
      javascript: Number(jsMs.toFixed(1)),
      rust: Number(rustMs.toFixed(1)),
    },
    per_query: perQuery,
    verdict: differenceCount === 0 ? "pass" : "fail",
  };
}

/* ------------------------------------------------- search index module */

function overlapCount(moduleRefs, referenceRefs, k) {
  const moduleSet = new Set(moduleRefs.slice(0, k));
  const referenceSet = new Set(referenceRefs.slice(0, k));
  let overlap = 0;
  for (const ref of moduleSet) {
    if (referenceSet.has(ref)) overlap += 1;
  }
  return overlap;
}

export async function runSearchIndexReplay({
  documents,
  familyIndexes,
  queries,
  adapter,
  jsSearch = searchKeywordDocuments,
  resolve = resolveKeywordQuery,
  limit = SEARCH_RESULT_LIMIT,
  // Map from query text to the object refs of every reference hit, in order,
  // as the keyword replay found them with the same resolver over the same
  // documents. A query it holds is not searched again.
  referenceRefs = null,
}) {
  const differences = {};
  const perQuery = [];
  let rustMs = 0;
  let referenceMs = 0;

  // Build the compact index the way tools/publish_r2_search_index.mjs does:
  // {family, text} rows where text is [title, summary, search_text].join(" "),
  // plus the CSRG v1 document archive the production reader hydrates through.
  const indexDocs = documents.map((doc) => ({
    family: familyIndexes.get(doc.release_family) ?? 0,
    text: [doc.title, doc.summary, doc.search_text].filter(Boolean).join(" "),
  }));
  const tBuild = performance.now();
  const indexBin = adapter.buildIndexBin(indexDocs);
  const buildMs = performance.now() - tBuild;
  adapter.loadIndexBin(indexBin);
  const { indexBytes: docsIndexBin, dataBytes: docsRecordsBin } = encodeDocsRangeArchive(documents);
  const rangeIndex = openDocsRangeIndex(docsIndexBin);
  const inputRefs = new Set(documents.map((doc) => doc.object_ref));

  for (const entry of queries) {
    const resolved = resolve(entry.query);
    const groups = buildWasmQueryGroups(resolved);
    if (!groups.length) {
      perQuery.push({
        query: entry.query,
        skipped: "no retrieval groups",
        module_results: 0,
        reference_results: 0,
        overlap_at_10: 0,
        overlap_at_100: 0,
        results_in_input: true,
      });
      continue;
    }

    let first;
    let second;
    const tRust = performance.now();
    try {
      first = adapter.queryIndex({ groups, limit });
      second = adapter.queryIndex({ groups, limit });
    } catch (error) {
      recordDifference(differences, "crash", { query: entry.query, detail: String(error?.message || error) });
      perQuery.push({ query: entry.query, crash: String(error?.message || error), results_in_input: false });
      continue;
    }
    rustMs += performance.now() - tRust;

    const docIds = Array.isArray(first?.doc_ids) ? first.doc_ids : [];
    const docIdsSecond = Array.isArray(second?.doc_ids) ? second.doc_ids : [];
    if (JSON.stringify(docIds) !== JSON.stringify(docIdsSecond)) {
      recordDifference(differences, "determinism", {
        query: entry.query,
        detail: "repeated queryIndex on the same input returned different doc_ids",
      });
    }

    let hydrated;
    try {
      hydrated = await hydrateDocsByRange(rangeIndex, docIds, async (offset, length) => (
        docsRecordsBin.subarray(offset, offset + length)
      ), { pinnedRecordsBytes: docsRecordsBin.byteLength });
    } catch (error) {
      recordDifference(differences, "result_not_in_input", {
        query: entry.query,
        detail: `document hydration failed: ${String(error?.message || error)}`,
      });
      perQuery.push({ query: entry.query, crash: String(error?.message || error), results_in_input: false });
      continue;
    }
    const moduleRefs = hydrated.documents.map((doc) => doc.object_ref);
    let resultsInInput = true;
    for (let i = 0; i < moduleRefs.length; i += 1) {
      const sourceDoc = documents[docIds[i]];
      if (!inputRefs.has(moduleRefs[i]) || !sourceDoc || sourceDoc.object_ref !== moduleRefs[i]) {
        resultsInInput = false;
        recordDifference(differences, "result_not_in_input", {
          query: entry.query,
          detail: `rank ${i} hydrated to ${moduleRefs[i]}, which is not the input document at doc id ${docIds[i]}`,
        });
      }
    }

    const tRef = performance.now();
    const referenceRefsForQuery = referenceRefs?.has(entry.query)
      ? referenceRefs.get(entry.query).slice(0, limit)
      : jsSearch(documents, resolved, { limit }).map((hit) => hit.object_ref);
    referenceMs += performance.now() - tRef;

    perQuery.push({
      query: entry.query,
      module_results: moduleRefs.length,
      module_total_hits: Number(first?.total_hits) || moduleRefs.length,
      reference_results: referenceRefsForQuery.length,
      overlap_at_10: overlapCount(moduleRefs, referenceRefsForQuery, 10),
      overlap_at_100: overlapCount(moduleRefs, referenceRefsForQuery, 100),
      results_in_input: resultsInInput,
    });
  }

  const failureCount = (differences.crash?.count || 0)
    + (differences.result_not_in_input?.count || 0)
    + (differences.determinism?.count || 0);
  return {
    items_compared: {
      unit: "query result set per query over the compact index and the reference keyword search",
      queries: queries.length,
      documents: documents.length,
      index_bin_bytes: indexBin.byteLength,
      index_bin_sha256: sha256Hex(indexBin),
      index_build_ms: Number(buildMs.toFixed(1)),
      reference_source: referenceRefs
        ? "keyword_matcher_wasm javascript reference run"
        : "reference keyword search run by this module",
    },
    differences,
    ranking_note: "The compact index ranks with BM25 while the reference search keeps document order; "
      + "overlap is reported for information only and never fails this module.",
    run_time_ms: {
      reference_javascript: Number(referenceMs.toFixed(1)),
      rust: Number(rustMs.toFixed(1)),
    },
    per_query: perQuery,
    verdict: failureCount === 0 ? "pass" : "fail",
  };
}

/* ------------------------------------------------------------- receipt */

function gitRevision(root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function moduleBinaryReceipt(root, manifest, name) {
  const entry = (manifest.modules || []).find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`rust/modules.json has no entry for ${name}`);
  const binaryPath = path.join(root, entry.binary);
  if (!existsSync(binaryPath)) throw new Error(`committed binary is missing: ${entry.binary}`);
  const bytes = readFileSync(binaryPath);
  const sha256 = sha256Hex(bytes);
  if (sha256 !== entry.sha256 || bytes.byteLength !== entry.bytes) {
    throw new Error(`committed binary ${entry.binary} differs from rust/modules.json (${sha256} != ${entry.sha256})`);
  }
  return { name, binary: entry.binary, sha256, bytes: bytes.byteLength, toolchain: entry.toolchain };
}

export function buildReceipt({
  command,
  revision,
  inputPin,
  hydration,
  limit,
  keywordModule,
  keywordReport,
  searchModule,
  searchReport,
}) {
  const modules = [
    { ...keywordModule, ...keywordReport },
    { ...searchModule, ...searchReport },
  ];
  return {
    schema: RECEIPT_SCHEMA,
    generated_at: new Date().toISOString(),
    command,
    repository: { revision },
    limit: limit > 0 ? limit : null,
    inputs: inputPin.datasets.flatMap((dataset) => dataset.files.map((file) => ({
      name: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
      dataset_id: dataset.dataset_id,
      release_id: dataset.release_id,
    }))),
    input_digest: inputPin.input_digest,
    hydration,
    modules,
    not_established: [...NOT_ESTABLISHED],
    verdict: modules.every((module) => module.verdict === "pass") ? "pass" : "fail",
  };
}

/* ----------------------------------------------------------------- CLI */

function defaultCacheRoot() {
  return process.env.PINNED_REPLAY_CACHE_DIR
    || path.join(os.homedir(), ".cache", "cityscroll", "pinned-replay");
}

function parseArgs(argv) {
  const args = {
    limit: 0,
    cacheDir: defaultCacheRoot(),
    receiptOut: path.join(ROOT, DEFAULT_RECEIPT_OUT),
    pinPath: path.join(ROOT, RELEASE_PIN_PATH),
    queriesPath: path.join(ROOT, QUERIES_PATH),
    writeInputPin: false,
    origin: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--limit") args.limit = Number(argv[++i]);
    else if (token === "--cache-dir") args.cacheDir = path.resolve(argv[++i]);
    else if (token === "--receipt-out") args.receiptOut = path.resolve(argv[++i]);
    else if (token === "--pin") args.pinPath = path.resolve(argv[++i]);
    else if (token === "--queries") args.queriesPath = path.resolve(argv[++i]);
    else if (token === "--origin") args.origin = argv[++i];
    else if (token === "--write-input-pin") args.writeInputPin = true;
    else throw new Error(`unknown argument: ${token}`);
  }
  if (!Number.isInteger(args.limit) || args.limit < 0) {
    throw new Error("--limit must be a non-negative integer");
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const releasePin = readJson(args.pinPath);
  const inputPin = buildInputPin(releasePin);

  if (args.writeInputPin) {
    const dest = path.join(ROOT, INPUT_PIN_PATH);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(inputPin, null, 2)}\n`);
    console.log(`wrote ${INPUT_PIN_PATH} (input digest ${inputPin.input_digest})`);
    return 0;
  }

  const committedInputPin = existsSync(path.join(ROOT, INPUT_PIN_PATH))
    ? readJson(path.join(ROOT, INPUT_PIN_PATH))
    : null;
  const pinProblems = verifyInputPin(releasePin, committedInputPin);
  if (pinProblems.length) {
    for (const problem of pinProblems) console.error(problem);
    return 1;
  }

  const queries = loadReplayQueries(args.queriesPath);

  // Freeze the real inputs by content hash, cached outside the repository.
  const hydration = await hydrateContractsAwardsRelease({
    root: args.cacheDir,
    pinPath: args.pinPath,
    origin: args.origin,
    disposableTree: true,
  });

  const families = deriveReplayFamilies(args.cacheDir, { limit: args.limit });
  const familyIndexes = new Map(families.map((family, index) => [family.family_id, index]));
  const documents = families.flatMap((family) => family.documents.map((doc) => ({
    ...doc,
    release_family: family.family_id,
  })));
  if (!documents.length) throw new Error("the release produced no replay documents");

  const manifest = loadManifest(ROOT);
  const keywordModule = moduleBinaryReceipt(ROOT, manifest, "keyword_matcher_wasm");
  const searchModule = moduleBinaryReceipt(ROOT, manifest, "search_index_wasm");

  const [keywordWasm, searchAdapter] = await Promise.all([
    loadDefaultKeywordMatcherWasm(),
    loadDefaultSearchIndexWasm(),
  ]);

  // The search module's reference is the same JavaScript search the keyword
  // module runs over every document, cut to its first SEARCH_RESULT_LIMIT
  // hits; reading it from that run halves the replay's time.
  const referenceRefs = new Map();
  const keywordReport = runKeywordMatcherReplay({
    documents,
    queries,
    wasmMatcher: keywordWasm,
    onReferenceHits: (entry, hits) => {
      referenceRefs.set(entry.query, hits.slice(0, SEARCH_RESULT_LIMIT).map((hit) => hit.object_ref));
    },
  });
  const searchReport = await runSearchIndexReplay({
    documents,
    familyIndexes,
    queries,
    adapter: searchAdapter,
    referenceRefs,
  });

  const receipt = buildReceipt({
    command: `node tools/pinned_replay.mjs${args.limit ? ` --limit ${args.limit}` : ""}`,
    revision: gitRevision(ROOT),
    inputPin,
    hydration: {
      cache_dir: path.resolve(args.cacheDir),
      file_count: hydration.file_count,
      bytes: hydration.bytes,
      sources: hydration.sources,
      families: families.map((family) => ({
        family_id: family.family_id,
        source: family.source,
        source_row_count: family.source_row_count,
        documents: family.documents.length,
      })),
      notes: [
        "analytics_payments.json carries agency/payee/amount groupings with no free-text "
          + "solicitation or contract fields, so it derives no replay documents; its bytes are "
          + "still fetched, digest-verified, and recorded above.",
      ],
    },
    limit: args.limit,
    keywordModule,
    keywordReport,
    searchModule,
    searchReport,
  });

  mkdirSync(path.dirname(args.receiptOut), { recursive: true });
  writeFileSync(args.receiptOut, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
  console.error(`pinned replay receipt written to ${args.receiptOut}`);
  return receipt.verdict === "pass" ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
