#!/usr/bin/env node
// Acquire the Council's fiscal-year workbooks and publish a checked local build.
// Run with --check to verify a retained build without contacting the publisher.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { readDocument } from "../warehouse/lib/document_reader.mjs";
import {
  buildCouncilExpenseFunding, FUNDING_DIR, MAX_FILE_BYTES, readCouncilExpenseFunding, SOURCE_ID,
} from "./lib/council_expense_funding.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const WORKBOOKS_URL = "https://rnd.council.nyc.gov/src/assets/excelFund/";
const FIRST_YEAR = 2022;
const DEFAULT_OUT = join(ROOT, FUNDING_DIR);
const DEFAULT_CACHE = join(ROOT, ".artifacts/first-class-inputs/council-expense-funding");
const ROSTER_PATH = join(ROOT, "worker/src/data/person_hub_lookup.json");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const workbookName = (year) => `funded_disclosure_FY${year}.xlsx`;

const WORKSHEET_FIELDS = [
  ["MOCS ID#", "mocs_id"],
  ["Fiscal Year", "fiscal_year"],
  ["Source", "source"],
  ["Council Member", "council_member"],
  ["Legal Name", "legal_name"],
  ["Tax ID", "tax_id"],
  ["Status", "status"],
  ["Amount", "amount"],
  ["Agency", "agency"],
  ["Program Name", "program_name"],
  ["Purpose of Funds", "purpose"],
  ["Fiscal Conduit", "fiscal_conduit"],
  ["Fiscal Conduit EIN", "fiscal_conduit_tax_id"],
];
const FOOTER_CHECK_FIELDS = ["mocs_id", "source", "legal_name", "tax_id", "status", "agency", "council_member"];

function parseExactCents(raw, sourceRow) {
  if (raw == null || !raw.trim()) return null;
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!match) throw new Error(`worksheet row ${sourceRow} has an invalid dollar amount`);
  const [, sign, whole = "", frac1 = "", frac2 = "", expStr = "0"] = match;
  const frac = frac1 || frac2;
  const digits = `${whole}${frac}`;
  const exp = Number(expStr) - frac.length + 2;
  if (!Number.isSafeInteger(exp)) throw new Error(`worksheet row ${sourceRow} has an invalid dollar amount`);
  let cents;
  if (exp >= 0) {
    if (exp > 20 && !/^0+$/.test(digits)) throw new Error(`worksheet row ${sourceRow} has an invalid dollar amount`);
    cents = BigInt(digits) * (10n ** BigInt(exp));
  } else {
    const shift = -exp;
    const trimmed = digits.replace(/^0+/, "") || "0";
    if (trimmed === "0") {
      cents = 0n;
    } else {
      if (shift >= trimmed.length) throw new Error(`worksheet row ${sourceRow} has an invalid dollar amount`);
      const tail = trimmed.slice(trimmed.length - shift);
      if (!/^0+$/.test(tail)) throw new Error(`worksheet row ${sourceRow} has an invalid dollar amount`);
      cents = BigInt(trimmed.slice(0, trimmed.length - shift));
    }
  }
  if (sign === "-") cents = -cents;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER) || cents < BigInt(-Number.MAX_SAFE_INTEGER)) {
    throw new Error(`worksheet row ${sourceRow} has an invalid dollar amount`);
  }
  return Number(cents);
}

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

function writeValidatedWorkbook(cacheDir, filename, buffer) {
  const work = mkdtempSync(join(cacheDir, ".workbook-"));
  const candidate = join(work, filename);
  try {
    writeFileSync(candidate, buffer);
    renameSync(candidate, join(cacheDir, filename));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function publishBuild(outDir, files, { check = readCouncilExpenseFunding, remove = rmSync } = {}) {
  const parent = dirname(outDir);
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(join(parent, `.${basename(outDir)}.`));
  const staged = join(work, "staged");
  const previous = join(work, "previous");
  let published = false;
  try {
    mkdirSync(staged);
    for (const [name, bytes] of files) writeFileSync(join(staged, name), bytes);
    check(staged);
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
    if (published || !existsSync(previous)) clearWork(work, published, remove);
  }
}

/**
 * Once the new files are in place, a working folder that will not go away is
 * reported and left. On 2026-12-30 macOS answered "directory not empty" here
 * and a finished build was thrown away with it.
 */
function clearWork(work, published, remove) {
  try {
    remove(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    if (!published) throw error;
    console.error(`the Council funding files are in place; ${work} was not cleared: ${error.code || error.message}`);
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
        const reading = await readDocument({
          bytes: buffer,
          label: filename,
          cacheDir: null,
          ocr: { mode: "off" },
        });
        if (reading.kind !== "xlsx" || reading.status !== "ok" || !reading.sheets.length) {
          throw new Error(`invalid workbook: ${reading.reason || "invalid or empty XLSX worksheet"}`);
        }
        const sheet = reading.sheets[0];
        const headerIndex = sheet.rows.findIndex((cells) => cells.some((value) => value !== ""));
        if (headerIndex < 0) throw new Error("invalid workbook: invalid or empty XLSX worksheet");
        const fieldByHeader = new Map(WORKSHEET_FIELDS);
        const columns = new Map();
        for (let col = 0; col < sheet.rows[headerIndex].length; col += 1) {
          const header = sheet.rows[headerIndex][col];
          if (!fieldByHeader.has(header)) continue;
          if (columns.has(header)) throw new Error(`invalid workbook: duplicate column ${header}`);
          columns.set(header, col);
        }
        const missing = WORKSHEET_FIELDS.map(([header]) => header).filter((header) => !columns.has(header));
        const legacyMissingMocs = missing.length === 1 && missing[0] === "MOCS ID#" && (fiscalYear === 2022 || fiscalYear === 2023);
        if (missing.length && !legacyMissingMocs) {
          throw new Error(`invalid workbook: missing header(s): ${missing.sort().join(", ")}`);
        }
        const rows = [];
        let footerRows = 0;
        for (let i = headerIndex + 1; i < sheet.rows.length; i += 1) {
          const cells = sheet.rows[i];
          if (!cells.some((value) => value !== "")) continue;
          const sourceRow = i + 1;
          const row = {};
          for (const [header, field] of WORKSHEET_FIELDS) {
            const col = columns.get(header);
            const value = col === undefined ? undefined : cells[col];
            row[field] = value === undefined || value === "" ? null : value;
          }
          if (!row.fiscal_year && !FOOTER_CHECK_FIELDS.some((field) => row[field])) {
            // The publisher's accounting notes sit below the award table.
            footerRows += 1;
            continue;
          }
          if (row.fiscal_year !== String(fiscalYear)) {
            throw new Error(`invalid workbook: worksheet row ${sourceRow} has an unexpected fiscal year`);
          }
          if (footerRows) {
            throw new Error(`invalid workbook: worksheet row ${sourceRow} follows the accounting footer`);
          }
          const amount = row.amount;
          delete row.amount;
          const amountCents = parseExactCents(amount, sourceRow);
          rows.push({ ...row, fiscal_year: fiscalYear, source_row: sourceRow, amount_cents: amountCents });
        }
        if (!rows.length) throw new Error("invalid workbook: worksheet contains no awards");
        writeValidatedWorkbook(cacheDir, filename, buffer);
        const result = {
          worksheet: sheet.name,
          rows,
          footer_rows: footerRows,
          missing_mocs_id_column: legacyMissingMocs,
        };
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
