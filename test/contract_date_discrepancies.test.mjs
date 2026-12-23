import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { REGISTRATION_BADGE_MIN_DAYS } from "../capabilities/analytical_projection.mjs";
import {
  SOURCE_DATE_COMPARISON_CSV_COLUMNS,
  SOURCE_DATE_COMPARISON_SCHEMA,
  compareSourceDates,
  csvCell,
  normalizeContractId,
  parseIsoDate,
  parseUsDate,
  readSourceDateComparison,
} from "../capabilities/contract_date_discrepancies.mjs";

const TOOL = fileURLToPath(new URL("../tools/contract_date_discrepancies.mjs", import.meta.url));
const SOURCES = "procurement_spine_sources.json";

const checkbookRow = (contract_id, start, end, registered, extra = {}) => ({
  contract_id, prime_contract_id: contract_id, prime_vendor: "EXAMPLE SUPPLY INC", agency: "Example Agency", pin: null,
  contract_version: "1", status: "registered", start_date: start, start, end, registration_date: registered, registered, ...extra,
});
const passportRow = (contract_id, start_date, end_date, registration_date, extra = {}) => ({
  ctr_id: `9${String(contract_id || "").replace(/\D/g, "").slice(-6) || "000000"}`, epin: "", contract_id,
  agency: "EXAMPLE AGENCY", vendor: "EXAMPLE SUPPLY INC", status: "Registered", start_date, end_date, registration_date, ...extra,
});

// A small release in the published shape. The two rows carrying real public
// contract IDs restate dates both publishers show for those contracts.
function baseRows() {
  return {
    checkbook_contracts: [
      checkbookRow("CT100020270000001", "2026-08-21", "2027-06-30", "2026-09-07"),
      checkbookRow("CT182020278801526", "2026-05-25", "2027-06-30", "2026-07-10", { contract_version: "3" }),
      checkbookRow("CT100020270000003", "2026-08-01", "2027-06-30", "2026-07-23"),
      checkbookRow("CT185720265400017", "2026-01-01", "2027-01-09", "2025-12-17"),
      checkbookRow("CT100020270000005", "2026-07-01", "2027-06-30", "2026-07-02"),
      checkbookRow("", "2026-07-01", "2027-06-30", "2026-07-02", { prime_contract_id: " " }),
      checkbookRow("CT100020270000007", "2026-07-01", "2027-06-30", "2026-07-02", { pin: "10026P0001001" }),
      checkbookRow("CT100020270000008", "2026-07-01", "2027-06-30", "2026-07-02", { prime_vendor: "Name Only Example LLC" }),
      checkbookRow("CT100020270000009", "2026-01-27", "2026-03-08", "2026-03-12"),
      checkbookRow("CT100020270000010", "2026-02-15", "2026-04-15", "2026-10-09"),
      checkbookRow("CT100020270000011", "2026-03-02", "2029-03-02", "2026-04-01"),
      checkbookRow("CT100020270000012", "07/10/2026", "2027-02-30", "2026-07-10"),
      checkbookRow("CT100020270000013", "2026-07-01", "2027-06-30", "2026-07-31", { prime_vendor: "=HYPERLINK(\"http://example.invalid\")" }),
      checkbookRow("ct1-000-20270000014 ", "2026-07-01", "2027-06-30", "2026-07-02"),
    ],
    passport_contracts: [
      passportRow("CT1-000-20270000001", "08/21/2026", "06/30/2027", "09/07/2026"),
      passportRow("CT1-820-20278801526", "05/25/2026", "06/30/2026", "07/10/2026"),
      passportRow("CT1-000-20270000003", "08/01/2026", "06/30/2027", "07/24/2026"),
      passportRow("CT1-857-20265400017", "01/01/2026", "01/09/2028", "", { status: "In Progress" }),
      passportRow("CT1-000-20270000005", "07/01/2026", "06/30/2027", "07/02/2026"),
      passportRow("CT1000-20270000005", "07/01/2026", "06/30/2028", "07/02/2026"),
      passportRow("", "07/01/2026", "06/30/2027", "07/02/2026"),
      passportRow("CT1-000-20270000907", "07/01/2026", "06/30/2027", "07/02/2026", { epin: "10026P0001001", vendor: "OTHER EXAMPLE CO" }),
      passportRow("CT1-000-20270000908", "07/01/2026", "06/30/2027", "07/02/2026", { vendor: "NAME ONLY EXAMPLE LLC" }),
      passportRow("CT1-000-20270000009", "01/27/2026", "03/08/2026", "03/12/2026"),
      passportRow("CT1-000-20270000011", "06/01/2026", "03/02/2029", "04/01/2026"),
      passportRow("CT1-000-20270000012", "07/10/2026", "06/30/2027", "07/10/2026"),
      passportRow("CT1-000-20270000013", "07/01/2026", "06/30/2027", "07/31/2026"),
      passportRow("CT1-000-20270000014", "2026-07-01", "06/30/2027", "07/02/2026"),
    ],
  };
}

