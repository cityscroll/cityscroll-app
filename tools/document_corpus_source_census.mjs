#!/usr/bin/env node
/**
 * Read-only source census adapter for the document corpus.
 *
 * Maps retained source records (publisher contract rows, attachment
 * projections) to the files and page receipts actually present in an
 * installed inventory root, so a downstream corpus census can tell which
 * records still point at an original file and observable pages. An orphaned
 * row — one whose file is gone or whose declared digest no longer matches —
 * must never count as a preserved, searchable page.
 *
 * The adapter inspects source descriptors and retained bytes only. It never
 * opens the document-reading pipeline (no OCR), never fetches a publisher,
 * and never writes anything but the report. Physical inventory, capacity
 * accounting and the hash census itself belong to the downstream consumer;
 * this report is only the sanitized, versioned source-side input to it.
 * Missing or stale receipts stay unknown; nothing is inferred from absence.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../warehouse/lib/document_processing.mjs";

export const DOCUMENT_CORPUS_SOURCE_CENSUS_SCHEMA = "cityscroll.document_corpus_source_census.v1";
export const DOCUMENT_CORPUS_SOURCE_CENSUS_INPUT_SCHEMA = "cityscroll.document_corpus_source_census_input.v1";

const USAGE = "Usage: document_corpus_source_census.mjs --input <census-input.json> [--out <json>]";

const HEX_DIGEST = /^[a-f0-9]{64}$/;
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const CREDENTIAL_SHAPE = /"(?:[^"]*(?:token|secret|password|credential|api[-_]?key|authorization)[^"]*)"\s*:|\b[a-z][a-z0-9+.-]*:\/\/[^/@\s"'\\]+:[^/@\s"'\\]+@/i;

/** A declared content digest is trustworthy only as 64 lowercase hex. */
function isHexDigest(value) {
  return typeof value === "string" && HEX_DIGEST.test(value);
}

/** A file reference anchored outside the family root (absolute or home-relative). */
function isAbsoluteReference(value) {
  return value.startsWith("/") || value.startsWith("\\") || value.startsWith("~") || DRIVE_ABSOLUTE.test(value);
}

/** A relative file reference that climbs out of the family root. */
function escapesRoot(value) {
  const normalized = path.posix.normalize(value.split("\\").join("/"));
  return normalized === ".." || normalized.startsWith("../") || normalized.includes("/../");
}

/** Any credential-shaped key or URL userinfo anywhere in the record. */
function hasCredentialShape(record) {
  return CREDENTIAL_SHAPE.test(JSON.stringify(record));
}

/** A receipt is usable only as stated: an integer page count with in-range OCR flags. */
export function validPageReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") return null;
  const count = receipt.page_count;
  if (!Number.isInteger(count) || count < 0) return null;
  const flagged = Array.isArray(receipt.ocr_required_pages) ? receipt.ocr_required_pages : [];
  if (!flagged.every((page) => Number.isInteger(page) && page >= 1 && page <= count)) return null;
  return { page_count: count, ocr_required_pages: [...new Set(flagged)].toSorted((a, b) => a - b) };
}

/** Canonical serialization, so input and inventory digests are order-independent. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).toSorted();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** Relative paths of regular files, sorted; symlinks are never followed. */
export function listRetainedFiles(root, relative = "") {
  const entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  return entries.flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listRetainedFiles(root, child);
    return entry.isFile() ? [child] : [];
  }).toSorted();
}

/** The retained inventory: one digest descriptor per file present under the root. */
export function retainedInventory(root) {
  const files = listRetainedFiles(root);
  const descriptors = new Map(files.map((file) => {
    const bytes = readFileSync(path.join(root, file));
    return [file, { sha256: sha256Hex(bytes), bytes: bytes.length }];
  }));
  return { files, descriptors };
}

/**
 * One source record against the retained inventory. Boundary violations are
 * rejected by reason; reconciliation outcomes never infer from absence.
 */
