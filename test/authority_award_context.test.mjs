// The authority award context file: per-authority counts over fixture rows shaped like the
// collector's cache. No row here is a real State report row.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AUTHORITY_AWARD_CONTEXT_MAX_BYTES,
  AUTHORITY_AWARD_CONTEXT_SCHEMA,
  buildAuthorityAwardContext,
  parseReportedAmount,
  quartiles,
} from "../tools/lib/authority_award_context.mjs";
import { AWARD_SOURCE_REGISTRY, aboSources } from "../worker/src/lib/external_award.mjs";
import { aboSourceFields } from "../warehouse/scripts/abo_awards.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/authority-award-context/source_rows.json"), "utf8"));
const built = buildAuthorityAwardContext(
  { sources: fixture.sources },
  { registry: AWARD_SOURCE_REGISTRY, generatedAt: fixture.generated_at },
);
const block = (name) => built.authorities.find((row) => row.authority_name === name);
const HH = "New York City Health and Hospitals Corporation";
const HRPT = "Hudson River Park Trust";

test("each mapped authority carries its two newest fiscal years with award counts", () => {
  assert.equal(built.schema, AUTHORITY_AWARD_CONTEXT_SCHEMA);
  assert.equal(built.count, 2);
  const hh = block(HH);
  assert.deepEqual(hh.city_record_agency_names, ["Health and Hospitals Corporation", "NYC Health + Hospitals"]);
  assert.equal(hh.dataset_id, "8w5p-k45m");
  assert.equal(hh.retrieved_at, "2026-12-22T11:00:00.000Z");
  assert.deepEqual(hh.fiscal_years.map((year) => year.fiscal_year_end_date), ["2024-06-30", "2023-06-30"]);
  const [latest, prior] = hh.fiscal_years;
  assert.equal(latest.report_rows, 29);
  assert.equal(latest.awards.count, 28);
  assert.equal(latest.rows_without_award_date.count, 1);
  assert.deepEqual(latest.rows_without_award_date.by_award_process, [
    { value: "Non Contract Procurement/Purchase Order", count: 1 },
  ]);
  assert.deepEqual(latest.awards.by_award_process, [
    { value: "Authority Contract - Competitive Bid", count: 19 },
    { value: "Authority Contract - Non-Competitive Bid", count: 9 },
  ]);
  assert.deepEqual(latest.awards.by_type_of_procurement, [
    { value: "Other Professional Services", count: 15 },
    { value: "Consulting Services", count: 13 },
  ]);
  assert.equal(prior.awards.count, 3);
  for (const year of hh.fiscal_years) {
    assert.equal(year.dataset_id, "8w5p-k45m");
    assert.equal(year.authority_name, HH);
    assert.equal(year.retrieved_at, "2026-12-22T11:00:00.000Z");
  }
  assert.match(built.note, /once a year/);
});

test("contract amounts parse from both printed forms and are labelled as reported amounts", () => {
  assert.equal(parseReportedAmount("$602,000.00"), 602000);
  assert.equal(parseReportedAmount("250000.50"), 250000.5);
  assert.equal(parseReportedAmount(162750), 162750);
  assert.equal(parseReportedAmount(""), null);
  assert.equal(parseReportedAmount(undefined), null);
  assert.equal(parseReportedAmount("see contract"), null);
  const latest = block(HH).fiscal_years[0];
  // 1,000 + 2,000 + ... + 27,000; the award that prints no amount adds nothing and is counted apart.
  assert.equal(latest.contract_amount.total, 378000);
  assert.equal(latest.contract_amount.awards_with_amount, 27);
  assert.equal(latest.contract_amount.awards_without_amount, 1);
  assert.match(latest.contract_amount.label, /reported to the State/);
  assert.match(latest.contract_amount.label, /not payments/);
  assert.equal(block(HH).fiscal_years[1].contract_amount.total, 24500.5);
  assert.equal(block(HRPT).fiscal_years[0].contract_amount.total, 1495000.5);
});

test("bids received statistics rest only on awards that state the number", () => {
  assert.deepEqual(quartiles([1, 2, 3, 4, 10]), { q1: 2, median: 3, q3: 4 });
  assert.deepEqual(quartiles([5, 7]), { q1: 5.5, median: 6, q3: 6.5 });
  assert.equal(quartiles([]), null);
  const bids = block(HRPT).fiscal_years[0].bids_received;
  assert.equal(bids.column_published, true);
  assert.equal(bids.awards_stating, 5);
  assert.equal(bids.awards_blank, 2);
  // Counting the two blank awards as zero would give a median of 2.
  assert.equal(bids.median, 3);
  assert.equal(bids.q1, 2);
  assert.equal(bids.q3, 4);
  assert.equal("mean" in bids, false);
  assert.equal("average" in bids, false);

  const local = block(HH).fiscal_years[0].bids_received;
  assert.equal(local.column_published, false);
  assert.equal(local.awards_stating, 0);
  assert.equal(local.awards_blank, 28);
  assert.equal(local.median, null);
});

test("the MWBE share is counted over awards that answer yes or no", () => {
  const mwbe = block(HRPT).fiscal_years[0].vendor_is_a_mwbe;
  assert.equal(mwbe.column_published, true);
  assert.equal(mwbe.yes, 2);
  assert.equal(mwbe.awards_stating, 5);
  assert.equal(mwbe.awards_blank, 2);
  assert.equal(mwbe.share_yes, 0.4);
  const local = block(HH).fiscal_years[0].vendor_is_a_mwbe;
  assert.equal(local.column_published, false);
  assert.equal(local.share_yes, null);
});

