import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  HOLDOUT_EVENT_TARGET,
  ROLL_CALL_GATE,
  SAMPLE_STRATA,
  SESSION_POPULATION,
  selectStratifiedEventItems,
} from "../tools/build_official_roll_call_tranche.mjs";

function candidate({ stratum, eventId, date, body, action, itemId }) {
  return {
    stratum,
    request_id: `notice-${eventId}`,
    event: { EventId: eventId, EventDate: `${date}T18:00:00Z`, EventBodyName: body },
    item: {
      EventItemId: itemId,
      EventItemMatterId: `matter-${itemId}`,
      EventItemActionName: action,
    },
  };
}

test("roll-call sample declares the fixed promotion bars", () => {
  assert.equal(ROLL_CALL_GATE.minimum_distinct_events, 30);
  assert.equal(ROLL_CALL_GATE.minimum_retention_rate, 0.95);
  assert.equal(ROLL_CALL_GATE.minimum_reviewed_precision, 0.95);
  assert.deepEqual(SAMPLE_STRATA.map((row) => row.key), [
    "modern_2025_2026",
    "historical_2019_2024",
  ]);
});

test("stratified sample favors event diversity and retains both vintages", () => {
  const rows = [];
  for (let i = 0; i < 80; i += 1) {
    rows.push(candidate({
      stratum: "modern_2025_2026",
      eventId: `modern-${i}`,
      itemId: `modern-item-${i}`,
      date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
      body: i % 2 ? "Committee on Finance" : "Committee on Land Use",
      action: i % 2 ? "Approved" : "Passed",
    }));
    rows.push(candidate({
      stratum: "historical_2019_2024",
      eventId: `historical-${i}`,
      itemId: `historical-item-${i}`,
      date: `2023-01-${String((i % 28) + 1).padStart(2, "0")}`,
      body: i % 2 ? "Committee on Finance" : "Committee on Land Use",
      action: i % 2 ? "Approved" : "Passed",
    }));
  }

  const selected = selectStratifiedEventItems(rows, 60);
  assert.equal(selected.length, 60);
  assert.equal(new Set(selected.map((row) => row.event.EventId)).size, 60);
  assert.equal(selected.filter((row) => row.stratum === "modern_2025_2026").length, 30);
  assert.equal(selected.filter((row) => row.stratum === "historical_2019_2024").length, 30);
});

// Full-session acquisition, exercised against a scripted publisher. Every
// record below is a fixture; nothing here reaches the network.
const {
  COUNCIL_SESSION,
  SESSION_GATE,
  measureSessionCoverage,
  runCouncilSessionAcquisition,
  sittingMemberIds,
} = await import("../tools/build_official_roll_call_tranche.mjs");

const MEASURED = "2026-06-30";
const seat = (id, name, district, end = "2029-12-31") => ({
  person_id: id,
  person_name: name,
  terms: [{ term_start: "2026-01-01", term_end: end, district }],
});
const HUB = {
  101: seat("101", "Member One", "1"),
  102: seat("102", "Member Two", "2"),
  103: seat("103", "Member Three", "3"),
  900: seat("900", "Former Member", "9", "2025-12-31"),
};
const FAST_PACING = {
  pacingNow: () => 0,
  pacingSleep: async () => {},
};

