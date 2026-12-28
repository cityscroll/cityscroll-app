import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  NOTICE_EDGE_CACHE_OUTCOMES,
  NOTICE_EDGE_DOCUMENT_CACHE_OUTCOME,
  NOTICE_EDGE_RECORD_ORIGIN,
  noticeEdgeCacheOutcome,
  noticeEdgeSubrequestKind,
  noticeEdgeTimingHeader,
  parseNoticeEdgeTiming,
} from "../site/notice_edge_response.mjs";
import {
  NOTICE_EDGE_MEASUREMENT_ID,
  measureNoticeEdgeTerminals,
  main as measureMain,
} from "../tools/measure_notice_edge_response.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

const ceilings = readJson("../architecture/notice-edge-response-budget.json");
const routes = readJson("../site/_routes.json");

const terminals = await measureNoticeEdgeTerminals();

test("a cache outcome is drawn from a closed set and absence is never read as one", () => {
  assert.deepEqual(NOTICE_EDGE_CACHE_OUTCOMES, ["hit", "miss", "stale", "dynamic", "unknown"]);
  assert.equal(noticeEdgeCacheOutcome("HIT"), "hit");
  assert.equal(noticeEdgeCacheOutcome("hit"), "hit");
  assert.equal(noticeEdgeCacheOutcome(" MISS "), "miss");
  assert.equal(noticeEdgeCacheOutcome("EXPIRED"), "stale");
  assert.equal(noticeEdgeCacheOutcome("REVALIDATED"), "stale");
  assert.equal(noticeEdgeCacheOutcome("BYPASS"), "dynamic");
  assert.equal(noticeEdgeCacheOutcome("DYNAMIC"), "dynamic");
  // Absence and an unrecognized status are absence, never one of the four measured outcomes.
  for (const absent of [null, undefined, "", "   ", 0, {}, "SOMETHING_NEW"]) {
    assert.equal(noticeEdgeCacheOutcome(absent), "unknown");
  }
});

test("the response header carries durations and outcomes, and nothing else", () => {
  const header = noticeEdgeTimingHeader({
    documentMs: 41.26,
    recordMs: 33.4,
    assetsMs: 12,
    recordCacheOutcome: "hit",
  });
  assert.equal(
    header,
    'cs-doc;dur=41.3;desc="dynamic", cs-record;dur=33.4;desc="hit", cs-assets;dur=12',
  );
  const parsed = parseNoticeEdgeTiming(header);
  assert.equal(parsed["cs-doc"].outcome, NOTICE_EDGE_DOCUMENT_CACHE_OUTCOME);
  assert.equal(parsed["cs-record"].outcome, "hit");
  assert.equal(parsed["cs-record"].duration_ms, 33.4);
  assert.equal(parsed["cs-assets"].outcome, null);

  // An unmeasured duration is omitted rather than reported as zero, and an
  // outcome outside the closed set falls back to absence.
  const partial = noticeEdgeTimingHeader({ documentMs: null, recordMs: -1, recordCacheOutcome: "warm" });
  assert.equal(partial, 'cs-doc;desc="dynamic", cs-record;desc="unknown", cs-assets');
  assert.deepEqual(parseNoticeEdgeTiming(partial)["cs-record"], { duration_ms: null, outcome: "unknown" });
  assert.deepEqual(parseNoticeEdgeTiming(undefined), {});
});

test("subrequest kinds are a bounded vocabulary and an unknown target is not guessed at", () => {
  assert.equal(noticeEdgeSubrequestKind("/"), "shell");
  assert.equal(noticeEdgeSubrequestKind("/data/meeting_outcomes_snapshot.json"), "meeting-outcomes");
  assert.equal(noticeEdgeSubrequestKind("/data/notice_mandate_backlinks_lookup.json"), "mandate-backlinks");
  assert.equal(noticeEdgeSubrequestKind(`${NOTICE_EDGE_RECORD_ORIGIN}?id=123`), "record");
  assert.equal(noticeEdgeSubrequestKind("https://data.cityofnewyork.us/resource/dg92-zbpx.json"), "public-source");
  assert.equal(noticeEdgeSubrequestKind("/data/something_else.json"), "other");
  assert.equal(noticeEdgeSubrequestKind(null), "other");
});

