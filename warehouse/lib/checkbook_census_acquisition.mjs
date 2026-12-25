import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { parseContractTransaction } from "../../worker/src/lib/checkbook_lifecycle.mjs";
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

const isDigest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// A sub vendor can hold several sub-contracts under one prime contract, and the
// publisher lists a sub-contract once per M/WBE category. Both fields are part
// of the row's identity. Prime rows keep the three-part key.
function sourceKey(row) {
  const kind = String(row.vendorRecordType ?? "").trim().toLowerCase();
  if (!row.id || !["prime vendor", "sub vendor"].includes(kind)
    || (kind === "sub vendor" && !row.subVendor)) {
    throw new Error("Checkbook page has a missing source key");
  }
  if (String(row.status || "registered").trim().toLowerCase() !== "registered") {
    throw new Error(`Checkbook source status differs from registered for ${row.id}`);
  }
  if (kind === "prime vendor") return JSON.stringify([row.id, kind, null]);
  return JSON.stringify([
    row.id, kind, row.subVendor,
    String(row.subContractReferenceId ?? ""), String(row.subVendorMwbeCategory ?? ""),
  ]);
}

// Returns the contract ID of a well-formed source key, or null for anything else.
function sourceKeyContractId(key) {
  try {
    const parts = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== (parts[1] === "sub vendor" ? 5 : 3)) return null;
    const [id, vendorRecordType, subVendor, subContractReferenceId, subVendorMwbeCategory] = parts;
    const expected = sourceKey({ id, vendorRecordType, subVendor, subContractReferenceId, subVendorMwbeCategory });
    return expected === key ? id : null;
  } catch {
    return null;
  }
}

// Page evidence comes from the publisher's raw XML. Each row carries its source
// key and a digest of its raw <transaction> element, so a repeated key can be
// told apart as the same publisher row or as two different rows.
export function censusPageEvidence({ fiscal_year, offset, record_count, sha256, xml }) {
  const keys = [];
  const transaction_sha256 = [];
  for (const [element, body] of String(xml ?? "").matchAll(/<transaction>([\s\S]*?)<\/transaction>/g)) {
    keys.push(sourceKey(parseContractTransaction(body)));
    transaction_sha256.push(createHash("sha256").update(element).digest("hex"));
  }
  return { fiscal_year, offset, record_count, sha256, keys, transaction_sha256 };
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
    // Every row is kept. A key seen again is accepted here only as the same
    // publisher row, byte for byte; the caller then compares its count between passes.
    const seen = new Map();
    const keys = [];
    const pageCoverage = [];
    for (let offset = 1; offset <= Math.max(1, declared); offset += size) {
      const page = pages[index++];
      const observed = Math.min(size, Math.max(0, declared - offset + 1));
      if (page?.fiscal_year !== year || page.offset !== offset || page.record_count !== declared
        || !Array.isArray(page.keys) || page.keys.length !== observed
        || !isDigest(page.sha256)) {
        throw new Error(`Partial or unstable Checkbook page coverage for FY${year} offset ${offset}`);
      }
      const digests = page.transaction_sha256;
      if (!Array.isArray(digests) || digests.length !== observed || !digests.every(isDigest)) {
        throw new Error(`Checkbook page evidence lacks raw transaction digests for FY${year} offset ${offset}`);
      }
      for (const [row, key] of page.keys.entries()) {
        const contractId = sourceKeyContractId(key);
        if (contractId == null) {
          throw new Error(`Unstable Checkbook source key coverage for FY${year} offset ${offset}`);
        }
        const first = seen.get(key);
        if (first && first.digest !== digests[row]) {
          throw new Error(`Unstable Checkbook source key coverage for FY${year} offset ${offset}: `
            + "a repeated source key has rows that are not byte-identical");
        }
        if (first) first.count += 1;
        else seen.set(key, { digest: digests[row], count: 1 });
        keys.push(key);
        contractIds.add(contractId);
      }
      pageCoverage.push({ offset, declared_rows: declared, observed_rows: observed, sha256: page.sha256 });
    }
    const repeated = [...seen].filter(([, { count }]) => count > 1).map(([key, { count }]) => [key, count]).sort();
    partitions.push({
      fiscal_year: year,
      declared_rows: declared,
      observed_rows: keys.length,
      source_keys_sha256: sha256Json(keys.sort()),
      identical_repeat_keys: repeated.length,
      identical_repeat_rows: repeated.reduce((sum, [, count]) => sum + count, 0),
      // Which keys repeat, and how many times each: the two passes must agree on this.
      identical_repeat_counts_sha256: sha256Json(repeated),
      pages: pageCoverage,
    });
  }
  if (index !== pages.length) throw new Error("Checkbook has pages outside its declared fiscal-year coverage");
  return { partitions, contractIds, identical_repeats: identicalRepeatFinding(partitions) };
}

