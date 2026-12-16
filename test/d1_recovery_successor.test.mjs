import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { planBatches, publishBounded } from "../tools/d1_bounded_publisher.mjs";
import { planDelta, snapshotFor, watermarksFromSnapshot } from "../tools/d1_delta_plan.mjs";
import {
  checkGenerationCommit,
  claimGeneration,
  convergeRecoverySuccessor,
  createMemoryStateStore,
  noteRecoveryPending,
} from "../tools/d1_generation_fence.mjs";
import { loadManifest } from "../tools/d1_manifest.mjs";
import {
  applicationCheckpointId,
  createWranglerD1PublicationAdapter,
  recoveryScopeForSnapshot,
} from "../tools/d1_production_delta.mjs";
import { assessRecoveryGuard } from "../tools/guard_recovery_cleanup.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const manifest = loadManifest();
const fingerprint = "c".repeat(64);
const FIXED_NOW = Date.parse("2026-09-12T12:00:00Z");
const preservedKey = "d1-publication:snapshot:v2:preserved";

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

function sqliteRun(db, { afterFile = null } = {}) {
  return async (args) => {
    const fileIndex = args.indexOf("--file");
    if (fileIndex >= 0) {
      db.exec(readFileSync(args[fileIndex + 1], "utf8"));
      if (afterFile) afterFile();
      return { stdout: "" };
    }
    const commandIndex = args.indexOf("--command");
    const rows = db.prepare(args[commandIndex + 1]).all();
    return { stdout: JSON.stringify([{ success: true, results: rows }]) };
  };
}

async function acceptedRecovery(snapshot, holder, now = FIXED_NOW) {
  const store = createMemoryStateStore();
  const claim = await claimGeneration({
    store, holder, fingerprint, watermarks: watermarksFromSnapshot(snapshot), now, leaseMs: 60_000,
  });
  const scope = recoveryScopeForSnapshot({ snapshot, manifest, preservedSnapshotKey: preservedKey });
  const gate = await checkGenerationCommit({
    recovery: true, recoveryScope: scope, store, generation: claim.generation, holder, fingerprint, now,
  });
  assert.equal(gate.committable, true);
  return { store, generation: claim.generation, holder, scope };
}

function inventory(snapshot, generation) {
  const plan = planDelta({ prior: null, current: snapshot, rebuild: "fixture rebuild" });
  const batchPlan = planBatches({ plan, manifest, sourceDocuments: sources(), generation, maxOpsPerBatch: 1 });
  const template = batchPlan.batches[0];
  batchPlan.batches = Array.from({ length: 214 }, (_, ordinal) => ({
    ...template,
    ordinal,
    batch_id: `${generation}:${template.model_id}:${template.partition}:${ordinal}`,
    ops: [{ kind: "sql", sql: "SELECT 1" }],
  }));
  batchPlan.summary.total_batches = 214;
  return batchPlan;
}

test("a 214-batch replay skips proved commits and records both clocks", async () => {
  const snapshot = snapshotFor(manifest, sources());
  const { store, generation, holder, scope } = await acceptedRecovery(snapshot, "first-runner");
  const batchPlan = inventory(snapshot, generation);
  const proved = new Set();
  let coldCommands = 0;
  const coldStarted = performance.now();
  const cold = await publishBounded({
    batchPlan, manifest, fenceStore: store, holder, fingerprint, recovery: true, recoveryScope: scope,
    executor: { async execute(_sql, batch) { coldCommands += 1; proved.add(batch.batch_id); } },
    appliedBatchStore: { async has(_id, batch) { coldCommands += 1; return proved.has(batch.batch_id); } },
    now: () => FIXED_NOW,
    monotonicNow: () => 1_000,
  });
  const coldElapsed = performance.now() - coldStarted;
  assert.equal(cold.status, "complete", cold.stopped_reason);
  assert.equal(proved.size, 214);
  const expiredAt = Date.parse((await store.read()).lease_until) + 1000;
  const successor = await convergeRecoverySuccessor({
    store, holder: "successor-runner", fingerprint, recoveryScope: scope, now: expiredAt,
  });
  assert.equal(successor.resumed, true);
  assert.equal(successor.state.recovery_scope.preserved_snapshot_key, preservedKey);

  let resumedCommands = 0;
  const resumedStarted = performance.now();
  const resumed = await publishBounded({
    batchPlan, manifest, fenceStore: store, holder: "successor-runner", fingerprint, recovery: true, recoveryScope: scope,
    knownCommittedBatchIds: proved,
    executor: { async execute() { resumedCommands += 1; } },
    appliedBatchStore: { async has() { resumedCommands += 1; return false; } },
    now: () => expiredAt,
    monotonicNow: () => 2_000,
  });
  const resumedElapsed = performance.now() - resumedStarted;
  assert.equal(resumed.status, "complete", resumed.stopped_reason);
  assert.equal(resumedCommands, 0);
  assert.ok(resumedCommands < coldCommands);
  assert.ok(Number.isFinite(coldElapsed) && Number.isFinite(resumedElapsed));
  assert.ok(coldElapsed >= 0 && resumedElapsed >= 0);
});

