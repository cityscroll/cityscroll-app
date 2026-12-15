import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { normalizeCheckbookContractRows, sha256Json } from "./checkbook_contracts.mjs";

export const CHECKBOOK_CENSUS_ACQUISITION = "cityscroll.checkbook_census_acquisition.v1";
export const CHECKBOOK_CENSUS_CAPTURE = "cityscroll.checkbook_census_capture.v1";
export const CHECKBOOK_CONTRACTS_ENDPOINT = "https://www.checkbooknyc.com/api";
export const DOE_CENSUS_RECEIPT = ".artifacts/first-class-doe-census-receipt.json";
export const DOE_CENSUS_RULE = "cityscroll.doe_census_movement.v1";

export function writeDoeCensusReceipt(root, fields) {
  const output = join(root, DOE_CENSUS_RECEIPT);
  const temporary = `${output}.${process.pid}.tmp`;
  const receipt = {
    schema: "cityscroll.first_class_doe_census_receipt.v1",
    rule_version: DOE_CENSUS_RULE,
    ...fields,
  };
  // determinism-lint: allow write the warehouse records the completed census decision atomically
  mkdirSync(dirname(output), { recursive: true });
  // determinism-lint: allow write write only the warehouse run receipt
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`);
  // determinism-lint: allow write replace the previous census receipt
  renameSync(temporary, output);
}

function sourceKey(row) {
  const kind = String(row.vendorRecordType ?? "").trim().toLowerCase();
  if (!row.id || !["prime vendor", "sub vendor"].includes(kind)
    || (kind === "sub vendor" && !row.subVendor)) {
    throw new Error("Checkbook page has a missing source key");
  }
  if (String(row.status || "registered").trim().toLowerCase() !== "registered") {
    throw new Error(`Checkbook source status differs from registered for ${row.id}`);
  }
  return JSON.stringify([row.id, kind, kind === "sub vendor" ? row.subVendor : null]);
}

export function censusPageEvidence({ fiscal_year, offset, record_count, sha256, rows }) {
  return { fiscal_year, offset, record_count, sha256, keys: rows.map(sourceKey) };
}

export function retainCheckbookCensusEvidence(directory, evidence) {
  const body = JSON.stringify(evidence);
  const digest = createHash("sha256").update(body).digest("hex");
  const target = join(directory, `${digest}.json.gz`);
  const temporary = `${target}.${process.pid}.tmp`;
  // determinism-lint: allow write retain warehouse evidence by content digest
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // determinism-lint: allow write the evidence stays in the warehouse
  writeFileSync(temporary, gzipSync(body), { mode: 0o600 });
  // determinism-lint: allow write complete the content-addressed evidence atomically
  renameSync(temporary, target);
  return digest;
}

function coverage(pages, { fiscal_years: years, page_size: size }) {
  if (!Array.isArray(pages) || !Array.isArray(years) || !years.length
    || years.some((year, i) => !Number.isInteger(year) || (i > 0 && year <= years[i - 1]))
    || !Number.isInteger(size) || size < 1 || size > 999) {
    throw new Error("Missing Checkbook fiscal-year or page coverage evidence");
  }
  let index = 0;
  const contractIds = new Set();
  const partitions = [];
  for (const year of years) {
    const declared = pages[index]?.record_count;
    if (!Number.isSafeInteger(declared) || declared < 0) throw new Error(`Missing Checkbook FY${year} denominator`);
    const keys = new Set();
    const pageCoverage = [];
    for (let offset = 1; offset <= Math.max(1, declared); offset += size) {
      const page = pages[index++];
      const observed = Math.min(size, Math.max(0, declared - offset + 1));
      if (page?.fiscal_year !== year || page.offset !== offset || page.record_count !== declared
        || !Array.isArray(page.keys) || page.keys.length !== observed
        || !/^[a-f0-9]{64}$/.test(page.sha256)) {
        throw new Error(`Partial or unstable Checkbook page coverage for FY${year} offset ${offset}`);
      }
      for (const key of page.keys) {
        const [id, kind, subVendor] = JSON.parse(key);
        if (sourceKey({ id, vendorRecordType: kind, subVendor }) !== key || keys.has(key)) {
          throw new Error(`Unstable Checkbook source key coverage for FY${year} offset ${offset}`);
        }
        keys.add(key);
        contractIds.add(id);
      }
      pageCoverage.push({ offset, declared_rows: declared, observed_rows: observed, sha256: page.sha256 });
    }
    partitions.push({
      fiscal_year: year,
      declared_rows: declared,
      observed_rows: keys.size,
      source_keys_sha256: sha256Json([...keys].sort()),
      pages: pageCoverage,
    });
  }
  if (index !== pages.length) throw new Error("Checkbook has pages outside its declared fiscal-year coverage");
  return { partitions, contractIds };
}

export function validateCheckbookCensusCapture(capture) {
  if (capture?.schema !== CHECKBOOK_CENSUS_CAPTURE) {
    throw new Error("Invalid Checkbook census capture");
  }
  coverage(capture.pages, { fiscal_years: capture.source?.fiscal_years, page_size: capture.page_size });
}

export function verifyCheckbookCensusAcquisition(evidence) {
  const { schema, source, page_size, pages, verification_pages, rows, normalized_sha256, observed_rows } = evidence ?? {};
  if (schema !== CHECKBOOK_CENSUS_ACQUISITION || source?.endpoint !== CHECKBOOK_CONTRACTS_ENDPOINT || source.type_of_data !== "Contracts"
    || source.status !== "registered" || source.category !== "expense"
    || !Number.isFinite(Date.parse(source.started_at)) || !Number.isFinite(Date.parse(source.pulled_at))
    || !Number.isFinite(Date.parse(source.verified_at)) || Date.parse(source.verified_at) < Date.parse(source.pulled_at)
    || Date.parse(source.started_at) > Date.parse(source.pulled_at)
    || !Array.isArray(rows) || sha256Json(rows) !== normalized_sha256) {
    throw new Error("Missing or invalid registered expense Checkbook census acquisition receipt");
  }
  const query = { fiscal_years: source.fiscal_years, page_size };
  const first = coverage(pages, query);
  const second = coverage(verification_pages, query);
  const normalizedIds = new Map(rows.map((row) => [row.contract_id, row]));
  if (rows.length !== normalizedIds.size || normalizedIds.size !== first.contractIds.size
    || [...first.contractIds].some((id) => !normalizedIds.has(id))
    || first.partitions.reduce((sum, part) => sum + part.observed_rows, 0) !== observed_rows
    || first.partitions.some((part, i) => part.source_keys_sha256 !== second.partitions[i].source_keys_sha256)) {
    throw new Error("Unstable Checkbook source key coverage or ambiguous exact contract IDs");
  }
  return { source, rows: normalizedIds, coverage: first.partitions, verification: second.partitions, observed_rows, normalized_sha256 };
}

export function createCheckbookCensusAcquisition({ source, pageSize, pages, verificationPages, rawRows }) {
  const { rows } = normalizeCheckbookContractRows(rawRows);
  const evidence = {
    schema: CHECKBOOK_CENSUS_ACQUISITION,
    source,
    page_size: pageSize,
    pages,
    verification_pages: verificationPages,
    observed_rows: rawRows.length,
    normalized_sha256: sha256Json(rows),
    rows,
  };
  verifyCheckbookCensusAcquisition(evidence);
  return evidence;
}
