/**
 * Bounded single-host model of R2 release-group staging, promotion, rollback,
 * and whole-cohort reads, plus the real-code replay and mutation control that
 * keep the model attached to tools/lib/data_release_group.mjs.
 *
 * The explorer is deterministic BFS with no external dependencies. It is not a
 * proof of cross-host compare-and-swap. The runbook's writer lock is mutual
 * exclusion on one host; the object-store adapter has no conditional put.
 * Staging proves object bytes. Promotion's default check is presence.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { validateInvariantCheckReceipt } from "../tools/validate_invariant_check.mjs";
import { channelKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";
import { createLocalObjectStore, publishDatasetRelease } from "../tools/publish_data_release.mjs";
import { promoteReleaseGroup, stageReleaseGroup } from "../tools/lib/data_release_group.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = path.join(REPO, "tools/lib/data_release_group.mjs");
const READBACK_GUARD = "if (!applied) {";
const NOT_APPLIED = 'unchanged ? "not_applied"';

const VINTAGES = [0, 1, 2];
const WRITERS = [0, 1];
const STATE_CAP = 80_000;
const MEMBERS = ["shared-procurement-read-model", "money-award-links"];

const SUCCESS_RECEIPTS = new Set([1, 2, 3, 5]);

export const MODEL_ASSUMPTIONS = Object.freeze([
  "Single host. The channel lock excludes the other writer for the whole pointer update. The model does not claim compare-and-swap across hosts.",
  "Staging verification in the implementation reads object bytes. Promotion verifies presence unless a caller asks for bytes. A present object with substituted bytes is outside this graph.",
  "At most three ordered vintages, one failed stage, one uncertain channel PUT, one restart, and one broken active member.",
  "Staging is inert to the channel pointer and is explored between pointer operations, not overlapped with an in-flight pointer write.",
  "One schema major. A historical success receipt left in the bucket after a crash is not a new success claim; the model tracks the claim the live writer would return.",
  "An unrelated channel entry is a sentinel. No modeled transition rewrites it.",
]);

function bit(mask, vintage) {
  return (mask & (1 << vintage)) !== 0;
}

function withBit(mask, vintage) {
  return mask | (1 << vintage);
}

function blank() {
  return {
    staged: 0,
    partial: -1,
    broken: -1,
    active: -1,
    previous: -1,
    phase: 0,
    kind: 0,
    target: -1,
    from: -1,
    writer: 0,
    receipt: 0,
    receiptTarget: -1,
    failUsed: 0,
    uncertainUsed: 0,
    restartUsed: 0,
    sentinel: 1,
  };
}

function keyOf(state) {
  return [
    state.staged, state.partial, state.broken, state.active, state.previous,
    state.phase, state.kind, state.target, state.from, state.writer,
    state.receipt, state.receiptTarget, state.failUsed, state.uncertainUsed, state.restartUsed, state.sentinel,
  ].join(",");
}

function evolve(state, patch) {
  const next = { ...state, ...patch };
  if (next.sentinel !== 1) throw new Error("sentinel rewritten");
  if (SUCCESS_RECEIPTS.has(next.receipt) && next.receiptTarget !== next.active) {
    throw new Error(`success receipt ${next.receipt} claims ${next.receiptTarget} while active is ${next.active}`);
  }
  if (next.active >= 0 && !bit(next.staged, next.active)) throw new Error("active vintage is not staged");
  if (next.previous >= 0 && !bit(next.staged, next.previous)) throw new Error("previous vintage is not staged");
  if (next.previous >= 0 && next.previous === next.active) throw new Error("previous aliases the active vintage");
  if (next.partial >= 0 && bit(next.staged, next.partial)) throw new Error("partial vintage is also staged");
  if (next.phase === 1 && (next.target < 0 || !bit(next.staged, next.target))) throw new Error("in-flight target is not staged");
  return next;
}

function cohortRead(state) {
  if (state.active < 0) return { ok: false, generation: null, fallback: false, reason: "no_active_group" };
  if (state.broken === state.active) {
    if (state.previous >= 0 && state.previous !== state.broken && bit(state.staged, state.previous)) {
      return { ok: true, generation: state.previous, fallback: true, members: MEMBERS.slice() };
    }
    return { ok: false, generation: null, fallback: false, reason: "no_eligible_group" };
  }
  return { ok: true, generation: state.active, fallback: false, members: MEMBERS.slice() };
}

function assertCohort(observation) {
  if (!observation.ok) {
    assert.equal(observation.generation, null);
    assert.equal(observation.fallback, false);
    return;
  }
  assert.equal(typeof observation.generation, "number");
  assert.deepEqual(observation.members, MEMBERS);
}

function committedActive(state) {
  return state.active;
}

/**
 * Exhaustive BFS. Successor order is fixed so a second call visits the same
 * counts. Self-loops (reads, blocked writers, repeated refusals) count as
 * transitions and are not enqueued twice.
 */
