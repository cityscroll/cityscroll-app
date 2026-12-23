// Checkpointed recovery evaluation. Every fixture here is synthetic: invented account ids,
// invented notices and an in-memory database. Nothing reaches a mail provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as checkpoint from "../src/lib/digest_recovery_checkpoint.mjs";
import { DIGEST_FANOUT_CHUNK_TYPE, isDigestFanoutChunk } from "../src/lib/digest_queue_fanout.mjs";
import vm from "node:vm";
import { readPendingDarkHold } from "../src/digest_shadow_hold.mjs";

const {
  startRecoveryRun, fanOutRecoveryRun, consumeRecoveryJob, readRecoveryRun, claimRecoveryAccount,
  isDigestRecoveryJob, DIGEST_RECOVERY_JOB_TYPE, MAX_ACCOUNT_ATTEMPTS, MAX_ACCOUNT_ITEMS,
  CLAIM_TTL_MS, MAX_RUN_ACCOUNTS,
} = checkpoint;

const migrationUrl = new URL("../migrations/0044_digest_recovery_checkpoint.sql", import.meta.url);
const moduleUrl = new URL("../src/lib/digest_recovery_checkpoint.mjs", import.meta.url);
const EDITION = "2026-12-21";
const CUTOFF = "2026-12-16T12:00:00.000Z";
const NOW = "2026-12-16T13:00:00.000Z";
const RUN = "synthetic-run-1";
const PENDING = Object.freeze({ status: "pending", pending: { catch_up_required: true } });
const later = (minutes) => new Date(Date.parse(NOW) + minutes * 60000).toISOString();

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(migrationUrl, "utf8"));
  const statements = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      const statement = sqlite.prepare(sql);
      return {
        bind(...params) {
          return {
            run() { return { meta: { changes: Number(statement.run(...params).changes || 0) } }; },
            all() { return { results: statement.all(...params) }; },
            first() { return statement.get(...params) || null; },
          };
        },
      };
    },
    async batch(list) { return list.map((statement) => statement.run()); },
  };
  return { sqlite, db, statements };
}

function makeQueue() {
  const bodies = [];
  return { bodies, sendBatch: async (messages) => { bodies.push(...messages.map((message) => message.body)); } };
}

const item = (n, observedAt = "2026-12-10T00:00:00.000Z") => ({
  item_kind: "rfp", lens: "money", watch: "A", revision: false, requestId: "1234567890" + n,
  title: "Synthetic notice " + n, agency: "Synthetic agency", due: "2027-01-0" + n + "T10:30:00.000", observedAt,
});
const open = (x) => ({ request_id: x.requestId, agency_name: x.agency, short_title: x.title, due_date: x.due });
const account = (items) => ({
  eligible: true, reserved: 0, holds: [], lastSent: "2026-10-05T13:00:00Z",
  watches: [{ id: "A", active: true, freq: "weekly", lens: "money", lang: "en" }], items,
});

// A loader over synthetic inputs that counts how often each account is read.
function makeLoader(byAccount) {
  const calls = {};
  const loadInputs = async ({ subscriberId, edition, cutoff }) => {
    calls[subscriberId] = (calls[subscriberId] || 0) + 1;
    assert.equal(edition, EDITION);
    assert.equal(cutoff, CUTOFF);
    const entry = byAccount[subscriberId];
    return typeof entry === "function" ? entry(calls[subscriberId]) : entry;
  };
  return { calls, loadInputs };
}
const whole = (items = [item(1)], notices = items.map(open)) => ({ complete: true, account: account(items), notices });

async function start(db, ids, overrides = {}) {
  return startRecoveryRun({ db, pendingHold: PENDING, runId: RUN, edition: EDITION, cutoff: CUTOFF,
    subscriberIds: ids, now: NOW, ...overrides });
}
async function drain(db, queue, loadInputs, now = NOW) {
  const outcomes = [];
  for (const job of queue.bodies.splice(0)) {
    outcomes.push(await consumeRecoveryJob({ db, job, pendingHold: PENDING, loadInputs, now }));
  }
  return outcomes;
}
const statusOf = (sqlite, id) => ({ ...sqlite.prepare(
  "SELECT status, attempt_count, error_code, outcome_reason, result_digest FROM digest_recovery_accounts WHERE subscriber_id = ?",
).get(id) });

