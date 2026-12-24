// Preference-center pure helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  prefsPayload,
  isPrefsPayload,
  toPrefsWatchRow,
  applyWatchPatch,
  parsePrefsAction,
  companyAnswersView,
  withCompanyAnswerPatch,
  CUTOVER_COPY,
  UNSUB_IMMEDIATE_COPY,
  HEARTBEAT_HELP_COPY,
  PREFS_SCOPE,
} from "../src/lib/prefs.mjs";

const COMPANY_ANSWERS = {
  floor: "possible",
  profile: {
    work: "roofing",
    places: ["Queens"],
    days: 14,
    priorities: { work: 40, response: 25, location: 20, mwbe: 15 },
    certification: null,
    categories: [],
  },
};

test("prefs payload scope", () => {
  const p = prefsPayload("Ada@Example.com");
  assert.equal(p.sc, PREFS_SCOPE);
  assert.equal(p.e, "ada@example.com");
  assert.equal(isPrefsPayload(p), true);
  assert.equal(isPrefsPayload({ sc: "pins", e: "a@b.co" }), false);
  assert.equal(isPrefsPayload({ sc: "prefs", e: "not-an-email" }), false);
});

test("toPrefsWatchRow shapes a SUBS record", () => {
  const row = toPrefsWatchRow({
    email: "a@b.co",
    lens: "money",
    filter: { keywords: ["education"] },
    freq: "weekly",
    paused: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  }, "sub:abc");
  assert.equal(row.key, "sub:abc");
  assert.equal(row.freq, "weekly");
  assert.equal(row.paused, true);
  assert.match(row.query, /education/i);
});

test("applyWatchPatch: freq, pause, keywords", () => {
  const base = {
    email: "a@b.co",
    lens: "money",
    filter: { keywords: ["old"], minAmount: 1000000 },
    freq: "daily",
  };
  const paused = applyWatchPatch(base, { paused: true });
  assert.equal(paused.ok, true);
  assert.equal(paused.record.paused, true);

  const freq = applyWatchPatch(base, { freq: "weekly" });
  assert.equal(freq.record.freq, "weekly");

  const bad = applyWatchPatch(base, { freq: "hourly" });
  assert.equal(bad.ok, false);

  const kw = applyWatchPatch(base, { keywords: ["schools", "education"] });
  assert.equal(kw.ok, true);
  assert.deepEqual(kw.record.filter.keywords, ["schools", "education"]);
  // minAmount preserved through keyword patch
  assert.equal(kw.record.filter.minAmount, 1000000);
});

test("parsePrefsAction accepts form-style keywords string", () => {
  const a = parsePrefsAction({
    action: "update",
    key: "sub:abc",
    keywords: "schools, education",
    freq: "weekly",
  });
  assert.equal(a.action, "update");
  assert.equal(a.key, "sub:abc");
  assert.deepEqual(a.patch.keywords, ["schools", "education"]);
  assert.equal(a.patch.freq, "weekly");
});

test("company answers are shown on the manage row and kept out of the public filter", () => {
  const row = toPrefsWatchRow({
    email: "a@b.co",
    lens: "money",
    filter: { keywords: ["schools"], judge: COMPANY_ANSWERS },
    freq: "daily",
  }, "sub:fit");
  assert.equal(Object.hasOwn(row.filter, "judge"), false);
  assert.deepEqual(row.companyAnswers, COMPANY_ANSWERS);
  const view = companyAnswersView(row.companyAnswers);
  assert.equal(view.fitLine, "Sends Possible fits and Strong fits.");
  assert.deepEqual(view.lines[0], ["Work", "roofing"]);
  assert.deepEqual(view.lines[1], ["Places", "Queens"]);
  assert.deepEqual(view.lines[2], ["Response days", "14"]);
  assert.match(view.lines[3][1], /Work 40/);
  assert.deepEqual(view.lines[4], ["Certification", "Not stated"]);
  assert.deepEqual(view.lines[5], ["City categories", "None"]);
  const plain = toPrefsWatchRow({
    email: "a@b.co",
    lens: "money",
    filter: { keywords: ["schools"] },
    freq: "daily",
  }, "sub:plain");
  assert.equal(Object.hasOwn(plain, "companyAnswers"), false);
});

test("changing company answers replaces them; an invalid change is refused; all matches removes them", () => {
  const base = {
    email: "a@b.co",
    lens: "money",
    watch_id: "watch-1",
    filter: { keywords: ["schools"], judge: COMPANY_ANSWERS },
    freq: "daily",
  };
  const changeBody = {
    action: "update",
    key: "sub:fit",
    ca_floor: "strong",
    ca_work: "masonry",
    ca_places: "Brooklyn",
    ca_days: "7",
    ca_priority_work: "50",
    ca_priority_response: "20",
    ca_priority_location: "20",
    ca_priority_mwbe: "10",
    ca_certification: "yes",
    ca_categories: "12",
  };
  const changed = withCompanyAnswerPatch(parsePrefsAction(changeBody).patch, changeBody);
  const saved = applyWatchPatch(base, changed);
  assert.equal(saved.ok, true);
  assert.equal(saved.record.watch_id, "watch-1");
  assert.equal(saved.record.filter.judge.floor, "strong");
  assert.equal(saved.record.filter.judge.profile.work, "masonry");
  assert.deepEqual(saved.record.filter.judge.profile.places, ["Brooklyn"]);
  assert.equal(saved.record.filter.judge.profile.days, 7);
  assert.equal(saved.record.filter.judge.profile.certification, "yes");
  assert.deepEqual(saved.record.filter.judge.profile.categories, ["12"]);
  assert.deepEqual(saved.record.filter.keywords, ["schools"]);

  const refusedBody = {
    action: "update",
    key: "sub:fit",
    ca_floor: "possible",
    ca_work: "roofing",
    ca_places: "Queens",
    ca_days: "400",
    ca_priority_work: "40",
    ca_priority_response: "25",
    ca_priority_location: "20",
    ca_priority_mwbe: "15",
    ca_certification: "",
    ca_categories: "",
  };
  const refused = applyWatchPatch(base, withCompanyAnswerPatch(parsePrefsAction(refusedBody).patch, refusedBody));
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "judge-invalid");
  assert.equal(base.filter.judge.profile.days, 14);

  const cleared = applyWatchPatch(base, withCompanyAnswerPatch(parsePrefsAction({
    action: "update",
    key: "sub:fit",
    company_answers: "all",
  }), { company_answers: "all" }));
  assert.equal(cleared.ok, true);
  assert.equal(Object.hasOwn(cleared.record.filter, "judge"), false);
  assert.equal(cleared.record.watch_id, "watch-1");
});

test("CUTOVER_COPY documents next digest latency", () => {
  assert.match(CUTOVER_COPY, /next digest/i);
  assert.match(CUTOVER_COPY, /9am Eastern/i);
});

test("unsub and heartbeat help copy are explicit", () => {
  assert.match(UNSUB_IMMEDIATE_COPY, /immediate/i);
  assert.match(HEARTBEAT_HELP_COPY, /14 days/i);
  assert.match(HEARTBEAT_HELP_COPY, /still-watching/i);
});