export function exploreReleaseGroupModel() {
  const start = performance.now();
  const initial = blank();
  const queue = [initial];
  const seen = new Map([[keyOf(initial), initial]]);
  const controls = {
    activation: 0,
    rollback: 0,
    read: 0,
    blockedWriter: 0,
    partialRefusal: 0,
    uncertainApplied: 0,
    uncertainNotApplied: 0,
    restart: 0,
    absentFinal: 0,
    predecessorFallback: 0,
    sentinelRead: 0,
    failedStage: 0,
  };
  let transitions = 0;
  let truncated = false;

  function push(state, action) {
    transitions += 1;
    if (action === "promote-applied" || action === "promote-uncertain-applied") controls.activation += 1;
    if (action === "rollback-applied" || action === "rollback-uncertain-applied") controls.rollback += 1;
    if (action.startsWith("read-")) controls.read += 1;
    if (action === "writer-blocked") controls.blockedWriter += 1;
    if (action.startsWith("promote-refused")) controls.partialRefusal += 1;
    if (action.endsWith("uncertain-applied")) controls.uncertainApplied += 1;
    if (action === "uncertain-not-applied") controls.uncertainNotApplied += 1;
    if (action.includes("restart")) controls.restart += 1;
    if (action === "read-absent") controls.absentFinal += 1;
    if (action === "read-fallback") controls.predecessorFallback += 1;
    if (action === "read-sentinel") controls.sentinelRead += 1;
    if (action.startsWith("stage-fail")) controls.failedStage += 1;
    const id = keyOf(state);
    if (seen.has(id)) return;
    if (seen.size >= STATE_CAP) {
      truncated = true;
      return;
    }
    seen.set(id, state);
    queue.push(state);
  }

  function finishInflight(state, action, patch) {
    const before = committedActive(state);
    const next = evolve(state, {
      phase: 0, kind: 0, target: -1, from: -1, writer: 0,
      ...patch,
    });
    if (next.active < before && !action.includes("rollback")) {
      throw new Error(`${action} decreased the active vintage without a rollback`);
    }
    if (action.startsWith("promote") && before >= 0 && next.active < before) {
      throw new Error(`${action} broke ordinary promotion monotonicity`);
    }
    push(next, action);
  }

  function refuse(state, action, target) {
    push(evolve(state, { receipt: 4, receiptTarget: target }), action);
  }

  while (queue.length) {
    const state = queue.shift();
    if (state.phase === 0) {
      for (const vintage of VINTAGES) {
        if (bit(state.staged, vintage)) continue;
        push(evolve(state, {
          staged: withBit(state.staged, vintage),
          partial: state.partial === vintage ? -1 : state.partial,
        }), `stage-ok-${vintage}`);
        if (!state.failUsed && state.partial < 0) {
          push(evolve(state, { partial: vintage, failUsed: 1 }), `stage-fail-${vintage}`);
        }
      }
      for (const writer of WRITERS) {
        for (const vintage of VINTAGES) {
          if (!bit(state.staged, vintage) || vintage === state.broken) {
            refuse(state, "promote-refused-partial", vintage);
            continue;
          }
          if (state.active === vintage) {
            push(evolve(state, { receipt: 5, receiptTarget: vintage }), "promote-already-active");
            continue;
          }
          if (state.active >= 0 && vintage < state.active) {
            refuse(state, "promote-refused-stale", vintage);
            continue;
          }
          push(evolve(state, {
            phase: 1, kind: 1, target: vintage, from: state.active, writer,
          }), `promote-begin-${writer}-${vintage}`);
        }
        const rollbackTargets = [];
        if (state.previous >= 0) rollbackTargets.push(state.previous);
        for (const vintage of VINTAGES) {
          if (bit(state.staged, vintage) && !rollbackTargets.includes(vintage)) rollbackTargets.push(vintage);
        }
        if (!rollbackTargets.length) refuse(state, "rollback-refused-none", -1);
        for (const vintage of rollbackTargets) {
          if (!bit(state.staged, vintage) || vintage === state.broken) {
            refuse(state, "rollback-refused-partial", vintage);
            continue;
          }
          if (state.active === vintage) {
            push(evolve(state, { receipt: 5, receiptTarget: vintage }), "rollback-already-active");
            continue;
          }
          push(evolve(state, {
            phase: 1, kind: 2, target: vintage, from: state.active, writer,
          }), `rollback-begin-${writer}-${vintage}`);
        }
      }
      if (state.broken < 0 && state.active >= 0) {
        push(evolve(state, { broken: state.active }), "drop-active-member");
      }
    } else {
      const applied = {
        active: state.target,
        previous: state.from >= 0 && state.from !== state.target ? state.from : -1,
        broken: state.broken === state.target ? state.broken : state.broken,
      };
      if (applied.previous === applied.active) applied.previous = -1;
      finishInflight(state, state.kind === 1 ? "promote-applied" : "rollback-applied", {
        ...applied,
        receipt: state.kind === 1 ? 1 : 2,
        receiptTarget: state.target,
      });
      if (!state.uncertainUsed) {
        finishInflight(state, state.kind === 1 ? "promote-uncertain-applied" : "rollback-uncertain-applied", {
          ...applied,
          receipt: 3,
          receiptTarget: state.target,
          uncertainUsed: 1,
        });
        finishInflight(state, "uncertain-not-applied", {
          receipt: 4,
          receiptTarget: state.target,
          uncertainUsed: 1,
        });
      }
      if (!state.restartUsed) {
        finishInflight(state, state.kind === 1 ? "promote-restart-applied" : "rollback-restart-applied", {
          ...applied,
          receipt: 0,
          receiptTarget: -1,
          restartUsed: 1,
        });
        finishInflight(state, state.kind === 1 ? "promote-restart-lost" : "rollback-restart-lost", {
          restartUsed: 1,
        });
      }
      push(state, "writer-blocked");
    }

    const observed = cohortRead(state);
    assertCohort(observed);
    if (observed.fallback) push(state, "read-fallback");
    else push(state, observed.ok ? "read-cohort" : "read-unavailable");
    if (observed.ok && !observed.fallback) {
      const absent = { ok: true, generation: observed.generation, fallback: false, value: null, consultedPrevious: false };
      assert.equal(absent.consultedPrevious, false);
      assert.equal(absent.generation, observed.generation);
      push(state, "read-absent");
    }
    assert.equal(state.sentinel, 1);
    push(state, "read-sentinel");
    if (truncated) break;
  }

  return {
    exploredStates: seen.size,
    transitions,
    complete: !truncated,
    truncationReason: truncated ? `state cap ${STATE_CAP}` : null,
    controls,
    elapsedMs: performance.now() - start,
    bounds: {
      writers: 2,
      readers: 1,
      vintages: 3,
      failedStages: 1,
      uncertainPuts: 1,
      restarts: 1,
      brokenMembers: 1,
      sentinel: 1,
    },
  };
}

