// The scheduled fan-out used to read every subscription before its first queue
// batch, so a realistic inventory exceeded the 120s step deadline with nothing
// enqueued. Chunks must stay inside a short send deadline and still produce
// each account once, including a rollup split across chunks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { continueDigestQueueFanout, enqueueDigestJobs, runAlerts } from "../src/alerts.mjs";
import { buildDigestShadowHoldState, digestShadowId } from "../src/digest_shadow_hold.mjs";

const DAY = "2026-12-23";
const NOW = `${DAY}T13:00:00.000Z`;
const READ_LIMIT = 40;
const SUBSCRIBERS = 180;

function subscription(email) {
  return JSON.stringify({
    email,
    lens: "money",
    filter: {},
    freq: "daily",
    channel: "email",
    createdAt: DAY,
    subscriber_id: `subscriber:${email}`,
    watch_id: `watch:${email}`,
  });
}

function kv(map = {}) {
  return {
    get: async (key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null),
    put: async (key, value) => { map[key] = typeof value === "string" ? value : String(value); },
    list: async (options = {}) => {
      const prefix = options.prefix || "";
      const keys = Object.keys(map).filter((key) => key.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
    _map: map,
  };
}

test("scheduled fan-out chunks a realistic subscriber inventory inside its send deadline", async () => {
  const subs = {};
  for (let index = 0; index < SUBSCRIBERS; index += 1) {
    const key = `sub:${String(index).padStart(4, "0")}`;
    const email = index === 39 || index === 50
      ? "pair@example.com"
      : `reader-${index}@example.com`;
    subs[key] = subscription(email);
  }
  const heldKey = "sub:0001";
  const store = kv(subs);
  let gets = 0;
  const originalGet = store.get;
  store.get = async (key) => {
    if (String(key).startsWith("sub:")) {
      gets += 1;
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    return originalGet(key);
  };
  const bodies = [];
  const env = {
    ALERT_STATE: kv({}),
    SUBS: store,
    ALERTS_LIVE: "true",
    QUEUE_DIGESTS: "true",
    DIGEST_QUEUE: {
      sendBatch: async (batch) => { bodies.push(...batch.map((entry) => entry.body)); },
    },
  };
  const heldId = await digestShadowId("digest", heldKey);
  const shadowHoldState = buildDigestShadowHoldState({
    summary: {
      run_day: DAY,
      status: "NEEDS_ATTENTION",
      ok: false,
      affected_digest_ids: [heldId],
    },
    now: NOW,
  });

  let getsBeforeSend = null;
  const summary = await runAlerts(env, [], {
    now: NOW,
    skipForecastingPipelines: true,
    fanoutReadLimit: READ_LIMIT,
    shadowHoldState,
    enqueueJobs: async (jobs) => {
      getsBeforeSend = gets;
      const send = enqueueDigestJobs(env, jobs);
      const deadline = new Promise((_, reject) => {
        setTimeout(() => reject(new Error("digest queue fan-out exceeded 200ms scheduled-step deadline")), 200);
      });
      return Promise.race([send, deadline]);
    },
  });

  assert.equal(getsBeforeSend, READ_LIMIT, "the scheduled step reads one slice, not the whole inventory");
  assert.ok(gets < SUBSCRIBERS);
  assert.equal(summary.receipt.skipped_reason, "queue_pending");
  assert.equal(summary.receipt.sent, 0);
  assert.deepEqual(bodies, [{ type: "digest-fanout-chunk", day: DAY }]);

  let guard = 0;
  while (bodies.some((body) => body?.type === "digest-fanout-chunk")) {
    assert.ok(guard++ < 10, "fan-out continuations did not finish");
    const job = bodies.shift();
    await continueDigestQueueFanout(env, job, {
      now: NOW,
      shadowHoldState,
      fanoutReadLimit: READ_LIMIT,
    });
  }

  const accountJobs = bodies.filter((body) => body?.type !== "digest-fanout-chunk");
  const rollups = accountJobs.filter((job) => job.email === "pair@example.com");
  assert.equal(rollups.length, 1);
  assert.equal(rollups[0].type, "rollup");
  assert.deepEqual(rollups[0].keys, ["sub:0039", "sub:0050"]);
  assert.equal(accountJobs.some((job) => job.key === heldKey), false);
  const ids = accountJobs.map((job) => job.email);
  assert.equal(new Set(ids).size, ids.length, "each account is enqueued once");
  // 180 records, two of them one account, one account held.
  assert.equal(accountJobs.length, SUBSCRIBERS - 2);

  const beforeReplay = bodies.length;
  await continueDigestQueueFanout(env, { type: "digest-fanout-chunk", day: DAY }, {
    now: NOW,
    shadowHoldState,
    fanoutReadLimit: READ_LIMIT,
  });
  assert.equal(bodies.length, beforeReplay, "a replayed continuation must not enqueue the inventory again");
});
