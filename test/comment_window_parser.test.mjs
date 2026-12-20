// Comment-window deadline matrix. The baseline matcher required a calendar date
// immediately after the operator, so a clock time first dropped the deadline.
// Normalized expectations below are the shared parser contract.

import test from "node:test";
import assert from "node:assert/strict";
import * as workerRegistry from "../worker/src/lib/action_registry.mjs";
import browserRegistry from "../site/action_registry.js";

const FAILING_BASELINE_RE = new RegExp(
  "\\bcomments?\\b[\\s\\S]{0,140}?\\b(?:before|by|until|no\\s+later\\s+than)\\s+"
  + "((?:January|February|March|April|May|June|July|August|September|October|November|December)"
  + "\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}[/-]\\d{1,2}[/-](?:\\d{2}|\\d{4}))",
  "i",
);

const EXAMPLES = [
  { request_id: "20260713001", pin: "86626S0001001", phrase: "by 10:00 A.M. on Monday, July 13, 2026", day: "2026-07-13", local_time: "10:00", operator: "by", precision: "minute" },
  { request_id: "20260720002", pin: "86626S0001002", phrase: "by 10:00 A.M. on Monday, July 20, 2026", day: "2026-07-20", local_time: "10:00", operator: "by", precision: "minute" },
  { request_id: "20260727003", pin: "86626S0001003", phrase: "by 10:00 A.M. on Monday, July 27, 2026", day: "2026-07-27", local_time: "10:00", operator: "by", precision: "minute" },
  { request_id: "20260803004", pin: "86626S0001004", phrase: "by 10:00 A.M. on Monday, August 3, 2026", day: "2026-08-03", local_time: "10:00", operator: "by", precision: "minute" },
  { request_id: "20260810005", pin: "86626S0001005", phrase: "by 10:00 A.M. on Monday, August 10, 2026", day: "2026-08-10", local_time: "10:00", operator: "by", precision: "minute" },
  { request_id: "20260817006", pin: "86626S0001006", phrase: "by 10:00 A.M. on Monday, August 17, 2026", day: "2026-08-17", local_time: "10:00", operator: "by", precision: "minute" },
  { request_id: "20260824007", pin: "86626S0002007", phrase: "by 2:00 P.M. on Monday, August 24, 2026", day: "2026-08-24", local_time: "14:00", operator: "by", precision: "minute" },
  { request_id: "20260901008", pin: "86626S0002008", phrase: "no later than 2:00 P.M. on Tuesday, September 1, 2026", day: "2026-09-01", local_time: "14:00", operator: "no later than", precision: "minute" },
];

function joinedNotice(example) {
  return {
    request_id: example.request_id,
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + `E-PIN: ${example.pin}. Comments must be submitted ${example.phrase}.`,
  };
}

function splitNotice(example) {
  return {
    request_id: example.request_id,
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    additional_description_1: "<p>This is a notice seeking comments about the proposed contract below.</p>",
    additional_description_2: `<p>Comments must be submitted ${example.phrase}.</p>`,
    additional_description_3: `<p><strong>E-PIN:</strong> ${example.pin}</p>`,
  };
}

function expectedExtraction(example) {
  return {
    comment_deadline: example.day,
    day: example.day,
    local_time: example.local_time,
    operator: example.operator,
    precision: example.precision,
    source_span: example.phrase,
    conflicts: [],
  };
}

function assertSameOnBothSurfaces(matter, expected) {
  const fromWorker = workerRegistry.extractContractCommentDeadline(matter);
  const fromBrowser = browserRegistry.extractContractCommentDeadline(matter);
  assert.deepEqual(fromWorker, expected);
  assert.deepEqual(fromBrowser, expected);
  const workerEvidence = workerRegistry.contractPublicCommentEvidence(matter);
  const browserEvidence = browserRegistry.contractPublicCommentEvidence(matter);
  assert.equal(workerEvidence.comment_deadline, expected.comment_deadline);
  assert.deepEqual(workerEvidence.deadline_extraction, expected);
  assert.deepEqual(browserEvidence.deadline_extraction, workerEvidence.deadline_extraction);
}

test("failing baseline: a date-immediately-after-operator matcher misses every time-first example", () => {
  const missed = EXAMPLES.filter((example) => !FAILING_BASELINE_RE.test(`Comments must be submitted ${example.phrase}.`));
  assert.equal(missed.length, EXAMPLES.length);
});

