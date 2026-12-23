// R·B — outcome counters, /stats, and the count-only /r redirect.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayStr, statsKey, lastNDays, parseRedirect, noticeUrl, validWatchParam, bumpStat, sumStat, STATS_TTL,
  bumpStatAllTime, bumpCategoryStat, readStatAllTime, readAllCategoryStats,
  bumpHistDay, readHistSeries, readHistEra, histDayKey, histEraKey,
  mergeRecoveredAllTime, categoryDayKey, bumpCategoryDayStat, readAllCategoryStatsWindow,
  snapshotHistDay, ensureHistEra,
} from "../src/lib/stats.mjs";
import { handleRedirect } from "../src/redirect.mjs";
import {
  buildPublicStatsBody,
  countSubscriptionMetrics,
  handlePrivateStats,
  handleStats,
  prewarmStats,
  statsEdgeCacheKey,
} from "../src/stats.mjs";

// A minimal in-memory KV double (get/put/list subset used by the stats helpers).
function fakeKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v, opts) { store.set(k, v); this.lastOpts = opts; },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    },
  };
}

const NOW = new Date("2026-07-02T15:00:00Z");

test("dayStr/statsKey match the repo's day-key convention", () => {
  assert.equal(dayStr(NOW), "2026-07-02");
  assert.equal(statsKey("click", "2026-07-02"), "stats:click:2026-07-02");
});

test("lastNDays walks backward from today, UTC", () => {
  assert.deepEqual(lastNDays(3, NOW), ["2026-07-02", "2026-07-01", "2026-06-30"]);
});

test("parseRedirect accepts real watch kinds + request ids", () => {
  assert.deepEqual(parseRedirect("/r/money/20260701123"), { kind: "money", id: "20260701123" });
  assert.deepEqual(parseRedirect("/r/entity/2026-0701-ABC"), { kind: "entity", id: "2026-0701-ABC" });
});

test("parseRedirect rejects junk: no URL smuggling, no odd chars, no empty parts", () => {
  for (const bad of [
    "/r/money/",                      // missing id
    "/r//123",                        // missing kind
    "/r/money/https://evil.example",  // URL-ish id
    "/r/money/1%2F..%2Fx",            // encoded slash junk
    "/r/MONEY/123",                   // kind must be lowercase slug
    "/r/money/123/extra",             // trailing segment
    "/r/" + "k".repeat(30) + "/1",    // kind too long
  ]) assert.equal(parseRedirect(bad), null, bad);
  assert.equal(parseRedirect(`/r/meetings/${encodeURIComponent("meeting:community_board:event with space")}`), null);
  assert.equal(parseRedirect(`/r/meetings/${encodeURIComponent("meeting:community_board:event\nline")}`), null);
});

test("noticeUrl always targets cityscroll.org (never an attacker-supplied URL)", () => {
  assert.equal(noticeUrl("20260701123"), "https://cityscroll.org/notices/20260701123");
  assert.ok(noticeUrl("a&b=c").startsWith("https://cityscroll.org/notices/"));
});

// w12-12: noticeUrl's second arg carries the originating watch's filter as a bounded query.
test("noticeUrl appends the watch filter as a ?w= query on the notice document", () => {
  const url = noticeUrl("20260701123", '{"lens":"money","filter":{"keywords":["education"]}}');
  assert.equal(url, "https://cityscroll.org/notices/20260701123?w=" +
    encodeURIComponent('{"lens":"money","filter":{"keywords":["education"]}}'));
});

test("noticeUrl omits ?w= entirely when there's nothing to carry", () => {
  assert.equal(noticeUrl("20260701123", null), "https://cityscroll.org/notices/20260701123");
});

test("validWatchParam accepts a well-formed watch payload and rejects junk", () => {
  const ok = '{"lens":"money","filter":{"keywords":["education"]}}';
  assert.equal(validWatchParam(ok), ok);
  assert.equal(validWatchParam(null), null);
  assert.equal(validWatchParam(""), null);
  assert.equal(validWatchParam("x".repeat(2001)), null); // over the length cap
  assert.equal(validWatchParam("has\ncontrol\x00chars"), null);
});