function sessionPublisher({ failEvents = new Set(), voters = ["101", "102", "103"], eventCount = 5, eventsStatus = 200 } = {}) {
  const events = Array.from({ length: eventCount }, (_, i) => ({
    EventId: 5000 + i,
    EventDate: `2026-03-${String(i + 1).padStart(2, "0")}T00:00:00`,
    EventBodyName: "Committee on Finance",
  }));
  const calls = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
    if (url.hostname === "data.cityofnewyork.us") return json([]);
    const items = url.pathname.match(/\/Events\/(\d+)\/EventItems$/);
    if (items) {
      if (failEvents.has(items[1])) return json({ error: "unavailable" }, 500);
      return json([
        { EventItemId: Number(`${items[1]}1`), EventItemMatterId: 77, EventItemMatterFile: "Int 0001-2026", EventItemMatterName: "A fixture bill", EventItemActionName: "Approved by Committee", EventItemRollCallFlag: 1 },
        { EventItemId: Number(`${items[1]}2`), EventItemMatterId: null, EventItemTitle: "Roll call" },
      ]);
    }
    if (/\/EventItems\/\d+\/Votes$/.test(url.pathname)) {
      return json([
        ...voters.map((id) => ({ VotePersonId: Number(id), VotePersonName: HUB[id]?.person_name || `Member ${id}`, VoteValueName: "Affirmative" })),
        // Not in the member list: kept out of the materialized rows.
        { VotePersonId: 555, VotePersonName: "Unlisted Person", VoteValueName: "Negative" },
      ]);
    }
    if (url.pathname.endsWith("/Events")) {
      if (eventsStatus !== 200) return json({ Message: "Invalid Token" }, eventsStatus);
      return json(Number(url.searchParams.get("$skip") || 0) === 0 ? events : []);
    }
    return json([], 404);
  };
  return { fetchImpl, calls, events };
}

test("session gate declares full sitting-member coverage and an 80% hearing floor", () => {
  assert.equal(COUNCIL_SESSION.start, "2026-01-01");
  assert.equal(SESSION_GATE.minimum_sitting_member_coverage, 1);
  assert.equal(SESSION_GATE.minimum_hearing_coverage, 0.8);
  assert.deepEqual(sittingMemberIds(HUB, MEASURED), ["101", "102", "103"]);
  assert.deepEqual(sittingMemberIds(HUB, ""), []);
});

test("session acquisition promotes exact-id rows for every sitting member", async () => {
  const { fetchImpl, calls } = sessionPublisher();
  const { receipt, peopleDoc, materialized } = await runCouncilSessionAcquisition({
    ...FAST_PACING,
    token: "fixture-token", fetchImpl, measuredAt: MEASURED, personHub: HUB, write: false,
  });
  assert.equal(materialized, false, "write:false never touches a file");
  const coverage = receipt.session_coverage;
  assert.equal(coverage.held_event_count, 5);
  assert.equal(coverage.hearing_coverage_rate, 1);
  assert.equal(coverage.sitting_member_coverage_rate, 1);
  assert.deepEqual(coverage.sitting_members_without_votes, []);
  assert.equal(coverage.gate.promoted, true);
  // Only matter-bearing items are probed: one per event.
  assert.equal(calls.filter((path) => path.endsWith("/Votes")).length, 5);
  assert.equal(peopleDoc.rows.length, 15);
  assert.equal(peopleDoc.person_count, 3);
  for (const row of peopleDoc.rows) {
    assert.match(row.person_id, /^\d+$/);
    assert.ok(HUB[row.person_id], "row binds to the member list by id");
    assert.equal(row.vote, "Affirmative");
    assert.ok(row.event_item_id && row.matter_id && row.event_date);
    assert.equal(row.request_id, null, "no strict notice join, no notice");
  }
  assert.equal(peopleDoc.rows.some((row) => row.person_id === "555"), false);
  assert.equal(receipt.after_live_audit.retained_person_id_rows, 20);
  assert.equal(receipt.after_live_audit.member_list_bound_rows, 15);
  assert.doesNotMatch(JSON.stringify(receipt), /fixture-token/);
});

