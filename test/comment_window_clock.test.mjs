// A published contract-comment clock closes in America/New_York.
// Exclusive operators close at the instant. Inclusive operators close one second later.
// Date-only text never becomes midnight. Inject the instant through options.now.

import test from "node:test";
import assert from "node:assert/strict";
import {
  compileActionRail,
  contractCommentHandoff,
} from "../worker/src/lib/action_registry.mjs";

const COMMENT_URL = "https://a856-cityrecord.nyc.gov/RequestDetail/SYN-CONTRACT-0001";

function notice(phrase, overrides = {}) {
  return {
    request_id: "20260713020",
    agency_name: "Health and Mental Hygiene",
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + `Comments must be submitted ${phrase}.`,
    comment_url: COMMENT_URL,
    ...overrides,
  };
}

function primary(matter, now) {
  return compileActionRail(matter, {now})[0];
}

test("exclusive before closes at the New York instant and stays open one second earlier", () => {
  const matter = notice("before 10:00 A.M. on Monday, July 13, 2026");
  const open = contractCommentHandoff(matter, {now: "2026-07-13T13:59:59.000Z"});
  assert.equal(open.mode, "comment_open");
  assert.equal(open.destination, COMMENT_URL);
  assert.equal(open.published_clock, "July 13, 2026 at 10:00 a.m. America/New_York");
  assert.equal(open.closes_at, "2026-07-13T14:00:00.000Z");
  assert.equal(primary(matter, "2026-07-13T13:59:59.000Z").type, "comment");

  const closed = contractCommentHandoff(matter, {now: "2026-07-13T14:00:00.000Z"});
  assert.equal(closed.mode, "closed");
  assert.equal(closed.destination, null);
  assert.equal(primary(matter, "2026-07-13T14:00:00.000Z").label_key, "next_action_comment_closed");
});

test("inclusive by stays open at the instant and closes one second later", () => {
  const matter = notice("by 10:00 A.M. on Monday, July 13, 2026");
  assert.equal(contractCommentHandoff(matter, {now: "2026-07-13T14:00:00.000Z"}).mode, "comment_open");
  const closed = contractCommentHandoff(matter, {now: "2026-07-13T14:00:01.000Z"});
  assert.equal(closed.mode, "closed");
  assert.equal(closed.closes_at, "2026-07-13T14:00:01.000Z");
});

test("no later than is inclusive and until is exclusive", () => {
  const inclusive = notice("no later than 2:00 P.M. on Tuesday, September 1, 2026");
  assert.equal(contractCommentHandoff(inclusive, {now: "2026-09-01T18:00:00.000Z"}).mode, "comment_open");
  assert.equal(contractCommentHandoff(inclusive, {now: "2026-09-01T18:00:01.000Z"}).mode, "closed");

  const exclusive = notice("until 2:00 P.M. on Tuesday, September 1, 2026");
  assert.equal(contractCommentHandoff(exclusive, {now: "2026-09-01T17:59:59.000Z"}).mode, "comment_open");
  assert.equal(contractCommentHandoff(exclusive, {now: "2026-09-01T18:00:00.000Z"}).mode, "closed");
});

test("both daylight-saving offsets use New York civil time, including a Pacific wall clock", () => {
  // 2026-03-08 10:00 is EDT (UTC-4). 06:59:59 Pacific is one second before that instant.
  const spring = notice("before 10:00 A.M. on Sunday, March 8, 2026");
  assert.equal(primary(spring, "2026-03-08T13:59:59.000Z").type, "comment");
  assert.equal(primary(spring, "2026-03-08T14:00:00.000Z").label_key, "next_action_comment_closed");

  // 2026-11-01 10:00 is EST (UTC-5), after the fall-back hour.
  const fall = notice("before 10:00 A.M. on Sunday, November 1, 2026");
  assert.equal(contractCommentHandoff(fall, {now: "2026-11-01T14:59:59.000Z"}).mode, "comment_open");
  assert.equal(contractCommentHandoff(fall, {now: "2026-11-01T15:00:00.000Z"}).mode, "closed");
  assert.equal(contractCommentHandoff(fall, {now: "2026-11-01T15:00:00.000Z"}).published_clock, "November 1, 2026 at 10:00 a.m. America/New_York");
});

test("a spring-forward gap and a fall-back overlap do not open a submission", () => {
  const gap = notice("before 2:30 A.M. on Sunday, March 8, 2026");
  const gapHandoff = contractCommentHandoff(gap, {now: "2026-03-08T06:00:00.000Z"});
  assert.equal(gapHandoff.mode, "unknown");
  assert.equal(primary(gap, "2026-03-08T06:00:00.000Z").label_key, "read_official_notice");

  const fold = notice("before 1:30 A.M. on Sunday, November 1, 2026");
  assert.equal(contractCommentHandoff(fold, {now: "2026-11-01T05:00:00.000Z"}).mode, "unknown");
});