test("the recent list is the 25 newest awards as printed", () => {
  const recent = block(HH).fiscal_years[0].recent_awards;
  assert.equal(recent.length, 25);
  const dates = recent.map((row) => row.award_date);
  assert.deepEqual(dates, [...dates].sort().reverse());
  assert.deepEqual(Object.keys(recent[0]).sort(), [
    "award_date", "award_process", "bids_received", "contract_amount", "procurement_description", "vendor_name",
  ]);
  assert.equal(recent[0].vendor_name, "FIXTURE VENDOR 27 LLC");
  assert.equal(recent[0].contract_amount, 27000);
  assert.equal(recent[0].bids_received, null);
  assert.equal(block(HRPT).fiscal_years[0].recent_awards[0].vendor_name, "PARK BUILDER SEVEN");
  assert.equal(block(HRPT).fiscal_years[0].recent_awards.at(-1).bids_received, 1);
});

test("an authority outside the registry is absent, and so is a mapped one with no rows", () => {
  const names = built.authorities.map((row) => row.authority_name);
  assert.equal(names.includes("Albany Parking Authority"), false);
  assert.equal(names.includes("Governors Island Corporation"), false);
  assert.equal(JSON.stringify(built).includes("Albany Parking Authority"), false);
  for (const row of built.authorities) {
    assert.ok(row.fiscal_years.length >= 1);
    assert.ok(row.fiscal_years[0].report_rows > 0);
  }
  // The fixture collects two of the twelve mapped sources; the other ten are named once, apart.
  assert.equal(built.population.mapped_sources, 12);
  assert.equal(built.population.mapped_sources_not_in_this_file.length, 10);
  assert.ok(built.population.mapped_sources_not_in_this_file.some((row) =>
    row.dataset_id === "d84c-dk28" && row.authority_name === "Governors Island Corporation"));
});

test("no award row is attached to a notice", () => {
  const forbidden = /request_?id|notice_?id|notice$|^pin$|section_id/i;
  const walk = (value, trail) => {
    if (Array.isArray(value)) return value.forEach((item, index) => walk(item, `${trail}[${index}]`));
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        assert.equal(forbidden.test(key), false, `${trail}.${key} names a notice`);
        walk(child, `${trail}.${key}`);
      }
    }
  };
  walk(built, "file");
  // The fixture's first Hudson River Park Trust row carries a stray notice id; it must not travel.
  assert.equal(JSON.stringify(built).includes("20230501001"), false);
  assert.equal(built.scope, "authority");
});

test("the collector asks each dataset only for columns it prints", () => {
  const local = aboSourceFields("8w5p-k45m");
  const state = aboSourceFields("ehig-g5x3");
  for (const field of ["award_process", "type_of_procurement", "fiscal_year_end_date", "contract_amount"]) {
    assert.ok(local.includes(field) && state.includes(field), field);
  }
  assert.equal(local.includes("number_of_bids_or_proposals_received"), false);
  assert.equal(aboSourceFields("d84c-dk28").includes("vendor_is_a_mwbe"), false);
  assert.ok(state.includes("number_of_bids_or_proposals_received") && state.includes("vendor_is_a_mwbe"));
  assert.equal(aboSources().length, 12);
});

test("the builder writes the fixture file inside its byte bound", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "authority-award-context-"));
  try {
    const out = path.join(dir, "out.json");
    const stdout = execFileSync(process.execPath, [
      path.join(ROOT, "tools/build_authority_award_context.mjs"), "--fixture", "--out", out,
    ], { encoding: "utf8" });
    const written = readFileSync(out, "utf8");
    assert.ok(Buffer.byteLength(written) <= AUTHORITY_AWARD_CONTEXT_MAX_BYTES);
    assert.deepEqual(JSON.parse(written), built);
    assert.match(stdout, /New York City Health and Hospitals Corporation.*awards=28/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the file is registered with a source contract and a yearly-publisher freshness rule", () => {
  const contracts = JSON.parse(readFileSync(path.join(ROOT, "site/data/source_contracts.json"), "utf8"));
  const entry = contracts.first_class_artifacts.find((row) => row.id === "authority-award-context");
  assert.ok(entry, "authority-award-context is a registered artifact");
  assert.equal(entry.public_artifact_path, "site/data/authority_award_context.json");
  assert.deepEqual(entry.acquisition_command, ["node", "warehouse/scripts/abo_awards.mjs", "--registry-sources"]);
  assert.deepEqual(entry.builder_command, ["node", "tools/build_authority_award_context.mjs"]);
  assert.equal(entry.normal_refresh_cadence_hours, 168);
  assert.match(entry.cadence_justification, /once a year/);
  for (const id of ["abo-local-authorities", "abo-local-development-corporations", "abo-state-authorities"]) {
    const contract = contracts.contracts.find((row) => row.id === id);
    assert.ok(contract.code_references.some((ref) => ref.path === "tools/lib/authority_award_context.mjs"), id);
    assert.equal(contract.publisher_cadence, "Annually");
  }
  const committed = JSON.parse(readFileSync(path.join(ROOT, "site/data/authority_award_context.json"), "utf8"));
  assert.equal(committed.schema, AUTHORITY_AWARD_CONTEXT_SCHEMA);
  assert.equal(committed.bounds.max_bytes, AUTHORITY_AWARD_CONTEXT_MAX_BYTES);
  // Population floors, not named upstream records: the State's reporting window rolls.
  assert.ok(committed.count >= 5);
  assert.ok(committed.authorities.every((row) => row.fiscal_years[0].report_rows > 0));
});
