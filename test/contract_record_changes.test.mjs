import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareContractRecords, SCHEMA } from "../capabilities/contract_record_changes.mjs";

const row = (id, extra = {}) => ({
  prime_contract_id: id, contract_id: id, prime_vendor: "Example", agency: "Agency", pin: "PIN",
  contract_version: "1", current: 1000, original: null, spent: 0, award_method: "Bid", document_code: "CT",
  start: "2025-02-01", registered: "2025-02-02", end: "2025-12-31", ...extra,
});
const passport = {
  contract_id: "CT-1", ctr_id: "90", agency: "Agency", vendor: "Example", epin: "", status: "Registered",
  start_date: "02/01/2025", end_date: "12/31/2025", registration_date: "02/02/2025",
  procurement_method: "Bid", award_amount: 1000, current_amount: 1000, paid_amount: 0,
};
function release(day, rows, pulled_on = "2025-01-01", pp = passport) {
  return { id: day, document: {
    sources: { checkbook_contracts: { pulled_at: day }, passport_contracts: { population: { pulled_on } } },
    rows: { checkbook_contracts: rows, passport_contracts: [pp] },
  } };
}

test("orders by observation, ignores unsupported and identical rows, and holds collisions out", () => {
  const a = [row("CT-1"), row("CT2"), row("ct-2"), row("CT3", { start: "2025-01-01" })];
  const report = compareContractRecords([
    release("2025-04-01", [row("ct1", { current: "$1,000.00" }), row("CT2"), row("CT4")]),
    release("2025-03-01", a), release("2025-03-02", a.toReversed()), release("2025-02-01", [{ contract_id: "CT1" }]),
  ]);
  assert.deepEqual(report.events, []);
  assert.deepEqual(report.excluded.filter((r) => r.source === "checkbook").map((r) => r.reason),
    ["unsupported_row_shape", "identical_rows"]);
  assert.equal(report.readings[0].exclusions[0].reason, "duplicate_normalized_id");
  assert.equal(report.pairs[0].both, 2);
  assert.equal(report.pairs[0].compared, 1);
  assert.deepEqual(report.membership.map((r) => [r.id, r.direction, r.explained]), [["CT3", "left", true], ["CT4", "entered", false]]);
  assert.equal(report.coverage.passport.held, 1);
  assert.equal(report.coverage.passport.change_measurable, false);
});

test("version alone, timing flips, returns and filtered denominators", () => {
  const readings = [
    release("2025-03-01", [row("CT1"), row("CT2")]),
    release("2025-03-02", [row("CT1", { contract_version: "2" }), row("CT2", {
      start: "2025-01-01", pin: "PINA001", prime_vendor: "Other", original: 0,
    })]),
    release("2025-03-03", [row("CT1", { contract_version: "2" }), row("CT2", { start: "2025-02-03" })]),
  ];
  const report = compareContractRecords(readings);
  assert.equal(report.events[0].version_rose_only, true);
  const starts = report.events.filter((e) => e.field === "start");
  assert.deepEqual(starts.map((e) => e.tests_changed), [["over_badge_minimum"], ["after_start", "over_badge_minimum"]]);
  assert.equal(starts[1].timing_after.lag, -1);
  assert.equal(starts[1].first_seen_after_registration, true);
  assert.deepEqual(report.events.filter((e) => e.pin_change).map((e) => e.pin_change), ["suffix_added", "suffix_removed"]);
  assert.equal(report.events.find((e) => e.field === "original").before, null);
  const filtered = compareContractRecords(readings, { fields: ["prime_vendor"], since: "2025-03-03", agencies: ["agency"], ids: ["CT2"] });
  assert.deepEqual(filtered.pairs, report.pairs);
  assert.equal(filtered.events.length, 1);
  assert.equal(filtered.events[0].returned, true);
  assert.equal(filtered.events[0].version_changed, false);
});

test("PASSPort compares only separate source days and reports cents", () => {
  const result = compareContractRecords([
    release("2025-03-01", [], "2025-01-01"),
    release("2025-03-02", [], "2025-01-01", { ...passport, paid_amount: 3 }),
    release("2025-03-03", [], "2025-01-02", { ...passport, paid_amount: 1.05 }),
  ]);
  assert.deepEqual(result.events.map((e) => [e.source, e.before, e.after, e.version_changed]), [["passport", 0, 105, null]]);
});

test("verified CLI exports escaped cells and preserves reports on digest refusal", (t) => {
  const root = mkdtempSync(join(tmpdir(), "records-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = "procurement_spine_sources.json";
  const args = ["tools/contract_record_changes.mjs", "--output", root];
  for (const day of ["2025-03-01", "2025-03-02"]) {
    const dir = join(root, day);
    mkdirSync(dir);
    const text = JSON.stringify(release(day, [row("CT1", { prime_vendor: "=" + day })]).document);
    writeFileSync(join(dir, key), text);
    const entry = { path: key, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), release: day };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ inputs: { [key]: entry } }));
    args.push("--input", dir);
  }
  const run = () => spawnSync(process.execPath, args, { encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const read = () => readFileSync(join(root, "contract-record-changes.json"), "utf8");
  const prior = read();
  assert.equal(JSON.parse(prior).schema, SCHEMA);
  assert.match(readFileSync(join(root, "events.csv"), "utf8"), /'=2025/);
  const file = join(args.at(-1), key);
  writeFileSync(file, readFileSync(file, "utf8").replace("CT1", "CT2"));
  const failed = run();
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /input_mismatch/);
  assert.equal(read(), prior);
});

test("a shifted selection from one population is not another pull, metadata is separate from held fields", () => {
  const first = release("2025-04-01", [row("CT1", { selection_bucket: "a" })]);
  const shifted = release("2025-04-02", [row("CT2")]);
  for (const input of [first, shifted]) {
    input.document.sources.checkbook_contracts.population = { sha256: "a".repeat(64) };
  }
  const last = release("2025-04-03", [row("CT1", { selection_bucket: "b" })]);
  const report = compareContractRecords([first, shifted, last]);
  assert.equal(report.pairs.length, 1);
  assert.equal(report.pairs[0].changed, 1);
  assert.equal(report.pairs[0].held_fields_changed, 0);
  assert.deepEqual(report.events, []);
  assert.equal(report.excluded[0].reason, "same_population");
});

test("registration rewrites use the new observation and keep unknown tests distinct", () => {
  const report = compareContractRecords([
    release("2025-03-01", [row("CT1", { end: "2025-02-28" })]),
    release("2025-03-02", [row("CT1", { end: "2025-02-28", registered: "2025-03-02", start: null })]),
  ]);
  const event = report.events.find((e) => e.field === "registered");
  assert.equal(event.first_seen_after_registration, false);
  assert.equal(event.timing_after.lag, null);
  assert.deepEqual(event.tests_changed, ["after_end"]);
});
