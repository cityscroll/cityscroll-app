#!/usr/bin/env node
// Acquire the Council's fiscal-year workbooks and publish a checked local build.
// Run with --check to verify a retained build without contacting the publisher.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  buildCouncilExpenseFunding, FUNDING_DIR, MAX_FILE_BYTES, readCouncilExpenseFunding, SOURCE_ID,
} from "./lib/council_expense_funding.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PARSER = fileURLToPath(new URL("./lib/read_council_expense_funding.py", import.meta.url));
const WORKBOOKS_URL = "https://rnd.council.nyc.gov/src/assets/excelFund/";
const FIRST_YEAR = 2022;
const DEFAULT_OUT = join(ROOT, FUNDING_DIR);
const DEFAULT_CACHE = join(ROOT, ".artifacts/first-class-inputs/council-expense-funding");
const ROSTER_PATH = join(ROOT, "worker/src/data/person_hub_lookup.json");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const workbookName = (year) => `funded_disclosure_FY${year}.xlsx`;

function configuredYears() {
  const registry = JSON.parse(readFileSync(join(ROOT, "site/data/source_contracts.json"), "utf8"));
  const contract = registry.contracts.find(({ id }) => id === SOURCE_ID);
  const endpoint = new URL(contract.endpoint);
  const newest = /\/funded_disclosure_FY(\d{4})\.xlsx$/.exec(endpoint.pathname)?.[1];
  if (!newest || Number(newest) < FIRST_YEAR || endpoint.href !== WORKBOOKS_URL + workbookName(newest)) {
    throw new Error("Council expense funding contract has an invalid workbook endpoint");
  }
  return Array.from({ length: Number(newest) - FIRST_YEAR + 1 }, (_, i) => FIRST_YEAR + i);
}

async function downloadWorkbook(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_FILE_BYTES) {
    await response.body?.cancel();
    throw new Error(`workbook download refused (HTTP ${response.status})`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_FILE_BYTES) throw new Error("downloaded workbook exceeds the file size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function acquireValidatedWorkbook(cacheDir, fiscalYear, filename, buffer) {
  const work = mkdtempSync(join(cacheDir, ".workbook-"));
  const candidate = join(work, filename);
  try {
    writeFileSync(candidate, buffer);
    const { status, stdout, stderr, error } = spawnSync("python3", [PARSER, candidate, String(fiscalYear)], {
      encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024,
    });
    if (error) throw error;
    if (status !== 0) throw new Error(`invalid workbook: ${stderr.trim()}`);
    const parsed = JSON.parse(stdout);
    renameSync(candidate, join(cacheDir, filename));
    return parsed;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function publishBuild(outDir, files) {
  const parent = dirname(outDir);
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(join(parent, `.${basename(outDir)}.`));
  const staged = join(work, "staged");
  const previous = join(work, "previous");
  let published = false;
  try {
    mkdirSync(staged);
    for (const [name, bytes] of files) writeFileSync(join(staged, name), bytes);
    readCouncilExpenseFunding(staged);
    if (existsSync(outDir)) renameSync(outDir, previous);
    try {
      renameSync(staged, outDir);
      published = true;
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, outDir);
      throw error;
    }
  } finally {
    // If rollback itself failed, preserve the previous directory for recovery.
    if (published || !existsSync(previous)) rmSync(work, { recursive: true, force: true });
  }
}

export async function refreshCouncilExpenseFunding({
  outDir = DEFAULT_OUT,
  cacheDir = DEFAULT_CACHE,
  fiscalYears,
  people,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
  timeoutMs = 20_000,
  runId,
} = {}) {
  const observedAt = now();
  const receipt = {
    schema: "cityscroll.source_acquisition_receipt.v1",
    source_id: SOURCE_ID,
    source_contract_id: SOURCE_ID,
    run_id: runId || `${SOURCE_ID}:${observedAt}`,
    observed_at: observedAt,
    status: "failed",
    clock_kind: "acquisition",
    publisher_clock_basis: null,
    publisher_updated_at: null,
    content_hash: null,
    retained_fiscal_years: [],
    failed_fiscal_years: [],
  };
  try {
    fiscalYears ??= configuredYears();
    people ??= JSON.parse(readFileSync(ROSTER_PATH, "utf8"));
    if (!Object.keys(people.by_person_id || {}).length) throw new Error("empty Council roster");
    mkdirSync(cacheDir, { recursive: true });
    const workbooks = [];
    const failures = [];
    for (const fiscalYear of [...fiscalYears].sort((a, b) => a - b)) {
      const filename = workbookName(fiscalYear);
      const url = WORKBOOKS_URL + filename;
      try {
        const buffer = await downloadWorkbook(url, fetchImpl, timeoutMs);
        const result = acquireValidatedWorkbook(cacheDir, fiscalYear, filename, buffer);
        workbooks.push({ fiscalYear, filename, url, bytes: buffer.length, sha256: digest(buffer), ...result });
      } catch (error) {
        if (existsSync(join(cacheDir, filename))) receipt.retained_fiscal_years.push(fiscalYear);
        receipt.failed_fiscal_years.push(fiscalYear);
        failures.push(`FY ${fiscalYear}: ${error.message}`);
      }
    }
    if (failures.length) throw new Error(failures.join(" | "));
    const built = buildCouncilExpenseFunding({ workbooks, people, observedAt });
    publishBuild(outDir, built.files);
    receipt.status = "succeeded";
    receipt.content_hash = digest(JSON.stringify(built.manifest.files.map(({ fiscal_year, sha256 }) => [fiscal_year, sha256])));
    receipt.source_row_count = built.manifest.rows;
    return { manifest: built.manifest, receipt };
  } catch (error) {
    receipt.failure_code = receipt.failed_fiscal_years.length ? "workbook_acquisition_failed" : "build_failed";
    receipt.failure_message = error.message.slice(0, 300);
    error.receipt = receipt;
    throw error;
  }
}

function writeReceipt(out, receipt) {
  if (!out || !receipt) return;
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
}

async function main() {
  const { values } = parseArgs({ options: {
    check: { type: "boolean" },
    out: { type: "string", default: DEFAULT_OUT },
    "cache-dir": { type: "string", default: DEFAULT_CACHE },
    "receipt-out": { type: "string" },
  } });
  if (values.check) {
    const { manifest } = readCouncilExpenseFunding(values.out);
    const expected = configuredYears();
    if (JSON.stringify(manifest.files.map((file) => file.fiscal_year)) !== JSON.stringify(expected)) {
      throw new Error("Council expense funding manifest does not cover the configured fiscal years");
    }
    console.log(`Council expense funding verified: ${manifest.rows} awards across ${manifest.files.length} workbooks`);
    return;
  }
  let result;
  try {
    result = await refreshCouncilExpenseFunding({
      outDir: values.out, cacheDir: values["cache-dir"],
      runId: process.env.GITHUB_RUN_ID ? `${SOURCE_ID}:${process.env.GITHUB_RUN_ID}:${process.env.GITHUB_RUN_ATTEMPT}` : null,
    });
  } catch (error) {
    writeReceipt(values["receipt-out"], error.receipt);
    throw error;
  }
  writeReceipt(values["receipt-out"], result.receipt);
  console.log(JSON.stringify({
    awards: result.manifest.rows,
    dollars: result.manifest.dollars,
    files: result.manifest.files.length,
    unresolved: result.manifest.unresolved,
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
