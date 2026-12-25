import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import {
  CHECKBOOK_CONTRACTS_ENDPOINT,
  censusPageEvidence, createCheckbookCensusAcquisition, createCheckbookCensusCapture,
  describeCheckbookIdenticalRepeats, validateCheckbookCensusCapture, verifyCheckbookCensusAcquisition,
} from "../warehouse/lib/checkbook_census_acquisition.mjs";
import { normalizeCheckbookContractRows, sha256Json } from "../warehouse/lib/checkbook_contracts.mjs";
import { verifyCapturedCensusPages } from "../warehouse/scripts/checkbook_contracts.mjs";
import { parseContractTransaction, parseContractTransactions } from "../worker/src/lib/checkbook_lifecycle.mjs";

// Fixtures only. Every row is rendered as publisher-shaped XML, because the
// census reads its source keys and row digests from the raw transaction element.
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const YEAR = 2027;
const PULLED = "2026-12-24T12:00:00.000Z";
const PAGE_SHA = "9".repeat(64);

const element = (fields) =>
  `<transaction>${Object.entries(fields).map(([tag, value]) => `<${tag}>${value}</${tag}>`).join("")}</transaction>`;

const prime = (id = "CT-ONE") => element({
  prime_contract_id: id,
  vendor_record_type: "Prime Vendor",
  prime_vendor: `Prime for ${id}`,
  prime_contracting_agency: "Department of Education",
  prime_contract_current_amount: "1000.00",
  prime_contract_start_date: "2026-01-01",
  prime_contract_registration_date: "2026-02-01",
});

const sub = ({ id = "CT-ONE", vendor = "Sub Vendor Co", reference = "SUB-001", category = "Non-M/WBE", amount = "250.00" } = {}) => element({
  prime_contract_id: id,
  vendor_record_type: "Sub Vendor",
  prime_vendor: `Prime for ${id}`,
  sub_vendor: vendor,
  sub_contract_reference_id: reference,
  sub_vendor_mwbe_category: category,
  sub_contract_current_amount: amount,
});

const pagesOf = (transactions, size) => {
  const pages = [];
  for (let i = 0; i < transactions.length; i += size) pages.push(transactions.slice(i, i + size));
  return pages;
};

const pageXml = (transactions, recordCount) =>
  `<response><status><result>success</result></status><record_count>${recordCount}</record_count>`
  + `${transactions.join("")}</response>`;

function passEvidence(transactions, size) {
  return pagesOf(transactions, size).map((page, i) => censusPageEvidence({
    fiscal_year: YEAR, offset: i * size + 1, record_count: transactions.length,
    sha256: PAGE_SHA, xml: pageXml(page, transactions.length),
  }));
}

const rawRows = (transactions) => parseContractTransactions(transactions.join(""))
  .map((row) => ({ ...row, status: "registered", sourceFiscalYears: [String(YEAR)] }));

const source = {
  endpoint: CHECKBOOK_CONTRACTS_ENDPOINT,
  type_of_data: "Contracts", status: "registered", category: "expense", fiscal_years: [YEAR],
  started_at: PULLED, pulled_at: PULLED, verified_at: PULLED,
};

// `first` is the collector's traversal; `second` is the independent verification pass.
function acquire(first, { second = first, size = first.length } = {}) {
  return createCheckbookCensusAcquisition({
    source, pageSize: size,
    pages: passEvidence(first, size),
    verificationPages: passEvidence(second, size),
    rawRows: rawRows(first),
  });
}

const noRepeats = {
  relied_on_identical_repeats: false, repeated_keys: 0, repeated_rows: 0,
  by_fiscal_year: [{ fiscal_year: YEAR, repeated_keys: 0, repeated_rows: 0 }],
};
const oneRepeat = {
  relied_on_identical_repeats: true, repeated_keys: 1, repeated_rows: 2,
  by_fiscal_year: [{ fiscal_year: YEAR, repeated_keys: 1, repeated_rows: 2 }],
};

