import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { statementsForModel } from "../tools/build_worker_d1_read_models.mjs";
import { loadReleasePolicy } from "../tools/d1_canary.mjs";
import {
  commitProgressBatch,
  planBatches,
  publicationProgressView,
  publishBounded,
} from "../tools/d1_bounded_publisher.mjs";
import { planDelta, snapshotFor, watermarksFromSnapshot } from "../tools/d1_delta_plan.mjs";
import { abandonGeneration, checkGenerationCommit, claimGeneration, createMemoryStateStore, reclaimGeneration, renewGeneration } from "../tools/d1_generation_fence.mjs";
import { loadManifest } from "../tools/d1_manifest.mjs";
import {
  createWranglerD1PublicationAdapter,
  runMissingSnapshotRecovery,
} from "../tools/d1_production_delta.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = loadManifest();
const policy = loadReleasePolicy();
const fingerprint = "c".repeat(64);
const FIXED_NOW = Date.parse("2026-09-12T12:00:00Z");
const now = () => FIXED_NOW;
const RUN = { runId: "49845851647", runAttempt: "1", revision: "8a068368a4c9a72fedd63e99297d8c7f0153da33" };

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {}

function sources() {
  return {
    keyword_search: {
      families: {
        alpha: {
          source: "alpha-src", as_of: "2026-09-01T00:00:00Z", source_row_count: 1, indexed_count: 1, coverage: [],
          documents: [{ title: "Alpha one", summary: "first", object_ref: "notice:a1", source_observation_refs: ["obs:1"] }],
        },
      },
    },
    ocp_awards: {
      materialized_at: "2026-09-01T00:00:00Z",
      rows: [{ request_id: "r1", pin: "p1", start_date: "2026-01-01", agency_name: "DOT", vendor_name: "Vendor A", contract_amount: 10 }],
    },
    entity_intelligence: {
      generated_at: "2026-09-01T00:00:00Z", observation_count: 1, entity_count: 1, multi_domain_count: 0,
      by_ref: { "vendor:a": { root: { kind: "vendor", display_name: "Vendor A" }, links: [], domains: {} } },
      by_subject_ref: {},
    },
  };
}

function openDatabase() {
  const db = new DatabaseSync(":memory:");
  for (const migration of ["0025_search_and_ocp_read_models.sql", "0026_entity_intelligence_read_model.sql", "0031_d1_publication_batches.sql"]) {
    db.exec(readFileSync(join(ROOT, "worker/migrations", migration), "utf8"));
  }
  return db;
}

function sqliteRun(db, { failOnFile = null, advance = null } = {}) {
  let files = 0;
  return async (args) => {
    if (advance) advance();
    const fileIndex = args.indexOf("--file");
    if (fileIndex >= 0) {
      files += 1;
      if (failOnFile != null && files === failOnFile) {
        const error = new Error("injected write failure");
        error.transient = false;
        throw error;
      }
      db.exec(readFileSync(args[fileIndex + 1], "utf8"));
      return { stdout: "" };
    }
    const commandIndex = args.indexOf("--command");
    const rows = db.prepare(args[commandIndex + 1]).all();
    return { stdout: JSON.stringify([{ success: true, results: rows }]) };
  };
}

async function claimed(snapshot, holder) {
  const fenceStore = createMemoryStateStore();
  const claim = await claimGeneration({
    store: fenceStore, holder, fingerprint, watermarks: watermarksFromSnapshot(snapshot), now: now(), leaseMs: 60_000,
  });
  return { fenceStore, generation: claim.generation, holder };
}

function watch(extra = {}) {
  const views = [];
  let mono = 1_000;
  return {
    views,
    monotonicNow: () => mono,
    advance: (ms = 0) => { mono += ms; },
    progressContext: {
      ...RUN,
      remoteCommandCount: extra.remoteCommandCount || (() => null),
      onProgress: (view) => views.push(view),
      ...extra.context,
    },
  };
}