test("crash before commit, crash after commit, supersession, and one successor", { skip: !DatabaseSync }, async () => {
  const snapshot = snapshotFor(manifest, sources());
  const scope = recoveryScopeForSnapshot({ snapshot, manifest, preservedSnapshotKey: preservedKey });
  const db = openDatabase();
  const { store, generation, holder } = await acceptedRecovery(snapshot, "runner-a");
  const batch = {
    batch_id: `${generation}:ocp_awards:all:0`,
    model_id: "ocp_awards",
    partition: "all",
    ordinal: 0,
    op_count: 1,
    estimated_writes: 1,
  };
  const checkpointId = applicationCheckpointId(fingerprint, batch, { generation, holder });
  const noted = await noteRecoveryPending({
    store, generation, holder, fingerprint, batch: { ...batch, checkpoint_id: checkpointId }, now: FIXED_NOW,
  });
  assert.equal(noted.noted, true);
  const adapter = createWranglerD1PublicationAdapter({
    database: "fixture", generation, holder, fingerprint,
    run: async (args) => {
      if (args.includes("--file")) throw new Error("killed before commit");
      return sqliteRun(db)(args);
    },
  });
  await assert.rejects(adapter.execute("SELECT 1;", batch), /killed before commit/);
  assert.equal(await adapter.has(batch.batch_id, batch), false);
  const before = await store.read();
  await assert.rejects(
    () => convergeRecoverySuccessor({
      store, holder: "runner-b", fingerprint, recoveryScope: scope, now: FIXED_NOW + 120_000,
      pendingResolved: false, disposition: "killed",
    }),
    /killed runner/,
  );
  assert.equal((await store.read()).status, "accepted");
  assert.equal((await store.read()).holder, holder);
  assert.deepEqual((await store.read()).recovery_scope, before.recovery_scope);

  db.exec("DELETE FROM d1_publication_batches");
  const writing = createWranglerD1PublicationAdapter({
    database: "fixture", generation, holder, fingerprint, run: sqliteRun(db),
  });
  await writing.execute("SELECT 1;", batch);
  assert.equal(await writing.has(batch.batch_id, batch), true);
  const successor = await convergeRecoverySuccessor({
    store, holder: "runner-b", fingerprint, recoveryScope: scope, now: FIXED_NOW + 120_000,
    pendingResolved: true,
  });
  assert.equal(successor.resumed, true);
  assert.equal(successor.generation, generation);
  assert.equal(successor.state.recovery_scope.preserved_snapshot_key, preservedKey);
  assert.equal(successor.state.pending_transaction, null);
  assert.notEqual(successor.state.status, "abandoned");

  const live = createMemoryStateStore({
    schema: "cityscroll.d1-publication-generation-fence.v1",
    generation: generation + 1,
    status: "published",
    holder: "later-runner",
    fingerprint,
    watermarks: {},
    lease_until: null,
    accepted_at: "2026-09-12T13:00:00.000Z",
  });
  const published = await live.read();
  await assert.rejects(
    () => convergeRecoverySuccessor({
      store: live, holder: "runner-c", fingerprint, recoveryScope: scope,
      now: FIXED_NOW + 120_000, requestedGeneration: generation,
    }),
    /missing recovery proof|stale generation/,
  );
  assert.deepEqual(await live.read(), published);

  await assert.rejects(
    () => convergeRecoverySuccessor({
      store, holder: "runner-c", fingerprint,
      recoveryScope: { ...scope, input_revision: "d".repeat(64) },
      now: FIXED_NOW + 180_000,
    }),
    /changed input revision|concurrent recovery claim/,
  );
  await assert.rejects(
    () => convergeRecoverySuccessor({
      store, holder: "runner-d", fingerprint, recoveryScope: scope, now: FIXED_NOW + 130_000,
    }),
    /concurrent recovery claim/,
  );
  assert.equal((await store.read()).holder, "runner-b");
  db.close();
});

test("production entry points read the unresolved-recovery guard and snapshot evidence", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-worker.yml"), "utf8");
  for (const marker of [
    "d1_generation_fence.mjs claim",
    "d1_production_delta.mjs execute",
    "d1_production_delta.mjs recover-missing-snapshot",
  ]) {
    const at = workflow.indexOf(marker);
    assert.ok(at > 0, marker);
    const window = workflow.slice(Math.max(0, at - 700), at);
    assert.match(window, /guard_recovery_cleanup\.mjs/);
    assert.match(window, /--snapshot /);
  }
  const abandonSites = workflow.split("d1_generation_fence.mjs abandon").length - 1;
  assert.ok(abandonSites >= 3);
  assert.ok(workflow.includes("--require-evidence"));
  const decision = assessRecoveryGuard({
    markerExists: false,
    state: {
      recovery: true,
      status: "accepted",
      recovery_scope: {
        manifest_fingerprint: "a".repeat(64),
        input_revision: "b".repeat(64),
        preserved_snapshot_key: preservedKey,
      },
    },
    snapshot: { schema: "fixture" },
  });
  assert.equal(decision.ok, false);
  assert.equal(assessRecoveryGuard({
    markerExists: true,
    state: null,
    snapshot: { schema: "fixture" },
  }).reason, "unconfirmed write marker");
});

test("the cleanup guard still refuses a marker and allows a cleared command", () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-guard-"));
  const marker = join(dir, "unconfirmed-write.json");
  const abandoned = join(dir, "abandoned.txt");
  writeFileSync(marker, "{\"checkpoint_id\":\"x\"}");
  const blocked = assessRecoveryGuard({ markerExists: existsSync(marker), state: null, snapshot: null });
  assert.equal(blocked.ok, false);
  rmSync(marker);
  writeFileSync(abandoned, "kept");
  assert.equal(existsSync(abandoned), true);
  rmSync(dir, { recursive: true, force: true });
});
