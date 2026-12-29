/**
 * Every project in public review is read by one morning run.
 *
 * On December 28, 2026 the 08:00 run read 13 of 68: the Land step had 90 seconds,
 * a project takes about 6.5, and each run started again from the top of the same
 * list. Projects lower down had not been read since October. These tests run the
 * real scheduled handler and the real refresh on a virtual clock.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import "../../site/land_projects_attach.mjs";
import { landProjectsLeftOpenList } from "../src/land_steps.mjs";
import { startMorningZapOutcomes, withWorkerAcquisitionReceipt } from "../src/lib/worker_acquisition_runtime.mjs";
import { kvKey, refreshZapOutcomes } from "../src/zap_outcomes.mjs";

const SOURCE = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
const START_MS = Date.parse("2026-12-28T08:00:05.284Z");
const PROJECT_MS = 13_000; // two at a time, so 6.5 seconds each
const CRON_LIMIT_MS = 15 * 60_000;
const ROSTER = Object.freeze({
  "In Public Review": Array.from({ length: 68 }, (_, i) => `2025X${String(i + 1).padStart(4, "0")}`),
  Noticed: Array.from({ length: 34 }, (_, i) => `2025N${String(i + 1).padStart(4, "0")}`),
  Active: [],
  Filed: Array.from({ length: 132 }, (_, i) => `2025F${String(i + 1).padStart(4, "0")}`),
});

function virtualTime(startMs) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();
  class VirtualDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const setTimeout_ = (fn, ms = 0) => { timers.set(nextId, { at: now + ms, fn }); return nextId++; };
  return {
    Date: VirtualDate,
    now: () => now,
    setTimeout: setTimeout_,
    clearTimeout: (id) => timers.delete(id),
    sleep: (ms) => new Promise((resolve) => setTimeout_(resolve, ms)),
    async drive(promise) {
      let done = false;
      const settled = promise.finally(() => { done = true; });
      while (!done) {
        await new Promise((resolve) => setImmediate(resolve));
        if (done || !timers.size) continue;
        const [id, timer] = [...timers].reduce((a, b) => (b[1].at < a[1].at ? b : a));
        timers.delete(id);
        now = Math.max(now, timer.at);
        timer.fn();
      }
      return settled;
    },
  };
}

function store() {
  const rows = new Map();
  return {
    rows,
    get: async (key) => rows.get(key)?.value ?? null,
    put: async (key, value, options) => { rows.set(key, { value, metadata: options?.metadata }); },
    list: async ({ prefix }) => ({
      keys: [...rows].filter(([name]) => name.startsWith(prefix)).map(([name, row]) => ({ name, metadata: row.metadata })),
      list_complete: true,
    }),
  };
}

function morning(kv, { startMs = START_MS, projectMs = PROJECT_MS, refuses = new Set() } = {}) {
  const time = virtualTime(startMs);
  const order = [];
  const read = [];
  const fetchImpl = async (url) => {
    const status = decodeURIComponent(String(url)).match(/public_status='([^']+)'/)[1];
    return new Response(JSON.stringify(ROSTER[status].map((project_id) => ({ project_id }))));
  };
  const build = async (id) => {
    read.push(id);
    await time.sleep(projectMs);
    if (refuses.has(id)) throw new Error("http-500");
    return { project_id: id, join: { matched: true }, generated_at: new Date(time.now()).toISOString() };
  };
  const overrides = {
    landProjectsLeftOpenList,
    startMorningZapOutcomes,
    withWorkerAcquisitionReceipt,
    workerAcquires: (_env, source) => source === "staffing-exams",
    refreshHearings: async () => { order.push("hearings"); return {}; },
    refreshStaffingExams: async () => { order.push("staffing exams"); return {}; },
    refreshZapOutcomes: async (env, options) => {
      order.push("land outcomes");
      return refreshZapOutcomes(env, {
        ...options, demoIds: [], fetchImpl, build, clock: time.now, nowMs: time.now(),
      });
    },
  };
  const context = {
    Date: time.Date, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    AbortController, AbortSignal, console: { log() {}, error() {} },
  };
  for (const match of SOURCE.matchAll(/import\s+\{([^}]+)\}\s+from\s+"[^"]+";/g)) {
    for (const entry of match[1].split(",").map((value) => value.trim()).filter(Boolean)) {
      const name = entry.split(/\s+as\s+/).at(-1);
      context[name] = overrides[name] || (async () => ({}));
    }
  }
  vm.runInNewContext(SOURCE.replace(/^import[\s\S]*?;\s*/gm, "").replace("export default", "globalThis.worker ="), context);
  const env = { ALERT_STATE: kv };
  return {
    order, read,
    async run() {
      await time.drive(context.worker.runScheduled({ cron: "0 8 * * *" }, env, { waitUntil() {} }));
      return { elapsedMs: time.now() - startMs };
    },
  };
}

