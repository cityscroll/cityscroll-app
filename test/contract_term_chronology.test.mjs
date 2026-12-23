import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

import { registrationLagDaysBetween } from "../capabilities/analytical_projection.mjs";
import {
  CONTRACT_TERM_CHRONOLOGY_SCHEMA,
  buildContractTermChronology,
  chronologyCsv,
  spreadsheetCell,
} from "../capabilities/contract_term_chronology.mjs";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function primeRow(overrides) {
  return {
    prime_contract_id: "CT-1",
    contract_version: "1",
    agency: "Department of Example",
    prime_vendor: "Example Vendor",
    pin: "PIN-1",
    award_method: "REQUEST FOR PROPOSAL",
    purpose: "Example purpose",
    current: 100,
    start: "2026-06-16",
    end: "2026-06-30",
    registered: "2026-07-07",
    received: null,
    date_ownership: {
      owner: "prime_vendor_slice",
      conflicting_start_date_observations: false,
      conflicting_registration_date_observations: false,
    },
    slice_counts: { prime: 1, subvendor: 0 },
    ...overrides,
  };
}

function writeRelease(directory, { rows, passport = [], notices = null, releaseId = "fixture-release", extraInputs = {} }) {
  mkdirSync(join(directory, "site/data"), { recursive: true });
  const spine = { rows: { checkbook_contracts: rows, passport_contracts: passport } };
  const spineBytes = Buffer.from(JSON.stringify(spine));
  const spinePath = "site/data/procurement_spine_sources.json";
  writeFileSync(join(directory, spinePath), spineBytes);
  const inputs = {
    spine: { path: spinePath, sha256: sha256(spineBytes), bytes: spineBytes.length, release: releaseId, role: "checkbook_prime_slices" },
    ...extraInputs,
  };
  if (notices) {
    const noticeBytes = Buffer.from(JSON.stringify({ rows: notices }));
    const noticePath = "site/data/ocp_awards_warehouse_lookup.json";
    writeFileSync(join(directory, noticePath), noticeBytes);
    inputs.notices = { path: noticePath, sha256: sha256(noticeBytes), bytes: noticeBytes.length, release: releaseId, role: "award_notices" };
  }
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    inputs,
    app_revision: "fixture",
    checkbook: "2026-12-19T00:00:00.000Z",
    passport: "2026-08-06",
    row_indexing: "Zero-based within named rows array",
  }));
  return directory;
}

function sampleRows() {
  return [
    primeRow({}),
    primeRow({
      prime_contract_id: "CT-END",
      pin: "PIN-END",
      start: "2026-01-01",
      end: "2026-01-31",
      registered: "2026-01-31",
    }),
    primeRow({
      prime_contract_id: "CT-ASSIGN",
      pin: "PIN-ASSIGN",
      award_method: "ASSIGNMENT",
      start: "2026-01-01",
      end: "2026-01-02",
      registered: "2026-02-01",
    }),
    primeRow({
      prime_contract_id: "CT-LATER",
      pin: "PIN-LATER",
      contract_version: "2",
      start: "2026-01-01",
      end: "2026-03-01",
      registered: "2026-04-01",
    }),
    primeRow({
      prime_contract_id: "CT-EARLY",
      pin: "PIN-EARLY",
      start: "2026-05-10",
      end: "2026-06-01",
      registered: "2026-05-01",
    }),
    primeRow({
      prime_contract_id: "CT-BAD",
      pin: "PIN-BAD",
      start: "2026-02-31",
      end: "2026-03-01",
      registered: "2026-03-02",
    }),
    primeRow({
      prime_contract_id: "CT-AMBIG",
      pin: "PIN-AMBIG",
      contract_version: "1a",
    }),
    primeRow({
      prime_contract_id: "CT-SUB",
      pin: "PIN-SUB",
      date_ownership: { owner: "subvendor_slice", conflicting_start_date_observations: false, conflicting_registration_date_observations: false },
      slice_counts: { prime: 0, subvendor: 1 },
    }),
    primeRow({
      prime_contract_id: "CT-INVERT",
      pin: "PIN-INVERT",
      start: "2026-02-01",
      end: "2026-01-01",
      registered: "2026-03-01",
    }),
    primeRow({
      prime_contract_id: "CT-CONFLICT",
      pin: "PIN-CONFLICT",
      date_ownership: { owner: "prime_vendor_slice", conflicting_start_date_observations: true, conflicting_registration_date_observations: false },
    }),
    primeRow({
      prime_contract_id: "CT-MISS",
      pin: "PIN-MISS",
      start: "",
      end: "2026-06-30",
      registered: "2026-07-07",
    }),
    primeRow({ prime_contract_id: "CT-1", pin: "PIN-1B" }),
  ];
}

