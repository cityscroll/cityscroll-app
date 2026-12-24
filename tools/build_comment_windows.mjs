#!/usr/bin/env node
/**
 * Build immutable comment-window pages from a verified City Record input.
 *
 * The Worker never calls this. A short, stale, or partial source does not
 * replace the active generation. Scheduled refresh reads the pinned bulk
 * receipt and withholds activation when that receipt cannot cover the
 * required issue date.
 *
 * Row order is the verified page order. Content hashes follow that order.
 * Callers do not sort here; a second pass over the same rows keeps the hash.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { measureCommentWindow, summarizeCommentWindows } from "../warehouse/lib/comment_windows.mjs";
import { buildCommentWindowHistory } from "../warehouse/lib/comment_window_history.mjs";

export const RUN_SCHEMA = "cityscroll.comment_window_run_receipt.v1";
export const MANIFEST_SCHEMA = "cityscroll.comment_window_manifest.v1";
export const INPUT_SCHEMA = "cityscroll.comment_window_input_receipt.v1";
export const COVERAGE_FROM = "2025-05-21";
export const REQUIRED_COVERAGE_THROUGH = "2026-12-16";
export const PAGE_LIMIT = 100;
export const ANCHOR_REQUEST_IDS = Object.freeze([
  "20260916002",
  "20260916030",
  "20261015016",
  "20261204021",
  "20261204022",
  "20261204024",
]);
export const REQUIRED_COLUMNS = Object.freeze([
  "request_id",
  "start_date",
  "agency_name",
  "type_of_notice_description",
  "section_name",
  "pin",
  "vendor_name",
  "contract_amount",
  "additional_description_1",
]);

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PINNED_RECEIPT = "warehouse/receipts/proof/city-record_bulk_latest.json";
const DAY_RE = /^(\d{4}-\d{2}-\d{2})/;

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function civilDay(value) {
  const match = DAY_RE.exec(String(value || "").trim());
  return match ? match[1] : null;
}

function canonical(value) {
  return JSON.stringify(value);
}

function pushUnique(reasons, reason) {
  for (let index = 0; index < reasons.length; index += 1) {
    if (reasons[index] === reason) return reasons;
  }
  reasons.push(reason);
  return reasons;
}

export function contentHash(records) {
  const body = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    body.push({
      request_id: record.request_id,
      input_digest: record.input_digest,
      disposition: record.disposition,
      publication_day: record.publication?.publication_day || null,
      deadline_day: record.deadline?.day || null,
      interval_days: record.interval?.days ?? null,
    });
  }
  return sha256Hex(canonical(body));
}

function readJsonPage(path) {
  const bytes = readFileSync(path);
  const parsed = JSON.parse(bytes.toString("utf8"));
  const records = Array.isArray(parsed) ? parsed : parsed.rows;
  if (!Array.isArray(records)) throw new Error("page JSON must be a row array");
  return { bytes, records };
}

function jsonPageNames(names) {
  const out = [];
  for (let index = 0; index < names.length; index += 1) {
    if (names[index].endsWith(".json")) out.push(names[index]);
  }
  return out;
}

export function loadInputBundle(dir) {
  const receiptPath = join(dir, "receipt.json");
  const receiptBytes = readFileSync(receiptPath);
  const receipt = JSON.parse(receiptBytes.toString("utf8"));
  const pageDir = join(dir, "pages");
  const files = existsSync(pageDir) ? jsonPageNames(readdirSync(pageDir)) : [];
  return { receipt, receiptBytes, files, pageDir };
}

function rowMissingColumn(record) {
  for (let index = 0; index < REQUIRED_COLUMNS.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(record, REQUIRED_COLUMNS[index])) return true;
  }
  return false;
}

function absorbRows(rows, seen) {
  let next = seen;
  let duplicate = false;
  let missingColumn = false;
  const kept = [];
  for (let index = 0; index < rows.length; index += 1) {
    const record = rows[index];
    if (rowMissingColumn(record)) missingColumn = true;
    const id = String(record.request_id || "");
    const token = `\n${id}\n`;
    if (!id || next.includes(token)) duplicate = true;
    else {
      next += token;
      kept.push(record);
    }
  }
  return { seen: next, duplicate, missingColumn, kept };
}

function jsonCount(names) {
  let count = 0;
  for (let index = 0; index < names.length; index += 1) {
    if (names[index].endsWith(".json")) count += 1;
  }
  return count;
}

function appendRows(target, kept) {
  for (let index = 0; index < kept.length; index += 1) target.push(kept[index]);
  return target;
}

export function validateInputBundle(bundle, { requiredThrough = REQUIRED_COVERAGE_THROUGH } = {}) {
  const reasons = [];
  const receipt = bundle.receipt || {};
  if (receipt.schema !== INPUT_SCHEMA) pushUnique(reasons, "bad_input_schema");
  const cutoff = civilDay(receipt.source_cutoff);
  if (!cutoff) pushUnique(reasons, "missing_source_cutoff");
  else if (cutoff < requiredThrough) pushUnique(reasons, "stale_source_cutoff");
  const declared = Array.isArray(receipt.pages) ? receipt.pages : null;
  if (!declared || !declared.length) pushUnique(reasons, "partial_page_set");
  if (declared && jsonCount(bundle.files) !== declared.length) pushUnique(reasons, "partial_page_set");
  let seen = "\n";
  let rowCount = 0;
  let inputBytes = bundle.receiptBytes?.length || 0;
  const rows = [];
  if (declared && jsonCount(bundle.files) === declared.length) {
    for (let index = 0; index < declared.length; index += 1) {
      const page = declared[index];
      const path = join(bundle.pageDir, page.name);
      if (!existsSync(path)) {
        pushUnique(reasons, "partial_page_set");
        continue;
      }
      const loaded = readJsonPage(path);
      inputBytes += loaded.bytes.length;
      if (page.sha256 !== sha256Hex(loaded.bytes)) pushUnique(reasons, "bad_page_hash");
      if (page.row_count !== loaded.records.length) pushUnique(reasons, "partial_page_set");
      const absorbed = absorbRows(loaded.records, seen);
      seen = absorbed.seen;
      if (absorbed.duplicate) pushUnique(reasons, "duplicate_join");
      if (absorbed.missingColumn) pushUnique(reasons, "missing_required_column");
      appendRows(rows, absorbed.kept);
      rowCount += loaded.records.length;
    }
  }
  if (Number.isInteger(receipt.row_count) && rowCount && receipt.row_count !== rowCount) pushUnique(reasons, "partial_page_set");
  return {
    ok: reasons.length === 0,
    hold_reasons: reasons,
    source_cutoff: cutoff,
    rows,
    input_bytes: inputBytes,
    row_count: rowCount,
  };
}

export function eligibleRows(rows, cutoff) {
  const out = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const day = civilDay(row.start_date);
    const section = String(row.section_name || "");
    if (!day || day < COVERAGE_FROM || day > cutoff) continue;
    if (section !== "Public Comment on Contract Awards") continue;
    out.push(row);
  }
  return out;
}

export function measureRows(rows, { vintage, observedAt }) {
  const out = [];
  for (let index = 0; index < rows.length; index += 1) {
    out.push(measureCommentWindow(rows[index], { vintage, observedAt }));
  }
  return out;
}

function findRecord(records, id) {
  for (let index = 0; index < records.length; index += 1) {
    if (records[index].request_id === id) return records[index];
  }
  return null;
}

export function anchorReport(records) {
  const recovered = [];
  const missing = [];
  for (let index = 0; index < ANCHOR_REQUEST_IDS.length; index += 1) {
    const id = ANCHOR_REQUEST_IDS[index];
    const record = findRecord(records, id);
    if (!record || record.disposition !== "measured") missing.push(id);
    else {
      recovered.push({
        request_id: id,
        publication_day: record.publication?.publication_day || null,
        deadline_day: record.deadline?.day || null,
        interval_days: record.interval?.days ?? null,
        agency_name: record.agency_name,
      });
    }
  }
  return {
    status: missing.length ? "blocked" : "recovered",
    recovered,
    missing,
  };
}

function observationsFor(rows, observedAt) {
  const observations = [];
  for (let index = 0; index < rows.length; index += 1) {
    observations.push({ observed_at: observedAt, notice: rows[index] });
  }
  return observations;
}

function pageRecords(records) {
  const pages = [];
  for (let index = 0; index < records.length; index += PAGE_LIMIT) {
    const slice = records.slice(index, index + PAGE_LIMIT);
    const body = `${canonical(slice)}\n`;
    const bytes = Buffer.from(body);
    pages.push({
      index: pages.length,
      name: `page-${String(pages.length).padStart(4, "0")}.json`,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      count: slice.length,
      request_id_min: slice[0]?.request_id || null,
      request_id_max: slice[slice.length - 1]?.request_id || null,
      body,
    });
  }
  return pages;
}

export function buildGeneration(rows, options = {}) {
  const started = performance.now();
  const vintage = options.vintage || options.sourceCutoff;
  const observedAt = options.observedAt || `${options.asOf || vintage}T00:00:00.000Z`;
  const selected = eligibleRows(rows, options.sourceCutoff);
  const records = measureRows(selected, { vintage, observedAt });
  const summary = summarizeCommentWindows(records);
  const anchors = anchorReport(records);
  const pages = pageRecords(records);
  let history = { confirmed_chain_count: 0, unresolved_match_count: 0 };
  if (options.reconcileHistory !== false) {
    const reduced = buildCommentWindowHistory(observationsFor(selected, observedAt), { asOf: observedAt });
    history = {
      confirmed_chain_count: reduced.summary?.confirmed_chain_count || 0,
      unresolved_match_count: reduced.summary?.unresolved_match_count || 0,
    };
  }
  const listed = [];
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    listed.push({
      index: page.index,
      name: page.name,
      sha256: page.sha256,
      bytes: page.bytes,
      count: page.count,
      request_id_min: page.request_id_min,
      request_id_max: page.request_id_max,
    });
  }
  const manifest = {
    schema: MANIFEST_SCHEMA,
    vintage,
    source_cutoff: options.sourceCutoff,
    coverage_from: COVERAGE_FROM,
    required_through: options.requiredThrough || REQUIRED_COVERAGE_THROUGH,
    content_sha256: contentHash(records),
    page_count: pages.length,
    notice_count: records.length,
    pages: listed,
    by_agency_month: summary.by_agency_month,
    notice_counts: summary.notice_counts,
    history,
    anchor_requests: anchors,
  };
  return {
    records,
    pages,
    manifest,
    summary,
    anchors,
    runtime_ms: Math.round((performance.now() - started) * 1000) / 1000,
  };
}

function writeGeneration(dir, generation) {
  mkdirSync(join(dir, "pages"), { recursive: true });
  let pageBytes = 0;
  for (let index = 0; index < generation.pages.length; index += 1) {
    const page = generation.pages[index];
    writeFileSync(join(dir, "pages", page.name), page.body);
    pageBytes += page.bytes;
  }
  const manifestBytes = Buffer.from(`${canonical(generation.manifest)}\n`);
  writeFileSync(join(dir, "manifest.json"), manifestBytes);
  writeFileSync(join(dir, "records.json"), `${canonical(generation.records)}\n`);
  return { manifest_bytes: manifestBytes.length, page_bytes: pageBytes };
}

function readActive(outDir) {
  const manifestPath = join(outDir, "active", "manifest.json");
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

export function publishCandidate(outDir, generation, { activate, holdReasons, blockingDiscrepancy, inputBytes, asOf, mode }) {
  const candidateDir = join(outDir, "candidate");
  const sizes = writeGeneration(candidateDir, generation);
  const prior = readActive(outDir);
  const receipt = {
    schema: RUN_SCHEMA,
    as_of: asOf,
    mode,
    activated: false,
    prior_vintage: prior?.vintage || null,
    vintage: generation.manifest.vintage,
    source_cutoff: generation.manifest.source_cutoff,
    required_through: generation.manifest.required_through,
    hold_reasons: holdReasons,
    blocking_discrepancy: blockingDiscrepancy,
    content_sha256: generation.manifest.content_sha256,
    notice_count: generation.manifest.notice_count,
    by_agency_month: generation.manifest.by_agency_month,
    anchor_requests: generation.anchors,
    history: generation.manifest.history,
    runtime_ms: generation.runtime_ms,
    input_bytes: inputBytes,
    manifest_bytes: sizes.manifest_bytes,
    page_bytes: sizes.page_bytes,
    page_count: generation.manifest.page_count,
  };
  if (activate) {
    const priorDir = join(outDir, "prior");
    if (prior) {
      mkdirSync(priorDir, { recursive: true });
      writeFileSync(join(priorDir, "manifest.json"), `${canonical(prior)}\n`);
    }
    const activeDir = join(outDir, "active");
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(join(activeDir, "manifest.json"), readFileSync(join(candidateDir, "manifest.json")));
    receipt.activated = true;
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "run-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

export function rowsFromGeneration(dir) {
  const recordsPath = join(dir, "records.json");
  if (!existsSync(recordsPath)) return [];
  return JSON.parse(readFileSync(recordsPath, "utf8"));
}

function replaceRow(rows, incoming) {
  const id = String(incoming.request_id);
  const out = [];
  let replaced = false;
  for (let index = 0; index < rows.length; index += 1) {
    if (!replaced && String(rows[index].request_id) === id) {
      out.push(incoming);
      replaced = true;
    } else out.push(rows[index]);
  }
  if (!replaced) out.push(incoming);
  return out;
}

export function overlayRows(baseRows, deltaRows) {
  let rows = baseRows;
  for (let index = 0; index < deltaRows.length; index += 1) rows = replaceRow(rows, deltaRows[index]);
  return rows;
}

export function readPinnedRelease(root = ROOT) {
  const absolute = join(root, PINNED_RECEIPT);
  if (!existsSync(absolute)) {
    return { ok: false, hold_reasons: ["missing_pinned_receipt"], receipt_path: PINNED_RECEIPT };
  }
  const bytes = readFileSync(absolute);
  const receipt = JSON.parse(bytes.toString("utf8"));
  const cutoff = civilDay(receipt?.raw?.snapshot_profile?.start_date_max);
  const snapshot = receipt?.parquet?.parquet_path?.match(/snapshot_date=(\d{4}-\d{2}-\d{2})/)?.[1]
    || civilDay(receipt?.observed_at);
  const parquetPath = receipt?.parquet?.parquet_path || null;
  return {
    ok: true,
    receipt_path: PINNED_RECEIPT,
    input_bytes: bytes.length,
    source_cutoff: cutoff,
    as_of: snapshot,
    parquet_path: parquetPath,
    parquet_present: parquetPath ? existsSync(join(root, parquetPath)) : false,
    parquet_sha256: receipt?.parquet?.parquet_sha256 || null,
    row_count: receipt?.parquet?.row_count || null,
  };
}

function copyAnchors() {
  const missing = [];
  for (let index = 0; index < ANCHOR_REQUEST_IDS.length; index += 1) missing.push(ANCHOR_REQUEST_IDS[index]);
  return missing;
}

export function evaluatePinnedRelease(pin, { asOf, requiredThrough = REQUIRED_COVERAGE_THROUGH } = {}) {
  const started = performance.now();
  const reasons = [];
  if (!pin?.ok) {
    const listed = pin?.hold_reasons || ["missing_pinned_receipt"];
    for (let index = 0; index < listed.length; index += 1) pushUnique(reasons, listed[index]);
  }
  if (pin?.ok && asOf && pin.as_of && asOf !== pin.as_of) pushUnique(reasons, "as_of_does_not_match_pinned_release");
  if (pin?.ok && (!pin.source_cutoff || pin.source_cutoff < requiredThrough)) pushUnique(reasons, "stale_source_cutoff");
  if (pin?.ok && !pin.parquet_present) pushUnique(reasons, "pinned_extract_absent");
  if (pin?.ok) pushUnique(reasons, "verified_page_set_absent");
  const blocking = reasons.includes("stale_source_cutoff")
    ? `Pinned City Record coverage ends ${pin.source_cutoff || "unknown"}, before ${requiredThrough}.`
    : (reasons.length ? "Pinned City Record release cannot activate a comment-window generation." : null);
  return {
    schema: RUN_SCHEMA,
    as_of: asOf || pin?.as_of || null,
    mode: "pinned_release",
    activated: false,
    prior_vintage: null,
    vintage: null,
    source_cutoff: pin?.source_cutoff || null,
    required_through: requiredThrough,
    hold_reasons: reasons,
    blocking_discrepancy: blocking,
    anchor_requests: {
      status: "blocked",
      recovered: [],
      missing: copyAnchors(),
    },
    input_bytes: pin?.input_bytes || 0,
    parquet_present: Boolean(pin?.parquet_present),
    runtime_ms: Math.round((performance.now() - started) * 1000) / 1000,
  };
}

function holdList(items) {
  const reasons = [];
  for (let index = 0; index < items.length; index += 1) pushUnique(reasons, items[index]);
  return reasons;
}

export function runBundle(dir, outDir, options = {}) {
  const bundle = loadInputBundle(dir);
  const validation = validateInputBundle(bundle, options);
  const prior = readActive(outDir);
  if (!validation.ok) {
    const receipt = {
      schema: RUN_SCHEMA,
      as_of: options.asOf || null,
      mode: options.mode || "full",
      activated: false,
      prior_vintage: prior?.vintage || null,
      vintage: prior?.vintage || null,
      source_cutoff: validation.source_cutoff,
      required_through: options.requiredThrough || REQUIRED_COVERAGE_THROUGH,
      hold_reasons: validation.hold_reasons,
      blocking_discrepancy: "Input bundle failed verification. The active generation was left unchanged.",
      anchor_requests: { status: "blocked", recovered: [], missing: copyAnchors() },
      input_bytes: validation.input_bytes,
      runtime_ms: 0,
    };
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "run-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    return receipt;
  }
  let rows = validation.rows;
  if (options.mode === "incremental") {
    const priorNotices = existsSync(join(outDir, "active", "source-rows.json"))
      ? JSON.parse(readFileSync(join(outDir, "active", "source-rows.json"), "utf8"))
      : [];
    rows = overlayRows(priorNotices, validation.rows);
  }
  const generation = buildGeneration(rows, {
    sourceCutoff: validation.source_cutoff,
    asOf: options.asOf || validation.source_cutoff,
    vintage: validation.source_cutoff,
    requiredThrough: options.requiredThrough,
    reconcileHistory: options.mode !== "incremental",
  });
  const problems = [];
  let blocking = null;
  const requireAnchors = options.requireAnchors !== false;
  if (requireAnchors && generation.anchors.status !== "recovered") {
    problems.push("anchor_requests_missing");
    blocking = `Missing verified notices: ${generation.anchors.missing.join(", ")}.`;
  }
  if (generation.manifest.page_count !== generation.pages.length) problems.push("partial_page_set");
  const receipt = publishCandidate(outDir, generation, {
    activate: problems.length === 0,
    holdReasons: holdList(problems),
    blockingDiscrepancy: blocking,
    inputBytes: validation.input_bytes,
    asOf: options.asOf || validation.source_cutoff,
    mode: options.mode || "full",
  });
  if (receipt.activated) {
    writeFileSync(join(outDir, "active", "source-rows.json"), `${canonical(rows)}\n`);
    writeFileSync(join(outDir, "active", "records.json"), readFileSync(join(outDir, "candidate", "records.json")));
  }
  return receipt;
}

function blankRow(row) {
  return {
    request_id: row.request_id ?? "",
    start_date: row.start_date ?? "",
    agency_name: row.agency_name ?? "",
    type_of_notice_description: row.type_of_notice_description ?? "",
    section_name: row.section_name ?? "",
    pin: row.pin ?? "",
    vendor_name: row.vendor_name ?? "",
    contract_amount: row.contract_amount ?? "",
    additional_description_1: row.additional_description_1 ?? "",
    additional_description_2: row.additional_description_2 ?? "",
    additional_description_3: row.additional_description_3 ?? "",
  };
}

function blankRows(rows) {
  const out = [];
  for (let index = 0; index < rows.length; index += 1) out.push(blankRow(rows[index]));
  return out;
}

function latestDay(rows, current) {
  let cutoff = current;
  for (let index = 0; index < rows.length; index += 1) {
    const day = civilDay(rows[index].start_date);
    if (day && (!cutoff || day > cutoff)) cutoff = day;
  }
  return cutoff;
}

export async function acquireVerifiedBundle(outDir, { fetchImpl = globalThis.fetch, pageSize = 500, delayMs = 500 } = {}) {
  const where = `section_name='Public Comment on Contract Awards' AND start_date>='${COVERAGE_FROM}T00:00:00.000'`;
  const pages = [];
  const pageDir = join(outDir, "pages");
  mkdirSync(pageDir, { recursive: true });
  let offset = 0;
  let cutoff = null;
  let rowCount = 0;
  for (;;) {
    const url = new URL("https://data.cityofnewyork.us/resource/dg92-zbpx.json");
    url.searchParams.set("$select", REQUIRED_COLUMNS.join(","));
    url.searchParams.set("$where", where);
    url.searchParams.set("$order", "start_date,request_id");
    url.searchParams.set("$limit", String(pageSize));
    url.searchParams.set("$offset", String(offset));
    const response = await fetchImpl(url, {
      headers: {
        accept: "application/json",
        "user-agent": "CityScrollWarehouse/0.3 (+https://cityscroll.org; comment window coverage)",
      },
    });
    if (!response.ok) throw new Error(`City Record page failed with status ${response.status}`);
    const fetched = await response.json();
    if (!Array.isArray(fetched) || !fetched.length) break;
    const rows = blankRows(fetched);
    const name = `page-${String(pages.length + 1).padStart(4, "0")}.json`;
    const body = Buffer.from(`${canonical(rows)}\n`);
    writeFileSync(join(pageDir, name), body);
    pages.push({ name, sha256: sha256Hex(body), row_count: rows.length });
    cutoff = latestDay(rows, cutoff);
    rowCount += rows.length;
    offset += rows.length;
    if (rows.length < pageSize) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  const receipt = {
    schema: INPUT_SCHEMA,
    dataset_id: "dg92-zbpx",
    coverage_from: COVERAGE_FROM,
    source_cutoff: cutoff,
    page_count: pages.length,
    row_count: rowCount,
    pages,
    required_columns: REQUIRED_COLUMNS,
  };
  writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function printReceipt(receipt) {
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

function takeArg(argv, index) {
  const token = argv[index];
  if (!token || !token.startsWith("--")) return null;
  const key = token.slice(2);
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) return { key, value: "true", skip: 1 };
  return { key, value: next, skip: 2 };
}

function argValue(pairs, key) {
  for (let index = 0; index < pairs.length; index += 1) {
    if (pairs[index].key === key) return pairs[index].value;
  }
  return undefined;
}

function hasArg(pairs, key) {
  return argValue(pairs, key) !== undefined;
}

async function main(argv) {
  const pairs = [];
  for (let index = 0; index < argv.length;) {
    const taken = takeArg(argv, index);
    if (!taken) break;
    pairs.push({ key: taken.key, value: taken.value });
    index += taken.skip;
  }
  if (hasArg(pairs, "scheduled") || (hasArg(pairs, "as-of") && !hasArg(pairs, "input") && !hasArg(pairs, "acquire"))) {
    const pin = readPinnedRelease(ROOT);
    const receipt = evaluatePinnedRelease(pin, { asOf: argValue(pairs, "as-of") || pin.as_of });
    printReceipt(receipt);
    return 0;
  }
  if (hasArg(pairs, "acquire")) {
    const out = argValue(pairs, "out");
    if (!out) throw new Error("--acquire requires --out");
    await acquireVerifiedBundle(out);
    const built = runBundle(out, join(out, "generation"), {
      asOf: argValue(pairs, "as-of"),
      mode: "full",
      requireAnchors: true,
    });
    printReceipt(built);
    return built.activated ? 0 : 2;
  }
  if (hasArg(pairs, "input")) {
    const input = argValue(pairs, "input");
    const out = argValue(pairs, "out") || join(input, "generation");
    const built = runBundle(input, out, {
      asOf: argValue(pairs, "as-of"),
      mode: argValue(pairs, "mode") || "full",
      requireAnchors: !hasArg(pairs, "allow-missing-anchors"),
    });
    printReceipt(built);
    return built.activated ? 0 : 2;
  }
  throw new Error("Pass --scheduled, --as-of, --input, or --acquire");
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === entry) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