function sourcesDocument(rows, { checkbook = "2026-12-19T11:59:45.428Z", passport = "2026-08-06" } = {}) {
  return JSON.stringify({
    schema_version: 2,
    sources: {
      passport_contracts: { source_system: "passport-public-contracts", population: passport ? { pulled_on: passport } : {} },
      checkbook_contracts: { source_system: "checkbook-contracts", ...(checkbook ? { pulled_at: checkbook } : {}) },
    },
    rows,
  });
}

const digest = (data) => createHash("sha256").update(data).digest("hex");

function writeRelease(dir, text, { release = "release-a", manifest = {} } = {}) {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", SOURCES), text);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    inputs: { [SOURCES]: { path: `data/${SOURCES}`, sha256: digest(text), bytes: Buffer.byteLength(text), release } },
    ...manifest,
  }));
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "source-date-comparison-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const cli = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });

function compare(rows, options = {}) {
  const database = new DatabaseSync(":memory:");
  try {
    const result = compareSourceDates({ database, document: sourcesDocument(rows, options.dates), release: { id: "release-a", input: SOURCES }, scope: options.scope });
    return { ...result, document: readSourceDateComparison(result.json) };
  } finally {
    database.close();
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1; } else if (char === '"') quoted = false; else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; } else if (char === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; } else cell += char;
  }
  const [header, ...body] = rows;
  return body.map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index]])));
}

const byKey = (document) => new Map(document.records.map((record) => [record.contract_key, record]));

test("contract IDs and each source's date format are validated separately", () => {
  assert.equal(normalizeContractId(" ct1-820-20278801526 "), "CT182020278801526");
  assert.equal(normalizeContractId("  "), null);
  assert.equal(normalizeContractId(null), null);
  assert.equal(parseIsoDate("2026-07-10"), "2026-07-10");
  assert.equal(parseIsoDate("07/10/2026"), null);
  assert.equal(parseIsoDate("2027-02-30"), null);
  assert.equal(parseUsDate("07/10/2026"), "2026-07-10");
  assert.equal(parseUsDate("2026-07-10"), null);
  assert.equal(parseUsDate("13/01/2026"), null);
  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("  @cmd"), "'  @cmd");
  assert.equal(csvCell("-12 units"), "'-12 units");
  assert.equal(csvCell(-12), "-12");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell(null), "");
});

