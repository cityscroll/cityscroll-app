import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import { writeMeetingNotices } from "../tools/build_meeting_notice_materialization.mjs";

import { assertMeetingCoverage } from "../tools/build_primary_documents.mjs";

const SILENT = { warn() {} };

function materializedRow(index, { body = true, rich = true } = {}) {
  const requestId = `2026090${String(index).padStart(4, "0")}`;
  return {
    request_id: requestId,
    ...(body ? { additional_description_1: `<p>Notice body ${index}</p>` } : {}),
    ...(rich ? { street_address_1: `${index} Civic Plaza` } : {}),
  };
}

function readModelFor(rows, extraRows = []) {
  const modelRows = [
    ...rows.map((row) => ({ ...row, meeting_id: `meeting:city_record:${row.request_id}` })),
    ...extraRows,
  ];
  return { counts: { city_record: modelRows.length }, rows: modelRows };
}

test("meeting coverage accepts a materialized City Record population above the richness floor", () => {
  const materialized = Array.from({ length: 20 }, (_, index) => materializedRow(index));
  const model = readModelFor(materialized);
  const summary = assertMeetingCoverage(model, materialized, materialized, SILENT);
  assert.deepEqual(summary, { materialized: 20, rich: 20 });
});

test("meeting coverage rejects a City Record count that drifted from the eligible input", () => {
  const materialized = Array.from({ length: 20 }, (_, index) => materializedRow(index));
  const model = readModelFor(materialized);
  model.counts.city_record = 19;
  assert.throws(
    () => assertMeetingCoverage(model, materialized, materialized, SILENT),
    /materialized 19\/20 eligible City Record meetings/,
  );
});

test("meeting coverage rejects a materialized population below the absolute richness floor", () => {
  const materialized = Array.from({ length: 9 }, (_, index) => materializedRow(index));
  const model = readModelFor(materialized);
  assert.throws(
    () => assertMeetingCoverage(model, materialized, materialized, SILENT),
    /notice richness for only 9 of 9 materialized City Record meetings \(floor 10\)/,
  );
});

test("meeting coverage rejects a collapse in the share of rich materialized notices", () => {
  const rich = Array.from({ length: 12 }, (_, index) => materializedRow(index));
  const bare = Array.from({ length: 20 }, (_, index) => materializedRow(100 + index, { body: false, rich: false }));
  const materialized = [...rich, ...bare];
  const model = readModelFor(materialized);
  assert.throws(
    () => assertMeetingCoverage(model, materialized, materialized, SILENT),
    /only 12 of 32 materialized City Record meetings carry notice richness \(floor 50%\)/,
  );
});

test("City Record richness floors ignore Council calendar rows in the same read model", () => {
  const materialized = Array.from({ length: 20 }, (_, index) => materializedRow(index));
  const council = {
    meeting_id: "meeting:nyc_legistar_events:22691",
    source_system: "nyc_legistar_events",
    event_id: "22691",
    title: "Committee on Contracts",
    event_date: "2026-09-23T10:00:00",
  };
  const model = readModelFor(materialized, [council]);
  model.counts.city_record = 20;
  const summary = assertMeetingCoverage(model, materialized, materialized, SILENT);
  assert.deepEqual(summary, { materialized: 20, rich: 20 });
  assert.equal(model.rows.some((row) => row.meeting_id === council.meeting_id), true);
});

test("meeting coverage reports the retired request-id sentinels instead of failing on them", () => {
  const materialized = Array.from({ length: 20 }, (_, index) => materializedRow(index));
  const retained = { meeting_id: "meeting:city_record:20260713006", request_id: "20260713006" };
  const model = readModelFor(materialized, [retained]);
  model.counts.city_record = 21;
  const warnings = [];
  const summary = assertMeetingCoverage(
    model,
    [...materialized, retained],
    materialized,
    { warn: (message) => warnings.push(message) },
  );
  assert.deepEqual(summary, { materialized: 20, rich: 20 });
  assert.deepEqual(warnings, [
    "City Record meeting 20260810053 is outside the current notice window",
    "City Record meeting 20260713006 is retained without materialized notice richness",
  ]);
});

test("a thin City Record acquisition leaves the last verified meeting input and vintage intact", () => {
  withTempDirSync("notice-coverage", (root) => {
    const path = join(root, "notices.json");
    const candidate = (rich) => ({
      as_of: "2026-12-15",
      row_count: 25,
      rows: Array.from({ length: 25 }, (_, index) => ({
        ...materializedRow(index, { body: index < rich }),
        section_name: "Public Hearings and Meetings",
        event_date: "2026-12-16T12:00:00",
      })),
    });
    const previous = JSON.stringify({ ...candidate(17), as_of: "2026-12-10" });
    writeFileSync(path, previous);
    for (const rich of [4, 12]) {
      assert.throws(() => writeMeetingNotices(candidate(rich), path), /notice richness/);
      assert.equal(readFileSync(path, "utf8"), previous);
    }
    writeMeetingNotices(candidate(13), path);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), candidate(13));
  });
});