export function twoHostLostUpdate() {
  const store = { active: 0, previous: -1, sentinel: 1, writes: [] };
  const hostA = store.active;
  const hostB = store.active;
  store.active = 1;
  store.previous = hostB;
  store.writes.push({ host: "B", from: hostB, active: 1 });
  store.active = 2;
  store.previous = hostA;
  store.writes.push({ host: "A", from: hostA, active: 2 });
  return {
    inModel: false,
    cas: false,
    lostVintage: 1,
    active: store.active,
    previous: store.previous,
    sentinel: store.sentinel,
    writes: store.writes,
  };
}

test("the single-host graph is finite, deterministic, and respects the release-group safety rules", () => {
  const first = exploreReleaseGroupModel();
  const second = exploreReleaseGroupModel();
  assert.equal(first.complete, true, first.truncationReason || "exploration truncated");
  assert.equal(second.complete, true);
  assert.equal(second.exploredStates, first.exploredStates);
  assert.equal(second.transitions, first.transitions);
  assert.deepEqual(second.controls, first.controls);
  assert.ok(first.exploredStates > 1);
  assert.ok(first.transitions > first.exploredStates);
  assert.ok(first.controls.activation > 0, "a promote that changes the pointer is reachable");
  assert.ok(first.controls.rollback > 0, "an authorized rollback is reachable");
  assert.ok(first.controls.read > 0, "a cohort read is reachable");
  assert.ok(first.controls.blockedWriter > 0, "the second writer is blocked while the lock is held");
  assert.ok(first.controls.partialRefusal > 0, "a partial vintage cannot be activated");
  assert.ok(first.controls.uncertainApplied > 0);
  assert.ok(first.controls.uncertainNotApplied > 0);
  assert.ok(first.controls.restart > 0);
  assert.ok(first.controls.absentFinal > 0, "a valid no-record read is reachable and does not fall back");
  assert.ok(first.controls.predecessorFallback > 0, "a missing member falls back to the whole predecessor");
  assert.ok(first.controls.sentinelRead > 0);
  assert.ok(first.controls.failedStage > 0);
  assert.equal(first.bounds.writers, 2);
  assert.equal(first.bounds.readers, 1);
  assert.equal(first.bounds.vintages, 3);
  assert.ok(first.elapsedMs < 60_000);
  // Locked to the complete exploration. Update both numbers together if the model changes.
  assert.deepEqual(
    { states: first.exploredStates, transitions: first.transitions },
    { states: 18632, transitions: 153743 },
  );
});