test("pairs unique contract IDs and reports what each source asserted", () => {
  const { document, coverage } = compare(baseRows());
  assert.equal(document.schema, SOURCE_DATE_COMPARISON_SCHEMA);
  assert.equal(document.method.threshold_days, REGISTRATION_BADGE_MIN_DAYS);
  assert.deepEqual(coverage.pairs, {
    unique_contract_id_pairs: 9,
    agree_on_all_three_dates: 3,
    differ_with_both_evaluated: 3,
    incomplete: 3,
    differing_field: { start: 1, end: 1, registered: 1 },
    changed_test: { registered_after_start: 1, registered_over_threshold_after_start: 0, registered_after_end: 1 },
    pairs_with_any_changed_test: 2,
    differ_without_changed_test: 1,
  });
  const records = byKey(document);

  const reversed = records.get("CT182020278801526");
  assert.equal(reversed.comparison, "differ");
  assert.deepEqual(reversed.differing_fields, ["end"]);
  assert.deepEqual(reversed.changed_tests, ["registered_after_end"]);
  assert.equal(reversed.checkbook.tests.registered_after_end, false);
  assert.equal(reversed.passport.tests.registered_after_end, true);
  assert.equal(reversed.passport.gaps.registered_minus_end_days, 10);
  assert.equal(reversed.checkbook.contract_id, "CT182020278801526");
  assert.equal(reversed.checkbook.contract_version, "3");
  assert.equal(reversed.passport.contract_id, "CT1-820-20278801526");
  assert.deepEqual(reversed.passport.stated, { start: "05/25/2026", end: "06/30/2026", registered: "07/10/2026" });
  assert.deepEqual(reversed.passport.locator, { input: SOURCES, release: "release-a", pointer: "/rows/passport_contracts/1", row_index: 1 });
  // Two sources observed on different dates never yield a publisher-error conclusion.
  assert.deepEqual(reversed.conclusion, { state: "withheld", reasons: ["sources_observed_on_different_dates", "no_dated_version_history"] });

  const visible = records.get("CT100020270000003");
  assert.equal(visible.comparison, "differ");
  assert.deepEqual(visible.differing_fields, ["registered"]);
  assert.deepEqual(visible.changed_tests, []);
  assert.equal(visible.conclusion.state, "withheld");

  const startMoved = records.get("CT100020270000011");
  assert.deepEqual(startMoved.changed_tests, ["registered_after_start"]);
  assert.equal(startMoved.checkbook.gaps.registered_minus_start_days, 30);
  assert.equal(startMoved.checkbook.tests.registered_over_threshold_after_start, false, "exactly the threshold is not over it");
  assert.equal(startMoved.passport.gaps.registered_minus_start_days, -61);

  assert.equal(records.get("CT100020270000001").conclusion.state, "sources_agree");
  assert.equal(document.records.filter((record) => record.conclusion.state === "withheld").length, 6);
});

test("an unregistered or unparsed assertion is incomplete, never a mismatch", () => {
  const { document } = compare(baseRows());
  const records = byKey(document);
  const pending = records.get("CT185720265400017");
  assert.equal(pending.comparison, "incomplete");
  assert.deepEqual(pending.changed_tests, []);
  assert.equal(pending.passport.status, "In Progress");
  assert.equal(pending.passport.evaluated, false);
  assert.deepEqual(pending.passport.not_evaluated_reasons, ["missing_registered_date", "status_not_registered"]);
  assert.deepEqual(pending.passport.tests, { registered_after_start: null, registered_over_threshold_after_start: null, registered_after_end: null });
  assert.deepEqual(pending.conclusion, { state: "withheld", reasons: ["assertion_not_evaluated"] });

  assert.deepEqual(records.get("CT100020270000012").checkbook.not_evaluated_reasons, ["invalid_start_date", "invalid_end_date"]);
  assert.deepEqual(records.get("CT100020270000014").passport.not_evaluated_reasons, ["invalid_start_date"]);
  assert.equal(records.get("CT100020270000014").checkbook.contract_id, "ct1-000-20270000014 ", "the raw ID is retained");
});

