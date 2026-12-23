// Resumable daily digest fan-out.
//
// The scheduled step used to pull every subscription record while it was
// already inside the queue-send deadline. `buildDigestJobsStream` holds the
// whole inventory before it yields, so the first sendBatch cannot start until
// every SUBS get (and any identity backfill put) has finished. That scan now
// exceeds the deadline and the step aborts with enqueued 0.
//
// Each advance reads a bounded page of records, checkpoints the account
// grouping, and either queues one continuation or, once the scan is complete,
// sends the same account jobs as before. Replays of a chunk see keys already
// in the checkpoint and do not create a second job. Review holds are applied
// at emit time.

import { ensureSubscriptionIdentity, normalizeEmail } from "./subscriptions.mjs";
import { isWatchActive } from "./rollup.mjs";
import { eligibleDigestJobsByHold } from "../digest_shadow_hold.mjs";

export const DIGEST_FANOUT_CHUNK_TYPE = "digest-fanout-chunk";
export const DIGEST_FANOUT_READ_LIMIT = 40;
const DEFAULT_BUDGET_MS = 60_000;
const LIST_PAGE = 1000;

export function digestFanoutCheckpointKey(day) {
  return `digest:fanout:checkpoint:${day}`;
}

export function isDigestFanoutChunk(body) {
  return Boolean(body) && typeof body === "object" && body.type === DIGEST_FANOUT_CHUNK_TYPE && body.day;
}

function emptyCheckpoint() {
  return {
    nextCursor: null,
    pageKeys: null,
    offset: 0,
    pageListComplete: false,
    done: false,
    groups: {},
    emitted: {},
    held: {},
    emittedDone: false,
    enqueued: 0,
  };
}

function rememberSubscription(groups, sub) {
  const email = normalizeEmail(sub?.email);
  const key = sub?.key;
  if (!email || !key) return;
  let group = groups[email];
  if (!group) {
    group = { activeCount: 0, firstKey: null, keys: [], seen: {} };
    groups[email] = group;
  }
  if (group.seen[key]) return;
  group.seen[key] = true;
  if (!isWatchActive(sub)) return;
  if (group.activeCount === 0) group.firstKey = key;
  group.activeCount += 1;
  group.keys.push(key);
}

function jobsFromGroups(groups) {
  const jobs = [];
  for (const [email, group] of Object.entries(groups || {})) {
    if (!group || group.activeCount === 0) continue;
    if (group.activeCount > 1) jobs.push({ type: "rollup", email, keys: group.keys });
    else jobs.push({ type: "sub", key: group.firstKey, email });
  }
  return jobs;
}

async function loadCheckpoint(env, day) {
  if (!env?.ALERT_STATE?.get) return emptyCheckpoint();
  try {
    const parsed = JSON.parse((await env.ALERT_STATE.get(digestFanoutCheckpointKey(day))) || "null");
    if (!parsed || typeof parsed !== "object") return emptyCheckpoint();
    return { ...emptyCheckpoint(), ...parsed, groups: parsed.groups || {}, emitted: parsed.emitted || {}, held: parsed.held || {} };
  } catch {
    return emptyCheckpoint();
  }
}

async function saveCheckpoint(env, day, checkpoint) {
  if (!env?.ALERT_STATE?.put) return;
  await env.ALERT_STATE.put(digestFanoutCheckpointKey(day), JSON.stringify(checkpoint));
}

async function loadPage(env, checkpoint) {
  if (checkpoint.done) return;
  if (Array.isArray(checkpoint.pageKeys) && checkpoint.offset < checkpoint.pageKeys.length) return;
  if (checkpoint.pageListComplete && Array.isArray(checkpoint.pageKeys)) {
    checkpoint.done = true;
    return;
  }
  if (!env?.SUBS?.list) {
    checkpoint.done = true;
    return;
  }
  const listed = await env.SUBS.list({
    prefix: "sub:",
    limit: LIST_PAGE,
    ...(checkpoint.nextCursor ? { cursor: checkpoint.nextCursor } : {}),
  });
  checkpoint.pageKeys = (listed?.keys || []).map((entry) => entry.name).filter((name) => name.startsWith("sub:"));
  checkpoint.offset = 0;
  checkpoint.pageListComplete = listed?.list_complete !== false;
  checkpoint.nextCursor = checkpoint.pageListComplete ? null : (listed?.cursor || null);
  if (!checkpoint.pageKeys.length && checkpoint.pageListComplete) checkpoint.done = true;
}

