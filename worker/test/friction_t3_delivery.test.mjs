/**
 * Mail-sink delivery coverage for preparation-time minRemainingDays.
 * Companion to test/friction_t3_capability.test.mjs (site-node safe).
 *
 *   node --test worker/test/friction_t3_delivery.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { procurementDigestRow, stampDigestIdentity } from "../../site/procurement_digest_compile.mjs";
import { projectDeadlinesFromNoticeRow } from "../../site/procurement_deadline_projection.mjs";
import { rowMeetsMinRemainingDays } from "../../site/money_watch_min_remaining_days.mjs";
import { resolveTypedSourceDeadlines } from "../../warehouse/lib/typed_source_deadline.mjs";
import { recordsFromMtaOpportunityFixtures } from "../../warehouse/lib/mta_opportunities.mjs";
import { buildSharedProcurementReadModel } from "../../site/shared_procurement_read_model.mjs";
import { withPinnedClock } from "../../test/helpers/test_clock.mjs";
import { sanitize } from "../src/lib/filter.mjs";
import { useProcurementDigestSnapshot } from "../src/lib/compile.mjs";
import {
  consumeDigestJob,
  processAccountRollup,
  processOneSub,
} from "../src/alerts.mjs";
import {
  SECTION_STATUS,
  enqueueEvaluatedSection,
  listDeliveredItemIds,
  listWatchMembership,
} from "../src/lib/digest_outbox.mjs";
import { deriveSubscriberId, deriveWatchId } from "../src/lib/subscriptions.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const MTA_FIXTURES = read("warehouse/fixtures/authority-native-procurement/mta-opportunities.v1.json");
const DEADLINE_FIXTURES = read("warehouse/fixtures/authority-native-procurement/typed-source-deadlines.v1.json");
const DIGEST = read("site/data/procurement_digest_snapshot.json");
const OUTBOX_MIGRATION = readFileSync(join(ROOT, "worker/migrations/0018_digest_outbox.sql"), "utf8");
const REVISION_MIGRATION = readFileSync(join(ROOT, "worker/migrations/0030_digest_outbox_query_revision.sql"), "utf8");

const NATIVE_MODEL = buildSharedProcurementReadModel({
  sourceRecords: recordsFromMtaOpportunityFixtures(MTA_FIXTURES),
  generatedAt: MTA_FIXTURES.retrieved_at,
});
const OBJ_2138505 = NATIVE_MODEL.rows.find((row) => (
  row.procurement_id === "procurement:contract_reporter_number:2138505"
));
const DOB_FIXTURE = DEADLINE_FIXTURES.fixtures.find((row) => row.id === "dob-20260707026-current");

const PASS_NATIVE = "2026-09-11T16:00:00.000Z";
const FAIL_NATIVE = "2026-09-12T16:00:00.000Z";
const PASS_DOB = "2026-08-04T16:00:00.000Z";
const FAIL_DOB = "2026-08-05T16:00:00.000Z";
const PASS_GI = "2026-08-07T16:00:00.000Z";
const FAIL_GI = "2026-08-08T16:00:00.000Z";
const EMAIL = "prep-gate-delivery@example.com";
const SECRET = "s".repeat(32);

function dobNoticeRow(overrides = {}) {
  const projected = projectDeadlinesFromNoticeRow({
    request_id: "20260707026",
    agency_name: "Buildings",
    short_title: DOB_FIXTURE.short_title,
    type_of_notice_description: "Solicitation",
    due_date: "8/25/2026 1:00 PM",
    start_date: "2026-07-28",
    pin: "81026B0003",
  }, {
    resolution: resolveTypedSourceDeadlines(DOB_FIXTURE.assertions),
    source_url: DOB_FIXTURE.official_url,
  });
  return stampDigestIdentity({
    request_id: "20260707026",
    agency_name: "Buildings",
    short_title: DOB_FIXTURE.short_title,
    type_of_notice_description: "Solicitation",
    due_date: "8/25/2026 1:00 PM",
    start_date: "2026-07-28",
    pin: "81026B0003",
    response_deadline: projected.response_deadline,
    bid_opening: projected.bid_opening,
    ...overrides,
  });
}

function governorsIslandNoticeRow() {
  const projected = projectDeadlinesFromNoticeRow({
    request_id: "20260727019",
    agency_name: "Trust for Governors Island",
    short_title: "Governors Island Building 324 construction services",
    type_of_notice_description: "Solicitation",
    due_date: "8/28/2026 5:00 PM",
    start_date: "2026-07-31",
  });
  return stampDigestIdentity({
    request_id: "20260727019",
    agency_name: "Trust for Governors Island",
    short_title: "Governors Island Building 324 construction services",
    type_of_notice_description: "Solicitation",
    due_date: "8/28/2026 5:00 PM",
    start_date: "2026-07-31",
    response_deadline: projected.response_deadline,
    bid_opening: projected.bid_opening,
  });
}

function native2138505Row() {
  return stampDigestIdentity(procurementDigestRow(OBJ_2138505, NATIVE_MODEL));
}

function discoveryFilter(extra = {}) {
  return sanitize("money", { noticeType: "solicitation", ...extra });
}

function kv(map = {}) {
  return {
    get: async (k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null),
    put: async (k, v) => { map[k] = typeof v === "string" ? v : String(v); },
    delete: async (k) => { delete map[k]; },
    list: async (options = {}) => {
      const prefix = options.prefix || "";
      const keys = Object.keys(map).filter((k) => k.startsWith(prefix)).map((k) => ({ name: k }));
      return { keys, list_complete: true };
    },
  };
}

function d1(sqlite) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...params) {
          return {
            run() {
              const result = statement.run(...params);
              return { meta: { changes: Number(result.changes || 0) } };
            },
            all() { return { results: statement.all(...params) }; },
            first() { return statement.get(...params) || null; },
          };
        },
      };
    },
    async batch(statements) { return statements.map((statement) => statement.run()); },
  };
}

function openOutboxDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(OUTBOX_MIGRATION);
  sqlite.exec(REVISION_MIGRATION);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS notices (
      request_id TEXT PRIMARY KEY,
      section TEXT, agency TEXT, type_of_notice TEXT, category TEXT,
      short_title TEXT, description TEXT, vendor_name TEXT, pin TEXT,
      contract_amount REAL, contract_amount_valid INTEGER,
      start_date TEXT, due_date TEXT, haystack TEXT
    );
    CREATE TABLE IF NOT EXISTS ingest_state (k TEXT PRIMARY KEY, v TEXT);
  `);
  return sqlite;
}

function subscriberMails(sent) {
  return (Array.isArray(sent) ? sent : []).filter((payload) => (
    String(payload?.to || "").toLowerCase().includes(EMAIL.toLowerCase())
  ));
}

function mailEnv(sqlite, subsMap, stateMap = {}, sent, { sodaRows = [] } = {}) {
  const seeded = { ...stateMap };
  for (const raw of Object.values(subsMap)) {
    try {
      const record = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (record?.key && seeded[`lastsent:${record.key}`] == null) {
        seeded[`lastsent:${record.key}`] = "2026-09-10";
      }
    } catch { /* ignore */ }
  }
  return {
    SUBS: kv(subsMap),
    ALERT_STATE: kv(seeded),
    DB: d1(sqlite),
    ALERTS_LIVE: "true",
    RESEND_API_KEY: "rk",
    TOKEN_SECRET: SECRET,
    CONFIRM_BASE: "https://api.cityscroll.org",
    fetch: async (url, opts) => {
      const u = String(url);
      if (u.includes("data.cityofnewyork.us") || u.includes("dg92-zbpx")) {
        return Response.json(sodaRows);
      }
      if (u.includes("api.resend.com")) {
        sent.push(JSON.parse(opts.body));
        return Response.json({ id: `email_${sent.length}` });
      }
      throw new Error(`unexpected fetch: ${u}`);
    },
  };
}