const stored = (kv, ids) => ids.filter((id) => kv.rows.has(kvKey(id)));
function receipt(kv) {
  const key = [...kv.rows.keys()].filter((name) => name.startsWith("source-health:acquisition:zap-api-outcomes:")).at(-1);
  return key ? JSON.parse(kv.rows.get(key).value) : null;
}

test("one 08:00 run reads every project in public review and reports it", async () => {
  const kv = store();
  const { elapsedMs } = await morning(kv).run();
  assert.equal(stored(kv, ROSTER["In Public Review"]).length, 68);
  assert.ok(elapsedMs < CRON_LIMIT_MS - 60_000, `run took ${elapsedMs} ms`);
  const result = receipt(kv);
  assert.equal(result?.status, "succeeded");
  assert.deepEqual(result.public_review, { listed: 68, current: 68 });
  assert.equal(result.deferred, result.requested - result.computed);
});

test("the short morning refreshes finish before the long Land step starts", async () => {
  const day = morning(store());
  await day.run();
  assert.deepEqual(day.order, ["hearings", "staffing exams", "land outcomes"]);
});

test("the remaining projects take turns, longest unread first", async () => {
  const kv = store();
  const days = [];
  for (let i = 0; i < 6; i += 1) {
    const day = morning(kv, { startMs: START_MS + i * 86_400_000 });
    await day.run();
    days.push(day.read);
    assert.equal(new Set(day.read.filter((id) => id.startsWith("2025X"))).size, 68, `day ${i + 1}`);
  }
  const rest = [...ROSTER.Noticed, ...ROSTER.Filed];
  assert.deepEqual(stored(kv, rest), rest);
  assert.equal(days[1].some((id) => id.startsWith("2025N") && days[0].includes(id)), false);
});

test("a slow publisher leaves a visible shortfall and the next run starts with what was missed", async () => {
  const kv = store();
  const slow = morning(kv, { projectMs: 40_000 });
  const { elapsedMs } = await slow.run();
  assert.ok(elapsedMs < CRON_LIMIT_MS);
  const result = receipt(kv);
  assert.equal(result.status, "partial");
  assert.equal(result.reason, "public-review-unread");
  assert.ok(result.public_review.current < 68);
  const missed = ROSTER["In Public Review"].filter((id) => !slow.read.includes(id));
  const next = morning(kv, { startMs: START_MS + 86_400_000, projectMs: 40_000 });
  await next.run();
  assert.deepEqual(next.read.slice(0, missed.length), missed.slice(0, next.read.length));
});

test("a project the publisher refuses does not hold the front of the list", async () => {
  const kv = store();
  const refuses = new Set(ROSTER["In Public Review"].slice(0, 5));
  await morning(kv, { projectMs: 40_000, refuses }).run();
  const next = morning(kv, { startMs: START_MS + 86_400_000, projectMs: 40_000, refuses });
  await next.run();
  assert.equal(next.read.slice(0, 5).some((id) => refuses.has(id)), false);
  assert.equal(receipt(kv).status, "partial");
});