test("the Notice document is produced per request and never served from an edge cache entry", () => {
  // Both halves of the claim: the route reaches the function, and the serving
  // path never reads or writes the Cache API. Either one changing makes the
  // document's `dynamic` outcome a measurement question again.
  assert.ok(routes.include.includes("/notices/*"));
  const edgeSource = readFileSync(new URL("../site/pages_edge.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(edgeSource, /caches\s*\.\s*(default|open)\b/);
  assert.equal(NOTICE_EDGE_DOCUMENT_CACHE_OUTCOME, "dynamic");
});

test("every Notice terminal stays inside its committed response-path ceilings", () => {
  for (const [name, ceiling] of Object.entries(ceilings.terminals)) {
    const measured = terminals[name];
    assert.ok(measured, `${name} terminal is measured`);
    assert.equal(measured.status, ceiling.status, `${name} status`);
    assert.ok(
      measured.subrequests <= ceiling.maxSubrequests,
      `${name} makes ${measured.subrequests} subrequests, ceiling ${ceiling.maxSubrequests}`,
    );
    assert.ok(
      measured.dependentStages <= ceiling.maxDependentStages,
      `${name} walks ${measured.dependentStages} dependent stages, ceiling ${ceiling.maxDependentStages}`,
    );
  }
  // The record read depends only on the requested id, so it is issued with the
  // resident reads rather than queued behind them. Re-serializing it would put
  // a round trip back on every Notice response.
  assert.equal(terminals.available.dependentStages, 1);
  assert.equal(terminals.absent.dependentStages, 1);
  assert.deepEqual(terminals.available.stages[0].subrequests, [
    "mandate-backlinks",
    "meeting-outcomes",
    "procurement-documents",
    "procurement-subjects",
    "record",
  ]);
  // The degradation path is genuinely dependent: it runs only once the record
  // read has failed, so it stays a second stage rather than a speculative fetch.
  assert.equal(terminals.unavailable.dependentStages, 2);
  assert.deepEqual(terminals.unavailable.stages[1].subrequests, ["public-source"]);
});

test("the record served is the record requested, and an unproducible record reaches its honest terminal", () => {
  for (const measured of Object.values(terminals)) {
    assert.equal(measured.requestedRecordId, NOTICE_EDGE_MEASUREMENT_ID);
  }
  // A produced record is cacheable downstream for a day; a record that could not
  // be produced is not, so a failure is never held out as a current record.
  assert.equal(terminals.available.status, 200);
  assert.match(terminals.available.cacheControl, /s-maxage=86400/);
  assert.equal(terminals.absent.status, 404);
  assert.equal(terminals.unavailable.status, 503);
  for (const measured of [terminals.absent, terminals.unavailable]) {
    assert.equal(
      measured.cacheControl,
      "public, max-age=60, s-maxage=60, stale-while-revalidate=60, stale-if-error=60",
    );
  }
});

test("the response header reports how the response was produced and identifies nobody", () => {
  for (const measured of Object.values(terminals)) {
    const parsed = parseNoticeEdgeTiming(measured.serverTiming);
    assert.deepEqual(Object.keys(parsed).sort(), ["cs-assets", "cs-doc", "cs-record"]);
    assert.equal(parsed["cs-doc"].outcome, "dynamic");
    assert.ok(NOTICE_EDGE_CACHE_OUTCOMES.includes(parsed["cs-record"].outcome));
    // Nothing about the record or the reader travels on the header.
    assert.doesNotMatch(measured.serverTiming, new RegExp(NOTICE_EDGE_MEASUREMENT_ID));
    assert.doesNotMatch(measured.serverTiming, /notices|id=/i);
  }
});

test("the response-path ceiling checker passes against the current Notice handler", async () => {
  assert.equal(await measureMain(["--check"]), 0);
});