async function moneySub({ filter, keySuffix = "lead", subscriberId = null } = {}) {
  const preparedFilter = discoveryFilter(filter);
  const key = `sub:t3d-${keySuffix}`;
  return {
    key,
    email: EMAIL,
    lens: "money",
    filter: preparedFilter,
    freq: "daily",
    channel: "email",
    createdAt: "2026-06-01T00:00:00.000Z",
    lang: "en",
    subscriber_id: subscriberId || await deriveSubscriberId(EMAIL),
    watch_id: await deriveWatchId(key),
  };
}

function runCtx(iso, extras = {}) {
  const now = new Date(iso);
  return {
    FROM: "CityScroll <alerts@cityscroll.org>",
    LIVE: true,
    heartbeatDays: 14,
    today: now.toISOString().slice(0, 10),
    now,
    nowMs: now.getTime(),
    isMonday: now.getUTCDay() === 1,
    counts: () => ({ "per-run": 0, daily: 0 }),
    caps: { "per-run": 25, daily: 50 },
    onSent: async () => {},
    capturePreviews: true,
    ...extras,
  };
}

async function enqueueOwed(env, sub, rows, clockIso) {
  await enqueueEvaluatedSection(env.DB, {
    lens: "money",
    kind: "rfp",
    status: SECTION_STATUS.SUCCESS,
    freshRows: rows,
    sourceObservedAt: clockIso,
    owedOrigin: "test-prep-gate-delivery",
  }, {
    watchId: sub.watch_id,
    subscriberId: sub.subscriber_id,
    sourceObservedAt: clockIso,
    now: clockIso,
  });
}