test("a run starts only under a pending review hold and fixes its edition and cutoff once", async () => {
  const { db, sqlite } = makeDb();
  for (const status of ["absent", "malformed", "unavailable"]) {
    await assert.rejects(start(db, ["acct-a"], { pendingHold: { status, pending: null } }), /pending review hold/);
  }
  await assert.rejects(start(db, ["acct-a"], { pendingHold: undefined }), /pending review hold/);
  await assert.rejects(start(db, ["acct-a"], { edition: "2026-12-22" }), /Monday/);
  await assert.rejects(start(db, ["acct-a"], { cutoff: later(1) }), /future/);
  await assert.rejects(start(db, []), /account ids/);
  await assert.rejects(start(db, Array.from({ length: MAX_RUN_ACCOUNTS + 1 }, (_, i) => "acct-" + i)), /account ids/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM digest_recovery_runs").get().n, 0);

  const first = await start(db, ["acct-b", "acct-a", "acct-a"]);
  assert.equal(first.total, 2);
  assert.equal(first.observation_cutoff, CUTOFF);
  const replay = await start(db, ["acct-a", "acct-b"], { now: later(30) });
  assert.deepEqual(replay.counts, first.counts);
  await assert.rejects(start(db, ["acct-a", "acct-b"], { cutoff: "2026-12-16T12:30:00.000Z" }), /already fixed/);
  await assert.rejects(start(db, ["acct-a", "acct-c"]), /already fixed/);
  await assert.rejects(start(db, ["acct-a"]), /already fixed/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM digest_recovery_accounts").get().n, 2);
  sqlite.close();
});

test("one partial account fails alone and is the only account retried", async () => {
  const { db, sqlite } = makeDb();
  const queue = makeQueue();
  const { calls, loadInputs } = makeLoader({
    "acct-a": whole(),
    "acct-b": (attempt) => (attempt === 1 ? { complete: false, account: account([item(1)]), notices: [open(item(1))] } : whole()),
    "acct-c": whole([]),
  });
  await start(db, ["acct-a", "acct-b", "acct-c"]);
  assert.deepEqual(await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: NOW }),
    { enqueued: 3, remaining: 0 });
  assert.deepEqual((await drain(db, queue, loadInputs)).map((r) => r.outcome), ["evaluated", "failed", "evaluated"]);

  let run = await readRecoveryRun({ db, runId: RUN, now: NOW });
  assert.equal(run.complete, false, "a partial account never completes the run");
  assert.deepEqual(run.counts, { pending: 0, claimed: 0, evaluated: 2, failed: 1, poisoned: 0 });
  assert.deepEqual(run.by_error, { "partial-evaluation": 1 });
  assert.deepEqual(run.by_reason, { preview: 1, quiet: 1 });
  assert.equal(statusOf(sqlite, "acct-b").outcome_reason, null, "a partial read stores no evaluation");

  await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: later(1) });
  assert.deepEqual(queue.bodies, [{ type: DIGEST_RECOVERY_JOB_TYPE, run_id: RUN, subscriber_id: "acct-b" }]);
  await drain(db, queue, loadInputs, later(1));
  assert.deepEqual(calls, { "acct-a": 1, "acct-b": 2, "acct-c": 1 }, "finished accounts are not evaluated again");
  run = await readRecoveryRun({ db, runId: RUN, now: later(1) });
  assert.equal(run.complete, true);
  assert.equal(run.delivery, "disabled");
  assert.equal(run.retryable, 0);
  sqlite.close();
});

