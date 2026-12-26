#!/usr/bin/env node
/**
 * Builds and checks site/data/procurement_oversight_indicators.json, the pinned
 * read model behind procurement.oversight.get@1.
 *
 * The read model carries one summary per indicator. Each summary is produced
 * upstream from one or more full-population replay receipts; this tool never
 * recomputes one. It pins what it is given to content digests (every receipt the
 * summary was read from, and the summary itself) and refuses a summary that does
 * not reconcile.
 *
 * Usage:
 *   node tools/build_procurement_oversight_indicators.mjs --check
 *   node tools/build_procurement_oversight_indicators.mjs --check --receipts-dir <dir>
 *   node tools/build_procurement_oversight_indicators.mjs --write \
 *     --summaries <file> --generated-at <YYYY-MM-DD>
 *
 * --summaries names a JSON object keyed by indicator id, each value
 * `{ "summary": { ... }, "source_receipts": [{ "schema": "...", "sha256": "<64 hex>" }] }`
 * with one receipt per schema the indicator declares, in that order. An
 * indicator the file leaves out keeps its committed summary and digests.
 *
 * --receipts-dir names a directory of receipt files. Every pinned receipt digest
 * must be the SHA-256 of a file in it, read under the schema the pin states.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_SCHEMA,
  PROCUREMENT_OVERSIGHT_SOURCES,
  PROCUREMENT_OVERSIGHT_URL,
  PROCUREMENT_OVERSIGHT_VERSION,
  validateProcurementOversightDocument,
} from "../capabilities/procurement_oversight_projection.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PROCUREMENT_OVERSIGHT_PATH = join(ROOT, "site", PROCUREMENT_OVERSIGHT_URL);
// The whole read model stays a small committed document, never a bulk dataset.
export const PROCUREMENT_OVERSIGHT_MAX_BYTES = 192 * 1024;

/** SHA-256 of the summary's compact JSON, in the key order it was published with. */
export function summaryDigest(summary) {
  return createHash("sha256").update(JSON.stringify(summary)).digest("hex");
}