test("the parser reads the sub-contract reference and M/WBE category; prime keys are unchanged", () => {
  const row = parseContractTransaction(sub({ reference: "SUB-014", category: "Women (Non-Minority)" }));
  assert.equal(row.subContractReferenceId, "SUB-014");
  assert.equal(row.subVendorMwbeCategory, "Women (Non-Minority)");
  const page = censusPageEvidence({
    fiscal_year: YEAR, offset: 1, record_count: 2, sha256: PAGE_SHA,
    xml: pageXml([prime(), sub({ reference: "SUB-014", category: "Women (Non-Minority)" })], 2),
  });
  assert.deepEqual(page.keys.map((key) => JSON.parse(key)), [
    ["CT-ONE", "prime vendor", null],
    ["CT-ONE", "sub vendor", "Sub Vendor Co", "SUB-014", "Women (Non-Minority)"],
  ]);
  assert.equal(page.transaction_sha256.length, 2);
  assert.notEqual(page.transaction_sha256[0], page.transaction_sha256[1]);
});

test("separate sub-contracts of one sub vendor pass once the reference is in the key", () => {
  const evidence = acquire([prime(), sub({ reference: "SUB-001" }), sub({ reference: "SUB-002" })]);
  assert.deepEqual(evidence.identical_repeats, noRepeats);
  const verified = verifyCheckbookCensusAcquisition(evidence);
  assert.equal(verified.observed_rows, 3);
  assert.equal(verified.coverage[0].identical_repeat_keys, 0);
  assert.match(describeCheckbookIdenticalRepeats(verified.identical_repeats, { verified: true }),
    /no source key repeats .*does not rely on identical repeats/);
});

test("one sub-contract listed under two M/WBE categories passes once the category is in the key", () => {
  const evidence = acquire([
    prime(), sub({ category: "Non-M/WBE" }), sub({ category: "Hispanic American" }),
  ]);
  assert.deepEqual(evidence.identical_repeats, noRepeats);
  assert.equal(verifyCheckbookCensusAcquisition(evidence).observed_rows, 3);
});

test("a byte-identical repeat passes when both passes count it the same, and the run reports it", () => {
  const transactions = [prime(), sub(), sub(), sub({ reference: "SUB-002" })];
  const evidence = acquire(transactions);
  assert.deepEqual(evidence.identical_repeats, oneRepeat);

  const verified = verifyCheckbookCensusAcquisition(evidence);
  assert.deepEqual(verified.identical_repeats, oneRepeat);
  for (const part of [verified.coverage[0], verified.verification[0]]) {
    assert.equal(part.identical_repeat_keys, 1);
    assert.equal(part.identical_repeat_rows, 2);
    // No row is removed: the partition still holds the publisher's full count.
    assert.equal(part.declared_rows, 4);
    assert.equal(part.observed_rows, 4);
  }
  assert.equal(verified.observed_rows, 4);
  assert.equal(normalizeCheckbookContractRows(rawRows(transactions)).counts.input_slices, 4);
  assert.equal(normalizeCheckbookContractRows(rawRows(transactions)).counts.subvendor_slices, 3);

  const said = describeCheckbookIdenticalRepeats(verified.identical_repeats, { verified: true });
  assert.match(said, /1 source keys repeat as byte-identical rows, 2 rows in total, all kept/);
  assert.match(said, /FY2027 1 keys\/2 rows/);
  assert.match(said, /relies on these identical repeats; both passes counted them the same/);
});

test("a byte-identical repeat fails when the two passes count it differently", () => {
  const other = sub({ reference: "SUB-002" });
  const twice = [prime(), sub(), sub(), other];
  const reason = /Unstable Checkbook source key coverage for FY2027: an identical-repeat count differs between passes/;
  // The verification pass returns the row a third time in place of another row.
  assert.throws(() => acquire(twice, { second: [prime(), sub(), sub(), sub()] }), reason);
  // The verification pass returns the row once: the first pass saw a paging overlap.
  assert.throws(() => acquire(twice, { second: [prime(), sub(), other, sub({ reference: "SUB-003" })] }), reason);
  // A repeat that appears only on the verification pass fails the same way.
  assert.throws(() => acquire([prime(), sub(), other, sub({ reference: "SUB-003" })], { second: twice }), reason);
});

