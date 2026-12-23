import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildContractCeilingUse, CONTRACT_CEILING_USE_RECEIPT_SCHEMA, CONTRACT_CEILING_USE_SCHEMA, readContractCeilingUse,
} from "../capabilities/contract_ceiling_use.mjs";

const TOOL = fileURLToPath(new URL("../tools/contract_ceiling_use.mjs", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("../tools/test_network.cjs", import.meta.url));
const INPUT = "procurement_spine_sources.json";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const cli = (...args) => spawnSync(process.execPath, ["--require", NO_NETWORK, TOOL, ...args], { encoding: "utf8" });

function checkbook(contract_id, extra = {}) {
  return {
    contract_id, prime_contract_id: contract_id, status: "registered", contract_version: "1",
    agency: "Example Agency", prime_vendor: "=Example", award_method: "Example method", document_code: "CT1",
    current: 50, original: 50, spent: 0, start: "2026-01-01", end: "2026-04-01", registered: "2026-03-02",
    ...extra,
  };
}

function passport(contract_id, current_amount) {
  return { contract_id, current_amount, status: "Registered", agency: "Example Agency", vendor: "Example Vendor" };
}

function sourceDocument(checkbook_contracts, passport_contracts = []) {
  return JSON.stringify({
    schema_version: 2,
    observed_on: "2026-07-01",
    sources: {
      checkbook_contracts: { source_system: "checkbook-contracts", pulled_at: "2026-07-01T12:00:00Z" },
      passport_contracts: { source_system: "passport-public-contracts", population: { pulled_on: "2026-06-01" } },
    },
    rows: { checkbook_contracts, passport_contracts },
  });
}

function build(document, options = {}) {
  const database = new DatabaseSync(":memory:");
  try {
    return buildContractCeilingUse({ database, document, ...options });
  } finally {
    database.close();
  }
}

test("compares cents across all positive ceilings and only joins unique normalized IDs on both sides", () => {
  const { json, csv, report } = build(sourceDocument([
    checkbook("contract-1", { spent: 50 }),
    checkbook("contract-2", { spent: 50.01 }),
    checkbook("contract-3", { spent: 120 }),
    checkbook("contract-4", { spent: 100, document_code: "CTA1" }),
    checkbook("contract-5", { spent: 10 }),
    checkbook("contract-6", { spent: 100 }),
    checkbook(" CONTRACT6 ", { spent: 10 }),
    checkbook("contract-7", { spent: 100 }),
    checkbook("--", { spent: 100 }),
  ], [
    passport("CONTRACT2", "50.01"),
    passport("CONTRACT3", 1.00),
    passport("CONTRACT4", 500),
    passport(" CONTRACT-4 ", 600),
    passport("CONTRACT6", 200),
    passport("CONTRACT7", null),
    passport("--", 200),
  ]));
  assert.deepEqual(readContractCeilingUse(json), report);
  assert.throws(() => readContractCeilingUse('{"schema":"another-report.v1"}'), { code: "unsupported_schema" });
  assert.equal(report.coverage.rows_read, 9);
  assert.equal(report.coverage.positive_ceiling, 9);
  assert.equal(report.coverage.exactly_equal, 1);
  assert.equal(report.coverage.above, 6);
  assert.equal(report.coverage.below_with_spending, 2);
  assert.equal(report.coverage.zero_spending, 0);
  assert.equal(report.coverage.excess_cents, 27001);
  assert.deepEqual(report.coverage.passport_comparisons, {
    within_passport_amount: 1, above_both_amounts: 1, no_unique_passport_match: 4,
  });

  const byId = Object.fromEntries(report.above.map((row) => [row.contract_id, row]));
  assert.equal(byId["contract-1"], undefined);
  assert.equal(byId["contract-2"].excess_cents, 1);
  assert.equal(byId["contract-2"].passport_current_cents, 5001);
  assert.equal(byId["contract-2"].passport_comparison, "within_passport_amount");
  assert.equal(byId["contract-3"].passport_current_cents, 100);
  assert.equal(byId["contract-3"].passport_comparison, "above_both_amounts");
  for (const id of ["contract-4", "contract-6", "--"]) {
    assert.equal(byId[id].passport_row_index, null);
    assert.equal(byId[id].passport_current_cents, null);
    assert.equal(byId[id].passport_comparison, "no_unique_passport_match");
  }
  assert.equal(byId["contract-7"].passport_comparison_reason, "passport_amount_unavailable");
  assert.equal(byId["contract-4"].spent_to_ceiling_ratio, 2);
  assert.equal(byId["contract-4"].reading_date, "2026-07-01");
  assert.equal(byId["contract-4"].checkbook_observed_at, "2026-07-01T12:00:00Z");
  assert.equal(byId["contract-4"].passport_observed_at, "2026-06-01");
  assert.match(csv, /,'=Example,/);
});

test("applies strict civil-day boundaries and counts all eligible rows in each registration group", () => {
  const input = sourceDocument([
    checkbook("90-days", { end: "2026-04-02" }),
    checkbook("91-days", { registered: "2026-04-01" }),
    checkbook("last-30-days"),
    checkbook("day-after-end", { registered: "2026-04-02" }),
    checkbook("earlier", { registered: "2026-03-01" }),
    checkbook("earlier-paid", { registered: "2026-02-01", spent: 25 }),
    checkbook("earlier-unknown", { registered: "2026-02-01", spent: null }),
    checkbook("earlier-negative", { registered: "2026-02-01", spent: -1 }),
    checkbook("missing-end", { end: null }),
    checkbook("missing-registration", { registered: null }),
    checkbook("same-day", { start: "2026-04-01" }),
    checkbook("other-code", { document_code: "CTA1" }),
    checkbook("no-ceiling", { current: null }),
    checkbook("non-positive", { current: 0 }),
  ]);
  const { report, csv } = build(input);
  assert.deepEqual(report.method.ordinary_document_codes, ["CT1"]);
  assert.deepEqual(report.groups.map((g) => [g.registration_group, g.denominator, g.zero_spending, g.share, g.unused_ceiling_cents]), [
    ["registered_after_end", 1, 1, 1, 5000],
    ["registered_in_last_30_days", 2, 2, 1, 10000],
    ["registered_earlier", 4, 1, 0.25, 5000],
  ]);
  assert.equal(report.groups[2].spending_unavailable, 1);
  assert.equal(report.groups[2].negative_spending, 1);
  assert.equal(report.coverage.ended.denominator, 7);
  assert.equal(report.coverage.ended.unused_ceiling_cents, 20000);
  assert.deepEqual(report.ended.map((row) => row.contract_id), ["day-after-end", "earlier", "91-days", "last-30-days"]);
  assert.equal(report.ended.find((row) => row.contract_id === "91-days").days_past_end, 91);
  assert.deepEqual(Object.fromEntries(report.exclusions.map((row) => [row.contract_id, row.reason])), {
    "earlier-unknown": "spending_unavailable", "earlier-negative": "negative_spending",
    "missing-end": "missing_end_date", "missing-registration": "missing_registration_date",
    "same-day": "same_day_term", "other-code": "outside_ordinary_document_codes",
    "no-ceiling": "no_ceiling", "non-positive": "non_positive_ceiling",
  });
  assert.equal(build(input, { endedDays: 89 }).report.ended.length, 5);
  assert.ok(build(input, { endedDays: 91 }).report.groups.every((g) => g.denominator === 0 && g.share === null));
  assert.match(csv, /contract-ceiling-use\.v1,group,2026-07-01,2026-07-01T12:00:00Z,2026-06-01,/);
});

test("offline command verifies every named file and writes deterministic threshold-specific reports", (t) => {
  const root = mkdtempSync(join(tmpdir(), "contract-ceiling-use-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "input");
  const output = join(root, "reports");
  mkdirSync(input);
  const document = sourceDocument([checkbook("example")]);
  const other = "{}";
  const entry = (path, text) => ({ path, bytes: Buffer.byteLength(text), sha256: digest(text), release: "example-release" });
  writeFileSync(join(input, INPUT), document);
  writeFileSync(join(input, "other.json"), other);
  writeFileSync(join(input, "manifest.json"), JSON.stringify({
    inputs: { [INPUT]: entry(INPUT, document), "other.json": entry("other.json", other) },
  }));

  assert.match(cli("--help").stdout, /--ended-days/);
  const args = ["--input", input, "--output", output];
  const first = cli(...args);
  assert.equal(first.status, 0, first.stderr);
  const dir = join(output, "example-release", "ended-days-90");
  const receiptPath = join(dir, "receipt.json");
  const firstReceipt = readFileSync(receiptPath, "utf8");
  const receipt = JSON.parse(firstReceipt);
  assert.equal(receipt.schema, CONTRACT_CEILING_USE_RECEIPT_SCHEMA);
  assert.equal(receipt.export_schema, CONTRACT_CEILING_USE_SCHEMA);
  assert.equal(receipt.release.inputs.length, 2);
  for (const file of Object.values(receipt.exports)) {
    const bytes = readFileSync(join(dir, file.file));
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.sha256, digest(bytes));
  }
  assert.equal(cli(...args).status, 0);
  assert.equal(readFileSync(receiptPath, "utf8"), firstReceipt);
  assert.equal(cli(...args, "--ended-days", "91").status, 0);
  assert.equal(cli(...args, "--ended-days", "-1").status, 2);

  for (const tampered of ["[]", "{ }"]) {
    writeFileSync(join(input, "other.json"), tampered);
    const refused = cli(...args, "--ended-days", "92");
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /input_mismatch/);
    assert.equal(existsSync(join(output, "example-release", "ended-days-92")), false);
    assert.equal(readFileSync(receiptPath, "utf8"), firstReceipt);
  }
});