test("duplicate, empty, PIN-only and name-only candidates stay unresolved and are counted once", () => {
  const rows = baseRows();
  const { document, coverage } = compare(rows);
  for (const source of ["checkbook", "passport"]) {
    const side = coverage[source];
    assert.equal(side.rows, rows[`${source}_contracts`].length);
    assert.equal(side.rows_paired + side.rows_unmatched, side.rows, "every row is paired or unmatched exactly once");
    assert.equal(Object.values(side.unmatched_by_reason).reduce((sum, value) => sum + value, 0), side.rows_unmatched);
    assert.equal(side.rows_evaluated + side.rows_not_evaluated, side.rows);
  }
  assert.equal(coverage.pairs.agree_on_all_three_dates + coverage.pairs.differ_with_both_evaluated + coverage.pairs.incomplete, coverage.pairs.unique_contract_id_pairs);
  assert.deepEqual(coverage.checkbook.unmatched_by_reason, { duplicate_contract_id_in_other_source: 1, empty_contract_id: 1, no_contract_id_counterpart: 3 });
  assert.deepEqual(coverage.passport.unmatched_by_reason, { duplicate_contract_id_in_source: 2, empty_contract_id: 1, no_contract_id_counterpart: 2 });
  assert.equal(coverage.passport.duplicated_contract_keys, 1);
  assert.equal(coverage.checkbook.rows_with_empty_contract_id, 1);
  assert.equal(document.unmatched.length, coverage.checkbook.rows_unmatched + coverage.passport.rows_unmatched);
  assert.ok(document.unmatched.every((record) => record.conclusion.state === "unresolved"));
  const located = new Set(document.unmatched.map((record) => `${record.source}${record.observation.locator.pointer}`));
  assert.equal(located.size, document.unmatched.length);

  const reasons = (source, id) => document.unmatched.find((record) => record.source === source && record.observation.contract_id === id).conclusion.reasons;
  assert.deepEqual(reasons("checkbook", "CT100020270000007").slice(0, 2), ["no_contract_id_counterpart", "pin_only_candidate_unresolved"]);
  assert.ok(reasons("checkbook", "CT100020270000008").includes("name_only_candidate_unresolved"));
  assert.ok(!reasons("checkbook", "CT100020270000008").includes("pin_only_candidate_unresolved"));
  assert.equal(reasons("checkbook", "CT100020270000005")[0], "duplicate_contract_id_in_other_source");

  // Checkbook rows registered after their stated end: one agrees with its pair, one has no pair.
  assert.deepEqual(coverage.checkbook.registered_after_end, { rows: 2, counterpart_agrees: 1, counterpart_reverses: 0, counterpart_not_evaluated: 0, no_counterpart: 1 });
  assert.deepEqual(coverage.passport.registered_after_end, { rows: 2, counterpart_agrees: 1, counterpart_reverses: 1, counterpart_not_evaluated: 0, no_counterpart: 0 });
});

test("the result does not depend on source row order", () => {
  const forward = compare(baseRows()).document;
  const rows = baseRows();
  rows.checkbook_contracts.reverse();
  rows.passport_contracts.reverse();
  const backward = compare(rows).document;
  const unlocated = (document) => JSON.parse(JSON.stringify([document.coverage, document.records, document.unmatched], (key, value) => (key === "locator" ? undefined : value)));
  assert.deepEqual(unlocated(backward), unlocated(forward));
  assert.notDeepEqual(backward.records[0].checkbook.locator, forward.records[0].checkbook.locator);
});

test("an unavailable source is refused rather than reported as zero", () => {
  const attempt = (document) => {
    const database = new DatabaseSync(":memory:");
    try {
      return compareSourceDates({ database, document });
    } finally {
      database.close();
    }
  };
  assert.throws(() => attempt(JSON.stringify({ rows: { checkbook_contracts: [] } })), { code: "input_incomplete" });
  assert.throws(() => attempt("{"), { code: "input_invalid" });
  const empty = compare({ checkbook_contracts: [], passport_contracts: [] }, { dates: { checkbook: null, passport: null } });
  assert.equal(empty.coverage.pairs.unique_contract_id_pairs, 0, "two present, empty sources are a measured zero");
  assert.equal(empty.document.sources.checkbook.observed_at_state, "unavailable");
  assert.equal(empty.document.sources.checkbook.observed_at, null);
  const undated = compare(baseRows(), { dates: { checkbook: null, passport: "2026-08-06" } });
  assert.deepEqual(byKey(undated.document).get("CT182020278801526").conclusion.reasons, ["source_date_unavailable", "no_dated_version_history"]);
  assert.throws(() => readSourceDateComparison(JSON.stringify({ schema: "source-date-comparison.v2" })), { code: "export_schema_unsupported" });
});