test("session acquisition stays gated when a sitting member has no row or meetings fail", async () => {
  const missing = sessionPublisher({ voters: ["101", "102"] });
  const gated = await runCouncilSessionAcquisition({
    ...FAST_PACING,
    token: "fixture-token", fetchImpl: missing.fetchImpl, measuredAt: MEASURED, personHub: HUB, write: false,
  });
  assert.equal(gated.receipt.session_coverage.sitting_member_coverage_rate, 0.6667);
  assert.deepEqual(gated.receipt.session_coverage.sitting_members_without_votes, ["103"]);
  assert.equal(gated.receipt.promotion_gate.promoted, false);
  assert.equal(gated.peopleDoc, null, "a gated run materializes no rows");

  // Two of five agendas fail: 60% of meetings acquired is below the floor, and
  // a failed request is counted as a gap rather than as an empty roll call.
  const failing = sessionPublisher({ failEvents: new Set(["5000", "5001"]) });
  const degraded = await runCouncilSessionAcquisition({
    ...FAST_PACING,
    token: "fixture-token", fetchImpl: failing.fetchImpl, measuredAt: MEASURED, personHub: HUB, write: false,
  });
  assert.equal(degraded.receipt.session_coverage.hearing_coverage_rate, 0.6);
  assert.deepEqual(degraded.receipt.session_coverage.failed_event_ids, ["5000", "5001"]);
  assert.equal(degraded.receipt.promotion_gate.hearing_coverage_pass, false);
  assert.equal(degraded.peopleDoc, null);

  await assert.rejects(
    runCouncilSessionAcquisition({ token: "", fetchImpl: failing.fetchImpl, measuredAt: MEASURED, personHub: HUB, write: false }),
    /LEGISTAR_API_TOKEN is required/,
  );
  assert.equal(measureSessionCoverage({ measuredAt: MEASURED, personHub: HUB }).gate.promoted, false);
});

