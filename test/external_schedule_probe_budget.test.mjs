// The notice synthetic probe drives a browser and can run for minutes. The
// --due cycle has a hard external budget and owes every other monitor and the
// scheduler heartbeat, so a slow or hung probe must never consume that budget.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  NOTICE_SYNTHETIC_PROBE_ESCALATION,
  NOTICE_SYNTHETIC_PROBE_LAST_FILE,
  NOTICE_SYNTHETIC_PROBE_LOCK_FILE,
  probeLockIsLive,
  runNoticeSyntheticProbeWorker,
  runScheduledJob,
  settleScheduledJob,
} from "../tools/external_schedule_runner.mjs";

const jobs = JSON.parse(readFileSync(new URL("../tools/external_schedule_jobs.json", import.meta.url), "utf8"));
const job = jobs.jobs.find((row) => row.id === "notice-synthetic-probe");

const dirs = [];
const pids = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "crol-probe-budget-"));
  dirs.push(dir);
  return dir;
}
// A stand-in interpreter that hangs far past any cycle budget.
function hangingInterpreter(dir) {
  const path = join(dir, "hang-python");
  writeFileSync(path, "#!/bin/sh\nexec sleep 300\n");
  chmodSync(path, 0o755);
  return path;
}
function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return Promise.resolve(fn()).finally(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
}
after(() => {
  for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a hung probe does not hold the cycle, and is not started twice", async () => {
  const stateDir = scratch();
  const interpreter = hangingInterpreter(scratch());
  await withEnv({ CROL_NOTICE_SYNTHETIC_PROBE_PYTHON: interpreter }, async () => {
    const began = Date.now();
    const first = await runScheduledJob(job, { stateDir, now: new Date("2026-12-15T08:07:00.000Z") });
    const elapsed = Date.now() - began;
    assert.ok(elapsed < 5000, `the slot waited ${elapsed} ms for the probe`);
    assert.equal(first.result.status, "watching");
    assert.equal(first.result.probe_worker_started, true);
    assert.equal(first.issue.mode, "none");

    const lockPath = join(stateDir, "jobs", job.id, NOTICE_SYNTHETIC_PROBE_LOCK_FILE);
    // The worker records its own pid on the lock; wait for it to be live.
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    if (lock.pid) pids.push(lock.pid);
    assert.equal(probeLockIsLive(lock), true);

    const second = await runScheduledJob(job, { stateDir, now: new Date("2026-12-15T14:07:00.000Z") });
    assert.equal(second.result.probe_worker_started, false);
    assert.equal(second.result.probe_worker_skipped_reason, "previous-probe-still-running");
  });
});

test("the probe lock is never read half-written while the worker takes it over", async () => {
  // The cycle writes the lock, then the detached worker rewrites it with its own
  // pid. Another cycle, or a reader like the tests here, can read it at any moment,
  // so each start is watched until its worker has written the lock.
  const interpreter = hangingInterpreter(scratch());
  const halfWritten = [];
  await withEnv({ CROL_NOTICE_SYNTHETIC_PROBE_PYTHON: interpreter }, async () => {
    for (let start = 0; start < 8; start += 1) {
      const stateDir = scratch();
      await runScheduledJob(job, { stateDir, now: new Date("2026-12-15T08:07:00.000Z") });
      const lockPath = join(stateDir, "jobs", job.id, NOTICE_SYNTHETIC_PROBE_LOCK_FILE);
      const until = Date.now() + 3000;
      // The cycle and the worker each write the worker's pid once; watch until
      // the second of those writes has landed.
      let first = null;
      let workerWrote = false;
      while (!workerWrote && Date.now() < until) {
        let text;
        try { text = readFileSync(lockPath, "utf8"); } catch { continue; }
        try {
          const lock = JSON.parse(text);
          if (!lock.pid) continue;
          if (first === null) { first = lock.started_at; pids.push(lock.pid); } else if (lock.started_at !== first) workerWrote = true;
        } catch { halfWritten.push(text); }
      }
    }
  });
  assert.deepEqual(halfWritten, []);
});