test("delivery A1: individual and rollup prep exclude queued rows after threshold crossing", async () => {
  assert.ok(OBJ_2138505);
  assert.ok(DOB_FIXTURE);

  {
    const restoreSnapshot = useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] });
    const sqlite = openOutboxDb();
    const sub = await moneySub({ filter: { minRemainingDays: 21 }, keySuffix: "indiv" });
    const sent = [];
    const env = mailEnv(sqlite, { [sub.key]: JSON.stringify(sub) }, {}, sent);
    const realFetch = globalThis.fetch;
    globalThis.fetch = env.fetch;
    try {
      await enqueueOwed(env, sub, [native2138505Row()], PASS_NATIVE);
      const result = await withPinnedClock(FAIL_NATIVE, () => processOneSub(env, sub, runCtx(FAIL_NATIVE)));
      assert.equal(result.sent, false);
      assert.equal(result.new, 0);
      assert.equal(subscriberMails(sent).length, 0);
      assert.equal(await env.ALERT_STATE.get(`seen:${sub.key}`), null);
      assert.equal((await listDeliveredItemIds(env.DB, sub.watch_id)).length, 0);
    } finally {
      globalThis.fetch = realFetch;
      restoreSnapshot();
    }
  }

  {
    const restoreSnapshot = useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] });
    const sqlite = openOutboxDb();
    const sub = await moneySub({ filter: { minRemainingDays: 21 }, keySuffix: "rollup" });
    const companion = await moneySub({
      filter: { noticeType: "award", minAmount: 1_000_000_000 },
      keySuffix: "rollup-quiet",
      subscriberId: sub.subscriber_id,
    });
    const sent = [];
    const env = mailEnv(sqlite, {
      [sub.key]: JSON.stringify(sub),
      [companion.key]: JSON.stringify(companion),
    }, {}, sent);
    const realFetch = globalThis.fetch;
    globalThis.fetch = env.fetch;
    try {
      await enqueueOwed(env, sub, [dobNoticeRow()], PASS_DOB);
      const result = await withPinnedClock(FAIL_DOB, () => (
        processAccountRollup(env, [sub, companion], runCtx(FAIL_DOB))
      ));
      assert.equal(result.sent, false);
      assert.equal(result.new, 0);
      assert.equal(subscriberMails(sent).length, 0);
    } finally {
      globalThis.fetch = realFetch;
      restoreSnapshot();
    }
  }
});