test("session publication requires 51 people and 30 events and keeps the previous tranche when the credential is rejected", async () => {
  assert.equal(SESSION_POPULATION.minimum_person_count, 51);
  assert.equal(SESSION_POPULATION.minimum_event_count, HOLDOUT_EVENT_TARGET);
  assert.equal(HOLDOUT_EVENT_TARGET, 30);

  const canary = "1000";
  const second = "1001";
  const former = "900";
  const sittingIds = Array.from({ length: 51 }, (_, index) => String(1000 + index));
  const hub = { [former]: seat(former, "Former Member", "9", "2025-12-31") };
  for (const id of sittingIds) hub[id] = seat(id, `Member ${id}`, String((Number(id) % 51) + 1));

  const root = mkdtempSync(join(tmpdir(), "roll-call-session-"));
  const peoplePath = join(root, "people.json");
  const votesPath = join(root, "votes.json");
  const healthPath = join(root, "health.json");
  const receiptDir = join(root, "receipts");
  const previous = `${JSON.stringify({ person_count: 19, event_count: 7, rows: [{ person_id: canary }] })}\n`;
  writeFileSync(peoplePath, previous);
  const outputPaths = { people: peoplePath, votes: votesPath, health: healthPath, receiptDir };

  try {
    const published = await runCouncilSessionAcquisition({
      ...FAST_PACING,
      token: "fixture-token",
      fetchImpl: sessionPublisher({ voters: sittingIds, eventCount: 30 }).fetchImpl,
      measuredAt: MEASURED,
      personHub: hub,
      write: true,
      outputPaths,
    });
    assert.equal(published.publishable, true);
    assert.equal(published.materialized, true);
    assert.ok(published.peopleDoc.person_count >= 51);
    assert.ok(published.peopleDoc.event_count >= 30);
    const publishedIds = new Set(published.peopleDoc.rows.map((row) => row.person_id));
    assert.equal(publishedIds.has(canary), true);
    assert.equal(publishedIds.has(second), true);
    assert.equal(publishedIds.has(former), false, "a former member is not given this session's votes");
    assert.equal(publishedIds.has("555"), false, "an id outside the member list stays unlinked");
    assert.equal(published.peopleDoc.member_vote_states[canary], "recorded");
    assert.equal(published.peopleDoc.member_vote_states[second], "recorded");
    assert.equal(published.receipt.session_coverage.sitting_member_states.find((row) => row.person_id === former), undefined);
    assert.equal(JSON.stringify(published.receipt).includes("fixture-token"), false);
    assert.equal(existsSync(votesPath), true);

    writeFileSync(peoplePath, previous);
    unlinkSync(votesPath);
    const coveredButSmall = await runCouncilSessionAcquisition({
      ...FAST_PACING,
      token: "fixture-token",
      fetchImpl: sessionPublisher().fetchImpl,
      measuredAt: MEASURED,
      personHub: HUB,
      write: true,
      outputPaths,
    });
    assert.equal(coveredButSmall.receipt.promotion_gate.promoted, true);
    assert.equal(coveredButSmall.publishable, false);
    assert.equal(coveredButSmall.materialized, false);
    assert.equal(readFileSync(peoplePath, "utf8"), previous, "coverage without the population floor does not publish");

    const short = await runCouncilSessionAcquisition({
      ...FAST_PACING,
      token: "fixture-token",
      fetchImpl: sessionPublisher({ voters: sittingIds.slice(0, 19), eventCount: 7 }).fetchImpl,
      measuredAt: MEASURED,
      personHub: hub,
      write: true,
      outputPaths,
    });
    assert.equal(short.publishable, false);
    assert.equal(short.materialized, false);
    assert.equal(readFileSync(peoplePath, "utf8"), previous, "a short tranche does not replace the previous file");
    assert.equal(existsSync(votesPath), false);

    const rejected = await runCouncilSessionAcquisition({
      ...FAST_PACING,
      token: "rejected-token",
      fetchImpl: sessionPublisher({
        voters: sittingIds,
        eventCount: 30,
        eventsStatus: 403,
      }).fetchImpl,
      measuredAt: MEASURED,
      personHub: hub,
      write: true,
      outputPaths,
    });
    assert.equal(rejected.materialized, false);
    assert.equal(rejected.sourceHealth.status, "unavailable");
    assert.equal(rejected.sourceHealth.credential, "LEGISTAR_API_TOKEN");
    assert.equal(rejected.sourceHealth.reason, "credential-rejected");
    assert.equal(rejected.sourceHealth.tranche_retained, true);
    assert.equal(readFileSync(peoplePath, "utf8"), previous);
    assert.equal(existsSync(votesPath), false);
    const health = JSON.parse(readFileSync(healthPath, "utf8"));
    assert.equal(health.status, "unavailable");
    assert.equal(health.credential, "LEGISTAR_API_TOKEN");
    assert.equal(JSON.stringify(health).includes("rejected-token"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session paces requests, reports exact refusal attempts, and retains prior data", async () => {
  for (const [stage, status, suffix, expectedAttempts] of [
    ["events", 429, "/Events", 1],
    ["event_items", 403, "/EventItems", 2],
    ["votes", 401, "/Votes", 22],
    ["votes", 429, "/Votes", 22],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "session-stop-"));
    try {
      const paths = { people: join(dir, "people"), votes: join(dir, "votes"), receiptDir: dir, health: join(dir, "health") };
      for (const path of [paths.people, paths.votes]) writeFileSync(path, "previous");
      const publisher = sessionPublisher({ eventCount: 20 });
      let denied = 0;
      let afterDenial = 0;
      let monotonicMs = 0;
      const legistarStartTimes = [];
      const result = await runCouncilSessionAcquisition({
        pacingNow: () => monotonicMs,
        pacingSleep: async (delayMs) => { monotonicMs += delayMs; },
        personHub: HUB, measuredAt: MEASURED, outputPaths: paths, token: "private-fixture",
        fetchImpl: async (input, init) => {
          const url = new URL(input);
          if (url.hostname === "webapi.legistar.com") legistarStartTimes.push(monotonicMs);
          if (denied) afterDenial++;
          if (url.pathname.endsWith(suffix)) {
            denied++;
            return new Response("private-fixture", { status });
          }
          return publisher.fetchImpl(input, init);
        },
      });
      assert.equal(denied, 1);
      assert.equal(afterDenial, 0);
      assert.equal(result.materialized, false);
      const health = JSON.parse(readFileSync(paths.health));
      assert.equal(health.stage, stage);
      assert.equal(health.http_status, status);
      assert.equal(health.requests_attempted, expectedAttempts);
      assert.equal(legistarStartTimes.length, expectedAttempts);
      assert.deepEqual(
        legistarStartTimes,
        Array.from({ length: expectedAttempts }, (_, index) => index * 500),
      );
      assert.equal(health.reason, status === 429 ? "rate-limited" : status === 403 ? "access-denied" : "credential-rejected");
      assert.equal(health.tranche_retained, true);
      assert.ok(!JSON.stringify(result).includes("private-fixture"));
      for (const path of [paths.people, paths.votes]) assert.equal(readFileSync(path, "utf8"), "previous");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