test("bumpStat increments a per-day counter with the self-cleaning TTL", async () => {
  const kv = fakeKV();
  await bumpStat(kv, "click", NOW);
  await bumpStat(kv, "click", NOW);
  assert.equal(kv.store.get("stats:click:2026-07-02"), "2");
  assert.equal(kv.lastOpts.expirationTtl, STATS_TTL);
});

test("bumpStat swallows KV failures — counting never breaks the request", async () => {
  await assert.doesNotReject(bumpStat({ async get() { throw new Error("kv down"); }, async put() {} }, "click", NOW));
  await assert.doesNotReject(bumpStat(null, "click", NOW));
});

test("sumStat sums the window and treats gaps as zero", async () => {
  const kv = fakeKV({ "stats:feed:2026-07-02": "3", "stats:feed:2026-06-30": "4" });
  assert.equal(await sumStat(kv, "feed", 7, NOW), 7);
  assert.equal(await sumStat(kv, "feed", 1, NOW), 3);
  assert.equal(await sumStat(null, "feed", 7, NOW), 0);
});

test("handleRedirect 302s to the permalink and counts total + per-kind", async () => {
  const kv = fakeKV();
  const waits = [];
  // handleRedirect is async (optional magic-link session exchange on ?s=).
  const res = await handleRedirect(
    new Request("https://api.cityscroll.org/r/money/20260701123"),
    { ALERT_STATE: kv }, { waitUntil: (p) => waits.push(p) }, "/r/money/20260701123",
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "https://cityscroll.org/notices/20260701123");
  await Promise.all(waits);
  assert.equal(kv.store.get(`stats:click:${dayStr(new Date())}`), "1");
  assert.equal(kv.store.get(`stats:click.money:${dayStr(new Date())}`), "1");
});

// w12-12: before, a digest link's ?w= filter param had nowhere to go — handleRedirect only
// ever built a bare notice target, so a click from a filtered digest landed on the plain
// notice view with no Matched evidence or interpretation echo. After, the encoded watch filter
// rides through the redirect and lands on the target's document query.
test("handleRedirect carries a well-formed ?w= filter through to the notice document", async () => {
  const kv = fakeKV();
  const w = encodeURIComponent('{"lens":"money","filter":{"keywords":["education"]}}');
  const res = await handleRedirect(
    new Request(`https://api.cityscroll.org/r/rfp/20260701123?w=${w}`),
    { ALERT_STATE: kv }, { waitUntil() {} }, "/r/rfp/20260701123",
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), `https://cityscroll.org/notices/20260701123?w=${w}`);
});

test("handleRedirect resolves the exact composite meeting digest link", async () => {
  const kv = fakeKV();
  const meetingId = "meeting:community_board:board@example.google.com::2026-09-08";
  const path = `/r/meetings/${encodeURIComponent(meetingId)}`;
  const w = encodeURIComponent('{"lens":"meetings","filter":{"communityBoard":"6"}}');
  const res = await handleRedirect(
    new Request(`https://api.cityscroll.org${path}?s=expired&w=${w}`),
    { ALERT_STATE: kv }, { waitUntil() {} }, path,
  );
  assert.equal(res.status, 302);
  assert.equal(
    res.headers.get("Location"),
    `https://cityscroll.org/meetings/${encodeURIComponent(meetingId)}?w=${w}`,
  );
});

test("meeting ids containing an https substring remain same-origin targets", async () => {
  const meetingId = "meeting:community_board:https://cbbronx.cityofnewyork.us/cb6/event/transportation-health-committees-2/";
  const path = `/r/meetings/${encodeURIComponent(meetingId)}`;
  const res = await handleRedirect(
    new Request(`https://api.cityscroll.org${path}`),
    { ALERT_STATE: fakeKV() }, { waitUntil() {} }, path,
  );
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get("Location"));
  assert.equal(target.origin, "https://cityscroll.org");
  assert.equal(target.pathname, `/meetings/${encodeURIComponent(meetingId)}`);
});