test("a progress view keeps run identity and drops statement text", () => {
  const view = publicationProgressView({
    ...RUN,
    stage: "recover_missing_snapshot",
    generation: 4,
    completed: 2,
    total: 9,
    elapsedMs: 90_000,
    sinceCommittedMs: 12_000,
    failureClass: null,
    receiptStatus: "in_progress",
    remoteCommandCount: 6,
    runId: "DELETE FROM keyword_search_documents",
  });
  assert.equal(view.schema, "cityscroll.d1-publication-progress.v1");
  assert.equal(view.run_id, null);
  assert.equal(view.run_attempt, "1");
  assert.equal(view.revision, RUN.revision);
  assert.equal(view.stage, "recover_missing_snapshot");
  assert.equal(view.completed_batches, 2);
  assert.equal(view.total_batches, 9);
  assert.equal(view.elapsed_ms, 90_000);
  assert.equal(view.ms_since_last_committed_progress, 12_000);
  assert.equal(view.failure_class, null);
  assert.equal(view.remote_command_count, 6);
  assert.equal(JSON.stringify(view).includes("DELETE"), false);
  assert.match(view.safe_next_action, /explicit rebuild/);
});

test("duplicate checkpoints do not advance the completed count", () => {
  const receipt = { completed_batches: [] };
  const entry = { batch_id: "4:model:part:0", model_id: "model", partition: "part", ordinal: 0, ops_applied: 1 };
  assert.equal(commitProgressBatch(receipt, entry).advanced, true);
  assert.equal(commitProgressBatch(receipt, { ...entry }).advanced, false);
  assert.equal(receipt.completed_batches.length, 1);
});

test("the production adapter records a refused pre-write claim without a remote execute", { skip: !DatabaseSync }, async () => {
  const current = sources();
  const snapshot = snapshotFor(manifest, current);
  const fenceStore = createMemoryStateStore();
  const db = openDatabase();
  let files = 0;
  const adapter = createWranglerD1PublicationAdapter({
    database: "fixture-db", generation: 1, fingerprint, holder: "refused-holder",
    run: sqliteRun(db, { advance: () => { files += 1; } }),
  });
  const seen = watch({ remoteCommandCount: () => adapter.commands.total });
  const plan = planDelta({ prior: null, current: snapshot, rebuild: "fixture rebuild" });
  const batchPlan = planBatches({ plan, manifest, sourceDocuments: current, generation: 1, maxOpsPerBatch: 50 });
  const receipt = await publishBounded({
    batchPlan, manifest, fenceStore, holder: "refused-holder", fingerprint,
    executor: adapter, appliedBatchStore: adapter, now, monotonicNow: seen.monotonicNow,
    progressContext: { ...seen.progressContext, stage: "recover_missing_snapshot" },
  });
  assert.equal(receipt.status, "stopped_fenced");
  assert.equal(receipt.completed_batches.length, 0);
  assert.equal(adapter.commands.execute, 0);
  const failed = seen.views.at(-1);
  assert.equal(failed.failure_class, "refused_pre_write");
  assert.equal(failed.status, "failed");
  assert.equal(failed.completed_batches, 0);
  assert.match(failed.safe_next_action, /leave the live claim untouched/);
  assert.equal(files, 0);
});

test("an accepted partial write stops on the failed batch and does not count it", { skip: !DatabaseSync }, async () => {
  const current = sources();
  const snapshot = snapshotFor(manifest, current);
  const { fenceStore, generation, holder } = await claimed(snapshot, "partial-holder");
  const db = openDatabase();
  const adapter = createWranglerD1PublicationAdapter({
    database: "fixture-db", generation, fingerprint, holder,
    run: sqliteRun(db, { failOnFile: 2 }),
  });
  const seen = watch({ remoteCommandCount: () => adapter.commands.total });
  const plan = planDelta({ prior: null, current: snapshot, rebuild: "fixture rebuild" });
  const batchPlan = planBatches({ plan, manifest, sourceDocuments: current, generation, maxOpsPerBatch: 1 });
  assert.ok(batchPlan.batches.length >= 2);
  const before = 0;
  const receipt = await publishBounded({
    batchPlan, manifest, fenceStore, holder, fingerprint,
    executor: adapter, appliedBatchStore: adapter, now, monotonicNow: seen.monotonicNow,
    progressContext: seen.progressContext, maxAttempts: 1,
  });
  assert.equal(receipt.status, "stopped_permanent_error");
  assert.equal(receipt.completed_batches.length, 1);
  assert.equal(adapter.commands.execute, 2);
  const failed = seen.views.at(-1);
  assert.equal(failed.failure_class, "failed_write");
  assert.equal(failed.completed_batches, before + 1);
  assert.ok(failed.completed_batches < failed.total_batches);
  assert.match(failed.safe_next_action, /do not mark that batch complete/);
  assert.equal(JSON.stringify(failed).includes("injected"), false);
});