test("delivery A4/A5: extension restores once; retry and fail-day clocks do not duplicate", async () => {
  const restoreSnapshot = useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] });
  const sqlite = openOutboxDb();
  const sub = await moneySub({ filter: { minRemainingDays: 21 }, keySuffix: "a4" });
  const row = dobNoticeRow();
  const sent = [];
  const env = mailEnv(sqlite, { [sub.key]: JSON.stringify(sub) }, {
    [`lastsent:${sub.key}`]: "2026-08-04",
  }, sent);
  const realFetch = globalThis.fetch;
  globalThis.fetch = env.fetch;

  try {
    await enqueueOwed(env, sub, [row], PASS_DOB);
    const excluded = await withPinnedClock(FAIL_DOB, () => processOneSub(env, sub, runCtx(FAIL_DOB)));
    assert.equal(excluded.sent, false);
    assert.equal(subscriberMails(sent).length, 0);
    assert.equal(
      (await listWatchMembership(env.DB, sub.watch_id))
        .find((item) => item.item_id === "notice:20260707026")?.status,
      "owed",
    );

    const extended = dobNoticeRow({
      due_date: "9/15/2026 1:00 PM",
      response_deadline: {
        ...row.response_deadline,
        date: "2026-09-15",
        label: "Sep 15",
        source_text: "9/15/2026",
      },
    });
    assert.equal(rowMeetsMinRemainingDays(extended, 21, FAIL_DOB), true);
    sqlite.prepare(`
      UPDATE digest_outbox_items
         SET payload_json = ?
       WHERE watch_id = ? AND item_id = ? AND status = 'owed'
    `).run(JSON.stringify(extended), sub.watch_id, "notice:20260707026");

    const restored = await withPinnedClock(FAIL_DOB, () => processOneSub(env, sub, runCtx(FAIL_DOB)));
    assert.equal(restored.sent, true);
    assert.equal(restored.new, 1);
    assert.equal(subscriberMails(sent).length, 1);
    assert.ok((await listDeliveredItemIds(env.DB, sub.watch_id)).includes("notice:20260707026"));

    const retry = await withPinnedClock(FAIL_DOB, () => (
      consumeDigestJob(env, { type: "sub", key: sub.key }, { now: FAIL_DOB })
    ));
    assert.equal(retry.new, 0);
    assert.equal(subscriberMails(sent).length, 1);
  } finally {
    globalThis.fetch = realFetch;
    restoreSnapshot();
  }
});

test("delivery A5: SODA path honors pass/fail clocks into the mail sink", async () => {
  const restoreSnapshot = useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] });
  const sqlite = openOutboxDb();
  const sub = await moneySub({
    filter: { minRemainingDays: 21, keywords: ["construction"] },
    keySuffix: "a5",
  });
  const gi = governorsIslandNoticeRow();
  sqlite.prepare("INSERT OR REPLACE INTO ingest_state (k, v) VALUES ('notices_cursor', ?)").run("2026-08-07");
  const sent = [];
  const env = mailEnv(sqlite, { [sub.key]: JSON.stringify(sub) }, {
    [`lastsent:${sub.key}`]: "2026-08-06",
  }, sent, { sodaRows: [gi] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = env.fetch;

  try {
    const pass = await withPinnedClock(PASS_GI, () => processOneSub(env, sub, runCtx(PASS_GI)));
    assert.equal(pass.sent, true);
    assert.ok(pass.new >= 1);
    assert.equal(subscriberMails(sent).length, 1);
    assert.match(subscriberMails(sent)[0].html, /Governors Island|20260727019/);

    const again = await withPinnedClock(PASS_GI, () => (
      consumeDigestJob(env, { type: "sub", key: sub.key }, { now: PASS_GI })
    ));
    assert.equal(again.sent === true && again.new > 0, false);
    assert.equal(subscriberMails(sent).length, 1);

    const failDay = await withPinnedClock(FAIL_GI, () => processOneSub(env, sub, runCtx(FAIL_GI)));
    assert.equal(failDay.new, 0);
    assert.equal(subscriberMails(sent).length, 1);
  } finally {
    globalThis.fetch = realFetch;
    restoreSnapshot();
  }
});

const JUDGE_VECTOR = read("worker/test/fixtures/watch_row_judge.json");
const PROFILE_MARKER = "synthetic private company answer";
const JUDGE_CHOICE = {
  floor: JUDGE_VECTOR.request.floor,
  profile: { ...JUDGE_VECTOR.request.profile, work: PROFILE_MARKER },
};

function judgeNoticeRows() {
  return JUDGE_VECTOR.request.rows.map((row, index) => ({
    ...row,
    start_date: "2026-11-11",
    pin: `FIXTURE-${index}`,
    ...(index === 0 ? { selection_method_description: "Competitive Sealed Bids" } : {}),
    contact_email: "not-in-the-judge-request@example.com",
  }));
}