test("a repeated full key whose rows differ fails closed", () => {
  const reason = /Unstable Checkbook source key coverage for FY2027 offset 1: a repeated source key has rows that are not byte-identical/;
  const differing = [prime(), sub({ amount: "250.00" }), sub({ amount: "975.00" })];
  assert.throws(() => acquire(differing), reason);
  // The first traversal alone already refuses it, before any verification pass.
  assert.throws(() => createCheckbookCensusCapture({
    source, pageSize: 3, pages: passEvidence(differing, 3), observedRows: 3,
    normalizedSha256: "0".repeat(64), rows: [],
  }), reason);
  // Whitespace inside the element is a difference: the comparison is byte for byte.
  assert.throws(() => acquire([prime(), sub(), sub().replace("</sub_vendor>", "</sub_vendor> ")]), reason);
  // Two prime rows for one contract are held to the same rule.
  assert.throws(() => acquire([prime(), prime().replace("1000.00", "2000.00")]), reason);
});

test("a byte-identical repeat split across a page boundary passes only when both passes count it the same", () => {
  const other = sub({ reference: "SUB-002" });
  const split = [prime(), sub(), sub(), other];
  const evidence = acquire(split, { size: 2 });
  assert.equal(evidence.pages.length, 2);
  assert.equal(evidence.pages[0].keys[1], evidence.pages[1].keys[0]);
  assert.equal(evidence.pages[0].transaction_sha256[1], evidence.pages[1].transaction_sha256[0]);
  assert.deepEqual(evidence.identical_repeats, oneRepeat);
  assert.equal(verifyCheckbookCensusAcquisition(evidence).observed_rows, 4);

  // Same row counts per page, but the second page no longer repeats the row.
  assert.throws(
    () => acquire(split, { size: 2, second: [prime(), sub(), other, sub({ reference: "SUB-003" })] }),
    /an identical-repeat count differs between passes/,
  );
  // A changed copy on the next page is a different row under the same key.
  assert.throws(
    () => acquire([prime(), sub(), sub({ amount: "975.00" }), other], { size: 2 }),
    /Unstable Checkbook source key coverage for FY2027 offset 3: a repeated source key has rows that are not byte-identical/,
  );
});

test("a pass that relied on identical repeats cannot be silent about it", () => {
  const evidence = acquire([prime(), sub(), sub()]);
  const reason = /Missing or mismatched Checkbook identical-repeat finding/;
  const silent = structuredClone(evidence);
  delete silent.identical_repeats;
  assert.throws(() => verifyCheckbookCensusAcquisition(silent), reason);
  assert.throws(() => verifyCheckbookCensusAcquisition({ ...evidence, identical_repeats: noRepeats }), reason);

  const capture = createCheckbookCensusCapture({
    source, pageSize: 3, pages: evidence.pages, observedRows: 3,
    normalizedSha256: evidence.normalized_sha256, rows: evidence.rows,
  });
  assert.deepEqual(capture.identical_repeats, oneRepeat);
  validateCheckbookCensusCapture(capture);
  assert.throws(() => validateCheckbookCensusCapture({ ...capture, identical_repeats: noRepeats }), reason);
  assert.match(describeCheckbookIdenticalRepeats(capture.identical_repeats),
    /stands only if the verification pass counts them the same/);
});

test("page evidence without raw transaction digests, or with an older key shape, fails closed", () => {
  const evidence = acquire([prime(), sub()]);
  const undigested = structuredClone(evidence);
  delete undigested.pages[0].transaction_sha256;
  assert.throws(() => verifyCheckbookCensusAcquisition(undigested),
    /Checkbook page evidence lacks raw transaction digests for FY2027 offset 1/);

  const olderKey = structuredClone(evidence);
  olderKey.verification_pages[0].keys[1] = JSON.stringify(["CT-ONE", "sub vendor", "Sub Vendor Co"]);
  assert.throws(() => verifyCheckbookCensusAcquisition(olderKey),
    /Unstable Checkbook source key coverage for FY2027 offset 1/);
});