test("a stale holder stops before another remote execute", { skip: !DatabaseSync }, async () => {
  const current = sources();
  const snapshot = snapshotFor(manifest, current);
  const { fenceStore, generation } = await claimed(snapshot, "live-holder");
  const db = openDatabase();
  const adapter = createWranglerD1PublicationAdapter({
    database: "fixture-db", generation, fingerprint, holder: "other-holder",
    run: sqliteRun(db),
  });
  const seen = watch({ remoteCommandCount: () => adapter.commands.total });
  const plan = planDelta({ prior: null, current: snapshot, rebuild: "fixture rebuild" });
  const batchPlan = planBatches({ plan, manifest, sourceDocuments: current, generation, maxOpsPerBatch: 50 });
  const receipt = await publishBounded({
    batchPlan, manifest, fenceStore, holder: "other-holder", fingerprint,
    executor: adapter, appliedBatchStore: adapter, now, monotonicNow: seen.monotonicNow,
    progressContext: seen.progressContext,
  });
  assert.equal(receipt.completed_batches.length, 0);
  assert.equal(adapter.commands.total, 0);
  const failed = seen.views.at(-1);
  assert.equal(failed.failure_class, "stale_holder");
  assert.match(failed.safe_next_action, /do not reset the fence/);
});

test("missing-baseline recovery reports progress and repeated remote commands", { skip: !DatabaseSync }, async () => {
  const current = sources();
  const snapshot = snapshotFor(manifest, current);
  const { fenceStore, generation, holder } = await claimed(snapshot, "recovery-holder");
  const db = openDatabase();
  let mono = 5_000;
  const adapter = createWranglerD1PublicationAdapter({
    database: "fixture-db", generation, fingerprint, holder,
    run: sqliteRun(db, { advance: () => { mono += 1_000; } }),
  });
  const views = [];
  const recovery = {
    schema: "cityscroll.d1-publication-recovery.v1",
    status: "bootstrap_required",
    action: "explicit_rebuild",
    reason: "published_snapshot_missing",
    published_generation: generation,
    snapshot_key: `d1-publication:snapshot:v1:${generation}`,
    baseline: { status: "unavailable", source: "missing_kv_snapshot" },
    d1_writes: { commands: null, rows: null },
  };
  const result = await runMissingSnapshotRecovery({
    currentSnapshot: snapshot, recovery, manifest, sourceDocuments: current,
    generation, fingerprint, holder, fenceStore, adapter, appliedBatchStore: adapter, policy,
    maxOpsPerBatch: 50, now, monotonicNow: () => mono,
    progressContext: {
      ...RUN,
      remoteCommandCount: () => adapter.commands.total,
      onProgress: (view) => views.push(view),
    },
  });
  assert.equal(result.outcome, "published");
  assert.ok(views.some((view) => view.failure_class === "missing_baseline" && view.completed_batches === 0));
  const finished = views.at(-1);
  assert.equal(finished.status, "complete");
  assert.equal(finished.failure_class, null);
  assert.equal(finished.stage, "recover_missing_snapshot");
  assert.equal(finished.completed_batches, finished.total_batches);
  assert.ok(adapter.commands.query >= adapter.commands.execute * 2, "each committed batch repeats a checkpoint read");
  assert.ok(adapter.commands.execute >= finished.completed_batches);
  assert.ok(finished.remote_command_count >= adapter.commands.execute);
  const healthy = views.find((view) => view.status === "in_progress" && view.completed_batches > 0 && view.elapsed_ms >= 1_000);
  assert.ok(healthy);
  assert.equal(healthy.failure_class, null);
  assert.match(healthy.safe_next_action, /elapsed time alone is not a failure|explicit rebuild/);
});

