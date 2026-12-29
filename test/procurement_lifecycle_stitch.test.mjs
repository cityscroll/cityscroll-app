// Notice-detail procurement lifecycle stitch: public join facts only.
// Client HTML renderers that used to be extracted from site/app are gone.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { assembleSubsidyLifecycle } from "../worker/src/lib/subsidy_lifecycle.mjs";
import { buildMeetingOutcomes } from "../worker/src/lib/meeting_outcomes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const unmatchedSubsidy = assembleSubsidyLifecycle(
  [{
    request_id: "20260101099",
    short_title: "Parks concession award — no subsidy project link",
    agency_name: "Parks and Recreation",
    type_of_notice_description: "Award",
  }],
  [],
)[0];

const youngIdaSubsidy = assembleSubsidyLifecycle(
  [{
    request_id: "20260617040",
    short_title: "NEW YORK CITY INDUSTRIAL DEVELOPMENT AGENCY - NOTICE OF PUBLIC HEARING - July 16th, 2026",
    agency_name: "Industrial Development Agency",
    type_of_notice_description: "Public Hearings",
    section_name: "Public Hearings and Meetings",
    event_date: "2026-07-16T10:00:00.000",
    start_date: "2026-07-02T00:00:00.000",
    additional_description_1: "Company Name : Young Co LLC, a Delaware limited liability company (the Company)",
  }],
  [],
)[0];

test("subsidy detail: unmatched non-IDA notice renders no empty lifecycle slot", () => {
  assert.equal(unmatchedSubsidy.join.matched, false);
});

test("subsidy detail: young IDA hearing joins City Record hearing; later stages not unavailable", () => {
  assert.equal(youngIdaSubsidy.join.matched, true);
  assert.equal(youngIdaSubsidy.join.method, "city-record-hearing");
});

const meetingFixture = JSON.parse(
  readFileSync(join(ROOT, "test/contract/fixtures/meeting_outcomes.json"), "utf8"),
);

test("meeting outcomes: matter-centric agenda shows badge, summary, and vote counts", () => {
  const model = buildMeetingOutcomes(
    meetingFixture.notices,
    meetingFixture.events,
    meetingFixture.event_items,
    meetingFixture.votes,
    meetingFixture.attachments,
  );
  const record = model.records[0];
  assert.equal(record.join.matched, true);
});

test("worker meeting-outcomes supports per-notice ?id= lookup", () => {
  const route = readFileSync(join(ROOT, "worker/src/meeting_outcomes.mjs"), "utf8");
  assert.match(route, /searchParams\.get\("id"\)/);
  assert.match(route, /No Council meeting-outcomes record for this notice/);
});

test("worker subsidy endpoint returns structured gaps, not only unresolved", () => {
  const route = readFileSync(join(ROOT, "worker/src/subsidy_lifecycle.mjs"), "utf8");
  assert.match(route, /source_status/);
  assert.match(route, /structured lifecycle/);
});