test("handleRedirect drops an oversized/garbled ?w= rather than relay it — plain notice link, not a broken redirect", async () => {
  const kv = fakeKV();
  const res = await handleRedirect(
    new Request(`https://api.cityscroll.org/r/rfp/20260701123?w=${"x".repeat(3000)}`),
    { ALERT_STATE: kv }, { waitUntil() {} }, "/r/rfp/20260701123",
  );
  assert.equal(res.headers.get("Location"), "https://cityscroll.org/notices/20260701123");
});

test("handleRedirect falls back to the homepage uncounted on junk paths", async () => {
  const kv = fakeKV();
  const res = await handleRedirect(new Request("https://api.cityscroll.org/r/x"), { ALERT_STATE: kv }, { waitUntil() {} }, "/r/x");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "https://cityscroll.org/");
  assert.equal(kv.store.size, 0);
});

test("bumpStatAllTime accumulates forever, no per-day reset and no TTL", async () => {
  const kv = fakeKV();
  await bumpStatAllTime(kv, "digest");
  await bumpStatAllTime(kv, "digest");
  await bumpStatAllTime(kv, "digest");
  assert.equal(kv.store.get("stats:alltime:digest"), "3");
  assert.equal(kv.lastOpts, undefined);
  assert.equal(await readStatAllTime(kv, "digest"), 3);
  assert.equal(await readStatAllTime(kv, "nl_search"), 0, "an untouched metric reads zero, not an error");
  assert.equal(await readStatAllTime(null, "digest"), 0);
});

test("bumpCategoryStat + readAllCategoryStats break a metric out by category, discovered dynamically", async () => {
  const kv = fakeKV();
  await bumpCategoryStat(kv, "digest", "Procurement");
  await bumpCategoryStat(kv, "digest", "Procurement");
  await bumpCategoryStat(kv, "digest", "land");
  await bumpCategoryStat(kv, "nl_search", "money"); // a different metric must not bleed into "digest"
  assert.deepEqual(await readAllCategoryStats(kv, "digest"), { Procurement: 2, land: 1 });
  assert.deepEqual(await readAllCategoryStats(kv, "nl_search"), { money: 1 });
  assert.deepEqual(await readAllCategoryStats(null, "digest"), {});
});

test("bumpCategoryStat is a no-op with no category, and swallows KV failures", async () => {
  const kv = fakeKV();
  await bumpCategoryStat(kv, "digest", null);
  assert.equal(kv.store.size, 0);
  await assert.doesNotReject(bumpCategoryStat({ async get() { throw new Error("kv down"); }, async put() {} }, "digest", "land"));
});

test("private stats preserve all-time totals and category breakdowns", async () => {
  const alertState = fakeKV({
    "stats:alltime:digest": "42",
    "stats:cat:digest:Procurement": "30",
    "stats:cat:digest:land": "12",
  });
  const nlMeter = fakeKV({
    "m:nl:2026-07-02": "7",
    "stats:alltime:nl_search": "9",
    "stats:cat:nl_search:money": "9",
  });
  const env = { ALERT_STATE: alertState, NL_METER: nlMeter, SUBS: fakeKV() };
  const res = await handlePrivateStats(new Request("https://api.cityscroll.org/admin/stats"), env, { now: NOW });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.nl_search.calls_today, 7);

  // Existing 7-day/today shape is untouched — additive only (last_run is the cron receipt).
  assert.deepEqual(Object.keys(body.digests).sort(), ["by_category", "catch_up_last_run", "catch_up_sent_all_time", "catch_up_sent_today", "lagging_subs", "last_run", "sent_all_time", "sent_last7d", "sent_today"]);
  assert.equal(body.digests.sent_today, 0);
  assert.equal(body.digests.sent_last7d, 0);
  assert.equal(body.digests.last_run, null);
  assert.equal(body.digests.catch_up_sent_today, 0);
  assert.equal(body.digests.catch_up_sent_all_time, 0);
  assert.equal(body.digests.catch_up_last_run, null);
  assert.equal(body.digests.lagging_subs, 0);

  // New all-time + category fields.
  assert.equal(body.digests.sent_all_time, 42);
  assert.deepEqual(body.digests.by_category, { Procurement: 30, land: 12 });
  assert.equal(body.nl_search.calls_all_time, 9);
  assert.equal(body.nl_search.by_category.money, 9);
  assert.equal(body.nl_search.by_category.meetings, 0, "unseen lenses are explicit zeroes, not missing rows");
});