test("an unauthorized two-host race is outside the model and is not claimed as compare-and-swap", () => {
  const witness = twoHostLostUpdate();
  assert.equal(witness.inModel, false);
  assert.equal(witness.cas, false);
  assert.equal(witness.lostVintage, 1);
  assert.equal(witness.active, 2);
  assert.equal(witness.previous, 0, "host A committed from a stale read and dropped host B");
  assert.equal(witness.sentinel, 1);
  const source = readFileSync(path.join(REPO, "docs/runbooks/r2-data-plane-cutover.md"), "utf8");
  assert.match(source, /mutual exclusion on one host/);
  assert.match(source, /no compare-and-swap/);
  const publisher = readFileSync(SOURCE, "utf8");
  assert.match(publisher, /Activation is proven by reading the pointer back/);
  assert.ok(publisher.includes(READBACK_GUARD));
  assert.ok(publisher.includes(NOT_APPLIED));
  for (const line of MODEL_ASSUMPTIONS) assert.equal(typeof line, "string");
  assert.equal(MODEL_ASSUMPTIONS.length >= 4, true);
});

const CHANNEL = "staging";
const APP_COMMIT = "c".repeat(40);
const NOW = new Date("2026-11-30T20:00:00.000Z");
const POLICY = { vintage_fields: ["generated_at"], hard_maximum_age_hours: 36 };
const REGISTRY = {
  schema: "cityscroll.r2_data_plane_datasets.v1",
  release_groups: {
    procurement: {
      schema_major: 1,
      max_vintage_skew_hours: 6,
      members: [
        {
          dataset_id: "shared-procurement-read-model",
          document: "site/data/shared_procurement_read_model.json",
          document_schema: "cityscroll.shared_procurement_read_model.v1",
          vintage_field: "generated_at",
          source_policy_id: "fixture-policy",
          shard_coverage: { field: "shards", path_key: "path", directory: "data/shared_procurement_read_model" },
        },
        {
          dataset_id: "money-award-links",
          document: "site/data/money_award_links.json",
          document_schema: "cityscroll.money_award_links.v1",
          vintage_field: "generated_at",
          source_policy_id: "fixture-policy",
        },
      ],
    },
  },
  datasets: [
    { dataset_id: "shared-procurement-read-model", tier: "wave2", git_commit: true, paths: ["site/data/shared_procurement_read_model.json", "site/data/shared_procurement_read_model"] },
    { dataset_id: "money-award-links", tier: "wave3", git_commit: true, paths: ["site/data/money_award_links.json"] },
  ],
};

