#!/usr/bin/env node
/**
 * Keep every City Clerk lobbying filing (NYC Open Data fmf3-knd8) with all
 * sixteen published columns.
 *
 *   node tools/build_lobbying_filings.mjs                 read the source and rebuild
 *   node tools/build_lobbying_filings.mjs --check         verify the files on disk
 *   node tools/build_lobbying_filings.mjs --out <dir>     write somewhere else
 *   node tools/build_lobbying_filings.mjs --filings-only omit the award link companion
 *   node tools/build_lobbying_filings.mjs --receipt-out <file>
 *                                                         also write this run's
 *                                                         source-health observation
 *
 * The rows read are compared with the source's own count. A difference, an
 * unreadable page or an oversized file exits non-zero and leaves the previous
 * output in place.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  INDEX_FILE,
  LOBBYING_FILINGS_DIR,
  MANIFEST_FILE,
  MANIFEST_SCHEMA,
  MAX_FILE_BYTES,
  refreshLobbyingFilings,
} from "./lib/lobbying_filings.mjs";

import {
  acquireVendorAwardNames,
  buildVerifiedLinkArtifact,
  LINKS_FILE,
} from "./build_lobbying_vendor_links.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = { check: false, outDir: path.join(ROOT, LOBBYING_FILINGS_DIR), receiptOut: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--check") out.check = true;
    else if (argv[i] === "--filings-only") out.filingsOnly = true;
    else if (argv[i] === "--out") out.outDir = path.resolve(argv[++i]);
    else if (argv[i] === "--receipt-out") out.receiptOut = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return out;
}

/** Findings for an output directory; empty when every listed file matches. */
export function checkLobbyingFilingsDir(outDir) {
  const manifestPath = path.join(outDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) return [`missing ${MANIFEST_FILE}`];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const findings = [];
  if (manifest.schema !== MANIFEST_SCHEMA) findings.push(`unexpected manifest schema ${manifest.schema}`);
  if (manifest.rows_read !== manifest.source_row_count) findings.push("rows read differ from the source row count");
  let filings = 0;
  const links = manifest.client_vendor_links;
  if ((links && links.path !== LINKS_FILE) || (!links && existsSync(path.join(outDir, LINKS_FILE)))) {
    findings.push("invalid client vendor link manifest entry");
  }
  const files = [manifest.index, ...(manifest.shards || [])];
  if (links?.path === LINKS_FILE) files.push(links);
  for (const file of files) {
    const target = path.join(outDir, file?.path || "");
    if (!file?.path || !existsSync(target)) {
      findings.push(`missing ${file?.path || "(unnamed file)"}`);
      continue;
    }
    const bytes = readFileSync(target);
    if (bytes.length > MAX_FILE_BYTES) findings.push(`${file.path} exceeds the file size limit`);
    if (bytes.length !== file.bytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      findings.push(`${file.path} does not match the manifest`);
    }
    if (file.path !== INDEX_FILE && file.path !== LINKS_FILE) filings += file.filings || 0;
  }
  if (filings !== manifest.filings_kept) findings.push("shard filing counts differ from the manifest total");
  const superseded = manifest.repeated_filing_check?.rows_superseded;
  if (manifest.filings_kept + superseded !== manifest.rows_read) {
    findings.push("filings kept plus superseded repeats differ from the rows read");
  }
  return findings;
}

function writeReceipt(file, receipt) {
  if (!file || !receipt) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    const findings = checkLobbyingFilingsDir(args.outDir);
    if (findings.length) {
      for (const finding of findings) console.error(finding);
      process.exit(1);
    }
    console.log("lobbying_filings ok");
    return;
  }
  try {
    const { manifest, receipt } = await refreshLobbyingFilings({
      outDir: args.outDir,
      buildVendorLinks: args.filingsOnly ? undefined : async (clients) =>
        buildVerifiedLinkArtifact({ clients, sources: await acquireVendorAwardNames() }),
      runId: process.env.GITHUB_RUN_ID ? `lobbying-filings-refresh:${process.env.GITHUB_RUN_ID}` : null,
    });
    writeReceipt(args.receiptOut, receipt);
    console.log(JSON.stringify({
      source_row_count: manifest.source_row_count,
      filings_kept: manifest.filings_kept,
      report_year_range: manifest.report_year_range,
      client_count: manifest.client_count,
      repeated_pairs: manifest.repeated_filing_check.repeated_pairs,
      rows_superseded: manifest.repeated_filing_check.rows_superseded,
      target_coverage: manifest.target_coverage,
      client_vendor_links: manifest.client_vendor_links?.links,
      largest_file_bytes: Math.max(manifest.index.bytes, ...manifest.shards.map((shard) => shard.bytes)),
    }));
  } catch (error) {
    writeReceipt(args.receiptOut, error.receipt);
    console.error(`lobbying filings refresh failed; the previous output is unchanged: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