export function reconcileRecord(record, descriptors) {
  if (!record || typeof record !== "object") return { kind: "rejected", reason: "malformed_record" };
  const file = record.file ?? null;
  if (file === null) return { kind: "state", state: "unavailable" };
  if (typeof file !== "string" || isAbsoluteReference(file)) return { kind: "rejected", reason: "absolute_path" };
  if (escapesRoot(file)) return { kind: "rejected", reason: "path_escape" };
  if (hasCredentialShape(record)) return { kind: "rejected", reason: "credential" };
  const declared = record.sha256 ?? null;
  if (declared !== null && !isHexDigest(declared)) return { kind: "rejected", reason: "malformed_digest" };
  const retained = descriptors.get(file);
  if (!retained) return { kind: "state", state: "missing_file", file };
  if (declared === null) return { kind: "state", state: "present_unverified", file };
  if (retained.sha256 !== declared) return { kind: "state", state: "stale_digest", file };
  return { kind: "state", state: "resolved", file };
}

const RECORD_STATES = Object.freeze(["resolved", "present_unverified", "stale_digest", "missing_file", "unavailable"]);
const REJECTION_REASONS = Object.freeze(["absolute_path", "path_escape", "credential", "malformed_digest", "malformed_record"]);

/** A digest over a set of identifiers; the identifiers themselves stay out of the report. */
function setDigest(values) {
  const unique = [...new Set(values)].toSorted();
  return { count: unique.length, digest: sha256Hex(canonicalJson(unique)) };
}

export function censusFamily({ family, baseDir, nowMs }) {
  const records = Array.isArray(family.records) ? family.records : [];
  const root = path.resolve(baseDir, family.root ?? ".");
  let present = true;
  let inventory = { files: [], descriptors: new Map() };
  const walkStart = nowMs();
  try {
    inventory = retainedInventory(root);
  } catch {
    present = false;
  }
  const walkMs = nowMs() - walkStart;
  const reconciled = records.map((record) => ({
    record,
    outcome: reconcileRecord(record, inventory.descriptors),
  }));

  const summary = {
    family: family.family ?? null,
    revision: family.revision ?? null,
    digest: sha256Hex(canonicalJson({ family: family.family ?? null, revision: family.revision ?? null, records })),
    root: {
      present,
      retained_files: inventory.files.length,
      retained_bytes: inventory.files.reduce((total, file) => total + inventory.descriptors.get(file).bytes, 0),
      retained_digest: sha256Hex(canonicalJson(Object.fromEntries(inventory.descriptors))),
    },
    records: reconciled.length,
    with_resolvable_original: 0,
    without_resolvable_original: 0,
    with_resolvable_page_references: 0,
    without_resolvable_page_references: 0,
    by_state: Object.fromEntries(RECORD_STATES.map((state) => [state, 0])),
    rejected: 0,
    by_rejection: Object.fromEntries(REJECTION_REASONS.map((reason) => [reason, 0])),
    referenced_pages: 0,
    referenced_pages_ocr: 0,
    ocr_flagged_pages: [],
    mixed_scan_records: 0,
    unavailable_source_records: 0,
    retained_without_record: 0,
    observation_ids: setDigest(records.map((record) => record?.observation_id).filter((value) => value != null)),
    releases: setDigest(records.map((record) => record?.release).filter((value) => value != null)),
    flattened_captures: setDigest(records.map((record) => record?.flattened_capture).filter((value) => value != null)),
  };

  const rows = reconciled.map(({ record, outcome }) => ({
    outcome,
    receipt: outcome.kind === "state" && outcome.state === "resolved"
      ? validPageReceipt(record.page_receipt ?? null)
      : null,
  }));
  for (const { outcome, receipt } of rows) {
    if (outcome.kind === "rejected") {
      summary.rejected += 1;
      summary.by_rejection[outcome.reason] += 1;
      summary.without_resolvable_original += 1;
      summary.without_resolvable_page_references += 1;
      continue;
    }
    summary.by_state[outcome.state] += 1;
    if (outcome.state !== "resolved") {
      summary.without_resolvable_original += 1;
      summary.without_resolvable_page_references += 1;
      if (outcome.state === "unavailable") summary.unavailable_source_records += 1;
      continue;
    }
    summary.with_resolvable_original += 1;
    if (!receipt) {
      summary.without_resolvable_page_references += 1;
      continue;
    }
    summary.with_resolvable_page_references += 1;
    summary.referenced_pages += receipt.page_count;
    summary.referenced_pages_ocr += receipt.ocr_required_pages.length;
    if (receipt.ocr_required_pages.length > 0 && receipt.page_count > receipt.ocr_required_pages.length) {
      summary.mixed_scan_records += 1;
    }
  }
  const referencedFiles = new Set(rows
    .filter(({ outcome }) => outcome.kind === "state" && ["resolved", "present_unverified", "stale_digest"].includes(outcome.state))
    .map(({ outcome }) => outcome.file));
  summary.ocr_flagged_pages = [...new Set(rows
    .filter(({ receipt }) => receipt !== null)
    .flatMap(({ receipt }) => receipt.ocr_required_pages))]
    .toSorted((a, b) => a - b);
  summary.retained_without_record = inventory.files.filter((file) => !referencedFiles.has(file)).length;
  summary.resource_use = {
    records: reconciled.length,
    retained_files: inventory.files.length,
    walk_ms: Math.max(0, Math.round(walkMs * 1000) / 1000),
  };
  return summary;
}