test("private stats expose durable aggregate action-outcome totals when Analytics Engine SQL is unavailable", async () => {
  const today = dayStr(NOW);
  const alertState = fakeKV({
    [`stats:usage_action_opened:${today}`]: "10",
    [`stats:usage_outcome_prompted:${today}`]: "8",
    [`stats:usage_outcome_dismissed:${today}`]: "2",
    [`stats:usage_outcome_recorded:${today}`]: "4",
  });
  const res = await handlePrivateStats(
    new Request("https://api.cityscroll.org/admin/stats"),
    { ALERT_STATE: alertState, NL_METER: fakeKV(), SUBS: fakeKV() },
    { now: NOW },
  );
  const body = await res.json();

  assert.equal(body.usage.action_outcomes.opened_last7d, 10);
  assert.equal(body.usage.action_outcomes.prompted_last30d, 8);
  assert.equal(body.usage.action_outcomes.dismissed_last7d, 2);
  assert.equal(body.usage.action_outcomes.recorded_last30d, 4);
});

test("bumpHistDay accumulates per day with no TTL, unlike the 40-day rolling stats:<metric>:<day> counter", async () => {
  const kv = fakeKV();
  await bumpHistDay(kv, "digest", NOW);
  await bumpHistDay(kv, "digest", NOW);
  assert.equal(kv.store.get(histDayKey("digest", "2026-07-02")), "2");
  assert.equal(kv.lastOpts, undefined, "no expirationTtl — a hist:<metric>:<day> key must outlive the 40-day one");
});

test("readHistSeries returns every recorded day for a metric, discovered via list, not a fixed range", async () => {
  const kv = fakeKV({
    [histDayKey("digest", "2026-07-02")]: "3",
    [histDayKey("digest", "2026-07-13")]: "7",
    [histDayKey("nl_search", "2026-07-13")]: "15", // a different metric must not bleed in
  });
  assert.deepEqual(await readHistSeries(kv, "digest"), { "2026-07-02": 3, "2026-07-13": 7 });
  assert.deepEqual(await readHistSeries(null, "digest"), {});
});

test("before: /stats had no way to tell recovered history from live-counted history, so a time-series chart built from it would show every day as equally certain; after: hist:era:<metric> marks the first live day, and readHistEra surfaces it so the UI can label the split honestly", async () => {
  const kv = fakeKV({ [histEraKey("digest")]: "2026-07-14" });
  assert.equal(await readHistEra(kv, "digest"), "2026-07-14");
  assert.equal(await readHistEra(kv, "nl_search"), null, "an unset era must not default to some other metric's boundary");
  assert.equal(await readHistEra(null, "digest"), null);
});

test("private stats include a history block with per-day totals and the recovered/live boundary for both digests and nl_search", async () => {
  const alertState = fakeKV({
    [histDayKey("digest", "2026-07-02")]: "1",
    [histDayKey("digest", "2026-07-13")]: "2",
    [histEraKey("digest")]: "2026-07-14",
  });
  const nlMeter = fakeKV({
    [histDayKey("nl_search", "2026-07-13")]: "15",
    [histEraKey("nl_search")]: "2026-07-14",
  });
  const env = { ALERT_STATE: alertState, NL_METER: nlMeter, SUBS: fakeKV() };
  const res = await handlePrivateStats(new Request("https://api.cityscroll.org/admin/stats"), env);
  const body = await res.json();

  assert.deepEqual(body.history.digests.by_day, { "2026-07-02": 1, "2026-07-13": 2 });
  assert.equal(body.history.digests.live_from, "2026-07-14");
  assert.deepEqual(body.history.nl_search.by_day, { "2026-07-13": 15 });
  assert.equal(body.history.nl_search.live_from, "2026-07-14");
});