test("date-only text does not invent midnight and stays open through the New York day", () => {
  const matter = notice("before November 1, 2026");
  // 2026-11-01 00:00 EST and 23:59 EST are still the published day.
  assert.equal(contractCommentHandoff(matter, {now: "2026-11-01T05:00:00.000Z"}).mode, "comment_open");
  assert.equal(contractCommentHandoff(matter, {now: "2026-11-01T05:00:00.000Z"}).published_clock, null);
  assert.equal(contractCommentHandoff(matter, {now: "2026-11-02T04:59:00.000Z"}).mode, "comment_open");
  assert.equal(contractCommentHandoff(matter, {now: "2026-11-02T05:00:00.000Z"}).mode, "closed");
  // A caller that only has a calendar day still uses that day, not the process clock.
  assert.equal(contractCommentHandoff(matter, {today: "2026-11-01"}).mode, "comment_open");
  assert.equal(contractCommentHandoff(matter, {today: "2026-11-02"}).mode, "closed");
});

test("email-only, a conflicted clock, and a timed field with no operator stay on official instructions", () => {
  const emailOnly = notice("before 10:00 A.M. on Monday, July 13, 2026", {
    comment_url: undefined,
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Email comments to notices@example.nyc.gov before 10:00 A.M. on Monday, July 13, 2026.",
  });
  const emailHandoff = contractCommentHandoff(emailOnly, {now: "2026-07-13T13:59:59.000Z"});
  assert.equal(emailHandoff.mode, "unknown");
  assert.equal(emailHandoff.comment_email, "notices@example.nyc.gov");
  assert.equal(primary(emailOnly, "2026-07-13T13:59:59.000Z").label_key, "read_official_notice");

  const conflicted = notice(
    "before 10:00 A.M. on Monday, July 13, 2026. Comments must be submitted before 2:00 P.M. on Monday, July 13, 2026",
  );
  assert.equal(contractCommentHandoff(conflicted, {now: "2026-07-13T13:00:00.000Z"}).mode, "unknown");
  assert.notEqual(primary(conflicted, "2026-07-13T13:00:00.000Z").type, "comment");

  const noOperator = {
    request_id: "20260713021",
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    notice_text: "This is a notice seeking comments about the proposed contract below.",
    comment_by_date: "2026-07-13T10:00",
    comment_url: COMMENT_URL,
  };
  assert.equal(contractCommentHandoff(noOperator, {now: "2026-07-13T13:59:59.000Z"}).mode, "unknown");
  assert.equal(primary(noOperator, "2026-07-13T13:59:59.000Z").label_key, "read_official_notice");
});

test("a same-day timed deadline without a readable clock is not an open submission", () => {
  const matter = notice("before 10:00 A.M. on Monday, July 13, 2026");
  assert.equal(contractCommentHandoff(matter, {today: "2026-07-13"}).mode, "unknown");
  assert.equal(contractCommentHandoff(matter, {now: "not-a-clock"}).mode, "unknown");
  assert.equal(contractCommentHandoff(matter, {today: "2026-07-14"}).mode, "closed");
});

test("the guide shows the published clock, and rule and hearing rails ignore the injected instant", () => {
  const matter = notice("before 10:00 A.M. on Monday, July 13, 2026");
  const [action] = compileActionRail(matter, {now: "2026-07-13T13:59:59.000Z"});
  const steps = action.guide.render_steps(null, {t: (_key, vars) => vars.date, escape: (value) => value});
  assert.ok(steps.includes("July 13, 2026 at 10:00 a.m. America/New_York"));

  const hearing = compileActionRail({
    request_id: "20260713022",
    section_name: "Public Hearings and Meetings",
    type_of_notice_description: "Public Hearing",
    notice_text: "A public hearing will be held on this application.",
    participation_url: "https://us02web.zoom.us/j/123456789",
    deadline: "2026-08-10T14:30:00.000",
  }, {today: "2026-08-01", now: "2026-12-01T15:00:00.000Z"});
  assert.deepEqual(hearing.map((item) => item.type), ["attend", "calendar", "watch"]);

  const rule = compileActionRail({
    kind: "rule",
    section_name: "Agency Rules",
    lifecycle_stage: "comment-open",
    deadline: "2026-08-10",
    comment_url: "https://rules.cityofnewyork.us/rule/example",
    official_notice_url: "https://rules.cityofnewyork.us/rule/example",
  }, {today: "2026-08-01", now: "2026-12-01T15:00:00.000Z"});
  assert.equal(rule[0].type, "comment");
  assert.equal(rule[0].label_key, "rule_comment_btn");
});