test("A1: eight official examples recover from joined text and from split description fields", () => {
  const seen = new Set();
  for (const example of EXAMPLES) {
    assert.equal(seen.has(example.request_id), false);
    assert.equal(seen.has(example.pin), false);
    seen.add(example.request_id);
    seen.add(example.pin);
    const expected = expectedExtraction(example);
    assertSameOnBothSurfaces(joinedNotice(example), expected);
    assertSameOnBothSurfaces(splitNotice(example), expected);
    assert.match(expected.source_span, new RegExp(example.local_time === "10:00" ? "10:00 A\\.M\\." : "2:00 P\\.M\\."));
  }
  assert.equal(EXAMPLES.filter((example) => example.local_time === "10:00").length, 6);
  assert.equal(EXAMPLES.filter((example) => example.local_time === "14:00").length, 2);
});

test("A1: a day-only sentence stays date precision and does not invent a clock time", () => {
  const matter = {
    request_id: "20261101009",
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted before November 1, 2026.",
  };
  assertSameOnBothSurfaces(matter, {
    comment_deadline: "2026-11-01",
    day: "2026-11-01",
    local_time: null,
    operator: "before",
    precision: "day",
    source_span: "before November 1, 2026",
    conflicts: [],
  });
});

test("A2: conflicting fields, impossible weekdays, impossible dates, and competing clauses stay unresolved", () => {
  const family = {
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
  };
  const disagreement = {
    ...family,
    request_id: "20260810011",
    comment_by_date: "2026-08-03",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Monday, August 10, 2026.",
  };
  const disagreed = workerRegistry.extractContractCommentDeadline(disagreement);
  assert.equal(disagreed.comment_deadline, null);
  assert.equal(disagreed.conflicts.some((item) => item.kind === "field_disagreement"), true);
  assert.deepEqual(disagreed, browserRegistry.extractContractCommentDeadline(disagreement));

  const weekday = {
    ...family,
    request_id: "20260728012",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Monday, July 28, 2026.",
  };
  const badWeekday = workerRegistry.extractContractCommentDeadline(weekday);
  assert.equal(badWeekday.comment_deadline, null);
  assert.equal(badWeekday.conflicts.some((item) => item.kind === "impossible_weekday"), true);

  const impossible = {
    ...family,
    request_id: "20260231013",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on February 31, 2026.",
  };
  const badDate = workerRegistry.extractContractCommentDeadline(impossible);
  assert.equal(badDate.comment_deadline, null);
  assert.equal(badDate.conflicts.some((item) => item.kind === "impossible_date"), true);

  const competing = {
    ...family,
    request_id: "20260810014",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Monday, August 10, 2026. "
      + "Written comments must be submitted by 2:00 P.M. on Tuesday, September 1, 2026.",
  };
  const both = workerRegistry.extractContractCommentDeadline(competing);
  assert.equal(both.comment_deadline, null);
  assert.equal(both.conflicts.some((item) => item.kind === "competing_clauses"), true);
});

test("A2: a contract term, generic due date, meeting link, category, or unrelated bid cannot fill the deadline", () => {
  const family = {
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    request_id: "20260713015",
  };
  const cases = [
    { notice_text: "This is a notice seeking comments about the proposed contract below. The contract term ends before June 30, 2027." },
    { notice_text: "This is a notice seeking comments about the proposed contract below.", deadline: "2026-07-13" },
    { notice_text: "Join the hearing at https://us02web.zoom.us/j/123456789 before July 13, 2026." },
    { notice_text: "Category: Goods. July 13, 2026." },
    { notice_text: "This is a notice seeking comments about the proposed contract below. Bids are due by 10:00 A.M. on Monday, July 13, 2026." },
    {
      additional_description_1: "<p>Comments must be submitted by</p>",
      additional_description_2: "<p>June 30, 2027.</p>",
    },
  ];
  for (const body of cases) {
    const extracted = workerRegistry.extractContractCommentDeadline({...family, ...body});
    assert.equal(extracted.comment_deadline, null, JSON.stringify(body));
    assert.deepEqual(extracted, browserRegistry.extractContractCommentDeadline({...family, ...body}));
  }
});

test("A2: an hour without minutes is hour precision, and a channel URL may sit before the operator", () => {
  const hourOnly = {
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    request_id: "20260713016",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10 A.M. on Monday, July 13, 2026.",
  };
  assertSameOnBothSurfaces(hourOnly, {
    comment_deadline: "2026-07-13",
    day: "2026-07-13",
    local_time: "10:00",
    operator: "by",
    precision: "hour",
    source_span: "by 10 A.M. on Monday, July 13, 2026",
    conflicts: [],
  });

  const withUrl = {
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Notice",
    request_id: "20261101017",
    notice_text: "Written comments may be submitted at https://a856-cityrecord.nyc.gov/RequestDetail/SYN-CONTRACT-0001 before November 1, 2026.",
  };
  const extracted = workerRegistry.extractContractCommentDeadline(withUrl);
  assert.equal(extracted.comment_deadline, "2026-11-01");
  assert.equal(extracted.local_time, null);
  assert.deepEqual(extracted, browserRegistry.extractContractCommentDeadline(withUrl));
});