// ---- w12-14: all-time counter integrity ------------------------------------------------

test("before: sent_all_time only counted sends since bumpStatAllTime itself shipped, so a site with years of real sends could honestly read '2 digests all time' (the field-evidence bug — see backlog/w12-14); after: mergeRecoveredAllTime folds in every pre-era day recovered from the old short-lived counter, so the total reflects everything we can honestly account for", () => {
  const liveTotal = 2; // the exact field-evidence number
  const histSeries = {
    "2026-06-05": 1, // recovered from sendcount:<day> before bumpStatAllTime existed
    "2026-06-06": 3,
    "2026-07-14": 2, // the era day itself — already inside liveTotal, must not double-count
  };
  // Before this fix, /stats published liveTotal verbatim — the "before" behavior:
  assert.equal(liveTotal, 2);
  // After: only days strictly before the era boundary get folded in.
  assert.equal(mergeRecoveredAllTime(liveTotal, histSeries, "2026-07-14"), 2 + 1 + 3);
});

test("mergeRecoveredAllTime returns the live total unchanged when no era boundary is known — nothing is safe to add", () => {
  assert.equal(mergeRecoveredAllTime(5, { "2026-01-01": 9 }, null), 5);
  assert.equal(mergeRecoveredAllTime(5, {}, null), 5);
});

test("mergeRecoveredAllTime is a no-op addition when there's no recoverable pre-era history", () => {
  assert.equal(mergeRecoveredAllTime(42, { "2026-07-14": 1, "2026-07-15": 3 }, "2026-07-14"), 42);
});

// ---- w12-15: windowed per-category (per-lens) counters ---------------------------------

test("bumpCategoryDayStat increments a per-day-per-category counter with the rolling-window TTL", async () => {
  const kv = fakeKV();
  await bumpCategoryDayStat(kv, "nl_search", "money", NOW);
  await bumpCategoryDayStat(kv, "nl_search", "money", NOW);
  await bumpCategoryDayStat(kv, "nl_search", "land", NOW);
  assert.equal(kv.store.get(categoryDayKey("nl_search", "money", "2026-07-02")), "2");
  assert.equal(kv.store.get(categoryDayKey("nl_search", "land", "2026-07-02")), "1");
  assert.equal(kv.lastOpts.expirationTtl, STATS_TTL);
});

test("bumpCategoryDayStat is a no-op with no category, and swallows KV failures", async () => {
  const kv = fakeKV();
  await bumpCategoryDayStat(kv, "nl_search", null, NOW);
  assert.equal(kv.store.size, 0);
  await assert.doesNotReject(bumpCategoryDayStat({ async get() { throw new Error("kv down"); }, async put() {} }, "nl_search", "money", NOW));
});

test("readAllCategoryStatsWindow sums only days inside the window, per category, discovered dynamically", async () => {
  const kv = fakeKV({
    [categoryDayKey("nl_search", "money", "2026-07-02")]: "2",
    [categoryDayKey("nl_search", "money", "2026-06-25")]: "9", // outside a 7-day window from NOW
    [categoryDayKey("nl_search", "land", "2026-07-01")]: "1",
    [categoryDayKey("digest", "Procurement", "2026-07-02")]: "5", // a different metric must not bleed in
  });
  assert.deepEqual(await readAllCategoryStatsWindow(kv, "nl_search", 7, NOW), { money: 2, land: 1 });
  assert.deepEqual(await readAllCategoryStatsWindow(null, "nl_search", 7, NOW), {});
});