test("a due cycle settles the other monitors while the probe hangs", async () => {
  const stateDir = scratch();
  const interpreter = hangingInterpreter(scratch());
  await withEnv({ CROL_NOTICE_SYNTHETIC_PROBE_PYTHON: interpreter }, async () => {
    const now = new Date("2026-12-15T08:07:00.000Z");
    const probeJob = { ...job, schedule: ["07 08 * * *"] };
    const other = { id: "fast-monitor", schedule: ["07 08 * * *"], runner: "fast" };
    const ran = [];
    const run = async (candidate, options) => {
      if (candidate.id === probeJob.id) return runScheduledJob(candidate, options);
      ran.push(candidate.id);
      return { result: { status: "healthy" } };
    };
    const began = Date.now();
    const settledProbe = await settleScheduledJob(probeJob, { stateDir, now: new Date(now.getTime() - 60_000), run });
    assert.equal(settledProbe.summary, null, "first cycle only seeds the ledger");
    const probeSettled = await settleScheduledJob(probeJob, { stateDir, now, run });
    const otherSettled = await settleScheduledJob(other, { stateDir, now: new Date(now.getTime() - 60_000), run });
    const otherDue = await settleScheduledJob(other, { stateDir, now, run });
    assert.ok(Date.now() - began < 8000);
    assert.equal(probeSettled.summary.status, "watching");
    assert.equal(otherSettled.summary, null);
    assert.equal(otherDue.summary.status, "healthy");
    assert.deepEqual(ran, ["fast-monitor"]);
    const lock = JSON.parse(readFileSync(join(stateDir, "jobs", job.id, NOTICE_SYNTHETIC_PROBE_LOCK_FILE), "utf8"));
    if (lock.pid) pids.push(lock.pid);
  });
});

test("the worker kills a probe at its own deadline and records the failure", async () => {
  const stateDir = scratch();
  const interpreter = hangingInterpreter(scratch());
  await withEnv({ CROL_NOTICE_SYNTHETIC_PROBE_PYTHON: interpreter }, async () => {
    const dir = join(stateDir, "jobs", job.id);
    const modes = [];
    for (let n = 1; n <= NOTICE_SYNTHETIC_PROBE_ESCALATION; n += 1) {
      const output = await runNoticeSyntheticProbeWorker(job, { stateDir, slot: `2026-12-15T0${n}-07`, timeoutMs: 300 });
      modes.push(output.issue.mode);
      assert.equal(output.result.command_exit, 124);
      assert.equal(output.result.consecutive_failures, n);
      assert.equal(existsSync(join(dir, NOTICE_SYNTHETIC_PROBE_LOCK_FILE)), false, "the lock is released");
    }
    assert.deepEqual(modes, [...Array(NOTICE_SYNTHETIC_PROBE_ESCALATION - 1).fill("none"), "open"]);
    assert.equal(JSON.parse(readFileSync(join(dir, "probe-health.json"), "utf8")).consecutive_failures, NOTICE_SYNTHETIC_PROBE_ESCALATION);
    const last = JSON.parse(readFileSync(join(dir, NOTICE_SYNTHETIC_PROBE_LAST_FILE), "utf8"));
    assert.equal(last.result.status, "degraded");
    // The issue intent was queued for delivery.
    const outbox = readdirSync(join(stateDir, "outbox")).map((name) => JSON.parse(readFileSync(join(stateDir, "outbox", name), "utf8")));
    assert.ok(outbox.some((event) => JSON.stringify(event).includes("Notice synthetic performance probe is failing")));
  });
});

test("a lock left by a dead worker is taken over", () => {
  assert.equal(probeLockIsLive({ pid: 2 ** 22 + 12345, started_at: new Date().toISOString(), timeout_ms: 1000 }), false);
  assert.equal(probeLockIsLive({ pid: process.pid, started_at: new Date(Date.now() - 3_600_000).toISOString(), timeout_ms: 1000 }), false);
  assert.equal(probeLockIsLive({ pid: process.pid, started_at: new Date().toISOString(), timeout_ms: 60_000 }), true);
});