test("scope filters narrow the records and keep whole-release denominators", () => {
  const all = compare(baseRows());
  const changed = compare(baseRows(), { scope: { changed_only: true } });
  assert.deepEqual(changed.document.records.map((record) => record.contract_key), ["CT100020270000011", "CT182020278801526"]);
  assert.deepEqual(changed.document.unmatched, []);
  assert.deepEqual(changed.coverage.pairs, all.coverage.pairs);
  assert.deepEqual(changed.coverage.in_scope, { pairs: 2, unmatched: 0 });
  const one = compare(baseRows(), { scope: { contract_ids: ["ct1-820-20278801526"] } });
  assert.deepEqual(one.document.records.map((record) => record.contract_key), ["CT182020278801526"]);
  assert.equal(compare(baseRows(), { scope: { comparisons: ["incomplete"] } }).document.records.length, 3);
  assert.equal(compare(baseRows(), { scope: { agencies: ["example agency"] } }).document.records.length, 9);
  assert.equal(compare(baseRows(), { scope: { agencies: ["Another Agency"] } }).document.records.length, 0);
  assert.throws(() => compare(baseRows(), { scope: { comparisons: ["maybe"] } }), { code: "invalid_scope" });
});

test("the command verifies the release, writes stable exports and replays byte for byte", (t) => {
  const root = workspace(t);
  const release = join(root, "release");
  const reports = join(root, "reports");
  writeRelease(release, sourcesDocument(baseRows()), { manifest: { checkbook: "2026-12-19T11:59:45.428Z", passport: "2026-08-06" } });
  // A comparison file beside the inputs is not named by the manifest and is never read.
  writeFileSync(join(release, "comparison.csv"), "contract_id,comparison\nCT182020278801526,Agree\n");

  const help = cli("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--input <dir>/);
  assert.match(help.stdout, /--changed-only/);
  assert.equal(cli("--input", release).status, 2);

  const first = cli("--input", release, "--output", reports);
  assert.equal(first.status, 0, first.stderr);
  const directory = join(reports, "release-a");
  const read = (name) => readFileSync(join(directory, name), "utf8");
  const jsonText = read("source-date-comparison.json");
  const csvText = read("source-date-comparison.csv");
  const receipt = JSON.parse(read("receipt.json"));
  const document = readSourceDateComparison(jsonText);
  assert.equal(receipt.exports.json.sha256, digest(jsonText));
  assert.equal(receipt.exports.csv.sha256, digest(csvText));
  assert.equal(receipt.release.sha256, digest(readFileSync(join(release, "data", SOURCES))));
  assert.deepEqual(receipt.coverage, document.coverage);
  assert.equal(document.release.id, "release-a");
  assert.equal(byKey(document).get("CT182020278801526").comparison, "differ", "the stray comparison file did not influence the result");

  const table = parseCsv(csvText);
  assert.deepEqual(Object.keys(table[0]), [...SOURCE_DATE_COMPARISON_CSV_COLUMNS]);
  assert.equal(table.length, document.records.length + document.unmatched.length);
  assert.equal(table.filter((row) => row.record_type === "pair").length, document.coverage.pairs.unique_contract_id_pairs);
  assert.equal(table.filter((row) => row.changed_tests).length, document.coverage.pairs.pairs_with_any_changed_test);
  const flipped = table.find((row) => row.contract_key === "CT182020278801526");
  assert.equal(flipped.changed_tests, "registered_after_end");
  assert.equal(flipped.passport_stated_end, "06/30/2026");
  assert.equal(flipped.checkbook_end, "2027-06-30");
  assert.equal(flipped.conclusion, "withheld");
  assert.equal(table.find((row) => row.contract_key === "CT100020270000013").checkbook_vendor, "'=HYPERLINK(\"http://example.invalid\")");
  assert.ok(table.every((row) => !/^[=+@]/.test(row.checkbook_vendor) && !/^[=+@]/.test(row.passport_vendor)));

  const replay = cli("--input", release, "--output", reports);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(read("source-date-comparison.json"), jsonText);
  assert.equal(read("source-date-comparison.csv"), csvText);
  assert.deepEqual(JSON.parse(read("receipt.json")), receipt);

  const scoped = cli("--input", release, "--output", reports, "--changed-only", "--agency", "Example Agency");
  assert.equal(scoped.status, 0, scoped.stderr);
  const scopedName = readdirSync(directory).find((name) => /^source-date-comparison\.scope-[0-9a-f]{12}\.json$/.test(name));
  assert.equal(readSourceDateComparison(read(scopedName)).records.length, 2);
  const amounts = cli("--input", release, "--output", reports, "--amount-comparison", "incomplete");
  assert.equal(amounts.status, 0, amounts.stderr);
  assert.deepEqual(JSON.parse(amounts.stdout).in_scope, { pairs: document.records.length, unmatched: 0 });
  assert.equal(read("source-date-comparison.json"), jsonText, "a filtered run never replaces the full export");
});

test("mismatched or incomplete inputs are refused and leave the valid export in place", (t) => {
  const root = workspace(t);
  const release = join(root, "release");
  const reports = join(root, "reports");
  const text = sourcesDocument(baseRows());
  writeRelease(release, text);
  assert.equal(cli("--input", release, "--output", reports).status, 0);
  const exported = join(reports, "release-a", "source-date-comparison.json");
  const before = readFileSync(exported, "utf8");
  const refused = (code) => {
    const result = cli("--input", release, "--output", reports);
    assert.equal(result.status, 2, result.stdout);
    // The refusal is the first stderr line. Node 22 follows it with its own
    // notice that node:sqlite is experimental; later releases print nothing more.
    assert.equal(JSON.parse(result.stderr.split("\n")[0]).code, code);
    assert.equal(readFileSync(exported, "utf8"), before);
    assert.deepEqual(readdirSync(join(reports, "release-a")).sort(), ["receipt.json", "source-date-comparison.csv", "source-date-comparison.json"]);
  };

  writeFileSync(join(release, "data", SOURCES), text.replace("2027-06-30", "2028-06-30"));
  refused("input_mismatch");
  writeFileSync(join(release, "data", SOURCES), `${text} `);
  refused("input_mismatch");
  rmSync(join(release, "data", SOURCES));
  refused("input_incomplete");
  rmSync(join(release, "manifest.json"));
  refused("input_incomplete");

  // Same release label, different bytes: the earlier export is kept.
  const rows = baseRows();
  rows.passport_contracts[1].end_date = "06/30/2027";
  writeRelease(release, sourcesDocument(rows));
  refused("release_conflict");
  writeRelease(release, JSON.stringify({ rows: { checkbook_contracts: [] } }));
  refused("input_incomplete");
  writeRelease(release, text, { manifest: { passport: "2026-09-01" } });
  refused("input_mismatch");
  writeRelease(release, text, { release: "../escape" });
  refused("manifest_invalid");
  assert.ok(!existsSync(join(root, "escape")));
});

test("a later release is computed without code changes and keeps the earlier receipt", (t) => {
  const root = workspace(t);
  const reports = join(root, "reports");
  const earlier = join(root, "earlier");
  const later = join(root, "later");
  writeRelease(earlier, sourcesDocument(baseRows()));
  assert.equal(cli("--input", earlier, "--output", reports).status, 0);
  const earlierReceipt = readFileSync(join(reports, "release-a", "receipt.json"), "utf8");

  // An independent later fixture: PASSPort now states the longer term, one
  // contract leaves the window, and a new disagreement appears.
  const rows = baseRows();
  rows.passport_contracts[1].end_date = "06/30/2027";
  rows.passport_contracts[2].registration_date = "09/15/2026";
  rows.checkbook_contracts.splice(8, 1);
  writeRelease(later, sourcesDocument(rows, { checkbook: "2027-01-15T10:00:00.000Z", passport: "2027-01-14" }), { release: "release-b" });
  const result = cli("--input", later, "--output", reports);
  assert.equal(result.status, 0, result.stderr);

  assert.equal(readFileSync(join(reports, "release-a", "receipt.json"), "utf8"), earlierReceipt);
  const current = readSourceDateComparison(readFileSync(join(reports, "release-b", "source-date-comparison.json"), "utf8"));
  assert.equal(current.coverage.pairs.unique_contract_id_pairs, 8);
  assert.equal(current.coverage.pairs.changed_test.registered_after_end, 0);
  assert.deepEqual(current.coverage.pairs.changed_test, { registered_after_start: 2, registered_over_threshold_after_start: 1, registered_after_end: 0 });
  assert.equal(current.coverage.pairs.pairs_with_any_changed_test, 2, "a pair that reverses two tests is counted once");
  assert.equal(byKey(current).get("CT182020278801526").comparison, "agree");
  assert.equal(current.coverage.checkbook.registered_after_end.rows, 1);

  const history = JSON.parse(readFileSync(join(reports, "release-history.json"), "utf8"));
  assert.deepEqual(history.releases.map((item) => item.release), ["release-a", "release-b"]);
  assert.equal(history.contracts_with_superseded_observations, 2);
  const superseded = history.superseded.find((item) => item.contract_key === "CT182020278801526");
  assert.deepEqual(superseded.observations.map((item) => [item.release, item.position, item.comparison]), [
    ["release-a", "superseded_by_later_release", "differ"],
    ["release-b", "latest_source_dates", "agree"],
  ]);
  assert.equal(superseded.observations[0].passport.stated.end, "06/30/2026", "the earlier observation is retained as stated");
  assert.match(history.resolution, /no release is chosen as correct/);
});

test("registered amounts, source dates and observed labels stay independent of date tests", () => {
  const ids = ["A", "B", "C", "D"];
  const rows = {
    checkbook_contracts: ids.map((id) => checkbookRow(id, "2025-01-01", "2025-12-31", "2025-01-01", {
      original: "$1,200.10", current: id === "A" ? 0 : 12.34, award_method: id === "D" ? "=Other" : "Bid",
    })),
    passport_contracts: ids.map((id) => passportRow(id, "01/01/2025", "12/31/2025", id === "A" ? "01/02/2025" : "01/01/2025", {
      award_amount: id === "C" ? null : 1200.1, current_amount: id === "B" ? "12.35" : id === "C" ? 12.34 : "0.00",
      status: id === "D" ? "In Progress" : "Registered", procurement_method: "Public bid",
    })),
  };
  const { document, csv, coverage } = compare(rows);
  const [a, b, c, d] = document.records;
  assert.equal(a.comparison, "differ");
  assert.equal(a.amounts.original_vs_award.comparison, "same");
  assert.equal(a.amounts.original_vs_award.checkbook_cents, 120010);
  assert.equal(a.amounts.current.comparison, "same");
  assert.equal(a.amounts.current.checkbook_cents, 0);
  assert.equal(b.comparison, "agree");
  assert.deepEqual(b.changed_tests, []);
  assert.deepEqual(b.amounts.current, {
    comparison: "different", checkbook_cents: 1234, passport_cents: 1235,
    checkbook_observed_at: document.sources.checkbook.observed_at, passport_observed_at: document.sources.passport.observed_at,
    reasons: ["sources_observed_on_different_dates"],
  });
  assert.equal(c.amounts.original_vs_award.passport_cents, null);
  assert.equal(c.amounts.original_vs_award.comparison, "incomplete");
  assert.equal(c.amounts.current.comparison, "same");
  assert.equal(d.amounts.current.passport_cents, 0);
  for (const amount of Object.values(d.amounts)) {
    assert.equal(amount.comparison, "incomplete");
    assert.ok(amount.reasons.includes("passport_not_registered"));
  }
  assert.deepEqual(coverage.amounts, {
    original_vs_award: { same: 2, different: 0, incomplete: 2 },
    current: { same: 2, different: 1, incomplete: 1 },
  });
  assert.deepEqual(document.method_pairs, [
    { checkbook_award_method: "=Other", passport_procurement_method: "Public bid", pairs: 1 },
    { checkbook_award_method: "Bid", passport_procurement_method: "Public bid", pairs: 3 },
  ]);
  const table = parseCsv(csv);
  assert.equal(table[1].passport_current_cents, "1235");
  assert.equal(table[2].passport_award_cents, "");
  assert.equal(table[3].checkbook_award_method, "'=Other");
  const filtered = compare(rows, { scope: { amount_comparisons: ["different"] } });
  assert.deepEqual(filtered.document.records, [b]);
  assert.deepEqual(filtered.coverage.amounts, coverage.amounts);
  assert.equal(filtered.document.method_pairs[0].pairs, 1);
  assert.throws(() => compare(rows, { scope: { amount_comparisons: ["maybe"] } }), { code: "invalid_scope" });
});
