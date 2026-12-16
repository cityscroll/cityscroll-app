// End-to-end proof of ordinary cadence and recovery isolation.
//
// The scheduler and the queue consumer run against the local mail sink with synthetic
// accounts and notices only. Nothing here reaches a provider, a deployed route or a
// production store, and the recovery marker is only ever read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { withPinnedClock } from "../../test/helpers/test_clock.mjs";
import { runAlerts } from "../src/alerts.mjs";
import { resolveDigestShadowHold, readPendingDarkHold } from "../src/digest_shadow_hold.mjs";
import {
  MAX_CHECKED_ACCOUNTS, MISSED_RUN_STOP_CONDITIONS, checkMissedScheduledRuns,
} from "../src/lib/delivery_reconciliation.mjs";
import {
  consumeRecoveryJob, fanOutRecoveryRun, readRecoveryRun, startRecoveryRun,
} from "../src/lib/digest_recovery_checkpoint.mjs";
import { previewWeeklyRecovery } from "../src/lib/digest_recovery_preview.mjs";
import { recipientHash } from "../src/lib/recipient_suppression.mjs";
import { handleSubscribe } from "../src/subscribe.mjs";
import worker from "../src/worker.mjs";
import { fixtureRecipient } from "./helpers/mail_recipient.mjs";
import { createMailSink, linksIn } from "./helpers/mail_sink.mjs";

const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/digest-recovery-proof/synthetic_scenario.v1.json", import.meta.url), "utf8",
));
const PENDING_KEY = "digest:shadow:dark-hold:pending";
const BASE = "http://localhost:8787";
const MIGRATIONS = [
  "0014_digest_shadow", "0015_digest_shadow_hold", "0018_digest_outbox",
  "0030_digest_outbox_query_revision", "0036_recipient_delivery_trust",
  "0038_operator_recipient_holds", "0039_enrollment_instrumentation",
  "0044_digest_recovery_checkpoint",
].map((name) => new URL(`../migrations/${name}.sql`, import.meta.url));