test("a crash keeps the claim owned, and repeated delivery evaluates once to the same result", async () => {
  const { db, sqlite } = makeDb();
  const lateItem = item(2, "2026-12-16T12:00:00.001Z");
  const { calls, loadInputs } = makeLoader({
    // The second read happens after a new item arrived. The fixed cutoff leaves it out.
    "acct-a": (attempt) => (attempt === 1 ? whole([item(1)]) : whole([item(1), lateItem])),
    "acct-b": whole([item(1), lateItem]),
  });
  await start(db, ["acct-a", "acct-b"]);
  const job = (id) => ({ type: DIGEST_RECOVERY_JOB_TYPE, run_id: RUN, subscriber_id: id });

  // A consumer claimed acct-b and died before recording anything.
  assert.equal(await claimRecoveryAccount({ db, runId: RUN, subscriberId: "acct-b", owner: "dead", now: NOW }), true);
  const consume = (id, now) => consumeRecoveryJob({ db, job: job(id), pendingHold: PENDING, loadInputs, now });
  assert.deepEqual(await consume("acct-b", later(1)), { outcome: "duplicate" }, "a live claim is not stolen");
  assert.equal(calls["acct-b"], undefined);
  // The unaffected account proceeds while acct-b is still claimed.
  assert.equal((await consume("acct-a", later(1))).outcome, "evaluated");

  const queue = makeQueue();
  assert.equal((await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: later(2) })).enqueued, 0);
  const afterExpiry = new Date(Date.parse(NOW) + CLAIM_TTL_MS).toISOString();
  await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: afterExpiry });
  assert.deepEqual(queue.bodies.map((body) => body.subscriber_id), ["acct-b"]);
  // The queue delivers the same message three times.
  const outcomes = [];
  for (let i = 0; i < 3; i += 1) outcomes.push((await consume("acct-b", afterExpiry)).outcome);
  assert.deepEqual(outcomes, ["evaluated", "duplicate", "duplicate"]);
  assert.equal(calls["acct-b"], 1);
  assert.equal(statusOf(sqlite, "acct-b").attempt_count, 2);

  // A late repeat for a finished account changes nothing, even though its inputs grew.
  const before = statusOf(sqlite, "acct-a");
  assert.deepEqual(await consume("acct-a", later(60)), { outcome: "duplicate" });
  assert.deepEqual(statusOf(sqlite, "acct-a"), before);
  assert.equal(before.result_digest, statusOf(sqlite, "acct-b").result_digest,
    "an item observed after the cutoff does not change the evaluation");
  assert.equal(calls["acct-a"], 1);

  // A consumer that lost its claim cannot write over the new owner.
  await sqlite.exec("UPDATE digest_recovery_accounts SET status = 'pending', attempt_count = 0 WHERE subscriber_id = 'acct-a'");
  const slow = consumeRecoveryJob({ db, job: job("acct-a"), pendingHold: PENDING, now: NOW, owner: "slow",
    loadInputs: async () => {
      sqlite.exec("UPDATE digest_recovery_accounts SET claim_owner = 'other' WHERE subscriber_id = 'acct-a'");
      return whole();
    } });
  assert.deepEqual(await slow, { outcome: "superseded" });
  assert.equal(statusOf(sqlite, "acct-a").status, "claimed");
  sqlite.close();
});

test("a capped or undated source fails the account instead of shortening its edition", async () => {
  const { db, sqlite } = makeDb();
  const queue = makeQueue();
  const many = Array.from({ length: MAX_ACCOUNT_ITEMS + 1 }, () => item(1));
  const { loadInputs } = makeLoader({
    "acct-a": { ...whole(), capped: true },
    "acct-b": whole(many, [open(item(1))]),
    "acct-c": whole([{ ...item(1), observedAt: undefined }]),
    "acct-d": whole(),
  });
  await start(db, ["acct-a", "acct-b", "acct-c", "acct-d"]);
  await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: NOW });
  assert.deepEqual((await drain(db, queue, loadInputs)).map((r) => r.error_code || r.outcome),
    ["source-capped", "source-capped", "observation-undated", "evaluated"]);
  const run = await readRecoveryRun({ db, runId: RUN, now: NOW });
  assert.equal(run.complete, false);
  assert.deepEqual(run.by_error, { "source-capped": 2, "observation-undated": 1 });
  assert.equal(statusOf(sqlite, "acct-a").outcome_reason, null);
  sqlite.close();
});