function keepFixtureRows(input) {
  const response = structuredClone(JUDGE_VECTOR.response);
  response.judged[0].note = "Note <fit> & details";
  response.kept.reverse();
  assert.deepEqual(input, {
    ...JUDGE_CHOICE,
    rows: JUDGE_VECTOR.request.rows.map((row, i) =>
      i === 0 ? { ...row, selection_method_description: "Competitive Sealed Bids" } : row),
  });
  return response;
}

test("the bound row judge selects source order and renders escaped notes in both digests", async (t) => {
  const restoreSnapshot = useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] });
  t.after(restoreSnapshot);
  const logs = t.mock.method(console, "log", () => {});
  for (const rollup of [false, true]) {
    const sqlite = openOutboxDb();
    t.after(() => sqlite.close());
    const sub = await moneySub({ filter: { judge: JUDGE_CHOICE, keywords: ["roofing"] }, keySuffix: "judge" });
    const plain = await moneySub({ keySuffix: "plain" });
    const watches = rollup ? [sub, plain] : [sub];
    const sent = [];
    const analytics = [];
    const env = mailEnv(sqlite, Object.fromEntries(watches.map((watch) => [watch.key, JSON.stringify(watch)])),
      { [`lastsent:${sub.key}`]: "2026-11-11", [`lastsent:${plain.key}`]: "2026-11-11" },
      sent, { sodaRows: judgeNoticeRows() });
    let calls = 0;
    env.WATCH_ROW_JUDGE = { judge(input) { calls++; return keepFixtureRows(input); } };
    env.ANALYTICS_ENVIRONMENT = "production";
    env.USAGE_ANALYTICS = { writeDataPoint(point) { analytics.push(point); } };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = env.fetch;
    try {
      const now = JUDGE_VECTOR.now;
      const rehearsal = await withPinnedClock(now, () => processOneSub({ ...env, DB: null }, sub, runCtx(now, {
        LIVE: false, advanceState: false,
      })));
      assert.equal(rehearsal.new, 2);
      assert.equal(calls, 1);
      assert.equal(await env.ALERT_STATE.get(`seen:${sub.key}`), null);
      assert.equal(sent.length, 0);
      const result = await withPinnedClock(now, () => rollup
        ? processAccountRollup(env, watches, runCtx(now))
        : processOneSub(env, sub, runCtx(now)));
      assert.equal(result.sent, true, JSON.stringify(result.error || result.sections || result.skipped));
      assert.equal(calls, 2);
      assert.equal((await listDeliveredItemIds(env.DB, sub.watch_id)).length, 2);
      assert.equal(sent.length, 1);
      const html = sent[0].html;
      const judgedHtml = html.split("Only strong and possible fits for your company.")[1].split("</section>")[0];
      assert.match(judgedHtml, /<\/a><\/b> <span[^>]+>Note &lt;fit&gt; &amp; details/);
      assert.match(judgedHtml, /Roofing[\s\S]+Repair/);
      assert.doesNotMatch(judgedHtml, /Cleaning|<fit>|synthetic private company answer/);
      assert.ok(analytics.length > 0);
      assert.doesNotMatch(JSON.stringify(analytics), /judge|profile|synthetic private company answer/);
      for (const match of html.matchAll(/href="([^"]+)"/g)) {
        assert.doesNotMatch(decodeURIComponent(match[1]), /"judge"|"profile"|synthetic private company answer/);
      }

    } finally {
      globalThis.fetch = originalFetch;
    }
  }
  assert.ok(logs.mock.calls.length > 0);
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(({ arguments: args }) => args)),
    /"profile"|synthetic private company answer/);
});