function memoryKV() {
  const values = new Map();
  return {
    values,
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, String(value)); },
    async delete(key) { values.delete(key); },
    async list({ prefix = "" } = {}) {
      return {
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

function memoryQueue() {
  const messages = [];
  return { messages, async sendBatch(batch) { messages.push(...batch.map((entry) => entry.body)); } };
}

// Deliver each body as its own message and report how the consumer settled it.
async function deliver(env, bodies, queue = "crol-digests") {
  const settled = { ack: 0, retry: 0 };
  await worker.runQueue({
    queue,
    messages: bodies.map((body) => ({
      body, ack() { settled.ack += 1; }, retry() { settled.retry += 1; },
    })),
  }, env);
  return settled;
}

function harness(t) {
  const sink = createMailSink({ migrations: MIGRATIONS });
  t.after(sink.close);
  const db = sink.env.DB;
  db.batch = async (statements) => Promise.all(statements.map((statement) => statement.run()));
  let providerCalls = 0;
  let unexpectedFetches = 0;
  const state = { day: null };
  t.mock.method(globalThis, "fetch", async (url) => {
    const host = new URL(String(url)).hostname;
    if (host === "data.cityofnewyork.us") {
      // The source filters by agency; the fixture answers the same question.
      const query = decodeURIComponent(String(url)).replaceAll("+", " ");
      return Response.json(fixture.notices.filter((notice) => notice.start_date.slice(0, 10) <= state.day
        && query.includes(notice.agency_name)));
    }
    if (host === "api.resend.com") providerCalls += 1;
    unexpectedFetches += 1;
    throw new Error("Unexpected network request");
  });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const queue = memoryQueue();
  const env = {
    ...sink.env,
    DB: db,
    ALERTS_LIVE: "true",
    QUEUE_DIGESTS: "true",
    DIGEST_QUEUE: queue,
    ALERT_STATE: memoryKV(),
    SUBS: memoryKV(),
    ALERTS_FROM: "CityScroll <sender@example.test>",
    CONFIRM_BASE: BASE,
    TOKEN_SECRET: "recovery-proof-signing-fixture",
  };
  const digests = (to) => sink.inbox(to).filter((mail) => mail.kind === "digest");

  async function enroll(email, watch) {
    const response = await handleSubscribe(new Request(`${BASE}/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, lens: "rules", filter: { agency: watch.agency }, freq: watch.freq }),
    }), env, { verifyTurnstile: async () => ({ ok: true }) });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.key;
  }

  async function rehearsalReady(day) {
    const summary = { contract: "digest-shadow.v1", run_day: day, ran_at: `${day}T10:00:00.000Z`,
      status: "READY", ok: true, affected_digest_ids: [], redlines: [] };
    await db.prepare(`INSERT INTO digest_shadow_runs (run_day, ran_at, status, digest_count, total_items, summary_json)
      VALUES (?, ?, 'READY', 0, 0, ?)`).bind(day, summary.ran_at, JSON.stringify(summary)).run();
  }

  // One scheduled morning: a READY rehearsal, the cron fan-out, then the queue consumer.
  // Every message is delivered twice, as a queue is allowed to do.
  async function morning(day, { beforeConsume = null } = {}) {
    state.day = day;
    return withPinnedClock(`${day}T13:00:00Z`, async () => {
      await rehearsalReady(day);
      queue.messages.length = 0;
      let scheduled;
      try {
        scheduled = await runAlerts(env, [], { skipForecastingPipelines: true });
      } catch (error) {
        scheduled = { refused: String(error?.message || error) };
      }
      const jobs = queue.messages.slice();
      if (beforeConsume) await beforeConsume(jobs);
      const first = await deliver(env, jobs);
      const repeat = await deliver(env, jobs);
      return { scheduled, jobs, first, repeat };
    });
  }

  return {
    env, db, sink, queue, digests, enroll, morning, rehearsalReady,
    providerCalls: () => providerCalls,
    unexpectedFetches: () => unexpectedFetches,
  };
}

function titlesIn(mail) {
  return fixture.notices.map((notice) => notice.short_title).filter((title) => mail.html.includes(title));
}

async function ledgerSnapshot(db) {
  const read = async (sql) => JSON.stringify((await db.prepare(sql).all()).results);
  return {
    items: await read("SELECT * FROM digest_outbox_items ORDER BY watch_id, item_id"),
    deliveries: await read("SELECT * FROM digest_outbox_deliveries ORDER BY subscriber_id, scheduled_day"),
  };
}

test("ordinary daily and weekly cadence sends one edition per account and day", async (t) => {
  const h = harness(t);
  const { env } = h;
  const who = Object.fromEntries(["daily", "weekly", "multi", "optout", "held", "suppressed"]
    .map((name) => [name, fixtureRecipient(name)]));
  const [DOT, PARKS, DSNY] = fixture.agencies;

  let optoutLinks;
  await withPinnedClock("2026-08-03T09:00:00Z", async () => {
    await h.enroll(who.daily, { agency: DOT, freq: "daily" });
    await h.enroll(who.weekly, { agency: PARKS, freq: "weekly" });
    await h.enroll(who.multi, { agency: DOT, freq: "daily" });
    await h.enroll(who.multi, { agency: DSNY, freq: "daily" });
    await h.enroll(who.optout, { agency: DOT, freq: "daily" });
    await h.enroll(who.held, { agency: DOT, freq: "daily" });
    await h.enroll(who.suppressed, { agency: DOT, freq: "daily" });
    optoutLinks = linksIn(h.sink.last(who.optout));
  });
  assert.equal(h.sink.inbox().filter((mail) => mail.kind === "welcome").length, 6);

  // Tuesday. Both hold authorities and the opt-out land after the fan-out and before the
  // consumer, which is the race a queued job has to lose.
  const tuesday = await h.morning("2026-08-04", {
    beforeConsume: async () => {
      await h.db.prepare(`INSERT INTO operator_recipient_holds (recipient_hash, reason, provenance, held_at)
        VALUES (?, 'presumptive-spam-quarantine', 'synthetic-fixture', '2026-08-04T12:59:00.000Z')`)
        .bind(await recipientHash(who.held)).run();
      await h.db.prepare(`INSERT INTO recipient_suppressions
          (recipient_hash, reason, provenance, suppressed_at, first_seen_at, reconciliation_id)
        VALUES (?, 'bounce', 'provider-suppression-list', '2026-08-04T12:59:00.000Z',
                '2026-08-04T12:59:00.000Z', 'synthetic-fixture')`)
        .bind(await recipientHash(who.suppressed)).run();
      const unsubscribe = optoutLinks.find((link) => link.pathname === "/unsubscribe");
      assert.equal((await worker.fetch(new Request(unsubscribe), env)).status, 200);
    },
  });
  assert.equal(tuesday.scheduled.receipt.mode, "queue");
  assert.equal(tuesday.jobs.length, 6, "one job per account");
  assert.deepEqual(tuesday.first, { ack: 6, retry: 0 });
  assert.deepEqual(tuesday.repeat, { ack: 6, retry: 0 });
  assert.equal(h.digests(who.daily).length, 1, "a repeated job does not send twice");
  assert.deepEqual(titlesIn(h.digests(who.daily)[0]), ["Curb-use rule"]);
  assert.equal(h.digests(who.multi).length, 1, "two watches make one edition");
  assert.deepEqual(titlesIn(h.digests(who.multi)[0]).sort(), ["Collection-route rule", "Curb-use rule"]);
  assert.equal(h.digests(who.weekly).length, 0, "a weekly watch waits for Monday");
  assert.equal(h.digests(who.optout).length, 0, "an opt-out before the consumer wins");
  assert.equal(h.digests(who.held).length, 0, "an operator hold before the consumer wins");
  assert.equal(h.digests(who.suppressed).length, 0, "a provider suppression before the consumer wins");

  // Wednesday carries one new notice. Tuesday's is not repeated.
  await h.morning("2026-08-05");
  assert.equal(h.digests(who.daily).length, 2);
  assert.deepEqual(titlesIn(h.digests(who.daily)[1]), ["Loading-zone rule"]);
  assert.equal(h.digests(who.weekly).length, 0);

  // Thursday is quiet for every watch.
  await h.morning("2026-08-06");
  assert.equal(h.digests(who.daily).length, 2);
  assert.equal(h.digests(who.multi).length, 2);

  // Monday is the weekly edition, once.
  await h.morning("2026-08-10");
  assert.equal(h.digests(who.weekly).length, 1);
  assert.deepEqual(titlesIn(h.digests(who.weekly)[0]), ["Park-hours rule"]);
  assert.equal(h.digests(who.daily).length, 2);

  assert.equal(h.digests(who.optout).length + h.digests(who.held).length + h.digests(who.suppressed).length, 0);
  assert.equal(h.digests().length, 5);
  assert.equal(h.providerCalls(), 0);
  assert.equal(h.unexpectedFetches(), 0);
});

// ---- recovery isolation ----------------------------------------------------

const EDITION = "2026-08-31";
const CUTOFF = "2026-08-28T00:00:00.000Z";
const REVIEW_NOW = "2026-08-28T12:00:00.000Z";
const weekly = (id) => ({ id, active: true, freq: "weekly", lens: "money", lang: "en" });
const solicitation = (n, overrides = {}) => ({
  item_kind: "rfp", lens: "money", watch: "A", requestId: "2026083100" + n, revision: false,
  title: "Synthetic solicitation " + n, agency: "Synthetic Works", due: "2026-09-1" + n + "T10:30:00.000",
  observedAt: "2026-08-20T12:00:00.000Z", ...overrides,
});
const openNotice = (item) => ({
  request_id: item.requestId, agency_name: item.agency, short_title: item.title, due_date: item.due,
});
const reviewable = { eligible: true, reserved: 0, holds: [], lastSent: "2026-08-03T13:00:00Z", watches: [weekly("A")] };

// Eight synthetic accounts, one per way a recovery review can come out.
const RECOVERY_ACCOUNTS = {
  "synthetic-preview": { ...reviewable,
    items: [1, 2, 3, 4].map((n) => solicitation(n)).concat(solicitation(5, { due: "2026-08-30T10:30:00.000" })) },
  "synthetic-two-watches": { ...reviewable, watches: [weekly("A"), weekly("B")],
    items: [solicitation(6), solicitation(7, { watch: "B" }),
      solicitation(8, { observedAt: "2026-08-28T09:00:00.000Z" })] },
  "synthetic-operator-hold": { ...reviewable, holds: ["operator-quarantine"], items: [solicitation(1)] },
  "synthetic-provider-hold": { ...reviewable, holds: ["provider-suppression"], items: [solicitation(1)] },
  "synthetic-opted-out": { ...reviewable, eligible: false, items: [solicitation(1)] },
  "synthetic-ambiguous": { ...reviewable, reserved: 1, items: [solicitation(1)] },
  "synthetic-daily-only": { ...reviewable, watches: [{ ...weekly("A"), freq: "daily" }], items: [solicitation(1)] },
  "synthetic-interrupted": { ...reviewable, items: [solicitation(9)] },
};
const OPEN_NOTICES = [1, 2, 3, 4, 6, 7, 8, 9].map((n) => openNotice(solicitation(n)));

async function sha256(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

test("a pending recovery stops every send while its review is evaluated in isolation", async (t) => {
  const h = harness(t);
  const { env, db } = h;
  const [DOT] = fixture.agencies;
  const reader = fixtureRecipient("reader");
  await withPinnedClock("2026-08-03T09:00:00Z", () => h.enroll(reader, { agency: DOT, freq: "daily" }));
  const tuesday = await h.morning("2026-08-04");
  assert.equal(h.digests().length, 1);

  // Each outstanding item is owed in the ledger before the review starts.
  for (const [subscriberId, account] of Object.entries(RECOVERY_ACCOUNTS)) {
    for (const item of account.items) {
      await db.prepare(`INSERT INTO digest_outbox_items
          (watch_id, subscriber_id, item_id, lens, item_kind, payload_json, source_observed_at, first_owed_at, owed_origin)
        VALUES (?, ?, ?, 'money', 'rfp', '{}', ?, ?, 'synthetic-fixture')`)
        .bind(`${subscriberId}:${item.watch}`, subscriberId, item.requestId, item.observedAt, item.observedAt).run();
    }
  }

  for (const marker of ['{"catch_up_required":true,"synthetic":true}', "not json"]) {
    await env.ALERT_STATE.put(PENDING_KEY, marker);
    const before = await ledgerSnapshot(db);

    // Later mornings: every rehearsal is READY and has new notices, and nothing leaves.
    for (const day of marker.startsWith("{") ? ["2026-08-05", "2026-08-06", "2026-08-10"] : ["2026-08-11"]) {
      const morning = await h.morning(day);
      assert.match(morning.scheduled.refused, /recovery requires review/);
      assert.equal(morning.jobs.length, 0, "the scheduler queues nothing");
      // A job queued before the marker is retried, never sent and never dropped.
      assert.deepEqual(await withPinnedClock(`${day}T13:05:00Z`, () => deliver(env, tuesday.jobs)), { ack: 0, retry: 1 });
    }
    assert.equal(h.digests().length, 1, "no edition and no backlog left the sink");
    assert.deepEqual(await ledgerSnapshot(db), before);
    assert.equal(await env.ALERT_STATE.get(PENDING_KEY), marker, "the marker is only read");
  }

  // The review itself runs only underneath a readable pending marker.
  const runId = "synthetic-run-0001";
  const ids = Object.keys(RECOVERY_ACCOUNTS);
  const start = (pendingHold) => startRecoveryRun({
    db, pendingHold, runId, edition: EDITION, cutoff: CUTOFF, subscriberIds: ids, now: REVIEW_NOW,
  });
  await assert.rejects(readPendingDarkHold(env.ALERT_STATE).then(start), /pending review hold/);
  const marker = '{"catch_up_required":true,"synthetic":true}';
  await env.ALERT_STATE.put(PENDING_KEY, marker);
  const pendingHold = await readPendingDarkHold(env.ALERT_STATE);
  const before = await ledgerSnapshot(db);
  assert.equal((await start(pendingHold)).counts.pending, ids.length);

  h.queue.messages.length = 0;
  assert.deepEqual(await fanOutRecoveryRun({ db, queue: h.queue, pendingHold, runId, now: REVIEW_NOW }),
    { enqueued: ids.length, remaining: 0 });
  const jobs = h.queue.messages.slice();

  // The deployed consumer has no input loader: it settles the jobs without evaluating.
  assert.deepEqual(await deliver(env, jobs), { ack: ids.length, retry: 0 });
  assert.equal((await readRecoveryRun({ db, runId, now: REVIEW_NOW })).counts.pending, ids.length);

  // The same jobs with synthetic inputs. One loader stops halfway; every job arrives twice.
  let interrupted = true;
  const loads = [];
  const loadInputs = async ({ subscriberId }) => {
    loads.push(subscriberId);
    if (subscriberId === "synthetic-interrupted" && interrupted) throw new Error("synthetic stop for " + subscriberId);
    return { account: RECOVERY_ACCOUNTS[subscriberId], notices: OPEN_NOTICES, complete: true };
  };
  const consume = (job) => consumeRecoveryJob({ db, job, pendingHold, loadInputs, now: REVIEW_NOW });
  const outcomes = {};
  for (const job of [...jobs, ...jobs]) {
    const { outcome } = await consume(job);
    outcomes[outcome] = (outcomes[outcome] || 0) + 1;
  }
  // The interrupted account failed, so its repeat is a second attempt and fails again.
  assert.deepEqual(outcomes, { evaluated: 7, failed: 2, duplicate: 7 });
  assert.equal((await readRecoveryRun({ db, runId, now: REVIEW_NOW })).complete, false);

  // The next bounded fan-out carries only the unfinished account.
  interrupted = false;
  h.queue.messages.length = 0;
  assert.deepEqual(await fanOutRecoveryRun({ db, queue: h.queue, pendingHold, runId, now: REVIEW_NOW }),
    { enqueued: 1, remaining: 0 });
  assert.deepEqual(h.queue.messages.map((job) => job.subscriber_id), ["synthetic-interrupted"]);
  assert.equal((await consume(h.queue.messages[0])).outcome, "evaluated");
  h.queue.messages.length = 0;
  assert.deepEqual(await fanOutRecoveryRun({ db, queue: h.queue, pendingHold, runId, now: REVIEW_NOW }),
    { enqueued: 0, remaining: 0 }, "stop condition: nothing is left to evaluate");
  assert.equal(loads.length, 7 + 3, "a finished account is never evaluated again");

  const run = await readRecoveryRun({ db, runId, now: REVIEW_NOW });
  assert.equal(run.complete, true);
  assert.equal(run.delivery, "disabled");
  assert.deepEqual(run.counts, { pending: 0, claimed: 0, evaluated: 8, failed: 0, poisoned: 0 });
  assert.deepEqual(run.by_reason, { held: 3, "no-matching-watch": 1, preview: 3, unresolved: 1 });
  assert.doesNotMatch(JSON.stringify(run), /synthetic-|20260831/, "counts only");

  // Preview parity: the checkpoint holds exactly what the offline preview selects.
  const rows = (await db.prepare(`SELECT subscriber_id, outcome_reason, preview_count, omitted_count, result_digest
    FROM digest_recovery_accounts WHERE run_id = ? ORDER BY subscriber_id`).bind(runId).all()).results;
  const open = new Set(OPEN_NOTICES.map((notice) => notice.request_id));
  let selected = 0;
  let omitted = 0;
  for (const row of rows) {
    const account = RECOVERY_ACCOUNTS[row.subscriber_id];
    const items = account.items.filter((item) => item.observedAt <= CUTOFF);
    const preview = previewWeeklyRecovery({ ...account, items }, OPEN_NOTICES, EDITION);
    assert.equal(row.outcome_reason, preview.reason, row.subscriber_id);
    assert.equal(row.preview_count, preview.ids.length);
    assert.equal(row.omitted_count, preview.omitted);
    assert.equal(row.result_digest, await sha256(JSON.stringify([preview.reason, preview.ids])));
    assert.ok(preview.ids.length <= 3 && preview.ids.every((id) => open.has(id)));
    assert.equal(preview.ids.length + preview.omitted, items.length, "every item is selected or omitted");
    if (preview.reason !== "preview") assert.equal(preview.html, undefined);
    selected += preview.ids.length;
    omitted += preview.omitted;
  }
  assert.deepEqual({ selected, omitted }, { selected: 6, omitted: 7 });

  // The review sent nothing and marked nothing: omitted and selected items are all still owed.
  assert.deepEqual(await ledgerSnapshot(db), before);
  const owed = await db.prepare(`SELECT COUNT(*) AS n FROM digest_outbox_items
    WHERE owed_origin = 'synthetic-fixture' AND status = 'owed' AND delivered_at IS NULL AND delivery_id IS NULL`).first();
  assert.equal(owed.n, 14);
  assert.equal(h.digests().length, 1);
  assert.equal(await env.ALERT_STATE.get(PENDING_KEY), marker);

  // A finished review is not a release. The next Monday still sends nothing.
  const monday = await h.morning("2026-08-31");
  assert.match(monday.scheduled.refused, /recovery requires review/);
  assert.equal(h.digests().length, 1);
  assert.equal(h.providerCalls(), 0);
  assert.equal(h.unexpectedFetches(), 0);
});

test("a READY rehearsal with no recovery marker still reports missed runs, read-only", async (t) => {
  const h = harness(t);
  const { env, db } = h;
  const [DOT] = fixture.agencies;
  await withPinnedClock("2026-08-03T09:00:00Z", () => h.enroll(fixtureRecipient("reader"), { agency: DOT, freq: "daily" }));
  await h.morning("2026-08-04");
  const sent = (await db.prepare("SELECT subscriber_id, status, provider_message_id FROM digest_outbox_deliveries").all()).results;
  assert.equal(sent.length, 1);
  const delivered = sent[0].subscriber_id;

  // An ambiguous provider response: the occasion was reserved and no receipt came back.
  await db.prepare(`INSERT INTO digest_outbox_deliveries
      (subscriber_id, scheduled_day, delivery_id, status, reserved_at, eligible_count)
    VALUES ('synthetic-ambiguous', '2026-08-05', 'synthetic-delivery', 'reserved', '2026-08-05T13:00:00.000Z', 1)`).run();

  // Wednesday's rehearsal is READY and no marker was ever written.
  const day = "2026-08-05";
  await h.rehearsalReady(day);
  const hold = await resolveDigestShadowHold(db, { now: `${day}T13:00:00Z`, receiptStore: env.ALERT_STATE });
  assert.equal(hold.source_status, "READY");
  assert.equal(hold.pending_catch_up_status, "absent");
  assert.equal(hold.catch_up_required, undefined, "the rehearsal alone raises nothing");

  const before = await ledgerSnapshot(db);
  const writes = [];
  const readOnly = { prepare(sql) {
    const statement = db.prepare(sql);
    return { bind: (...args) => ({ all: () => statement.bind(...args).all(),
      run: () => { writes.push(sql); throw new Error("write refused"); } }) };
  } };
  const days = ["2026-08-04", "2026-08-05"];
  const check = (accounts, recoveryHoldStatus = hold.pending_catch_up_status) => checkMissedScheduledRuns({
    db: readOnly, days, accounts, rehearsalStatus: hold.source_status, recoveryHoldStatus,
  });

  const eligible = { "2026-08-05": { evaluation: "eligible" } };
  const quiet = { "2026-08-05": { evaluation: "quiet" } };
  const report = await check([{ subscriber_id: delivered, observations: eligible }]);
  assert.equal(report.rehearsal, "ready");
  assert.equal(report.recovery_hold, "absent");
  assert.deepEqual(report.stop, { required: true, condition: "uncertain-attempts",
    conditions: ["uncertain-attempts", "missed-runs"] });
  assert.deepEqual(report.bounds, { scheduled_days: 2, max_scheduled_days: 90, accounts: 2, max_accounts: MAX_CHECKED_ACCOUNTS });
  assert.deepEqual(report.attempts.by_state,
    { accepted: 1, uncertain: 1, missed: 2, bounced: 0, paused: 0, held: 0, quiet: 0 });
  assert.equal(report.attempts.by_reason["reservation-without-receipt"], 1);
  assert.equal(report.attempts.by_reason["eligible-without-reservation"], 1);
  assert.equal(report.delivery, "disabled");
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${delivered}|synthetic-|2026-08`), "counts and codes only");

  // Every stop condition is explicit, and only settled attempts report none.
  await db.prepare("DELETE FROM digest_outbox_deliveries WHERE subscriber_id = 'synthetic-ambiguous'").run();
  const settled = [{ subscriber_id: delivered, observations: quiet }];
  assert.deepEqual((await check(settled)).stop, { required: false, condition: "none", conditions: [] });
  assert.equal((await check(settled, "pending")).stop.condition, "recovery-review-pending");
  for (const unreadable of ["malformed", "unavailable", null]) {
    assert.equal((await check(settled, unreadable)).stop.condition, "recovery-hold-unreadable");
  }
  assert.equal((await check([{ subscriber_id: delivered, observations: eligible }])).stop.condition, "missed-runs");
  await db.prepare("DELETE FROM digest_outbox_deliveries").run();
  assert.equal((await check([])).stop.condition, "nothing-examined", "an empty read proves nothing");
  for (const { stop } of [await check(settled), await check([])]) {
    assert.ok(MISSED_RUN_STOP_CONDITIONS.includes(stop.condition));
  }

  await assert.rejects(check(Array.from({ length: MAX_CHECKED_ACCOUNTS + 1 }, (_, n) => ({ subscriber_id: "a" + n }))),
    /limited to 500 accounts/);
  await assert.rejects(checkMissedScheduledRuns({ db: readOnly, days: Array.from({ length: 91 }, () => day) }), /1 to 90/);
  assert.deepEqual(writes, []);
  assert.equal(h.digests().length, 1);
});