/**
 * The corpus source census over a parsed input document
 * (`cityscroll.document_corpus_source_census_input.v1`).
 */
export function censusCorpusSources({
  input,
  baseDir = process.cwd(),
  now = () => new Date(),
  nowMs = () => performance.now(),
}) {
  if (!input || input.schema !== DOCUMENT_CORPUS_SOURCE_CENSUS_INPUT_SCHEMA || !Array.isArray(input.families)) {
    throw new Error(`input must be a ${DOCUMENT_CORPUS_SOURCE_CENSUS_INPUT_SCHEMA} document with a families array`);
  }
  const startMs = nowMs();
  const families = input.families.map((family) => censusFamily({ family, baseDir, nowMs }));
  const totals = {
    families: families.length,
    records: 0,
    with_resolvable_original: 0,
    without_resolvable_original: 0,
    with_resolvable_page_references: 0,
    without_resolvable_page_references: 0,
    rejected: 0,
    referenced_pages: 0,
    referenced_pages_ocr: 0,
    mixed_scan_records: 0,
    unavailable_source_records: 0,
    retained_files: 0,
    retained_without_record: 0,
  };
  for (const family of families) {
    totals.records += family.records;
    totals.with_resolvable_original += family.with_resolvable_original;
    totals.without_resolvable_original += family.without_resolvable_original;
    totals.with_resolvable_page_references += family.with_resolvable_page_references;
    totals.without_resolvable_page_references += family.without_resolvable_page_references;
    totals.rejected += family.rejected;
    totals.referenced_pages += family.referenced_pages;
    totals.referenced_pages_ocr += family.referenced_pages_ocr;
    totals.mixed_scan_records += family.mixed_scan_records;
    totals.unavailable_source_records += family.unavailable_source_records;
    totals.retained_files += family.root.retained_files;
    totals.retained_without_record += family.retained_without_record;
  }
  return {
    schema: DOCUMENT_CORPUS_SOURCE_CENSUS_SCHEMA,
    generated_at: now().toISOString(),
    input_digest: sha256Hex(canonicalJson(input)),
    families,
    totals,
    resource_use: {
      families: families.length,
      records: totals.records,
      retained_files: totals.retained_files,
      elapsed_ms: Math.max(0, Math.round((nowMs() - startMs) * 1000) / 1000),
    },
  };
}

function parseArgs(argv) {
  const options = { input: null, out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--input" && value) options.input = path.resolve(argv[++index]);
    else if (arg === "--out" && value) options.out = path.resolve(argv[++index]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.help && !options.input) throw new Error(USAGE);
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const input = JSON.parse(readFileSync(options.input, "utf8"));
  const body = `${JSON.stringify(censusCorpusSources({ input, baseDir: path.dirname(options.input) }), null, 2)}\n`;
  if (options.out) writeFileSync(options.out, body);
  else process.stdout.write(body);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