test("routing per lens: each lens's queries land under its own category-day key, never another lens's", async () => {
  const kv = fakeKV();
  for (const lens of ["money", "people", "land"]) await bumpCategoryDayStat(kv, "nl_search", lens, NOW);
  await bumpCategoryDayStat(kv, "nl_search", "money", NOW); // a second money query, same day
  const byLens = await readAllCategoryStatsWindow(kv, "nl_search", 7, NOW);
  assert.deepEqual(byLens, { money: 2, people: 1, land: 1 });
});

test("sum-consistency: summing the per-lens 7-day breakdown equals the plain 7-day total, for the same event stream", async () => {
  const kv = fakeKV();
  const events = ["money", "money", "land", "people", "money"];
  for (const lens of events) {
    await bumpStat(kv, "nl_search", NOW);
    await bumpCategoryDayStat(kv, "nl_search", lens, NOW);
  }
  const total = await sumStat(kv, "nl_search", 7, NOW);
  const byLens = await readAllCategoryStatsWindow(kv, "nl_search", 7, NOW);
  assert.equal(total, events.length);
  assert.equal(Object.values(byLens).reduce((a, b) => a + b, 0), total);
});

test("sum-consistency also holds all-time: summing the per-lens all-time breakdown equals the plain all-time total", async () => {
  const kv = fakeKV();
  const events = ["money", "money", "land", "rules"];
  for (const lens of events) {
    await bumpStatAllTime(kv, "nl_search");
    await bumpCategoryStat(kv, "nl_search", lens);
  }
  const total = await readStatAllTime(kv, "nl_search");
  const byLens = await readAllCategoryStats(kv, "nl_search");
  assert.equal(total, events.length);
  assert.equal(Object.values(byLens).reduce((a, b) => a + b, 0), total);
});

test("private stats preserve the 7-day nl_search total and its per-lens breakdown", async () => {
  const nlMeter = fakeKV({
    [statsKey("nl_search", dayStr(new Date()))]: "3",
    [categoryDayKey("nl_search", "money", dayStr(new Date()))]: "2",
    [categoryDayKey("nl_search", "land", dayStr(new Date()))]: "1",
  });
  const env = { ALERT_STATE: fakeKV(), NL_METER: nlMeter, SUBS: fakeKV() };
  const res = await handlePrivateStats(new Request("https://api.cityscroll.org/admin/stats"), env);
  const body = await res.json();
  assert.equal(body.nl_search.calls_last7d, 3);
  assert.equal(body.nl_search.by_category_last7d.money, 2);
  assert.equal(body.nl_search.by_category_last7d.land, 1);
  assert.equal(body.nl_search.by_category_last7d.meetings, 0);
});

test("private stats separate active watches from unique accounts and keep digest counts as send units", async () => {
  const today = dayStr(new Date());
  const subs = fakeKV({
    "sub:ada-1": JSON.stringify({ email: "Shared-Account", lens: "money" }),
    "sub:ada-2": JSON.stringify({ email: "shared-account", lens: "land" }),
    "sub:ada-paused": JSON.stringify({ email: "shared-account", paused: true, lens: "people" }),
    "sub:bo": JSON.stringify({ email: "Other-Account", lens: "rules" }),
  });
  const alertState = fakeKV({ [`sendcount:${today}`]: "1" });
  const metrics = await countSubscriptionMetrics({ SUBS: subs });
  assert.deepEqual(metrics, { active: 3, accounts: 2 });

  const res = await handlePrivateStats(
    new Request("https://api.cityscroll.org/admin/stats"),
    { ALERT_STATE: alertState, NL_METER: fakeKV(), SUBS: subs },
  );
  const body = await res.json();
  assert.deepEqual(body.subscriptions, { active: 3, accounts: 2 });
  assert.equal(body.digests.sent_today, 1, "two watches in one account remain one digest send unit");
});

