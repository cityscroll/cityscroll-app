// The property notices were read once, on August 3, 2026, and never again.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { classifyDispositionStage } from "../site/property_disposition_stage.mjs";
import { historyNotice, readHistory } from "../tools/read_property_disposition_history.mjs";

const held = JSON.parse(readFileSync(new URL("../site/data/property_sources/property_disposition_history.json", import.meta.url), "utf8"));
const NOW = new Date("2026-12-30T05:00:00Z");
const row = (id, extra = {}) => ({
  request_id: String(id), start_date: "2026-10-19T00:00:00.000", agency_name: "Environmental Protection",
  type_of_notice_description: "Notice", short_title: "Forest  project", section_name: "Property Disposition", ...extra,
});
const city = (rows, count = rows.length) => async (url) => {
  const query = new URL(url).searchParams;
  if (query.get("$select")) return Response.json([{ n: String(count) }]);
  return Response.json(rows.slice(Number(query.get("$offset")), Number(query.get("$offset")) + Number(query.get("$limit"))));
};

test("every notice of the section is read, dated the day it was read", async () => {
  const history = await readHistory({ fetchImpl: city(Array.from({ length: 1001 }, (_, i) => row(i))), pauseMs: 0, now: NOW });
  assert.deepEqual([history.observed_at, history.count, history.notices.length], ["2026-12-30", 1001, 1001]);
  assert.deepEqual(Object.keys(history), Object.keys(held));
});

test("the day is New York's, and the pattern made from it is never dated in the future", async () => {
  const read = async (now) => (await readHistory({ fetchImpl: city([row(1)]), pauseMs: 0, now: new Date(now) })).observed_at;
  // The nightly job reads at 7:15 in the evening, when it is already the next day in UTC.
  assert.equal(await read("2026-12-31T00:15:00Z"), "2026-12-30");
  assert.equal(await read("2026-12-30T06:06:00Z"), "2026-12-30");
  const model = JSON.parse(readFileSync(new URL("../site/data/property_disposition_timing_model.json", import.meta.url), "utf8"));
  // Noon was still to come when this was read, and the release refused every file beside it.
  assert.equal(model.generated_at, `${held.observed_at}T05:00:00Z`);
});

test("a short read or a refused request writes nothing", async () => {
  await assert.rejects(readHistory({ fetchImpl: city([row(1)], 2), pauseMs: 0, now: NOW }), /read 1 notices and the City Record counts 2/);
  await assert.rejects(readHistory({ fetchImpl: async () => new Response("", { status: 403 }), pauseMs: 0, now: NOW }), /answered 403/);
});

test("a stage found only in the body survives without the body", () => {
  const kept = historyNotice(row(1, { additional_description_1: "The timber was sold for $9,000 to the successful bidder." }));
  assert.equal(kept.disposition_stage, "award_or_conveyance");
  assert.equal(classifyDispositionStage(kept), kept.disposition_stage);
  assert.equal("additional_description_1" in kept, false);
  assert.equal(historyNotice(row(2)).short_title, "Forest project");
  for (const notice of held.notices) assert.equal(classifyDispositionStage(notice), notice.disposition_stage, notice.request_id);
});
