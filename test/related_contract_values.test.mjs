import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  classifyInstrumentClass,
  inferDocumentCode,
  normalizeContractId,
  originalAmountBand,
  readRelatedContractValues,
  registrationAgeMonths,
  runRelatedContractValuesCli,
} from "../capabilities/related_contract_values.mjs";
import {
  reconstructRegisteredValueMovement,
  registeredAmountCents,
} from "../capabilities/registered_value_evidence.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

const RELEASE_SCHEMA = "cityscroll.contract_cohort_values_release.v1";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function jsonl(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function contract(overrides) {
  return {
    prime_contract_id: "CT-NORTH-1",
    contract_version: "1",
    agency: "Agency North",
    prime_vendor: "North Legal Services",
    award_method: "REQUIRED METHOD",
    start_date: "2024-07-01",
    registration_date: "2024-07-15",
    end_date: "2025-06-30",
    original_registered_amount: 100,
    current_registered_amount: 100,
    paid_to_date: 0,
    epin: "EPIN-NORTH-A001",
    passport_contract_id: "ct-north-a001",
    ...overrides,
  };
}

function releaseFrom(parts, { releaseId = "release-a", asOf = "2024-12-10" } = {}) {
  const files = [];
  const payloads = {};
  for (const role of ["contracts", "passport", "notices"]) {
    if (parts[role] == null) continue;
    const path = `${role}.jsonl`;
    const body = typeof parts[role] === "string" ? parts[role] : jsonl(parts[role]);
    files.push({ role, path, sha256: sha256(body), row_count: body.trim() ? body.trim().split("\n").length : 0 });
    payloads[role] = body;
  }
  return {
    schema: RELEASE_SCHEMA,
    release_id: releaseId,
    as_of: asOf,
    source_dates: { contracts: asOf, passport: parts.passport ? asOf : null, notices: parts.notices ? asOf : null },
    files,
    payloads,
  };
}

function economics(report) {
  return {
    coverage: report.coverage,
    cohorts: report.cohorts.map((cohort) => ({
      key: [cohort.agency, cohort.vendor_label, cohort.award_method, cohort.start_date, cohort.registration_date],
      net: cohort.net_change_cents,
      gross_increase: cohort.gross_increase_cents,
      gross_reduction: cohort.gross_reduction_cents,
      withheld: cohort.net_withheld_reason,
      members: cohort.members.map((member) => [member.prime_contract_id, member.contract_version, member.delta_cents, member.end_date, member.paid_cents]),
    })),
    offsets: report.one_dollar_offsets.map((row) => [row.offset_test, row.difference_cents, row.member_ids]),
    exclusions: report.exclusions.map((row) => [row.prime_contract_id, row.contract_version, row.reason]),
  };
}

test("one prime matches the registered-value reader and a sibling cohort reports gross, net, and offsets", () => {
  const rows = [
    contract({
      prime_contract_id: "CT-NORTH-1",
      contract_version: "1",
      original_registered_amount: 10,
      current_registered_amount: 60.03,
      end_date: "2025-06-30",
      paid_to_date: 0,
    }),
    contract({
      prime_contract_id: "CT-NORTH-2",
      contract_version: "1",
      original_registered_amount: 50,
      current_registered_amount: 1,
      end_date: "2026-01-31",
      paid_to_date: 0,
    }),
    contract({
      prime_contract_id: "CT-NORTH-3",
      contract_version: "1",
      original_registered_amount: 5,
      current_registered_amount: 5,
      end_date: "2026-06-30",
      paid_to_date: 0,
    }),
    contract({
      prime_contract_id: "CT-NORTH-4",
      contract_version: "1",
      original_registered_amount: 1,
      current_registered_amount: 1,
      end_date: "2027-06-30",
      paid_to_date: null,
    }),
  ];
  const movement = reconstructRegisteredValueMovement({
    release_id: "release-a",
    as_of: "2024-12-10",
    ledger_cutoff: "2024-12-10",
    prime_contract_id: "CT-NORTH-1",
    contract_version: "1",
    rows,
  });
  assert.equal(movement.fact.delta_cents, registeredAmountCents(60.03) - registeredAmountCents(10));
  const { report, csvText } = readRelatedContractValues(releaseFrom({ contracts: rows }));
  const cohort = report.cohorts[0];
  const rising = cohort.members.find((member) => member.prime_contract_id === "CT-NORTH-1");
  assert.equal(rising.delta_cents, movement.fact.delta_cents);
  assert.equal(cohort.gross_increase_cents, 5003);
  assert.equal(cohort.gross_reduction_cents, 4900);
  assert.equal(cohort.net_change_cents, 103);
  assert.equal(report.coverage.increase_count, 1);
  assert.equal(report.coverage.reduction_count, 1);
  assert.equal(report.coverage.unchanged_count, 2);
  assert.equal(report.coverage.mixed_group_count, 1);
  assert.equal(report.coverage.one_dollar_balance_count, 2);
  assert.deepEqual(cohort.members.map((member) => member.end_date), ["2025-06-30", "2026-01-31", "2026-06-30", "2027-06-30"]);
  assert.equal(cohort.members[0].paid_cents, 0);
  assert.equal(cohort.members[0].paid_state, "observed");
  assert.equal(cohort.members[3].paid_cents, null);
  assert.equal(cohort.members[3].paid_state, "unavailable");
  assert.equal(report.one_dollar_offsets[0].offset_test, "fail");
  assert.equal(report.one_dollar_offsets[0].difference_cents, 3);
  assert.equal(report.procurement_view.status, "not_requested");
  assert.equal(csvText.split("\n")[0].includes("count_in_net"), true);
  const counted = csvText.split("\n").filter((line) => line.endsWith(",1"));
  assert.equal(counted.length, cohort.member_count);
  assert.match(report.comparison_limit, /No transfer, service-loss, or fraud conclusion/);
});

test("exact one-dollar originals pass the offset test and explicit ids stay a separate sum", () => {
  const rows = [
    contract({ prime_contract_id: "CT-A", original_registered_amount: 20, current_registered_amount: 70 }),
    contract({ prime_contract_id: "CT-B", original_registered_amount: 40, current_registered_amount: 1 }),
    contract({ prime_contract_id: "CT-C", original_registered_amount: 10, current_registered_amount: 1 }),
    contract({
      prime_contract_id: "CT-OTHER",
      agency: "Agency South",
      prime_vendor: "Harbor Care",
      award_method: "OTHER METHOD",
      original_registered_amount: 5,
      current_registered_amount: 8,
    }),
  ];
  const { report } = readRelatedContractValues(releaseFrom({ contracts: rows }), {
    primes: ["CT-A", "CT-B", "CT-C", "CT-OTHER"],
  });
  const north = report.cohorts.find((cohort) => cohort.agency === "Agency North");
  assert.equal(north.net_change_cents, 200);
  assert.equal(report.one_dollar_offsets[0].offset_test, "pass");
  assert.equal(report.one_dollar_offsets[0].fall_original_cents, 5000);
  assert.equal(report.one_dollar_offsets[0].rise_cents, 5000);
  assert.equal(report.procurement_view.status, "compared");
  assert.equal(report.procurement_view.original_cents, 7500);
  assert.equal(report.procurement_view.current_cents, 8000);
  assert.equal(report.procurement_view.net_change_cents, 500);
  assert.equal(report.procurement_view.single_cohort, false);
  assert.equal(report.procurement_view.offset_test, "fail");
  assert.equal(report.cohorts.length, 2);
});

test("different award methods stay separate cohorts and a missing amount withholds the net", () => {
  const complete = contract({ prime_contract_id: "CT-SCOPE-1", award_method: "SCOPE ONE", original_registered_amount: 10, current_registered_amount: 15 });
  const otherScope = contract({ prime_contract_id: "CT-SCOPE-2", award_method: "SCOPE TWO", original_registered_amount: 10, current_registered_amount: 4 });
  const { report } = readRelatedContractValues(releaseFrom({ contracts: [complete, otherScope] }));
  assert.equal(report.cohorts.length, 2);
  assert.equal(report.cohorts[0].net_change_cents + report.cohorts[1].net_change_cents,  -100);
  assert.equal(Object.hasOwn(report, "vendor_rollups"), false);

  const withheld = readRelatedContractValues(releaseFrom({
    contracts: [
      contract({ prime_contract_id: "CT-HOLD-1", current_registered_amount: 30 }),
      contract({ prime_contract_id: "CT-HOLD-2", current_registered_amount: null }),
    ],
  }));
  assert.equal(withheld.report.cohorts[0].net_change_cents, null);
  assert.equal(withheld.report.cohorts[0].net_withheld_reason, "incomplete_member");
  assert.equal(withheld.report.exclusions.some((row) => row.reason === "unavailable_amount"), true);
  assert.equal(withheld.report.cohorts[0].members.length, 1);
});

test("conflicting versions withhold the net and PASSPort A001 stays distinct from the base id", () => {
  const { report } = readRelatedContractValues(releaseFrom({
    contracts: [
      contract({ contract_version: "1", current_registered_amount: 80, passport_contract_id: "cta1806" }),
      contract({ contract_version: "2", prime_contract_id: "CT-NORTH-1", current_registered_amount: 40, passport_contract_id: "cta1806a001", epin: "EPIN-NORTH" }),
    ],
    passport: [
      { contract_id: "CTA1806", announced_amount: 80 },
      { contract_id: "CTA1806A001", announced_amount: 40 },
    ],
    notices: [
      { epin: "EPIN-NORTH-A001", announced_amount: 12.5 },
      { epin: "EPIN-NORTH", announced_amount: 99 },
    ],
  }));
  assert.equal(report.cohorts[0].net_withheld_reason, "conflicting_versions");
  assert.equal(report.cohorts[0].net_change_cents, null);
  assert.equal(report.cohorts[0].members.length, 2);
  const first = report.cohorts[0].members.find((member) => member.contract_version === "1");
  const second = report.cohorts[0].members.find((member) => member.contract_version === "2");
  assert.equal(first.passport_announced_cents, 8000);
  assert.equal(second.passport_announced_cents, 4000);
  assert.notEqual(first.passport_contract_id, second.passport_contract_id);
  assert.equal(first.notice_announced_cents, 1250);
  assert.equal(second.notice_announced_cents, 9900);
  assert.notEqual(first.notice_epin, second.notice_epin);
  assert.equal(normalizeContractId(" cta 1806 a001 "), "CTA1806A001");
});

test("order changes only locators, replay is byte-stable, and a changed release changes the net", () => {
  const firstRows = [
    contract({ prime_contract_id: "CT-B", original_registered_amount: 8, current_registered_amount: 8 }),
    contract({ prime_contract_id: "CT-A", original_registered_amount: 3, current_registered_amount: 5 }),
    contract({ prime_contract_id: "CT-A", original_registered_amount: 3, current_registered_amount: 5 }),
  ];
  const secondRows = [firstRows[2], firstRows[1], firstRows[0]];
  const left = readRelatedContractValues(releaseFrom({ contracts: firstRows }));
  const right = readRelatedContractValues(releaseFrom({ contracts: secondRows }));
  assert.deepEqual(economics(left.report), economics(right.report));
  assert.equal(left.report.cohorts[0].members.find((member) => member.prime_contract_id === "CT-A").duplicate_copies, 2);
  assert.equal(left.report.coverage.included_member_count, 2);
  const replay = readRelatedContractValues(releaseFrom({ contracts: firstRows }));
  assert.equal(replay.reportText, left.reportText);
  const changed = readRelatedContractValues(releaseFrom({
    contracts: firstRows.map((row) => row.prime_contract_id === "CT-A" ? { ...row, current_registered_amount: 5.01 } : row),
  }, { releaseId: "release-b" }));
  assert.equal(changed.report.release_id, "release-b");
  assert.notEqual(changed.report.cohorts[0].net_change_cents, left.report.cohorts[0].net_change_cents);
});

test("the command writes json and csv, refuses a bad digest without replacing a receipt, and ignores comparison csv", () => {
  withTempDirSync("related-values", (root) => {
    const input = join(root, "release");
    const output = join(root, "reports");
    const rows = jsonl([
      contract({ prime_vendor: "=SUM(A1)", original_registered_amount: 2, current_registered_amount: 2 }),
    ]);
    const manifest = {
      schema: RELEASE_SCHEMA,
      release_id: "release-cli",
      as_of: "2024-12-10",
      source_dates: { contracts: "2024-12-10", passport: null, notices: null },
      files: [{ role: "contracts", path: "contracts.jsonl", sha256: sha256(rows), row_count: 1 }],
    };
    const started = performance.now();
    mkdirSync(input);
    mkdirSync(output);
    writeFileSync(join(input, "contracts.jsonl"), rows);
    writeFileSync(join(input, "comparison.csv"), "prime,net\nCT-NORTH-1,999999\n");
    writeFileSync(join(input, "manifest.json"), `${JSON.stringify(manifest)}\n`);
    const help = runRelatedContractValuesCli(["--help"], { stdout() {}, stderr() {} });
    assert.equal(help, 0);
    const command = spawnSync(process.execPath, ["tools/related_contract_values.mjs", "--input", input, "--output", output], { encoding: "utf8" });
    assert.equal(command.status, 0, command.stderr);
    const report = JSON.parse(readFileSync(join(output, "related_contract_values.json"), "utf8"));
    const csv = readFileSync(join(output, "related_contract_values.csv"), "utf8");
    assert.equal(report.coverage.release_prime_count, 1);
    assert.equal(report.coverage.net_change_cents, undefined);
    assert.equal(csv.includes("999999"), false);
    assert.match(csv, /'=SUM\(A1\)/);
    assert.equal(readFileSync(join(output, "receipts", "release-cli.json"), "utf8").includes("release-cli"), true);
    writeFileSync(join(output, "receipts", "older-release.json"), "{\"release_id\":\"older-release\"}\n");
    const goodReport = readFileSync(join(output, "related_contract_values.json"), "utf8");
    manifest.files[0].sha256 = "0".repeat(64);
    writeFileSync(join(input, "manifest.json"), `${JSON.stringify(manifest)}\n`);
    const refused = runRelatedContractValuesCli(["--input", input, "--output", output], { stdout() {}, stderr() {} });
    assert.equal(refused, 1);
    assert.equal(readFileSync(join(output, "related_contract_values.json"), "utf8"), goodReport);
    assert.equal(readFileSync(join(output, "receipts", "older-release.json"), "utf8").includes("older-release"), true);
    assert.ok(performance.now() - started >= 0);
  });
});

test("a scope filter drops other agencies and an incomplete manifest is refused", () => {
  const rows = [
    contract({ prime_contract_id: "CT-N", agency: "Agency North" }),
    contract({ prime_contract_id: "CT-S", agency: "Agency South", prime_vendor: "Harbor Care", award_method: "OTHER METHOD" }),
  ];
  const filtered = readRelatedContractValues(releaseFrom({ contracts: rows }), { agency: "Agency South" });
  assert.equal(filtered.report.coverage.release_prime_count, 2);
  assert.equal(filtered.report.coverage.scope_prime_count, 1);
  assert.equal(filtered.report.cohorts[0].agency, "Agency South");
  const broken = releaseFrom({ contracts: rows });
  broken.files[0].row_count = 9;
  assert.throws(() => readRelatedContractValues(broken), /row count/);
});

test("growth_rankings ranks positive-original increases within instrument class, award method, original band, and registration age", () => {
  assert.equal(inferDocumentCode(null, "MMA180120250001"), "MMA1");
  assert.equal(classifyInstrumentClass(null, "MA104020250001"), "master_agreement_pool");
  assert.equal(classifyInstrumentClass("CTA1", "CT-X"), "master_agreement_order");
  assert.equal(classifyInstrumentClass("CT1", "CT180620250001"), "standard_prime");
  assert.equal(originalAmountBand(499_999), "<$5,000");
  assert.equal(originalAmountBand(10_000_000), "$100,000-$999,999");
  assert.equal(originalAmountBand(1_000_000_000), "$10M+");
  assert.equal(originalAmountBand(0), "non_positive_original");
  assert.equal(registrationAgeMonths("2024-07-15", "2024-12-10"), 4);
  assert.equal(registrationAgeMonths("2024-07-15", "2025-07-15"), 12);

  const rows = [
    // Two standard primes in the exact same peer cell (standard_prime x RFP x $1M-$9.99M x 12-23m), plus one unchanged peer
    contract({
      prime_contract_id: "CT104320250001",
      document_code: "CT1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-07-24",
      original_registered_amount: 1_500_000,
      current_registered_amount: 51_500_000,
    }),
    contract({
      prime_contract_id: "CT104320250002",
      document_code: "CT1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-08-15",
      original_registered_amount: 2_000_000,
      current_registered_amount: 4_000_000,
    }),
    contract({
      prime_contract_id: "CT104320250003",
      document_code: "CT1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-09-01",
      original_registered_amount: 3_000_000,
      current_registered_amount: 3_000_000,
    }),
    // Tiny-base small purchase (<$5,000): huge percent ratio stays isolated in <$5,000 band
    contract({
      prime_contract_id: "CT104320250004",
      document_code: "CT1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-07-24",
      original_registered_amount: 1,
      current_registered_amount: 5000,
    }),
    // Master-agreement pool limit (MMA1) separated from standard primes
    contract({
      prime_contract_id: "MMA180120250001",
      document_code: "MMA1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-07-24",
      original_registered_amount: 5_000_000,
      current_registered_amount: 25_000_000,
    }),
    // Child order (CTA1) separated from standard primes
    contract({
      prime_contract_id: "CTA180120250001",
      document_code: "CTA1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-07-24",
      original_registered_amount: 1_000_000,
      current_registered_amount: 3_000_000,
    }),
    // Zero-original increase excluded from percent ranking (no divide by zero)
    contract({
      prime_contract_id: "CT104320250005",
      document_code: "CT1",
      award_method: "REQUEST FOR PROPOSAL (RFP)",
      registration_date: "2024-07-24",
      original_registered_amount: 0,
      current_registered_amount: 100_000,
    }),
  ];

  const { report } = readRelatedContractValues(releaseFrom({ contracts: rows }, { asOf: "2025-12-26" }));
  const gr = report.growth_rankings;
  assert.deepEqual(gr.counts, {
    total_increases: 5,
    standard_prime_increases: 3,
    pool_limit_increases: 1,
    child_order_increases: 1,
    standard_prime_ge_100k_doubled: 2,
    standard_prime_delta_ge_10m: 1,
  });
  const byId = Object.fromEntries(gr.ranked_increases.map((r) => [r.prime_contract_id, r]));
  assert.equal(byId.CT104320250001.rank_in_peer_group, 1);
  assert.equal(byId.CT104320250001.peer_group_size, 3);
  assert.equal(byId.CT104320250001.peer_increase_count, 2);
  assert.equal(byId.CT104320250001.registration_age_band, "12-23m");
  assert.equal(byId.CT104320250001.original_amount_band, "$1M-$9.99M");
  assert.equal(byId.CT104320250001.percent_change, 3333.33);
  assert.equal(byId.CT104320250002.rank_in_peer_group, 2);
  assert.equal(byId.CT104320250002.percent_change, 100);
  // Tiny base is isolated in its own band and never outranks the $1M-$9.99M cell
  assert.equal(byId.CT104320250004.original_amount_band, "<$5,000");
  assert.equal(byId.CT104320250004.peer_group_size, 1);
  assert.equal(byId.MMA180120250001.instrument_class, "master_agreement_pool");
  assert.equal(byId.CTA180120250001.instrument_class, "master_agreement_order");
  assert.equal(byId.CT104320250005, undefined);
});