test("topicless weekly-contracts defaults count as active watches and digest accounts", async () => {
  const subs = fakeKV({
    "sub:intent": JSON.stringify({
      email: "interest@example.com",
      no_topic: true,
      no_topic_default: true,
      source: "top-of-site",
      state: "confirmed",
      lens: "money",
      filter: {},
      freq: "weekly",
    }),
    "sub:watch": JSON.stringify({ email: "watch@example.com", lens: "rules", filter: {} }),
  });
  assert.deepEqual(await countSubscriptionMetrics({ SUBS: subs }), { active: 2, accounts: 2 });
});

test("developer and e2e plus-tag addresses are excluded from real subscriber counts", async () => {
  const subs = fakeKV({
    "sub:real": JSON.stringify({ email: "reader-real@example.com", lens: "money" }),
    "sub:e2e": JSON.stringify({ email: "jamesca2ro+scope-watch-e2e-20260806@gmail.com", lens: "money" }),
    "sub:flagged": JSON.stringify({ email: "reader@example.com", developer_test: true, lens: "money" }),
  });
  assert.deepEqual(await countSubscriptionMetrics({ SUBS: subs }), { active: 1, accounts: 1 });
});

// ---- w12-16: daily gauge snapshots (active watches has no discrete "event") -------------

test("snapshotHistDay writes today's gauge reading directly — not an increment — and a second call the same day overwrites rather than accumulates", async () => {
  const kv = fakeKV();
  await snapshotHistDay(kv, "watches_active", NOW, 14);
  assert.equal(kv.store.get(histDayKey("watches_active", "2026-07-02")), "14");
  await snapshotHistDay(kv, "watches_active", NOW, 15); // same day, later reading
  assert.equal(kv.store.get(histDayKey("watches_active", "2026-07-02")), "15", "overwrites, doesn't add to the prior reading");
  assert.equal(kv.lastOpts, undefined, "no TTL — a gauge snapshot is permanent history, same as bumpHistDay");
});

test("ensureHistEra sets the era boundary only the first time it's called — never clobbers a boundary a backfill script already set", async () => {
  const kv = fakeKV();
  await ensureHistEra(kv, "watches_active", NOW);
  assert.equal(await readHistEra(kv, "watches_active"), "2026-07-02");
  await ensureHistEra(kv, "watches_active", new Date("2026-08-01T00:00:00Z"));
  assert.equal(await readHistEra(kv, "watches_active"), "2026-07-02", "second call is a no-op — era stays pinned to the first day");
});

test("private stats include watches_active history without inventing a backfill", async () => {
  const alertState = fakeKV({
    [histDayKey("watches_active", "2026-07-14")]: "12",
    [histDayKey("watches_active", "2026-07-15")]: "14",
    [histEraKey("watches_active")]: "2026-07-14",
  });
  const env = { ALERT_STATE: alertState, NL_METER: fakeKV(), SUBS: fakeKV() };
  const res = await handlePrivateStats(new Request("https://api.cityscroll.org/admin/stats"), env);
  const body = await res.json();
  assert.deepEqual(body.history.watches_active.by_day, { "2026-07-14": 12, "2026-07-15": 14 });
  assert.equal(body.history.watches_active.live_from, "2026-07-14");
});

test("prewarmStats writes the public edge cache key (or reports no_cache_api offline)", async () => {
  const env = { ALERT_STATE: fakeKV(), NL_METER: fakeKV(), SUBS: fakeKV() };
  const result = await prewarmStats(env);
  // Node unit runs have no caches.default; Workers runtime returns warmed:true.
  if (typeof caches === "undefined") {
    assert.equal(result.warmed, false);
    assert.equal(result.reason, "no_cache_api");
  } else {
    assert.equal(result.warmed, true);
    assert.equal(result.status, 200);
  }
  const key = statsEdgeCacheKey("https://api.cityscroll.org");
  assert.match(key.url, /\/stats\?edge=search-usage-v4$/);
});