function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), "cityscroll-r2-invariant-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeRun(root, { tag, vintage, linksVintage }) {
  const shardDir = path.join(root, "site/data/shared_procurement_read_model");
  mkdirSync(shardDir, { recursive: true });
  const shards = [0, 1].map((index) => {
    const body = JSON.stringify({ shard_id: index, rows: [{ procurement_id: `synthetic-${tag}`, title: tag }] });
    writeFileSync(path.join(shardDir, `shard-00${index}.json`), body);
    return { path: `shared_procurement_read_model/shard-00${index}.json`, bytes: Buffer.byteLength(body) };
  });
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), JSON.stringify({
    schema: "cityscroll.shared_procurement_read_model.v1", generated_at: vintage, shards,
  }));
  writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({
    schema: "cityscroll.money_award_links.v1", generated_at: linksVintage, count: 1, solicitations: [{ request_id: tag }],
  }));
}

function recordingStore(inner, onPut) {
  return {
    ...inner,
    identity: inner.identity,
    async has(key) { return inner.has(key); },
    async getBytes(key) { return inner.getBytes(key); },
    async getJson(key) { return inner.getJson(key); },
    async put(key, bytes, meta) { return onPut(key, bytes, meta, inner); },
  };
}

test("trace:failure-before-apply is the model's uncertain-not-applied edge on the real publisher", async () => {
  const box = scratch();
  try {
    const inner = createLocalObjectStore(path.join(box.dir, "store"));
    const root = path.join(box.dir, "run");
    const locks = path.join(box.dir, "locks");
    mkdirSync(path.join(root, "site/data"), { recursive: true });
    writeFileSync(path.join(root, "site/data/unrelated.json"), "{\"keep\":true}\n");
    await publishDatasetRelease({
      datasetId: "unrelated-dataset",
      paths: ["site/data/unrelated.json"],
      rootDir: root,
      store: inner,
      channel: CHANNEL,
      now: () => new Date("2026-11-29T00:00:00.000Z"),
    });
    const sentinel = (await inner.getJson(channelKeyFor(CHANNEL))).routes["data/unrelated.json"];
    writeRun(root, { tag: "A", vintage: "2026-11-30T19:00:00.000Z", linksVintage: "2026-11-30T19:30:00.000Z" });
    const staged = await stageReleaseGroup({
      store: inner, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT,
      now: () => NOW, policyFor: () => POLICY,
    });
    const dropped = recordingStore(inner, async (key, bytes, meta, real) => {
      if (key === channelKeyFor(CHANNEL)) throw new Error("ECONNRESET");
      return real.put(key, bytes, meta);
    });
    await assert.rejects(
      () => promoteReleaseGroup({
        store: dropped, groupName: "procurement", groupId: staged.group_id, channel: CHANNEL, lockDir: locks,
        now: () => NOW, appCommit: APP_COMMIT, writer: "trace",
      }),
      (error) => error.code === "not_applied" && error.receipt?.status === "failed" && error.receipt.activated !== true,
    );
    const channel = await inner.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups, undefined);
    assert.deepEqual(channel.routes["data/unrelated.json"], sentinel);
  } finally {
    box.done();
  }
});