test("a poison job is retired after bounded attempts and never blocks other accounts", async () => {
  const { db, sqlite } = makeDb();
  const queue = makeQueue();
  const { calls, loadInputs } = makeLoader({
    "acct-a": () => { throw new Error("synthetic detail that must not be stored: acct-a"); },
    "acct-b": whole(),
  });
  await start(db, ["acct-a", "acct-b"]);
  const rounds = [];
  for (let round = 0; round < MAX_ACCOUNT_ATTEMPTS + 2; round += 1) {
    const sent = await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: later(round) });
    rounds.push(sent.enqueued);
    await drain(db, queue, loadInputs, later(round));
  }
  assert.deepEqual(rounds, [2, 1, 1, 0, 0], "retries stop at the attempt limit");
  assert.deepEqual(calls, { "acct-a": MAX_ACCOUNT_ATTEMPTS, "acct-b": 1 });
  assert.deepEqual(statusOf(sqlite, "acct-a"), { status: "poisoned", attempt_count: MAX_ACCOUNT_ATTEMPTS,
    error_code: "evaluation-error", outcome_reason: null, result_digest: null });
  assert.equal(statusOf(sqlite, "acct-b").status, "evaluated");
  const run = await readRecoveryRun({ db, runId: RUN, now: later(9) });
  assert.equal(run.complete, false, "a poisoned account keeps the run incomplete");
  assert.equal(run.retryable, 0);
  assert.doesNotMatch(JSON.stringify(run), /acct-|synthetic detail/, "the summary carries counts only");

  // A consumer that crashes on every attempt is retired the same way.
  sqlite.exec("UPDATE digest_recovery_accounts SET status = 'pending', attempt_count = 0, error_code = NULL");
  let at = Date.parse(NOW);
  for (let i = 0; i < MAX_ACCOUNT_ATTEMPTS; i += 1) {
    assert.equal(await claimRecoveryAccount({ db, runId: RUN, subscriberId: "acct-a", owner: "c" + i,
      now: new Date(at).toISOString() }), true);
    at += CLAIM_TTL_MS;
  }
  const end = new Date(at).toISOString();
  assert.deepEqual(await consumeRecoveryJob({ db, pendingHold: PENDING, loadInputs, now: end,
    job: { type: DIGEST_RECOVERY_JOB_TYPE, run_id: RUN, subscriber_id: "acct-a" } }), { outcome: "duplicate" });
  assert.equal(statusOf(sqlite, "acct-a").status, "poisoned");
  sqlite.close();
});

test("evaluation refuses without a pending hold, a loader, a known run or a well-formed job", async () => {
  const { db, sqlite } = makeDb();
  const { calls, loadInputs } = makeLoader({ "acct-a": whole() });
  await start(db, ["acct-a"]);
  const job = { type: DIGEST_RECOVERY_JOB_TYPE, run_id: RUN, subscriber_id: "acct-a" };
  const reason = async (args) => (await consumeRecoveryJob({ db, job, pendingHold: PENDING, loadInputs, now: NOW, ...args })).reason;
  for (const status of ["absent", "malformed", "unavailable"]) {
    assert.equal(await reason({ pendingHold: { status } }), "review-hold-not-pending");
  }
  assert.equal(await reason({ loadInputs: undefined }), "inputs-unavailable");
  assert.equal(await reason({ job: { ...job, run_id: "synthetic-run-2" } }), "unknown-run");
  for (const bad of [null, "acct-a", { ...job, type: "sub" }, { ...job, subscriber_id: "" }, { ...job, run_id: "x" }]) {
    assert.equal(await reason({ job: bad }), "malformed-job");
  }
  assert.deepEqual(calls, {});
  assert.equal(statusOf(sqlite, "acct-a").status, "pending", "a refusal consumes no attempt");
  assert.equal(statusOf(sqlite, "acct-a").attempt_count, 0);
  const queue = makeQueue();
  await assert.rejects(fanOutRecoveryRun({ db, queue, pendingHold: { status: "absent" }, runId: RUN, now: NOW }), /pending review hold/);
  await assert.rejects(fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: NOW, limit: 1000 }), /limited/);
  assert.equal(queue.bodies.length, 0);
  sqlite.close();
});