test("the verification pass checks both traversals together and names the finding", async () => {
  const transactions = [prime(), sub(), sub()];
  const capture = createCheckbookCensusCapture({
    source: { ...source, verified_at: undefined },
    pageSize: 3, pages: passEvidence(transactions, 3), observedRows: 3,
    normalizedSha256: sha256Json(normalizeCheckbookContractRows(rawRows(transactions)).rows),
    rows: normalizeCheckbookContractRows(rawRows(transactions)).rows,
  });
  const publisher = globalThis.fetch;
  const serve = (page) => { globalThis.fetch = async () => new Response(pageXml(page, 3)); };
  try {
    const said = [];
    serve(transactions);
    const evidence = await verifyCapturedCensusPages(capture, {
      now: () => new Date("2026-12-24T12:05:00.000Z"), log: (line) => said.push(line),
    });
    assert.deepEqual(evidence.identical_repeats, oneRepeat);
    assert.deepEqual(verifyCheckbookCensusAcquisition(evidence).identical_repeats, oneRepeat);
    assert.equal(said.length, 1);
    assert.match(said[0], /1 source keys repeat as byte-identical rows.*both passes counted them the same/);

    serve([prime(), sub(), sub({ reference: "SUB-002" })]);
    await assert.rejects(
      verifyCapturedCensusPages(capture, { log: () => {} }),
      /an identical-repeat count differs between passes/,
    );
  } finally {
    globalThis.fetch = publisher;
  }
});

test("the collector keeps every row and names the finding in its receipt and its output", async () => {
  await withTempDir("checkbook-census-source-key", async (stage) => {
    const run = (name, transactions) => {
      const dir = join(stage, name);
      const fixture = join(stage, `${name}.json`);
      const receipt = join(dir, "receipt.json");
      const pages = Object.fromEntries(pagesOf(transactions, 2)
        .map((page, i) => [`${YEAR}:${i * 2 + 1}`, pageXml(page, transactions.length)]));
      writeFileSync(fixture, JSON.stringify({ observed_at: PULLED, pages }));
      const result = spawnSync(process.execPath, [
        "warehouse/scripts/checkbook_contracts.mjs", "--from-fixture", "--fixture", fixture,
        "--fiscal-years", String(YEAR), "--page-size", "2", "--stage-dir", dir,
        "--receipt", receipt, "--snapshot", join(dir, "normalized.json"),
      ], { cwd: ROOT, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return { result, receipt: JSON.parse(readFileSync(receipt, "utf8")) };
    };

    // The repeat falls across the page boundary, as two of the publisher's do.
    const repeated = run("repeated", [prime(), sub(), sub(), sub({ reference: "SUB-002" })]);
    assert.equal(repeated.receipt.population.api_transaction_rows, 4);
    assert.equal(repeated.receipt.population.subvendor_slices, 3);
    assert.equal(repeated.receipt.census_coverage.status, "single_pass");
    assert.deepEqual(repeated.receipt.census_coverage.identical_repeats, oneRepeat);
    assert.match(repeated.result.stdout,
      /Checkbook census finding: 1 source keys repeat as byte-identical rows, 2 rows in total, all kept \(FY2027 1 keys\/2 rows\)/);
    assert.match(repeated.result.stdout, /stands only if the verification pass counts them the same/);

    const clean = run("clean", [prime(), sub(), sub({ reference: "SUB-002" }), sub({ category: "Hispanic American" })]);
    assert.deepEqual(clean.receipt.census_coverage.identical_repeats, noRepeats);
    assert.match(clean.result.stdout, /Checkbook census finding: no source key repeats/);

    const differing = run("differing", [prime(), sub(), sub({ amount: "975.00" }), sub({ reference: "SUB-002" })]);
    assert.equal(differing.receipt.population.api_transaction_rows, 4);
    assert.equal(differing.receipt.census_coverage.status, "failed");
    assert.equal(differing.receipt.census_coverage.identical_repeats, null);
    assert.match(differing.receipt.census_coverage.reason, /a repeated source key has rows that are not byte-identical/);
    assert.match(differing.result.stderr, /Checkbook census coverage failed: .*not byte-identical/);
    assert.doesNotMatch(differing.result.stdout, /Checkbook census finding/);
  });
});