test("row judge failure skips delivery without seen or outbox effects", async (t) => {
  t.after(useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] }));
  const input = Array.from({ length: 61 }, (_, index) => ({
    request_id: String(20261112001 + index), agency_name: "Agency",
    short_title: `Synthetic notice ${index}`, start_date: "2026-11-11", due_date: "2026-12-30",
  }));
  const expected = JUDGE_VECTOR.now;
  const { judgeWatchRows } = await import("../src/lib/watch_row_judge.mjs");
  const good = ({ rows }) => {
    const judged = rows.map(({ request_id }) => ({
      request_id, verdict: "strong", points: 65, checked: 65, note: "Synthetic note",
    }));
    return { model: "session-fit.v1", judged, kept: judged.map((row) => row.request_id) };
  };
  for (const [mode, binding] of [
    ["absent", undefined],
    ["throw", { judge() { throw new Error(PROFILE_MARKER); } }],
    ["refusal", { judge() { return { ok: false, reason: PROFILE_MARKER }; } }],
    ["partial", { judge(batch) {
      if (batch.rows.length === 60) return good(batch);
      return { ...good(batch), judged: [] };
    } }],
    ["mismatched", { judge(batch) { return { ...good(batch), kept: ["99999999999"] }; } }],
  ]) {
    const sqlite = openOutboxDb();
    t.after(() => sqlite.close());
    const sub = await moneySub({ filter: { judge: JUDGE_CHOICE, noticeType: "award" }, keySuffix: mode });
    const sent = [];
    const env = mailEnv(sqlite, { [sub.key]: JSON.stringify(sub) }, {}, sent, { sodaRows: input });
    const sizes = [];
    if (binding) env.WATCH_ROW_JUDGE = { judge(batch) { sizes.push(batch.rows.length); return binding.judge(batch); } };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = env.fetch;
    try {
      const result = await withPinnedClock(expected, () => processOneSub(env, sub, runCtx(expected)));
      assert.equal(result.skipped, "judge-unavailable", mode);
      assert.equal(result.selection_funnel.judge_unavailable, 1);
      assert.equal(await env.ALERT_STATE.get(`seen:${sub.key}`), null);
      assert.deepEqual(await listWatchMembership(env.DB, sub.watch_id), []);
      assert.deepEqual(sent, []);
      assert.doesNotMatch(JSON.stringify(result), /synthetic private company answer/);
      if (mode === "partial") assert.deepEqual(sizes, [60, 1]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = judgeWatchRows({ judge: () => new Promise(() => {}) }, JUDGE_CHOICE, input);
  t.mock.timers.tick(2_001);
  assert.equal(await result, null);
});

test("a judged watch with no fits follows the quiet cadence and uses the public fix link", async (t) => {
  t.after(useProcurementDigestSnapshot({ schema: DIGEST.schema, rows: [] }));
  const sqlite = openOutboxDb();
  t.after(() => sqlite.close());
  const sub = await moneySub({ filter: { judge: JUDGE_CHOICE, keywords: ["roofing"] }, keySuffix: "quiet-judge" });
  const sent = [];
  const env = mailEnv(sqlite, { [sub.key]: JSON.stringify(sub) },
    { [`lastsent:${sub.key}`]: "2026-11-11" }, sent, { sodaRows: judgeNoticeRows() });
  env.WATCH_ROW_JUDGE = { judge: (input) => ({
    ...keepFixtureRows(input), kept: [],
  }) };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetch;
  try {
    const now = JUDGE_VECTOR.now;
    const quiet = await withPinnedClock(now, () => processOneSub(env, sub, runCtx(now)));
    assert.equal(quiet.action, "none");
    assert.equal(sent.length, 0);
    assert.deepEqual(await listWatchMembership(env.DB, sub.watch_id), []);
    await env.ALERT_STATE.put(`lastsent:${sub.key}`, "2026-07-01");
    const checkIn = await withPinnedClock(now, () => processOneSub(env, sub, runCtx(now)));
    assert.equal(checkIn.action, "heartbeat");
    assert.equal(sent.length, 1);
    const href = sent[0].html.match(/href="([^"]+#alerts\?[^"]+)"/)?.[1].replaceAll("&amp;", "&");
    const { alertsFixUrl } = await import("../src/lib/search_health.mjs");
    const { judge, ...plain } = sub.filter;
    assert.equal(href, alertsFixUrl(sub.lens, plain, sub.freq));
    const params = new URLSearchParams(new URL(href).hash.split("?")[1]);
    assert.deepEqual(JSON.parse(params.get("filter")), plain);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