test("no sent, acknowledged or approved state exists and the module reaches no transport", async () => {
  const source = readFileSync(moduleUrl, "utf8");
  const imports = [...source.matchAll(/^import .* from "(.+)";$/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ["./digest_recovery_preview.mjs"]);
  assert.doesNotMatch(source, /fetch\(|digest_outbox|lastsent|ALERT_STATE|\.put\(|\.delete\(|RESEND|sendEmail/);
  for (const name of Object.keys(checkpoint)) assert.doesNotMatch(name, /send|sent|ack|approve|deliver|release|clear/i);

  const { db, sqlite, statements } = makeDb();
  const queue = makeQueue();
  const { loadInputs } = makeLoader({ "acct-a": whole() });
  await start(db, ["acct-a"]);
  await fanOutRecoveryRun({ db, queue, pendingHold: PENDING, runId: RUN, now: NOW });
  await drain(db, queue, loadInputs);
  assert.equal((await readRecoveryRun({ db, runId: RUN, now: NOW })).complete, true);
  for (const sql of statements) assert.match(sql, /digest_recovery_(runs|accounts)/);
  for (const status of ["sent", "acknowledged", "approved", "delivered", "released"]) {
    assert.throws(() => sqlite.exec(`UPDATE digest_recovery_accounts SET status = '${status}'`), /constraint/i);
  }
  const columns = ["digest_recovery_runs", "digest_recovery_accounts"].flatMap((table) =>
    sqlite.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => row.name));
  assert.doesNotMatch(columns.join(" "), /sent|ack|approv|deliver|email|html/);
  sqlite.close();
});

// Execute the committed entrypoint with its imports replaced at the boundary, matching
// worker/test/digest_shadow_schedule.test.mjs. The recovery path keeps its real modules.
function queueWorker(real) {
  const source = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
  const calls = [];
  const context = { Date, crypto, console: { log() {}, error() {} } };
  for (const match of source.matchAll(/import\s+\{([^}]+)\}\s+from\s+"[^"]+";/g)) {
    for (const entry of match[1].split(",").map((s) => s.trim()).filter(Boolean)) {
      const name = entry.split(/\s+as\s+/).at(-1);
      context[name] = real[name] || (async () => { calls.push(name); return {}; });
    }
  }
  vm.runInNewContext(source.replace(/^import[\s\S]*?;\s*/gm, "")
    .replace("export default", "globalThis.worker ="), context);
  return { calls, runQueue: (batch, env) => context.worker.runQueue(batch, env) };
}

test("the digest queue checkpoints a recovery job and never hands it to the sender", async () => {
  for (const raw of ['{"catch_up_required":true}', null]) {
    const { db, sqlite } = makeDb();
    await start(db, ["acct-a"]);
    const writes = [];
    const env = { DB: db, ALERTS_LIVE: "true", RESEND_API_KEY: "synthetic",
      ALERT_STATE: { get: async () => raw, put: async (key) => writes.push(key), delete: async (key) => writes.push(key) } };
    const settled = [];
    const body = { type: DIGEST_RECOVERY_JOB_TYPE, run_id: RUN, subscriber_id: "acct-a" };
    const harness = queueWorker({ isDigestRecoveryJob, consumeRecoveryJob, readPendingDarkHold, isDigestFanoutChunk });
    await harness.runQueue({ queue: "crol-digests",
      messages: [{ body, ack: () => settled.push("ack"), retry: () => settled.push("retry") }] }, env);
    assert.deepEqual(settled, ["ack"], "the job is settled by the checkpoint, not redelivered into the dead-letter queue");
    assert.deepEqual(harness.calls, [], "the digest sender is never entered");
    assert.deepEqual(writes, [], "the review hold is read and never changed");
    // No input loader is wired, so nothing is evaluated and no attempt is consumed.
    assert.deepEqual(statusOf(sqlite, "acct-a"), { status: "pending", attempt_count: 0, error_code: null,
      outcome_reason: null, result_digest: null });

    // Ordinary jobs and fan-out continuations take their own paths on the same queue.
    await harness.runQueue({ queue: "crol-digests",
      messages: [
        { body: { type: "sub", key: "synthetic" }, ack: () => settled.push("sub ack"), retry: () => settled.push("sub retry") },
        { body: { type: DIGEST_FANOUT_CHUNK_TYPE, day: EDITION }, ack: () => settled.push("fan-out ack"), retry: () => settled.push("fan-out retry") },
      ] }, env);
    assert.deepEqual(harness.calls, ["consumeDigestJob", "continueDigestQueueFanout"]);
    assert.deepEqual(settled, ["ack", "sub ack", "fan-out ack"]);
    sqlite.close();
  }
});
