import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  DIGEST_SHADOW_DARK_DAYS,
  DIGEST_SHADOW_HOLD_CONTRACT,
  announceDigestShadowDegrade,
  buildDigestShadowHoldState,
  digestIdForJob,
  isDigestHeld,
  partitionDigestJobsByHold,
  readDigestShadowDegradedReceipt,
  projectDigestShadowDegradedReceipt,
  resolveDigestShadowHold,
} from "../src/digest_shadow_hold.mjs";

const DAY = "2026-08-04";

function redlined(ids = ["digest:one"]) {
  return {
    contract: "digest-shadow.v1",
    run_day: DAY,
    ran_at: `${DAY}T10:00:00.000Z`,
    status: "NEEDS_ATTENTION",
    ok: false,
    affected_digest_ids: ids,
    redlines: ids.map((digestId) => ({ code: "render_error", digest_id: digestId })),
  };
}

function ready() {
  return {
    contract: "digest-shadow.v1",
    run_day: DAY,
    ran_at: `${DAY}T12:50:00.000Z`,
    status: "READY",
    ok: true,
    affected_digest_ids: [],
    redlines: [],
  };
}

test("redlined digest ids become scoped holds at the documented cutoff and remain held at delivery", () => {
  const pending = buildDigestShadowHoldState({
    summary: redlined(["digest:one", "digest:two"]),
    now: `${DAY}T12:44:59.000Z`,
  });
  assert.equal(pending.contract, DIGEST_SHADOW_HOLD_CONTRACT);
  assert.equal(pending.source_status, "REDLINES_REPAIR_WINDOW");
  assert.deepEqual(pending.active_digest_ids, []);

  const cutoff = buildDigestShadowHoldState({
    summary: redlined(["digest:one", "digest:two"]),
    now: `${DAY}T12:45:00.000Z`,
  });
  assert.equal(cutoff.delivery_policy, "AFFECTED_DIGESTS_HELD");
  assert.deepEqual(cutoff.active_digest_ids, ["digest:one", "digest:two"]);

  const boundary = buildDigestShadowHoldState({
    summary: redlined(["digest:one", "digest:two"]),
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(isDigestHeld(boundary, "digest:one"), true);
  assert.equal(isDigestHeld(boundary, "digest:unrelated"), false);
});

test("holds expire automatically after the delivery window", () => {
  const state = buildDigestShadowHoldState({
    summary: redlined(),
    now: `${DAY}T14:00:00.000Z`,
  });
  assert.equal(state.source_status, "REDLINES_HOLD_EXPIRED");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.deepEqual(state.active_digest_ids, []);
});

test("missing runs and hold-store failures are distinct fail-open states", async () => {
  const missing = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: "2026-08-03",
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(missing.source_status, "MISSING_RUN");
  assert.equal(missing.delivery_policy, "ALL_DIGESTS_ELIGIBLE");

  const unavailable = await resolveDigestShadowHold({
    prepare() { throw new Error("D1 unavailable"); },
  }, { now: `${DAY}T13:00:00.000Z`, retryDelaysMs: [0, 0] });
  assert.equal(unavailable.source_status, "HOLD_STORE_UNAVAILABLE");
  assert.equal(unavailable.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.match(unavailable.observation, /D1 unavailable/);
});

class MockKV {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.has(key) ? this.store.get(key) : null; }
  async put(key, value) { this.store.set(key, String(value)); }
  async delete(key) { this.store.delete(key); }
}

function persistedState(overrides = {}) {
  return {
    contract: DIGEST_SHADOW_HOLD_CONTRACT,
    run_day: DAY,
    evaluated_at: `${DAY}T10:00:00.000Z`,
    cutoff_at: `${DAY}T12:45:00.000Z`,
    delivery_boundary_at: `${DAY}T13:00:00.000Z`,
    expires_at: `${DAY}T14:00:00.000Z`,
    source_status: "REDLINES_REPAIR_WINDOW",
    delivery_policy: "ALL_DIGESTS_ELIGIBLE",
    fail_policy: "repair_window_open",
    affected_digest_ids: ["digest:one"],
    overridden_digest_ids: [],
    active_digest_ids: [],
    ...overrides,
  };
}

function graduatedDb({
  failuresBeforeSuccess = 0,
  summary = null,
  lastKnown = null,
  lastReadyRunDay = null,
} = {}) {
  let currentAttempts = 0;
  const writes = [];
  return {
    get currentAttempts() { return currentAttempts; },
    writes,
    prepare(sql) {
      const query = { sql, args: [] };
      query.bind = (...args) => { query.args = args; return query; };
      query.first = async () => {
        if (sql.includes("FROM digest_shadow_hold_states")) {
          return lastKnown ? { state_json: JSON.stringify(lastKnown) } : null;
        }
        if (sql.includes("status = 'READY'")) {
          return lastReadyRunDay ? { run_day: lastReadyRunDay } : null;
        }
        if (sql.includes("FROM digest_shadow_runs WHERE run_day")) {
          currentAttempts++;
          if (currentAttempts <= failuresBeforeSuccess) throw new Error("transient D1 read");
          return summary ? { summary_json: JSON.stringify(summary) } : null;
        }
        return null;
      };
      query.all = async () => ({ results: [] });
      query.run = async () => { writes.push({ sql, args: query.args }); return { success: true }; };
      return query;
    },
  };
}

test("delivery read retries twice before using the successful third attempt", async () => {
  const db = graduatedDb({ failuresBeforeSuccess: 2, summary: ready() });
  const state = await resolveDigestShadowHold(db, {
    now: `${DAY}T13:00:00.000Z`,
    retryDelaysMs: [0, 0],
  });
  assert.equal(db.currentAttempts, 3);
  assert.equal(state.source_status, "READY");
  assert.equal(state.degraded_receipt, undefined);
});

test("store outage uses today's persisted redline state and emits a degraded receipt", async () => {
  const receipts = new MockKV();
  const db = graduatedDb({
    failuresBeforeSuccess: 99,
    lastKnown: persistedState(),
    lastReadyRunDay: "2026-08-03",
  });
  const state = await resolveDigestShadowHold(db, {
    now: `${DAY}T13:00:00.000Z`,
    persist: true,
    receiptStore: receipts,
    retryDelaysMs: [0, 0],
  });
  assert.equal(db.currentAttempts, 3, "bounded at three current-state attempts");
  assert.equal(state.source_status, "LAST_KNOWN_REDLINE");
  assert.equal(state.delivery_policy, "AFFECTED_DIGESTS_HELD");
  assert.deepEqual(state.active_digest_ids, ["digest:one"]);
  assert.equal(state.degraded_receipt.decision, "SEND_ON_LAST_KNOWN_STATE");
  assert.equal(isDigestHeld(state, "digest:one"), true);
  assert.equal(isDigestHeld(state, "digest:other"), false);
  assert.equal((await readDigestShadowDegradedReceipt(receipts)).decision, "SEND_ON_LAST_KNOWN_STATE");
  assert.equal(db.writes.length, 0, "degraded receipt must not overwrite the usable canonical state");
});

test("store outage does not trust unverified last-known alert-state KV", async () => {
  const receipts = new MockKV();
  await receipts.put("digest:shadow:hold:last-known:2026-08-04", JSON.stringify(persistedState({
    source_status: "READY",
    affected_digest_ids: [],
    active_digest_ids: [],
  })));
  const state = await resolveDigestShadowHold(graduatedDb({ failuresBeforeSuccess: 99 }), {
    now: `${DAY}T13:00:00.000Z`,
    receiptStore: receipts,
    retryDelaysMs: [0, 0],
  });
  assert.equal(state.source_status, "DARK_PERIOD");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(state.degraded_receipt.decision, "HOLD_ALL_DARK_PERIOD");
});

test("missing D1 binding does not trust unverified last-known alert-state KV", async () => {
  const receipts = new MockKV();
  await receipts.put("digest:shadow:hold:last-known:2026-08-04", JSON.stringify(persistedState({
    source_status: "READY",
    affected_digest_ids: [],
    active_digest_ids: [],
  })));
  const state = await resolveDigestShadowHold(null, {
    now: `${DAY}T13:00:00.000Z`,
    persist: true,
    receiptStore: receipts,
  });
  assert.equal(state.source_status, "HOLD_STORE_UNAVAILABLE");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(state.degraded_receipt.decision, "SEND_FAIL_OPEN");
});

test("store outage sends on today's persisted READY state", async () => {
  const state = await resolveDigestShadowHold(graduatedDb({
    failuresBeforeSuccess: 99,
    lastKnown: persistedState({
      source_status: "READY",
      affected_digest_ids: [],
      observation: "ready",
    }),
  }), {
    now: `${DAY}T13:00:00.000Z`,
    retryDelaysMs: [0, 0],
  });
  assert.equal(state.source_status, "LAST_KNOWN_READY");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(state.degraded_receipt.decision, "SEND_ON_LAST_KNOWN_STATE");
});

test("store outage without usable last-known state fails open loudly inside the dark window", async () => {
  const receipts = new MockKV();
  const db = graduatedDb({
    failuresBeforeSuccess: 99,
    lastReadyRunDay: "2026-08-02",
  });
  const state = await resolveDigestShadowHold(db, {
    now: `${DAY}T13:00:00.000Z`,
    persist: true,
    receiptStore: receipts,
    retryDelaysMs: [0, 0],
  });
  assert.equal(state.source_status, "HOLD_STORE_UNAVAILABLE");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(state.degraded_receipt.decision, "SEND_FAIL_OPEN");
  assert.equal(state.degraded_receipt.signal, "desk_loud");
});

test("store outage without last-known state holds all when READY history reaches the boundary", async () => {
  const state = await resolveDigestShadowHold(graduatedDb({
    failuresBeforeSuccess: 99,
    lastReadyRunDay: "2026-08-01",
  }), {
    now: `${DAY}T13:00:00.000Z`,
    retryDelaysMs: [0, 0],
  });
  assert.equal(state.source_status, "DARK_PERIOD");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(state.degraded_receipt.retry_attempts, 3);
});

test("missing rehearsal fails open before the three-day boundary and holds all at it", async () => {
  assert.equal(DIGEST_SHADOW_DARK_DAYS, 3);
  const inside = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: "2026-08-02",
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(inside.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(inside.degraded_receipt.decision, "SEND_FAIL_OPEN");
  assert.equal(inside.degraded_receipt.ready_age_days, 2);

  const boundary = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: "2026-08-01",
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(boundary.source_status, "DARK_PERIOD");
  assert.equal(boundary.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(boundary.degraded_receipt.decision, "HOLD_ALL_DARK_PERIOD");
  assert.equal(boundary.degraded_receipt.ready_age_days, 3);
  assert.equal(isDigestHeld(boundary, "digest:anything"), true);
});

test("missing rehearsal with no READY history enters the dark hold", () => {
  const state = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: null,
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(state.degraded_receipt.last_ready_run_day, null);
});

test("dark-period threshold is configurable while default remains three days", () => {
  const state = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: "2026-08-02",
    darkDays: 2,
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(state.dark_period_days, 2);
  assert.equal(state.degraded_receipt.dark_period_days, 2);
  assert.equal(DIGEST_SHADOW_DARK_DAYS, 3);
});

test("loud degraded path calls the established operator notifier once", async () => {
  const receipts = new MockKV();
  const state = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: "2026-08-01",
    now: `${DAY}T13:00:00.000Z`,
  });
  const calls = [];
  const notifyFn = async (_env, payload) => { calls.push(payload); };
  const env = { RESEND_API_KEY: "test-only", ALERT_STATE: receipts, DIGEST_SHADOW_ALERTS: "true" };
  assert.deepEqual(await announceDigestShadowDegrade(env, state.degraded_receipt, { notifyFn }), { sent: true });
  assert.equal(calls.length, 1);
  assert.match(calls[0].subject, /HOLD_ALL_DARK_PERIOD/);
  assert.match(calls[0].text, /no subscriber address/i);
  assert.deepEqual(await announceDigestShadowDegrade(env, state.degraded_receipt, { notifyFn }), { sent: false, duplicate: true });
  assert.equal(calls.length, 1, "same degraded decision must not page repeatedly");
});

test("dark-period decision persists the machine receipt and recovery marker", async () => {
  const receipts = new MockKV();
  const state = await resolveDigestShadowHold(graduatedDb({
    summary: null,
    lastReadyRunDay: "2026-08-01",
  }), {
    now: `${DAY}T13:00:00.000Z`,
    persist: true,
    receiptStore: receipts,
    retryDelaysMs: [0, 0],
  });
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal((await readDigestShadowDegradedReceipt(receipts)).decision, "HOLD_ALL_DARK_PERIOD");
  assert.match(await receipts.get("digest:shadow:dark-hold:pending"), /HOLD_ALL_DARK_PERIOD/);
});

test("READY recovery carries the pending dark hold into the catch-up path", async () => {
  const receipts = new MockKV();
  await receipts.put("digest:shadow:dark-hold:pending", JSON.stringify({
    decision_id: "2026-08-03:HOLD_ALL_DARK_PERIOD",
    decision: "HOLD_ALL_DARK_PERIOD",
    catch_up_required: true,
  }));
  const state = await resolveDigestShadowHold(graduatedDb({ summary: ready() }), {
    now: `${DAY}T13:00:00.000Z`,
    receiptStore: receipts,
    retryDelaysMs: [0, 0],
  });
  assert.equal(state.source_status, "READY");
  assert.equal(state.catch_up_required, true);
  assert.equal(state.recovery_of.decision, "HOLD_ALL_DARK_PERIOD");
});

test("partial repair narrows the hold and a READY rerun releases every digest", () => {
  const partial = buildDigestShadowHoldState({
    summary: redlined(["digest:two"]),
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.deepEqual(partial.active_digest_ids, ["digest:two"]);
  assert.equal(isDigestHeld(partial, "digest:one"), false);

  const released = buildDigestShadowHoldState({
    summary: ready(),
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.equal(released.source_status, "READY");
  assert.equal(released.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.deepEqual(released.active_digest_ids, []);
});

test("operator overrides release only named affected digests", () => {
  const state = buildDigestShadowHoldState({
    summary: redlined(["digest:one", "digest:two"]),
    overriddenDigestIds: ["digest:one"],
    now: `${DAY}T13:00:00.000Z`,
  });
  assert.deepEqual(state.overridden_digest_ids, ["digest:one"]);
  assert.deepEqual(state.active_digest_ids, ["digest:two"]);
});

test("queue partition leaves unrelated accounts eligible", async () => {
  const single = { type: "sub", key: "sub:single", email: "single" + "@example.com" };
  const rollup = {
    type: "rollup",
    email: "rollup" + "@example.com",
    keys: ["sub:b", "sub:a"],
  };
  const heldId = await digestIdForJob(single);
  const state = buildDigestShadowHoldState({
    summary: redlined([heldId]),
    now: `${DAY}T13:00:00.000Z`,
  });
  const out = await partitionDigestJobsByHold([single, rollup], state);
  assert.deepEqual(out.eligible, [rollup]);
  assert.equal(out.held.length, 1);
  assert.equal(out.held[0].digest_id, heldId);
  assert.equal(await digestIdForJob({ ...rollup, keys: ["sub:a", "sub:b"] }), await digestIdForJob(rollup));
});

test("dark-period policy partitions every queued digest into the recovery hold", async () => {
  const jobs = [
    { type: "sub", key: "sub:one" },
    { type: "rollup", email: ["example", "example.com"].join("@"), keys: ["sub:two", "sub:three"] },
  ];
  const state = buildDigestShadowHoldState({
    summary: null,
    lastReadyRunDay: "2026-08-01",
    now: `${DAY}T13:00:00.000Z`,
  });
  const partition = await partitionDigestJobsByHold(jobs, state);
  assert.deepEqual(partition.eligible, []);
  assert.deepEqual(partition.held.map((item) => item.job), jobs);
});

for (const [lastReadyRunDay, policy, age] of [
  ["2026-08-03", "ALL_DIGESTS_ELIGIBLE", 1],
  ["2026-08-01", "ALL_DIGESTS_HELD", 3],
  [null, "ALL_DIGESTS_HELD", null],
]) {
  test(`unfinished rehearsal consults READY history (${lastReadyRunDay})`, async () => {
    const db = graduatedDb({ summary: { ...ready(), status: "STARTED", ok: false }, lastReadyRunDay });
    const state = await resolveDigestShadowHold(db, { now: `${DAY}T13:00:00.000Z` });
    assert.equal(state.delivery_policy, policy);
    assert.equal(state.degraded_receipt.last_ready_run_day, lastReadyRunDay);
    assert.equal(state.degraded_receipt.ready_age_days, age);
  });
}


test("current recovery projection requires complete matching evidence and never clears catch-up", () => {
  const receipt = { run_day: DAY, decision: "SEND_FAIL_OPEN", attention_status: "open", catch_up_required: false };
  const summary = { ...ready(), phase: "finalized", complete: true, result_revision: "revision-a" };
  const hold = { run_day: DAY, source_status: "READY", result_revision: "revision-a", pending_catch_up_status: "absent" };
  assert.equal(projectDigestShadowDegradedReceipt(receipt, summary, hold).attention_status, "closed");
  for (const [label, receiptPatch, summaryPatch, holdPatch] of [
    ["pending catch-up receipt", { catch_up_required: true }, {}, {}],
    ["pending catch-up hold", {}, {}, { catch_up_required: true }],
    ["unverified catch-up absence", {}, {}, { pending_catch_up_status: "unavailable" }],
    ["malformed catch-up evidence", {}, {}, { pending_catch_up_status: "malformed" }],
    ["dark-period decision", { decision: "HOLD_ALL_DARK_PERIOD" }, {}, {}],
    ["incomplete", {}, { complete: false }, {}],
    ["partial phase", {}, { phase: "partial_rebuild" }, {}],
    ["upstream degradation", {}, { status: "DEGRADED_UPSTREAM" }, {}],
    ["failed validation", {}, { ok: false }, {}],
    ["unrevisioned", {}, { result_revision: null }, {}],
    ["stale hold revision", {}, {}, { result_revision: "revision-b" }],
    ["hold unavailable", {}, {}, { source_status: "HOLD_STORE_UNAVAILABLE" }],
    ["new degrade", {}, {}, { degraded_receipt: { attention_status: "open" } }],
    ["other-day incident", { run_day: "2026-08-03" }, {}, {}],
    ["other-day hold", {}, {}, { run_day: "2026-08-03" }],
  ]) {
    const original = { ...receipt, ...receiptPatch };
    assert.deepEqual(projectDigestShadowDegradedReceipt(original, { ...summary, ...summaryPatch }, { ...hold, ...holdPatch }), original, label);
  }
  assert.equal(projectDigestShadowDegradedReceipt(receipt, summary, null), receipt);
  assert.equal(projectDigestShadowDegradedReceipt(null, summary, hold), null);
});

// A real D1-shaped store: the dark-clock query is the behavior under test, so these tests run it.
function runsDb(rows) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0014_digest_shadow.sql", "0015_digest_shadow_hold.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  for (const [runDay, status, extra = {}] of rows) {
    const summary = {
      contract: "digest-shadow.v1",
      run_day: runDay,
      status,
      ok: status !== "NEEDS_ATTENTION",
      affected_digest_ids: [],
      redlines: [],
      ...extra,
    };
    sqlite.prepare(`INSERT INTO digest_shadow_runs
      (run_day, ran_at, status, digest_count, total_items, summary_json) VALUES (?, ?, ?, 0, 0, ?)`)
      .run(runDay, `${runDay}T10:00:00.000Z`, status, JSON.stringify(summary));
  }
  return {
    sqlite,
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...params) {
          return {
            first: async () => statement.get(...params) || null,
            all: async () => ({ results: statement.all(...params) }),
            run: async () => ({ success: true }),
          };
        },
      };
    },
  };
}

async function decideAt(rows, day) {
  const db = runsDb(rows);
  try {
    return await resolveDigestShadowHold(db, { now: `${day}T13:00:00.000Z`, retryDelaysMs: [0, 0] });
  } finally {
    db.sqlite.close();
  }
}

test("a finalized upstream-degraded rehearsal resets the dark clock while today's run is still started", async () => {
  // Evidence from the held day: last clean run 11-29, finalized degraded run 12-03, 12-04 still running.
  const state = await decideAt([
    ["2026-11-29", "READY"],
    ["2026-12-03", "DEGRADED_UPSTREAM", { upstream_sources_unavailable: ["soda"] }],
    ["2026-12-04", "STARTED"],
  ], "2026-12-04");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(state.degraded_receipt.decision, "SEND_FAIL_OPEN");
  assert.equal(state.degraded_receipt.last_ready_run_day, "2026-12-03");
  assert.equal(state.degraded_receipt.ready_age_days, 1);
});

test("a finalized upstream-degraded rehearsal resets the clock when today has no row yet", async () => {
  const state = await decideAt([
    ["2026-11-29", "READY"],
    ["2026-12-01", "DEGRADED_UPSTREAM", { upstream_sources_unavailable: ["soda"] }],
  ], "2026-12-03");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(state.degraded_receipt.ready_age_days, 2);
});

test("rehearsals that only started never reset the dark clock", async () => {
  const state = await decideAt([
    ["2026-11-29", "READY"],
    ["2026-11-30", "STARTED"],
    ["2026-12-01", "STARTED"],
    ["2026-12-02", "STARTED"],
  ], "2026-12-02");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(state.degraded_receipt.decision, "HOLD_ALL_DARK_PERIOD");
  assert.equal(state.degraded_receipt.last_ready_run_day, "2026-11-29");
});

test("rehearsals that found a digest fault never reset the dark clock", async () => {
  const state = await decideAt([
    ["2026-11-29", "READY"],
    ["2026-12-01", "NEEDS_ATTENTION", { ok: false, affected_digest_ids: ["digest:one"] }],
    ["2026-12-02", "DEGRADED_UPSTREAM", { ok: false, affected_digest_ids: ["digest:one"] }],
    ["2026-12-03", "DEGRADED_UPSTREAM", { complete: false, phase: "partial_rebuild" }],
    ["2026-12-04", "STARTED"],
  ], "2026-12-04");
  assert.equal(state.delivery_policy, "ALL_DIGESTS_HELD");
  assert.equal(state.degraded_receipt.last_ready_run_day, "2026-11-29");
});