describe("contract term chronology", () => {
  it("separates post-term registration from the end day, assignments, and later versions", () => {
    withTempDirSync("term-chrono", (root) => {
    writeRelease(root, {
      rows: sampleRows(),
      passport: [{
        ctr_id: "5769853",
        epin_norm: "PIN-1",
        contract_id: "CT1-example",
        registration_date: "07/07/2026",
        start_date: "06/16/2026",
        end_date: "06/30/2026",
      }],
      notices: [{
        pin: "PIN-1",
        type_of_notice_description: "Award",
        start_date: "2026-07-14 00:00:00",
        request_id: "notice-1",
      }],
    });
    const document = buildContractTermChronology(root);
    assert.equal(document.schema, CONTRACT_TERM_CHRONOLOGY_SCHEMA);
    assert.equal(document.coverage.selected_row_count, 12);
    assert.equal(document.coverage.eligible_contract_count, 5);
    assert.equal(document.coverage.denominators.strictly_post_term.count, 3);
    assert.equal(document.coverage.denominators.post_term_at_most_30_days_after_start.count, 1);
    assert.equal(document.coverage.denominators.version_one_multiday_non_assignment.count, 1);
    assert.equal(document.coverage.denominators.end_day.count, 1);
    assert.equal(document.coverage.denominators.negative_lag.count, 1);
    assert.equal(document.coverage.exclusion_counts.duplicate_identity, 1);
    assert.equal(document.coverage.exclusion_counts.impossible_dates, 1);
    assert.equal(document.coverage.exclusion_counts.ambiguous_version, 1);
    assert.equal(document.coverage.exclusion_counts.subvendor_only, 1);
    assert.equal(document.coverage.exclusion_counts.inverted_dates, 1);
    assert.equal(document.coverage.exclusion_counts.conflicting_dates, 1);
    assert.equal(document.coverage.exclusion_counts.missing_dates, 1);
    const exclusionTotal = Object.values(document.coverage.exclusion_counts).reduce((sum, count) => sum + count, 0);
    assert.equal(exclusionTotal + document.coverage.eligible_contract_count, document.coverage.selected_row_count);
    const lead = document.observations.find((row) => row.contract_id === "CT-1" && row.cohort_status === "eligible");
    assert.equal(lead.days_from_start, 21);
    assert.equal(lead.days_from_end, 7);
    assert.equal(lead.term_length_days, 14);
    assert.equal(lead.days_from_start, registrationLagDaysBetween("2026-07-07", "2026-06-16"));
    assert.equal(lead.flags.strictly_post_term, true);
    assert.equal(lead.flags.version_one_multiday_non_assignment, true);
    assert.deepEqual(lead.events.map((event) => event.kind), [
      "service_start", "passport_start", "service_end", "passport_end", "registration", "passport_registration", "publication",
    ]);
    assert.equal(lead.registration_interval_proves.work_performed, false);
    assert.equal(lead.registration_interval_proves.missing_authorization, false);
    assert.equal(lead.linked.signature_state, "unavailable");
    assert.equal(lead.linked.authorization_state, "unavailable");
    assert.equal(document.population.start_only_analytical_projection.status, "not_used");
    const early = document.observations.find((row) => row.contract_id === "CT-EARLY");
    assert.equal(early.days_from_start, registrationLagDaysBetween("2026-05-01", "2026-05-10"));
    assert.ok(early.days_from_start < 0);
    const endDay = document.observations.find((row) => row.contract_id === "CT-END");
    assert.equal(endDay.flags.end_day, true);
    assert.equal(endDay.flags.strictly_post_term, false);
    });
  });

  it("keeps counts stable when source rows are reordered and ignores a comparison file", () => {
    withTempDirSync("term-order", (root) => {
    const rows = sampleRows();
    writeRelease(root, { rows });
    writeFileSync(join(root, "comparison.csv"), "contract_id,days_from_end\nCT-ONLY-IN-COMPARISON,400\n");
    const forward = buildContractTermChronology(root);
    withTempDirSync("term-order-rev", (reversedRoot) => {
    writeRelease(reversedRoot, { rows: [...rows].reverse(), releaseId: "fixture-release" });
    const reversed = buildContractTermChronology(reversedRoot);
    assert.equal(reversed.coverage.denominators.strictly_post_term.count, forward.coverage.denominators.strictly_post_term.count);
    assert.equal(reversed.coverage.eligible_contract_count, forward.coverage.eligible_contract_count);
    assert.equal(forward.observations.some((row) => row.contract_id === "CT-ONLY-IN-COMPARISON"), false);
    const ids = forward.observations.map((row) => `${row.contract_id}:${row.source.row_index}`);
    assert.deepEqual(ids, [...ids].sort());
    });
    });
  });

  it("escapes formula text and recomputes a changed independent release", () => {
    assert.equal(spreadsheetCell("=1+1"), "\"'=1+1\"");
    assert.equal(spreadsheetCell(-7), "\"'-7\"");
    withTempDirSync("term-change", (root) => {
    writeRelease(root, {
      rows: [primeRow({ purpose: "=CMD()", registered: "2026-06-20" })],
      releaseId: "release-before",
    });
    const before = buildContractTermChronology(root);
    assert.equal(before.coverage.denominators.strictly_post_term.count, 0);
    withTempDirSync("term-change-b", (changed) => {
    writeRelease(changed, {
      rows: [primeRow({ purpose: "=CMD()", registered: "2026-07-07" })],
      releaseId: "release-after",
    });
    const after = buildContractTermChronology(changed);
    assert.equal(after.coverage.denominators.strictly_post_term.count, 1);
    assert.notEqual(after.release.id, before.release.id);
    const csv = chronologyCsv(after);
    assert.match(csv, /"'=CMD\(\)/);
    assert.equal(after.event_families.publication, "unavailable");
    assert.equal(after.observations[0].linked.publication_state, "unavailable");
    assert.equal(after.coverage.denominators.strictly_post_term.count, 1);
    });
    });
  });

  it("refuses a mismatched release without replacing a valid export", () => {
    withTempDirSync("term-cli", (root) => {
    withTempDirSync("term-out", (output) => {
    writeRelease(root, { rows: sampleRows(), releaseId: "kept-release" });
    const command = ["tools/contract_term_chronology.mjs", "--input", root, "--output", output];
    const first = spawnSync(process.execPath, command, { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const jsonPath = join(output, "contract-term-chronology.json");
    const original = readFileSync(jsonPath);
    const help = spawnSync(process.execPath, ["tools/contract_term_chronology.mjs", "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--input \.\/release --output \.\/reports/);
    assert.match(help.stdout, /checkbook_prime_slices/);
    assert.match(help.stdout, /award_notices/);
    assert.match(help.stdout, /start_only_projection/);
    const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    manifest.inputs.spine.sha256 = "0".repeat(64);
    writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
    const failed = spawnSync(process.execPath, command, { encoding: "utf8" });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /sha256 mismatch/);
    assert.deepEqual(readFileSync(jsonPath), original);
    assert.equal(JSON.parse(readFileSync(join(output, "receipts/kept-release.json"), "utf8")).release.id, "kept-release");
    withTempDirSync("term-other", (other) => {
    writeRelease(other, { rows: [primeRow({ registered: "2026-06-16" })], releaseId: "other-release" });
    const second = spawnSync(process.execPath, ["tools/contract_term_chronology.mjs", "--input", other, "--output", output, "--stratum", "same_day"], { encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(readFileSync(join(output, "receipts/kept-release.json"), "utf8")).release.id, "kept-release");
    const scoped = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(scoped.scope.stratum, "same_day");
    assert.equal(scoped.observations.length, 1);
    assert.equal(scoped.coverage.denominators.negative_lag.count, 0);
    });
    });
    });
  });

  it("replays a mounted versioned release when one is provided", () => {
    const release = process.env.CONTRACT_TERM_CHRONOLOGY_RELEASE;
    if (!release) return;
    const document = buildContractTermChronology(release);
    assert.equal(document.coverage.selected_row_count, 10498);
    assert.equal(document.coverage.denominators.strictly_post_term.count, 69);
    assert.equal(document.coverage.denominators.post_term_at_most_30_days_after_start.count, 11);
    assert.equal(document.coverage.denominators.version_one_multiday_non_assignment.count, 45);
    assert.equal(document.coverage.denominators.end_day.count, 2);
    const row = document.observations.find((item) => item.contract_id === "CT126020278801439");
    assert.equal(row.dates.start, "2026-06-16");
    assert.equal(row.dates.end, "2026-06-30");
    assert.equal(row.dates.registered, "2026-07-07");
    assert.equal(row.days_from_start, 21);
    assert.equal(row.days_from_end, 7);
    assert.equal(row.flags.strictly_post_term, true);
    assert.equal(row.source.row_index, 5007);
    const again = buildContractTermChronology(release);
    assert.equal(JSON.stringify(again.coverage), JSON.stringify(document.coverage));
    assert.equal(again.observations.length, document.observations.length);
  });
});
