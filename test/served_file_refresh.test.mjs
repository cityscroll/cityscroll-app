// Twenty files were found in December 2026 showing copies one to nine months
// old. Each had a builder and no job, and no page said so. These tests hold the
// check that refuses such a file.
import assert from "node:assert/strict";
import test from "node:test";

import { FINISHED_RECORDS, RECORD_KINDS, outOfDateAfter, recordDate } from "../capabilities/record_dates.mjs";
import { NOT_REFRESHED, kindLimitProblems, namedDataFiles, readInputs, servedFileProblems } from "../tools/verify_served_file_refresh.mjs";

const REASON = "Settings chosen for this site and changed only by hand.";
const base = () => ({
  named: namedDataFiles([["site/page.mjs", 'fetch("/data/names.json")']]),
  declared: {},
  jobs: { nightly: { every_hours: 24 }, weekly: { every_hours: 168 }, yearly: { every_hours: 9000 } },
  artifacts: [],
  generated: [],
  steps: { names: ['write("site/data/names.json")'] },
  readings: [{ kinds: ["names", "slow"] }],
  notRefreshed: [],
  kinds: { names: { limit_days: 2 }, undated: { limit_days: 2 }, slow: { limit_days: 9 } },
});
const problems = (change) => servedFileProblems({ ...base(), ...change });
const declared = (row) => problems({ declared: { "names.json": row } });

test("a file that code reads and nothing keeps up to date is refused", () => {
  assert.match(problems({}).join(), /names\.json: read by site\/page\.mjs, and nothing says how/);
});

test("a source contract, the data build or a declaration answers for a file", () => {
  assert.deepEqual(problems({ artifacts: ["names.json"] }), []);
  assert.deepEqual(problems({ generated: ["names.json"] }), []);
  assert.deepEqual(declared({ kept: "refreshed", job: "nightly", record_kind: "names" }), []);
  assert.deepEqual(declared({ kept: "rebuilt", step: "names" }), []);
  assert.deepEqual(declared({ kept: "fixed", reason: REASON }), []);
  assert.deepEqual(declared({ kept: "changed-by-hand", reason: REASON }), []);
});

test("a refreshed file needs a real job, a data health row, and a job faster than its limit", () => {
  assert.match(declared({ kept: "refreshed", job: "nobody", record_kind: "names" }).join(), /no job named nobody/);
  assert.match(declared({ kept: "refreshed", job: "nightly", record_kind: "undated" }).join(), /no row for undated/);
  assert.match(declared({ kept: "refreshed", job: "yearly", record_kind: "names" }).join(), /read every 9000 hours, and called out of date after 48/);
  assert.match(declared({ kept: "refreshed", job: "nightly", record_kind: "slow" }).join(), /read every 24 hours, and slow stays current for 9 days; the most is 2/);
  assert.deepEqual(declared({ kept: "refreshed", job: "weekly", record_kind: "slow" }), []);
});

test("a declaration cannot be empty, invented or left behind", () => {
  assert.match(declared({ kept: "fixed", reason: "old" }).join(), /needs a reason/);
  assert.match(declared({ kept: "ignored", reason: REASON }).join(), /is not one of/);
  assert.match(declared({ kept: "fixed", reason: REASON, job: "nightly" }).join(), /job does not belong/);
  assert.match(declared({ kept: "changed-by-hand", reason: REASON, record_kind: "names" }).join(), /record_kind does not belong/);
  assert.match(declared({ kept: "rebuilt", step: "other" }).join(), /has no builder that names it/);
  assert.match(problems({ named: new Map(), declared: { "gone.json": { kept: "fixed", reason: REASON } } }).join(), /no site or connector code reads it/);
  assert.match(problems({ artifacts: ["names.json"], declared: { "names.json": { kept: "fixed", reason: REASON } } }).join(), /already covered/);
});

test("the files that no job reads again are a closed list, and each shows its age", () => {
  const row = { kept: "not-refreshed", reason: REASON, record_kind: "names" };
  const known = (change = {}) => problems({ notRefreshed: ["names.json"], declared: { "names.json": { ...row, ...change } } });
  assert.match(declared(row).join(), /a new file needs a job/);
  assert.deepEqual(known(), []);
  assert.match(known({ record_kind: "undated" }).join(), /no row for undated/);
  assert.match(problems({ notRefreshed: ["names.json"], artifacts: ["names.json"] }).join(), /take it off the list/);
});

test("every data file read today is kept up to date or says why not", () => {
  const inputs = readInputs();
  assert.deepEqual(servedFileProblems(inputs), []);
  assert.ok(inputs.named.size > 150);
  assert.deepEqual(NOT_REFRESHED, [], "every file has a job; a new one needs one too");
});

test("a limit follows the reading schedule", () => {
  assert.deepEqual([1, 6, 24, 96, 120, 168, 336, 720].map(outOfDateAfter), [2, 2, 2, 5, 7, 9, 18, 38]);
  const of = (kind, cadence = 24) => kindLimitProblems({ kinds: { names: kind }, contracts: [["names", "names-file"]], cadences: { "names-file": cadence } });
  assert.deepEqual(of({ read_every_hours: 24, limit_days: 2 }), []);
  assert.deepEqual(of({ read_every_hours: 24, limit_days: 1.5 }), []);
  assert.match(of({ read_every_hours: 24, limit_days: 45 }).join(), /read every 24 hours, and current for 45 days; the most is 2/);
  assert.match(of({ read_every_hours: 168, limit_days: 2 }, 168).join(), /read every 168 hours, and called out of date after 48/);
  assert.match(of({ limit_days: 2 }).join(), /no reading schedule/);
  assert.match(of({ read_every_hours: 720, limit_days: 38 }).join(), /said to be read every 720 hours, and names-file is refreshed every 24/);
  assert.match(of({ read_every_hours: 24, limit_days: 2 }, 0).join(), /has no refresh contract/);
});

test("no row of the data health page can outlive its job, and the exceptions are a closed list", () => {
  assert.deepEqual(kindLimitProblems(readInputs()), []);
  assert.deepEqual(FINISHED_RECORDS, {
    payments: "A fiscal year that has closed is read once, because its payments no longer change.",
  });
  const old = { nowMs: Date.parse("2028-01-01T00:00:00Z"), finished: true };
  assert.equal(recordDate("payments", "2026-12-30", old).state, "current");
  for (const id of Object.keys(RECORD_KINDS).filter((kind) => !FINISHED_RECORDS[kind])) {
    assert.throws(() => recordDate(id, "2026-12-30", old), /has no finished records/, id);
    assert.equal(recordDate(id, "2026-12-30", { nowMs: old.nowMs, behind: false }).state, "behind", id);
  }
});
