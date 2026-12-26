#!/usr/bin/env node
/**
 * Builds and checks site/data/procurement_oversight_indicators.json, the pinned
 * read model behind procurement.oversight.get@1.
 *
 * The read model carries six receipt-level indicator summaries verbatim. Each
 * summary is produced upstream from a full-population replay receipt; this tool
 * never recomputes one. It pins what it is given to two content digests (the
 * receipt the summary was read from, and the summary itself) and refuses a
 * summary that does not reconcile.
 *
 * Usage:
 *   node tools/build_procurement_oversight_indicators.mjs --check
 *   node tools/build_procurement_oversight_indicators.mjs --write \
 *     --summaries <file> --generated-at <YYYY-MM-DD>
 *
 * --summaries names a JSON object keyed by indicator id, each value
 * `{ "summary": { ... }, "source_receipt_sha256": "<64 hex>" }`.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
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
export const PROCUREMENT_OVERSIGHT_MAX_BYTES = 64 * 1024;

/** SHA-256 of the summary's compact JSON, in the key order it was published with. */
export function summaryDigest(summary) {
  return createHash("sha256").update(JSON.stringify(summary)).digest("hex");
}

export function serializeProcurementOversight(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function buildProcurementOversightDocument(summaries, { generatedAt }) {
  const unknown = Object.keys(summaries || {}).filter((id) => !PROCUREMENT_OVERSIGHT_INDICATORS.includes(id));
  if (unknown.length) throw new TypeError(`undeclared indicator summaries: ${unknown.join(", ")}`);
  const document = {
    schema: PROCUREMENT_OVERSIGHT_SCHEMA,
    version: PROCUREMENT_OVERSIGHT_VERSION,
    generated_at: generatedAt,
    summaries: Object.fromEntries(PROCUREMENT_OVERSIGHT_INDICATORS.map((id) => {
      const given = summaries?.[id];
      if (!given?.summary) throw new TypeError(`indicator summary is missing: ${id}`);
      return [id, {
        summary_schema: PROCUREMENT_OVERSIGHT_SOURCES[id].summary_schema,
        source_receipt: { schema: PROCUREMENT_OVERSIGHT_SOURCES[id].receipt_schema, sha256: given.source_receipt_sha256 },
        summary_sha256: summaryDigest(given.summary),
        summary: given.summary,
      }];
    })),
  };
  return validateProcurementOversightDocument(document);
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
    const document = buildProcurementOversightDocument(JSON.parse(readFileSync(resolve(summariesPath), "utf8")), { generatedAt });
    const text = serializeProcurementOversight(document);
    const problems = checkProcurementOversightText(text);
    if (problems.length) throw new Error(problems.join("; "));
    writeFileSync(PROCUREMENT_OVERSIGHT_PATH, text);
    console.log(`procurement oversight read model written: ${PROCUREMENT_OVERSIGHT_INDICATORS.length} indicators, ${Buffer.byteLength(text)} bytes`);
    return;
  }
  if (!args.includes("--check")) throw new Error("use --check, or --write with --summaries and --generated-at");
  const problems = checkProcurementOversightText(readFileSync(PROCUREMENT_OVERSIGHT_PATH, "utf8"));
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
    return;
  }
  console.log("procurement oversight read model is current");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