async function readNextSubscription(env, checkpoint, readOnly) {
  await loadPage(env, checkpoint);
  if (checkpoint.done || !Array.isArray(checkpoint.pageKeys) || checkpoint.offset >= checkpoint.pageKeys.length) {
    return null;
  }
  const name = checkpoint.pageKeys[checkpoint.offset];
  checkpoint.offset += 1;
  if (checkpoint.offset >= checkpoint.pageKeys.length) {
    if (checkpoint.pageListComplete) checkpoint.done = true;
    else checkpoint.pageKeys = null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(await env.SUBS.get(name));
  } catch {
    parsed = null;
  }
  if (!parsed || !parsed.email) return { skipped: true };
  const { record, changed } = await ensureSubscriptionIdentity(parsed, name);
  if (changed && !readOnly && env.SUBS.put) {
    try { await env.SUBS.put(name, JSON.stringify(record)); } catch { /* keep the in-memory record */ }
  }
  return { key: name, ...record };
}

/**
 * Read one bounded slice of SUBS, or emit account jobs when the scan is done.
 * `enqueue` receives plain arrays, never a stream that still has to read SUBS.
 */
export async function advanceDigestQueueFanout(env, {
  day,
  readLimit = DIGEST_FANOUT_READ_LIMIT,
  budgetMs = DEFAULT_BUDGET_MS,
  readOnly = false,
  shadowHold = null,
  signal,
  onHeld,
  enqueue,
  nowMs = () => performance.now(),
} = {}) {
  if (!day) throw new TypeError("digest fan-out requires a day");
  if (typeof enqueue !== "function") throw new TypeError("digest fan-out requires an enqueue function");
  const started = nowMs();
  const checkpoint = await loadCheckpoint(env, day);
  if (checkpoint.emittedDone) {
    return { enqueued: Number(checkpoint.enqueued) || 0, continued: false, emitted: false, already: true, reads: 0 };
  }

  let reads = 0;
  const limit = Math.max(1, Number(readLimit) || DIGEST_FANOUT_READ_LIMIT);
  const budget = Math.max(1, Number(budgetMs) || DEFAULT_BUDGET_MS);
  if (!checkpoint.done) {
    while (reads < limit && (nowMs() - started) < budget) {
      signal?.throwIfAborted?.();
      const sub = await readNextSubscription(env, checkpoint, readOnly);
      if (!sub) break;
      reads += 1;
      if (!sub.skipped) rememberSubscription(checkpoint.groups, sub);
    }
    await saveCheckpoint(env, day, checkpoint);
    if (!checkpoint.done) {
      await enqueue([{ type: DIGEST_FANOUT_CHUNK_TYPE, day }], { signal });
      return { enqueued: 0, continued: true, emitted: false, already: false, reads };
    }
  }

  const pending = jobsFromGroups(checkpoint.groups).filter((job) => {
    const id = job.email || job.key;
    return id && !checkpoint.emitted[id] && !checkpoint.held[id];
  });
  const eligible = [];
  for await (const job of eligibleDigestJobsByHold(pending, shadowHold, async (item) => {
    const id = item?.job?.email || item?.job?.key;
    if (id) checkpoint.held[id] = true;
    await onHeld?.(item);
  })) {
    eligible.push(job);
  }
  await saveCheckpoint(env, day, checkpoint);

  let enqueued = Number(checkpoint.enqueued) || 0;
  if (eligible.length) {
    try {
      const accepted = await enqueue(eligible, { signal });
      const acceptedCount = Number(accepted);
      enqueued += Number.isFinite(acceptedCount) ? acceptedCount : eligible.length;
      for (const job of eligible) {
        const id = job.email || job.key;
        if (id) checkpoint.emitted[id] = true;
      }
    } catch (error) {
      const acceptedCount = Math.max(0, Number(error?.enqueued) || 0);
      enqueued += acceptedCount;
      for (const job of eligible.slice(0, acceptedCount)) {
        const id = job.email || job.key;
        if (id) checkpoint.emitted[id] = true;
      }
      checkpoint.enqueued = enqueued;
      await saveCheckpoint(env, day, checkpoint);
      throw error;
    }
  }
  checkpoint.enqueued = enqueued;
  checkpoint.emittedDone = true;
  await saveCheckpoint(env, day, checkpoint);
  return { enqueued, continued: false, emitted: true, already: false, reads };
}