export function serializeProcurementOversight(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Pin the given summaries. `carried` is a committed read model: an indicator the
 * summaries leave out keeps the entry it has there, so one domain can be
 * refreshed without restating the others.
 */
// A pin is a receipt's schema and content digest, and nothing else of it.
function pinsOf(receipts) {
  return receipts.map(({ schema, sha256 }) => ({ schema, sha256 }));
}

export function buildProcurementOversightDocument(summaries, { generatedAt, carried = null }) {
  const unknown = Object.keys(summaries || {}).filter((id) => !PROCUREMENT_OVERSIGHT_INDICATORS.includes(id));
  if (unknown.length) throw new TypeError(`undeclared indicator summaries: ${unknown.join(", ")}`);
  const document = {
    schema: PROCUREMENT_OVERSIGHT_SCHEMA,
    version: PROCUREMENT_OVERSIGHT_VERSION,
    generated_at: generatedAt,
    summaries: Object.fromEntries(PROCUREMENT_OVERSIGHT_INDICATORS.map((id) => {
      const given = summaries?.[id];
      const source = PROCUREMENT_OVERSIGHT_SOURCES[id];
      if (!given) {
        const kept = carried?.summaries?.[id];
        if (!kept?.summary) throw new TypeError(`indicator summary is missing: ${id}`);
        if (summaryDigest(kept.summary) !== kept.summary_sha256) throw new TypeError(`carried summary no longer matches its pinned digest: ${id}`);
        // A read model written before receipts were listed names its one receipt alone.
        const receipts = kept.source_receipts || [kept.source_receipt];
        return [id, { summary_schema: source.summary_schema, source_receipts: pinsOf(receipts), summary_sha256: kept.summary_sha256, summary: kept.summary }];
      }
      if (!given.summary) throw new TypeError(`indicator summary is missing: ${id}`);
      const receipts = given.source_receipts;
      if (!Array.isArray(receipts) || receipts.length !== source.receipt_schemas.length) throw new TypeError(`${id} needs one source receipt per declared schema`);
      return [id, {
        summary_schema: source.summary_schema,
        source_receipts: pinsOf(receipts),
        summary_sha256: summaryDigest(given.summary),
        summary: given.summary,
      }];
    })),
  };
  return validateProcurementOversightDocument(document);
}

/**
 * Problems found when the pinned receipt digests are looked up among `files`,
 * a list of `{ name, bytes }`. A digest must be the SHA-256 of one file whose own
 * `schema` is the one the pin states.
 */
export function checkProcurementOversightReceipts(document, files) {
  const byDigest = new Map(files.map((file) => [sha256Hex(file.bytes), file]));
  const problems = [];
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    problems.push(...receiptProblems(id, document.summaries[id].source_receipts, byDigest));
  }
  return problems;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function receiptProblems(id, receipts, byDigest) {
  const problems = [];
  for (const receipt of receipts) {
    const file = byDigest.get(receipt.sha256);
    if (!file) {
      problems.push(`${id}: no file has the pinned digest for ${receipt.schema}`);
      continue;
    }
    let schema = null;
    try {
      schema = JSON.parse(file.bytes.toString("utf8")).schema;
    } catch {
      // A file that is not JSON has no schema to compare.
    }
    if (schema !== receipt.schema) problems.push(`${id}: ${file.name} is read under ${schema}, not ${receipt.schema}`);
  }
  return problems;
}

/** Problems with a committed read model, as plain sentences. Empty means it holds. */
export function checkProcurementOversightText(text) {
  const problems = [];
  let document;
  try {
    document = validateProcurementOversightDocument(JSON.parse(text));
  } catch (error) {
    return [String(error?.message || error)];
  }
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const entry = document.summaries[id];
    if (summaryDigest(entry.summary) !== entry.summary_sha256) problems.push(`${id}: summary no longer matches its pinned digest`);
  }
  if (serializeProcurementOversight(document) !== text) problems.push("read model is not in its canonical serialization");
  const bytes = Buffer.byteLength(text);
  if (bytes > PROCUREMENT_OVERSIGHT_MAX_BYTES) problems.push(`read model is ${bytes} bytes, above its ${PROCUREMENT_OVERSIGHT_MAX_BYTES}-byte ceiling`);
  return problems;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1] ?? null;
}

function main(args) {
  if (args.includes("--write")) {
    const summariesPath = option(args, "--summaries");
    const generatedAt = option(args, "--generated-at");
    if (!summariesPath || !generatedAt) throw new Error("--write needs --summaries <file> and --generated-at <YYYY-MM-DD>");
    const document = buildProcurementOversightDocument(JSON.parse(readFileSync(resolve(summariesPath), "utf8")), {
      generatedAt,
      carried: JSON.parse(readFileSync(PROCUREMENT_OVERSIGHT_PATH, "utf8")),
    });
    const text = serializeProcurementOversight(document);
    const problems = checkProcurementOversightText(text);
    if (problems.length) throw new Error(problems.join("; "));
    writeFileSync(PROCUREMENT_OVERSIGHT_PATH, text);
    console.log(`procurement oversight read model written: ${PROCUREMENT_OVERSIGHT_INDICATORS.length} indicators, ${Buffer.byteLength(text)} bytes`);
    return;
  }
  if (!args.includes("--check")) throw new Error("use --check, or --write with --summaries and --generated-at");
  const text = readFileSync(PROCUREMENT_OVERSIGHT_PATH, "utf8");
  const problems = checkProcurementOversightText(text);
  const receiptsDir = option(args, "--receipts-dir");
  if (receiptsDir && !problems.length) {
    const files = readdirSync(resolve(receiptsDir)).filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, bytes: readFileSync(join(resolve(receiptsDir), name)) }));
    problems.push(...checkProcurementOversightReceipts(JSON.parse(text), files));
  }
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
    return;
  }
  const receipts = PROCUREMENT_OVERSIGHT_INDICATORS.reduce((total, id) => total + PROCUREMENT_OVERSIGHT_SOURCES[id].receipt_schemas.length, 0);
  console.log(receiptsDir
    ? `procurement oversight read model is current; all ${receipts} pinned receipt digests match a receipt file`
    : "procurement oversight read model is current");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