// The finding is part of every capture and acquisition, including when it is zero.
// `repeated_rows` counts every row under a repeated key; none are removed.
function identicalRepeatFinding(partitions) {
  const by_fiscal_year = partitions.map((part) => ({
    fiscal_year: part.fiscal_year,
    repeated_keys: part.identical_repeat_keys,
    repeated_rows: part.identical_repeat_rows,
  }));
  const repeated_keys = by_fiscal_year.reduce((sum, part) => sum + part.repeated_keys, 0);
  return {
    relied_on_identical_repeats: repeated_keys > 0,
    repeated_keys,
    repeated_rows: by_fiscal_year.reduce((sum, part) => sum + part.repeated_rows, 0),
    by_fiscal_year,
  };
}

function requireDeclaredFinding(declared, measured) {
  if (sha256Json(declared ?? null) !== sha256Json(measured)) {
    throw new Error("Missing or mismatched Checkbook identical-repeat finding");
  }
}

export function describeCheckbookIdenticalRepeats(finding, { verified = false } = {}) {
  const years = finding.by_fiscal_year
    .map((part) => `FY${part.fiscal_year} ${part.repeated_keys} keys/${part.repeated_rows} rows`).join(", ");
  if (!finding.relied_on_identical_repeats) {
    return `Checkbook census finding: no source key repeats (${years}); coverage does not rely on identical repeats.`;
  }
  return `Checkbook census finding: ${finding.repeated_keys} source keys repeat as byte-identical rows, `
    + `${finding.repeated_rows} rows in total, all kept (${years}). Coverage relies on these identical repeats; `
    + (verified ? "both passes counted them the same." : "it stands only if the verification pass counts them the same.");
}

export function createCheckbookCensusCapture({ source, pageSize, pages, observedRows, normalizedSha256, rows }) {
  return {
    schema: CHECKBOOK_CENSUS_CAPTURE,
    source,
    page_size: pageSize,
    pages,
    observed_rows: observedRows,
    normalized_sha256: normalizedSha256,
    rows,
    identical_repeats: coverage(pages, { fiscal_years: source?.fiscal_years, page_size: pageSize }).identical_repeats,
  };
}

export function validateCheckbookCensusCapture(capture) {
  if (capture?.schema !== CHECKBOOK_CENSUS_CAPTURE) {
    throw new Error("Invalid Checkbook census capture");
  }
  const first = coverage(capture.pages, { fiscal_years: capture.source?.fiscal_years, page_size: capture.page_size });
  requireDeclaredFinding(capture.identical_repeats, first.identical_repeats);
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
  const disputed = first.partitions.find((part, i) =>
    part.identical_repeat_counts_sha256 !== second.partitions[i].identical_repeat_counts_sha256);
  if (disputed) {
    throw new Error(`Unstable Checkbook source key coverage for FY${disputed.fiscal_year}: `
      + "an identical-repeat count differs between passes");
  }
  requireDeclaredFinding(evidence.identical_repeats, first.identical_repeats);
  const normalizedIds = new Map(rows.map((row) => [row.contract_id, row]));
  const declaredRows = first.partitions.reduce((sum, part) => sum + part.declared_rows, 0);
  if (rows.length !== normalizedIds.size || normalizedIds.size !== first.contractIds.size
    || [...first.contractIds].some((id) => !normalizedIds.has(id))
    || first.partitions.reduce((sum, part) => sum + part.observed_rows, 0) !== observed_rows
    || observed_rows !== declaredRows
    || first.partitions.some((part, i) => part.source_keys_sha256 !== second.partitions[i].source_keys_sha256)) {
    throw new Error("Unstable Checkbook source key coverage or ambiguous exact contract IDs");
  }
  return {
    source, rows: normalizedIds, coverage: first.partitions, verification: second.partitions,
    observed_rows, normalized_sha256, identical_repeats: first.identical_repeats,
  };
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
    identical_repeats: coverage(pages, { fiscal_years: source?.fiscal_years, page_size: pageSize }).identical_repeats,
  };
  verifyCheckbookCensusAcquisition(evidence);
  return evidence;
}