test("a second observation of a finished checkpoint does not add batches", { skip: !DatabaseSync }, async () => {
  const current = sources();
  const snapshot = snapshotFor(manifest, current);
  const { fenceStore, generation, holder } = await claimed(snapshot, "resume-holder");
  const db = openDatabase();
  const adapter = createWranglerD1PublicationAdapter({
    database: "fixture-db", generation, fingerprint, holder, run: sqliteRun(db),
  });
  const plan = planDelta({ prior: null, current: snapshot, rebuild: "fixture rebuild" });
  const batchPlan = planBatches({ plan, manifest, sourceDocuments: current, generation, maxOpsPerBatch: 50 });
  const dir = mkdtempSync(join(tmpdir(), "d1-progress-"));
  const checkpointPath = join(dir, "receipt.json");
  try {
    const firstViews = [];
    const first = await publishBounded({
      batchPlan, manifest, fenceStore, holder, fingerprint, executor: adapter, appliedBatchStore: adapter,
      checkpointPath, now, monotonicNow: () => 10,
      progressContext: { ...RUN, onProgress: (view) => firstViews.push(view), remoteCommandCount: () => adapter.commands.total },
    });
    assert.equal(first.status, "complete");
    const executes = adapter.commands.execute;
    const completed = first.completed_batches.length;
    const secondViews = [];
    const second = await publishBounded({
      batchPlan, manifest, fenceStore, holder, fingerprint, executor: adapter, appliedBatchStore: adapter,
      checkpointPath, now, monotonicNow: () => 20,
      progressContext: { ...RUN, onProgress: (view) => secondViews.push(view), remoteCommandCount: () => adapter.commands.total },
    });
    assert.equal(second.status, "complete");
    assert.equal(second.completed_batches.length, completed);
    assert.equal(adapter.commands.execute, executes);
    assert.equal(secondViews.at(-1).completed_batches, firstViews.at(-1).completed_batches);
    assert.equal(secondViews.at(-1).failure_class, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery checks every write but does not rewrite a healthy lease per batch", {skip: !DatabaseSync}, async () => {
  const current = sources();
  const snapshot = snapshotFor(manifest, current);
  const plan = planDelta({ prior: null, current: snapshot, rebuild: "fixture rebuild" });
  const holder = "recovery-test";
  const trial = async (recovery, advanceMs = 1000) => {
    const fenceStore = createMemoryStateStore();
    let wall = FIXED_NOW, changes = 0, checks = 0;
    const {generation} = await claimGeneration({
      store:fenceStore, holder, fingerprint, watermarks:watermarksFromSnapshot(snapshot), now:wall,
    });
    const batchPlan = planBatches({ plan, manifest, sourceDocuments:current, generation, maxOpsPerBatch:1 });
    batchPlan.batches = batchPlan.batches.slice(0, 8);
    const db = openDatabase();
    const adapter = createWranglerD1PublicationAdapter({
      database:"fixture", generation, fingerprint, holder,
      run:sqliteRun(db,{advance:()=>{wall+=advanceMs;}}),
    });
    const counted = {
      ...fenceStore,
      read: async (...args) => { checks++; return fenceStore.read(...args); },
      compareAndSet: async (...args) => { changes++; return fenceStore.compareAndSet(...args); },
    };
    const receipt = await publishBounded({
      batchPlan, manifest, fenceStore:counted, holder, fingerprint, recovery,
      executor:adapter, appliedBatchStore:adapter, now:()=>wall, monotonicNow:()=>wall,
    });
    db.close();
    return { status:receipt.status, changes, checks, writes:adapter.commands.execute };
  };
  const before = await trial(false);
  const after = await trial(true);
  assert.equal(after.status,"complete");
  assert.equal(after.writes,before.writes);
  assert.ok(after.checks >= after.writes);
  assert.equal(after.changes,1);
  assert.equal(before.changes,before.writes);
  const stale = await trial(true,310_000);
  assert.equal(stale.status,"stopped_permanent_error");
  assert.equal(stale.writes,0);
});

test("a lost write response keeps the stop record until the exact marker is proved", async () => {
  const dir = mkdtempSync(join(tmpdir(),"recovery-proof-"));
  const pendingPath = join(dir,"unconfirmed-write.json");
  let marker = null;
  const adapter = createWranglerD1PublicationAdapter({
    database:"fixture", generation:3, holder:"proof", fingerprint, pendingPath,
    run: async (argv) => {
      if (argv.includes("--file")) throw new Error("lost response");
      return {stdout:JSON.stringify([{results:[{checkpoint_id:marker}]}])};
    },
  });
  try {
    const batch = {batch_id:"3:m:p:0",model_id:"m",partition:"p",ordinal:0,op_count:1,estimated_writes:1};
    await assert.rejects(adapter.execute("SELECT 1;", batch), /lost response/);
    assert.equal(await adapter.has(batch.batch_id, batch), false);
    marker=JSON.parse(readFileSync(pendingPath,"utf8")).checkpoint_id;
    assert.equal(await adapter.has(batch.batch_id,batch),true);
    assert.throws(()=>readFileSync(pendingPath),{code:"ENOENT"});
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test("both recovery cleanup contexts preserve an unresolved write marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-cleanup-"));
  const markerDir = join(dir, ".artifacts", "d1-missing-snapshot-recovery");
  const markerPath = join(markerDir, "unconfirmed-write.json");
  const guard = join(ROOT, "tools", "guard_recovery_cleanup.mjs");
  mkdirSync(join(dir, "worker"), { recursive: true });
  mkdirSync(markerDir, { recursive: true });
  try {
    for (const { label, cwd, marker } of [
      { label: "recovery-trap", cwd: join(dir, "worker"), marker: "../.artifacts/d1-missing-snapshot-recovery/unconfirmed-write.json" },
      { label: "final-cleanup", cwd: dir, marker: ".artifacts/d1-missing-snapshot-recovery/unconfirmed-write.json" },
    ]) {
      const abandoned = join(dir, `${label}.txt`);
      const command = [
        guard,
        "--marker", marker,
        "--ignore-command-failure",
        "--",
        process.execPath,
        "-e",
        "require('node:fs').writeFileSync(process.argv[1], 'abandoned')",
        abandoned,
      ];
      writeFileSync(markerPath, JSON.stringify({ checkpoint_id: label }));
      const blocked = spawnSync(process.execPath, command, { cwd, encoding: "utf8" });
      assert.equal(blocked.status, 1, `${label} must remain fenced while the marker exists`);
      assert.equal(existsSync(markerPath), true);
      assert.equal(existsSync(abandoned), false);

      rmSync(markerPath);
      const cleared = spawnSync(process.execPath, command, { cwd, encoding: "utf8" });
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(readFileSync(abandoned, "utf8"), "abandoned");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interrupted recovery stays fenced on another runner after lease expiry until reconciled", async () => {
  const store = createMemoryStateStore();
  const claim = { store, holder: "first", fingerprint, watermarks: {}, now: 1000, leaseMs: 1000 };
  const { generation } = await claimGeneration(claim);
  const first = { ...claim, generation, recovery: true };
  assert.equal((await checkGenerationCommit(first)).committable, true);
  assert.equal((await renewGeneration({ ...first, now: 1500 })).renewed, true);
  const next = { ...claim, now: 3000, holder: "second" };
  for (const attempt of [claimGeneration, reclaimGeneration]) {
    await assert.rejects(attempt(next), /reconciliation required/);
  }
  assert.equal((await checkGenerationCommit({ ...first, now: 3000 })).committable, false);
  assert.equal((await abandonGeneration({ ...first, now: 3100 })).abandoned, true);
  assert.equal((await claimGeneration({ ...next, now: 3200 })).generation, generation + 1);
});
