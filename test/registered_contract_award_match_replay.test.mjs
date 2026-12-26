/**
 * The pinned replay of the City Record match on registered contracts: the
 * rule that counted only award notices published from 2025-01-01, against the
 * rule that counts every award notice with a PIN.
 *
 * The committed receipt is checked against the pin and its own totals on every
 * run. Where the pinned files are on the machine (the replay cache, or a
 * checkout whose data files are the pinned release) the replay itself runs and
 * must give the committed receipt. Nothing here fetches.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AWARDS_DATASET,
  PIN_PATH,
  RECEIPT_PATH,
  RECEIPT_SCHEMA,
  REGISTERED_DATASET,
  ROOT,
  comparable,
  compareAwardMatchRules,
  readPin,
  replayPinnedInputs,
} from "../tools/replay_registered_contract_award_match.mjs";

const receipt = JSON.parse(readFileSync(path.join(ROOT, RECEIPT_PATH), "utf8"));
const { datasets } = readPin();
const pinnedFiles = [REGISTERED_DATASET, AWARDS_DATASET].flatMap((id) => datasets[id].files);
const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

function holdsPinnedFiles(root) {
  return pinnedFiles.every((file) => {
    const target = path.join(root, file.path);
    return existsSync(target) && statSync(target).size === file.bytes
      && createHash("sha256").update(readFileSync(target)).digest("hex") === file.sha256;
  });
}

test("the two rules differ only on award notices published before 2025", () => {
  const contracts = [
    { prime_contract_id: "CT-2024-NOTICE", pin: "06924N0032001", prime_vendor: "Example Services Inc", original_registered_amount: 1000, registration_fiscal_year: 2025, document_code: "CT1" },
    { prime_contract_id: "CT-2026-NOTICE", pin: "81626W0003001", prime_vendor: "Another Vendor LLC", original_registered_amount: 2000, registration_fiscal_year: 2026, document_code: "CT1" },
    { prime_contract_id: "CT-NO-NOTICE", pin: "82724W0022001", registration_fiscal_year: 2025, document_code: "CT1" },
    { prime_contract_id: "CT-NO-PIN", registration_fiscal_year: 2025, document_code: "CT1" },
  ];
  const awards = [
    { request_id: "20240724119", start_date: "2024-07-30 00:00:00", pin: "06924N0032001", vendor_name: "Example Services, Inc.", contract_amount: "1000" },
    { request_id: "20260108004", start_date: "2026-01-14 00:00:00", pin: "81626W0003001", vendor_name: "Somebody Else", contract_amount: "5" },
    { request_id: "20260108005", start_date: "2026-01-14 00:00:00", pin: "", vendor_name: "No PIN Published" },
  ];
  const report = compareAwardMatchRules(contracts, awards);
  assert.deepEqual(report.before.buckets, { exact: 1, none: 2, cannot_evaluate_missing_pin: 1 });
  assert.deepEqual(report.after.buckets, { exact: 2, none: 1, cannot_evaluate_missing_pin: 1 });
  assert.deepEqual(report.differences.by_change, { "none to exact": 1 });
  assert.deepEqual(report.differences.by_latest_award_notice_publication, { "2024-07-01 to 2024-12-31": 1 });
  assert.equal(report.differences.examples["2024-07-01 to 2024-12-31"][0].prime_contract_id, "CT-2024-NOTICE");
  assert.deepEqual(report.vendor_or_amount_agreement.newly_exact, { contracts: 1, agreeing: 1 });
  assert.deepEqual(report.vendor_or_amount_agreement.exact_under_both_rules, { contracts: 1, agreeing: 0 });
  assert.equal(report.compared.award_notices_with_a_pin, 2);
  assert.equal(report.verdict, "pass");
});

test("the committed receipt names the pinned inputs and its counts add up", () => {
  assert.equal(receipt.schema, RECEIPT_SCHEMA);
  assert.equal(receipt.inputs.pin, PIN_PATH);
  assert.deepEqual(receipt.inputs.registered_contracts.files, datasets[REGISTERED_DATASET].files);
  assert.deepEqual(receipt.inputs.award_notices.files, datasets[AWARDS_DATASET].files);
  for (const file of pinnedFiles) assert.match(file.sha256, /^[a-f0-9]{64}$/, file.path);

  const { compared, before, after, differences } = receipt;
  assert.equal(compared.contracts, receipt.inputs.registered_contracts.rows);
  assert.equal(compared.award_notices, receipt.inputs.award_notices.rows);
  assert.equal(total(before.buckets), compared.contracts);
  assert.equal(total(after.buckets), compared.contracts);
  assert.equal(total(receipt.published_file.buckets), compared.contracts);

  // Every difference is a contract that gained a match; none lost one.
  assert.deepEqual(Object.keys(differences.by_change), ["none to exact"]);
  assert.ok(differences.contracts > 0);
  assert.equal(after.buckets.exact, before.buckets.exact + differences.contracts);
  assert.equal(after.buckets.none, before.buckets.none - differences.contracts);
  assert.equal(after.buckets.cannot_evaluate_missing_pin, before.buckets.cannot_evaluate_missing_pin);
  assert.equal(differences.with_an_award_notice_the_previous_rule_counted, 0);
  assert.equal(differences.on_a_pin_shorter_than_eight_characters, 0);
  for (const split of ["by_latest_award_notice_publication", "by_registration_fiscal_year", "by_document_code"]) {
    assert.equal(total(differences[split]), differences.contracts, split);
  }
  assert.equal(receipt.vendor_or_amount_agreement.newly_exact.contracts, differences.contracts);
  assert.equal(receipt.vendor_or_amount_agreement.exact_under_both_rules.contracts, before.buckets.exact);
  assert.equal(receipt.verdict, "pass");
  assert.ok(receipt.does_not_establish.length > 0);
});

test("the replay on the pinned files gives the committed receipt", (t) => {
  const roots = [
    process.env.PINNED_REPLAY_CACHE_DIR,
    path.join(os.homedir(), ".cache", "cityscroll", "pinned-replay"),
    ROOT,
  ].filter(Boolean);
  const root = roots.find(holdsPinnedFiles);
  if (!root) {
    t.skip("the pinned files are not on this machine; node tools/replay_registered_contract_award_match.mjs fetches them by hash");
    return;
  }
  assert.deepEqual(comparable(replayPinnedInputs(root)), comparable(receipt));
});