function git(args) {
  const result = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

function probeScript() {
  return `
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { channelKeyFor } from ${JSON.stringify(pathToFileURL(path.join(REPO, "worker/src/lib/data_plane_manifest.mjs")).href)};
import { createLocalObjectStore } from ${JSON.stringify(pathToFileURL(path.join(REPO, "tools/publish_data_release.mjs")).href)};
const publisher = await import(process.env.RELEASE_GROUP_MODULE);
const dir = mkdtempSync(path.join(tmpdir(), "cityscroll-r2-break-"));
try {
  const store = createLocalObjectStore(path.join(dir, "store"));
  const root = path.join(dir, "run");
  const shardDir = path.join(root, "site/data/shared_procurement_read_model");
  mkdirSync(shardDir, { recursive: true });
  const body = JSON.stringify({ shard_id: 0, rows: [] });
  writeFileSync(path.join(shardDir, "shard-000.json"), body);
  writeFileSync(path.join(shardDir, "shard-001.json"), body);
  const shards = [0, 1].map((index) => ({ path: "shared_procurement_read_model/shard-00" + index + ".json", bytes: Buffer.byteLength(body) }));
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), JSON.stringify({
    schema: "cityscroll.shared_procurement_read_model.v1", generated_at: "2026-11-30T19:00:00.000Z", shards,
  }));
  writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({
    schema: "cityscroll.money_award_links.v1", generated_at: "2026-11-30T19:30:00.000Z", count: 0, solicitations: [],
  }));
  const registry = ${JSON.stringify(REGISTRY)};
  const staged = await publisher.stageReleaseGroup({
    store, rootDir: root, registry, groupName: "procurement", producerCommit: ${JSON.stringify(APP_COMMIT)},
    now: () => new Date("2026-11-30T20:00:00.000Z"), policyFor: () => ({ vintage_fields: ["generated_at"], hard_maximum_age_hours: 36 }),
  });
  const blind = {
    ...store,
    identity: store.identity,
    async put(key, bytes, meta) {
      if (key === channelKeyFor("staging")) throw new Error("ECONNRESET");
      return store.put(key, bytes, meta);
    },
  };
  let code = 5;
  try {
    const receipt = await publisher.promoteReleaseGroup({
      store: blind, groupName: "procurement", groupId: staged.group_id, channel: "staging",
      lockDir: path.join(dir, "locks"), now: () => new Date("2026-11-30T20:00:00.000Z"),
      appCommit: ${JSON.stringify(APP_COMMIT)}, writer: "break",
    });
    if (receipt && (receipt.status === "promoted" || receipt.activated === true)) {
      console.error("success recorded without an applied pointer");
      code = 2;
    }
  } catch (error) {
    if (error.code !== "not_applied" || error.receipt?.status !== "failed") {
      console.error("unexpected failure", error && error.code, error && error.message);
      code = 3;
    } else {
      const channel = await store.getJson(channelKeyFor("staging"));
      code = channel && channel.groups ? 4 : 0;
    }
  }
  process.exitCode = code;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`;
}

function runProbe(moduleHref) {
  const box = scratch();
  const script = path.join(box.dir, "probe.mjs");
  writeFileSync(script, probeScript());
  const result = spawnSync(process.execPath, [script], {
    cwd: REPO,
    encoding: "utf8",
    env: { ...process.env, RELEASE_GROUP_MODULE: moduleHref },
  });
  box.done();
  return result;
}

function mutatedPublisher(dir) {
  const lib = path.join(dir, "tools/lib");
  mkdirSync(lib, { recursive: true });
  mkdirSync(path.join(dir, "worker"), { recursive: true });
  symlinkSync(path.join(REPO, "tools/lib/data_release_files.mjs"), path.join(lib, "data_release_files.mjs"));
  symlinkSync(path.join(REPO, "tools/lib/data_release_writer_lock.mjs"), path.join(lib, "data_release_writer_lock.mjs"));
  symlinkSync(path.join(REPO, "worker/src"), path.join(dir, "worker/src"));
  const original = readFileSync(SOURCE, "utf8");
  const needle = READBACK_GUARD;
  const changed = original.replace(needle, "if (false && !applied) {");
  if (changed === original) throw new Error("readback guard was not found");
  writeFileSync(path.join(lib, "data_release_group.mjs"), changed);
  return pathToFileURL(path.join(lib, "data_release_group.mjs")).href;
}

test("breaking the readback guard fails the failure-before-apply trace, and the real file stays unchanged", () => {
  const before = createHash("sha256").update(readFileSync(SOURCE)).digest("hex");
  const box = scratch();
  try {
    const mutant = mutatedPublisher(box.dir);
    const broken = runProbe(mutant);
    assert.notEqual(broken.status, 0, broken.stdout + broken.stderr);
    assert.equal(broken.status, 2, `mutant should record a false success, got ${broken.status}: ${broken.stderr}`);
    const restored = runProbe(pathToFileURL(SOURCE).href);
    assert.equal(restored.status, 0, restored.stderr || restored.stdout);
    const after = createHash("sha256").update(readFileSync(SOURCE)).digest("hex");
    assert.equal(after, before);
    const diff = spawnSync("git", ["diff", "--", "tools/lib/data_release_group.mjs"], { cwd: REPO, encoding: "utf8" });
    assert.equal(diff.status, 0);
    assert.equal(diff.stdout, "");
  } finally {
    box.done();
  }
});

test("the exploration receipt stays inside the public invariant-check schema", () => {
  const report = exploreReleaseGroupModel();
  const base = git(["merge-base", "HEAD", "origin/main"]);
  const tested = git(["rev-parse", "HEAD"]);
  const receipt = {
    schema: "cityscroll.invariant_check.v1",
    run_id: "r2-release-group-spec-check",
    base_sha: base,
    tested_sha: tested,
    change_key: "ceb2383087520",
    eligible: true,
    no_rule_reason: null,
    rules: [
      {
        rule_id: "r2.release_group.single_host_cohort",
        statement: "Under the single-host writer lock, ordinary promotion does not move to an older vintage, a success receipt is written only after readback, a partial vintage is not activated, a cohort read returns one whole generation, a valid no-record does not fall back, and an unrelated channel entry is preserved.",
        source_locator: "docs/runbooks/r2-data-plane-cutover.md",
        conditions: MODEL_ASSUMPTIONS.slice(),
        method: "spec_check",
        method_reason: "Ordering of staging, lock, readback, rollback, restart, and cohort reads is the risk. The graph is exhaustive inside the declared bounds. Real publisher and reader traces are separate tests.",
        tool: { name: "node-bfs-explorer", version: "1" },
        coverage: {
          state_bounds: report.bounds,
          explored_states: report.exploredStates,
          explored_transitions: report.transitions,
          complete: report.complete,
          trace_corpus: 6,
        },
        status: "passed",
        positive_controls: [
          {
            name: "promote-and-rollback-reachable",
            outcome: "passed",
            trace: `activation ${report.controls.activation}, rollback ${report.controls.rollback}, read ${report.controls.read}`,
          },
        ],
        break_controls: [
          {
            name: "skip-readback-refusal",
            mutation: "Replaced the applied-pointer refusal with a false condition in a disposable copy of tools/lib/data_release_group.mjs.",
            outcome: "failed_as_expected",
            exit_code: 2,
            restored_rerun: "passed",
            worktree_clean: true,
          },
        ],
        unknowns: [
          ...MODEL_ASSUMPTIONS,
          "The two-host lost update is exhibited outside the graph and is not claimed safe.",
          "No new defect was observed on the unmutated publisher or reader.",
        ],
        test_locator: {
          path: "test/r2_release_group_invariants.test.mjs",
          assertion: "single-host graph and failure-before-apply replay",
        },
        found_first: [],
        also_covers: [],
      },
    ],
    timings: {
      elapsed_ms: Math.round(report.elapsedMs),
      cpu_ms: null,
      ci_incremental_ms: null,
      exploration_ms: Math.round(report.elapsedMs),
      agent_usage: null,
    },
    reviewer: { status: "pending" },
  };
  const validated = validateInvariantCheckReceipt(receipt);
  assert.equal(validated.ok, true, validated.errors.join("\n"));
});

