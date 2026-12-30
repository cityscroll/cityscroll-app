// Twenty files were found in December 2026 showing copies one to nine months
// old. Each had a builder and no job, and no page said so. These tests hold the
// check that refuses such a file.
import assert from "node:assert/strict";
import test from "node:test";

import { NOT_REFRESHED, namedDataFiles, readInputs, servedFileProblems } from "../tools/verify_served_file_refresh.mjs";

const REASON = "Settings chosen for this site and changed only by hand.";
const base = () => ({
  named: namedDataFiles([["site/page.mjs", 'fetch("/data/names.json")']]),
  declared: {},
  jobs: { nightly: { every_hours: 24 }, yearly: { every_hours: 9000 } },
  artifacts: [],
  generated: [],
  steps: { names: ['write("site/data/names.json")'] },
  readings: [{ kinds: ["names"] }],
  notRefreshed: [],
  kinds: { names: { limit_days: 14 }, undated: { limit_days: 14 } },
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
  assert.match(declared({ kept: "refreshed", job: "yearly", record_kind: "names" }).join(), /read every 9000 hours, and called out of date after 336/);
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