test("read-only stats prewarm builds the response without writing cache", async () => {
  const previousCaches = globalThis.caches;
  const puts = [];
  globalThis.caches = {
    default: {
      match: async () => null,
      put: async (request, response) => puts.push({ request, response }),
    },
  };
  try {
    const env = { ALERT_STATE: fakeKV(), NL_METER: fakeKV(), SUBS: fakeKV() };
    const result = await prewarmStats(env, { skipCacheWrite: true });
    assert.deepEqual(result, { warmed: false, skipped: "cache-write-suppressed", status: 200 });
    assert.equal(puts.length, 0);
  } finally {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
  }
});

test("public stats projects served coverage and no usage-class fields", async () => {
  const response = await handleStats(
    new Request("https://api.cityscroll.org/stats"),
    {},
    { waitUntil: async (promise) => promise },
    { now: "2026-08-05T18:00:00Z" },
  );
  const body = await response.json();
  assert.equal(body.schema, "public-stats.v4");
  assert.equal(body.coverage.available, true);
  assert.equal(body.coverage.measurement.units_are_not_summed, true);
  // The replaced response reported an upstream notice population and a hardcoded system count.
  assert.equal(Object.hasOwn(body, "city_record"), false);
  assert.equal(Object.hasOwn(body, "sources"), false);
  const sources = body.coverage.metrics.find((metric) => metric.metric_id === "served_sources_represented");
  assert.equal(sources.state, "measured");
  assert.ok(sources.value > 0);
  assert.ok(body.coverage.domains.length > 0);
  assert.equal(body.language_coverage.site_languages, 11);
  for (const removed of ["subscriptions", "digests", "digest_clicks", "feeds", "batch", "shared_investigations", "nl_search", "history", "usage"]) {
    assert.equal(Object.hasOwn(body, removed), false, `${removed} must remain private`);
  }
  // The usage summary is present as a shape even with no snapshot behind it, and says so
  // rather than reporting a zero nobody measured.
  assert.equal(body.search_usage.schema, "cityscroll.public_search_usage.v1");
  assert.equal(body.search_usage.available, false);
  assert.equal(body.search_usage.unavailable_reason, "no_verified_snapshot");
  assert.deepEqual(body.search_usage.periods, []);
});

test("the public response and the page project the same coverage artifact", async () => {
  const { readFileSync } = await import("node:fs");
  const snapshot = JSON.parse(readFileSync(new URL("../../site/data/served_coverage_snapshot.json", import.meta.url), "utf8"));
  const body = buildPublicStatsBody(undefined, new Date("2026-08-05T18:00:00Z"));
  assert.deepEqual(body.coverage.metrics, snapshot.metrics);
  assert.deepEqual(body.coverage.domains, snapshot.domains);
  assert.deepEqual(body.coverage.evidence_vintage, snapshot.evidence_vintage);
  // The page reads the same file over the static origin, so the two cannot disagree.
  const page = readFileSync(new URL("../../site/stats.html", import.meta.url), "utf8");
  assert.match(page, /fetch\("data\/served_coverage_snapshot\.json"/);
});

test("public stats never fetches a publisher while answering a request", async () => {
  let calls = 0;
  const response = await handleStats(
    new Request("https://api.cityscroll.org/stats"),
    {},
    { waitUntil: async (promise) => promise },
    { now: "2026-08-05T18:00:00Z", fetchImpl: async () => { calls += 1; return Response.json([]); } },
  );
  assert.equal(response.status, 200);
  assert.equal(calls, 0, "a public stats read must not reach an upstream publisher");
});

test("public stats states coverage as unavailable rather than inventing an empty one", () => {
  const body = buildPublicStatsBody({ schema: "something-else" }, new Date("2026-08-05T18:00:00Z"));
  assert.equal(body.coverage.available, false);
  assert.equal(body.coverage.unavailable_reason, "coverage_snapshot_unavailable");
  assert.deepEqual(body.coverage.metrics, []);
  assert.equal(body.language_coverage.site_languages, 11);
});
