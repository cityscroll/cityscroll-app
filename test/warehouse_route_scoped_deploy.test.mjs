import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  WAREHOUSE_ROUTE_SCOPED_DEPLOY_CLEANUP_RECEIPT_SCHEMA,
  WAREHOUSE_ROUTE_SCOPED_DEPLOY_ENSURE_RECEIPT_SCHEMA,
  cleanupSupersededWarehouseRouteScopedDigestShards,
  computeWarehouseRouteScopedPayloadSha256,
  ensureWarehouseRouteScopedDigestShards,
  planExactDigestShardClear,
  planWarehouseRouteScopedDigestPublication,
} from "../tools/lib/warehouse_route_scoped_publication.mjs";

const REVISION = "a".repeat(40);
const ROLLBACK_REVISION = "b".repeat(40);
const CLI = fileURLToPath(new URL("../tools/warehouse_route_scoped_deploy.mjs", import.meta.url));
const DEPLOY_WORKFLOW = fileURLToPath(new URL("../.github/workflows/deploy-worker.yml", import.meta.url));

function tinyMaterializations() {
  return {
    "zap-bbl": {
      schema_version: 1,
      mode: "fixture",
      materialized_at: "2026-12-23T00:00:00.000Z",
      phase: "WH-06",
      dataset_id: "2iga-a6mk",
      rows: [{ project_id: "2022M0258", bbls: ["1001660025"] }],
    },
    "zap-project": {
      schema_version: 1,
      mode: "fixture",
      materialized_at: "2026-12-23T00:00:00.000Z",
      phase: "WH-05",
      dataset_id: "hgx4-8ukb",
      rows: [{ project_id: "2022M0258", project_name: "Timbale" }],
    },
    "doing-business": {
      schema_version: 1,
      mode: "fixture",
      materialized_at: "2026-12-23T00:00:00.000Z",
      phase: "WH-04",
      dataset_id: "22rr-q2g6",
      rows: [{ organization_name: "CAMBA INC" }],
    },
  };
}

function runDeployCli(args, { env = {}, expectStatus = 0 } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(
    result.status,
    expectStatus,
    `expected status ${expectStatus}, got ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  return result;
}

test("digest plan enforces 25 MiB KV limit and keys by canonical payload SHA-256 independent of revision", () => {
  const mats = tinyMaterializations();
  const planA = planWarehouseRouteScopedDigestPublication({
    deployed_revision: REVISION,
    materializations: mats,
  });
  const planB = planWarehouseRouteScopedDigestPublication({
    deployed_revision: ROLLBACK_REVISION,
    materializations: mats,
  });
  assert.equal(planA.shards.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(planA.shards[i].payload_sha256, planB.shards[i].payload_sha256);
    assert.equal(planA.shards[i].key, planB.shards[i].key);
    assert.equal(planA.shards[i].document.deployed_revision, REVISION);
    assert.equal(planB.shards[i].document.deployed_revision, ROLLBACK_REVISION);
    assert.equal(
      planA.shards[i].payload_sha256,
      computeWarehouseRouteScopedPayloadSha256(mats[planA.shards[i].route]),
    );
  }

  assert.throws(
    () => planWarehouseRouteScopedDigestPublication({
      deployed_revision: REVISION,
      materializations: mats,
      max_kv_value_bytes: 32,
    }),
    /exceeding KV limit/,
  );
});

test("deploy-ensure publishes absent digests, reuses unchanged digests with 0 PUTs, and fails closed on foreign/error", async () => {
  const store = new Map();
  const invoker = async (args) => {
    if (args[2] === "get") {
      if (!store.has(args[3])) {
        const err = new Error("Value not found");
        err.status = 1;
        err.stdout = "Value not found";
        throw err;
      }
      return { stdout: store.get(args[3]), stderr: "", status: 0 };
    }
    if (args[2] === "put") {
      const idx = args.indexOf("--path");
      store.set(args[3], readFileSync(args[idx + 1], "utf8"));
      return { stdout: "", stderr: "", status: 0 };
    }
    if (args[2] === "delete") {
      store.delete(args[3]);
      return { stdout: "", stderr: "", status: 0 };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };

  const mats = tinyMaterializations();
  const plan1 = planWarehouseRouteScopedDigestPublication({
    deployed_revision: REVISION,
    materializations: mats,
  });
  const first = await ensureWarehouseRouteScopedDigestShards({ plan: plan1, invoke: invoker });
  assert.equal(first.schema, WAREHOUSE_ROUTE_SCOPED_DEPLOY_ENSURE_RECEIPT_SCHEMA);
  assert.equal(first.all_confirmed, true);
  assert.equal(first.enable_flag, true);
  assert.equal(first.confirmed.kv_reads, 3);
  assert.equal(first.confirmed.shard_puts, 3);
  assert.equal(first.vars.WAREHOUSE_ROUTE_SCOPED_SHARDS, "enabled");
  for (const shard of first.shards) {
    assert.equal(shard.status, "published-confirmed");
    assert.equal(first.vars[shard.env_var], shard.payload_sha256);
  }

  // Second deploy with a new commit SHA but identical payloads → 0 KV PUTs.
  const plan2 = planWarehouseRouteScopedDigestPublication({
    deployed_revision: ROLLBACK_REVISION,
    materializations: mats,
  });
  const second = await ensureWarehouseRouteScopedDigestShards({ plan: plan2, invoke: invoker });
  assert.equal(second.all_confirmed, true);
  assert.equal(second.enable_flag, true);
  assert.equal(second.confirmed.kv_reads, 3);
  assert.equal(second.attempted.shard_puts, 0);
  assert.equal(second.confirmed.shard_puts, 0);
  for (const shard of second.shards) {
    assert.equal(shard.status, "reused-present");
  }

  // Foreign/corrupt value at one digest key → never overwrites, returns enable_flag=false.
  store.set(plan2.shards[0].key, '{"foreign":"corrupt"}');
  const foreignRes = await ensureWarehouseRouteScopedDigestShards({ plan: plan2, invoke: invoker });
  assert.equal(foreignRes.all_confirmed, false);
  assert.equal(foreignRes.enable_flag, false);
  assert.equal(foreignRes.vars.WAREHOUSE_ROUTE_SCOPED_SHARDS, "disabled");
  assert.equal(foreignRes.attempted.shard_puts, 0);
  assert.equal(store.get(plan2.shards[0].key), '{"foreign":"corrupt"}');

  // Network error on GET → unconfirmed, 0 PUTs, enable_flag=false.
  const brokenInvoker = async () => {
    const err = new Error("ETIMEDOUT");
    err.code = "ETIMEDOUT";
    throw err;
  };
  const errRes = await ensureWarehouseRouteScopedDigestShards({ plan: plan2, invoke: brokenInvoker });
  assert.equal(errRes.all_confirmed, false);
  assert.equal(errRes.enable_flag, false);
  assert.equal(errRes.unknown.kv_reads, 3);
  assert.equal(errRes.attempted.shard_puts, 0);
});

test("deploy-cleanup protects active and rollback digests, does 0 writes on unchanged deploys, and exact-clears superseded", async () => {
  const store = new Map();
  const invoker = async (args) => {
    if (args[2] === "get") {
      if (!store.has(args[3])) {
        const err = new Error("Value not found");
        err.status = 1;
        err.stdout = "Value not found";
        throw err;
      }
      return { stdout: store.get(args[3]), stderr: "", status: 0 };
    }
    if (args[2] === "put") {
      const idx = args.indexOf("--path");
      store.set(args[3], readFileSync(args[idx + 1], "utf8"));
      return { stdout: "", stderr: "", status: 0 };
    }
    if (args[2] === "delete") {
      store.delete(args[3]);
      return { stdout: "", stderr: "", status: 0 };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };

  const makeMats = (marker) => {
    const base = tinyMaterializations();
    base["zap-bbl"].rows = [{ project_id: marker, bbls: ["1001660025"] }];
    return base;
  };

  // Generation 1: bootstrap state.
  const ensure1 = await ensureWarehouseRouteScopedDigestShards({
    plan: planWarehouseRouteScopedDigestPublication({ deployed_revision: REVISION, materializations: makeMats("G1") }),
    invoke: invoker,
  });
  const clean1 = await cleanupSupersededWarehouseRouteScopedDigestShards({ ensure_receipt: ensure1, invoke: invoker });
  assert.equal(clean1.schema, WAREHOUSE_ROUTE_SCOPED_DEPLOY_CLEANUP_RECEIPT_SCHEMA);
  assert.equal(clean1.decision, "updated-and-cleaned");
  assert.equal(clean1.confirmed.shard_deletes, 0);
  assert.equal(clean1.state_updated, true);

  // Unchanged deploy → 0 PUTs, 0 DELETEs.
  const ensure1b = await ensureWarehouseRouteScopedDigestShards({
    plan: planWarehouseRouteScopedDigestPublication({ deployed_revision: ROLLBACK_REVISION, materializations: makeMats("G1") }),
    invoke: invoker,
  });
  const clean1b = await cleanupSupersededWarehouseRouteScopedDigestShards({ ensure_receipt: ensure1b, invoke: invoker });
  assert.equal(clean1b.decision, "unchanged-noop");
  assert.equal(clean1b.attempted.shard_puts, 0);
  assert.equal(clean1b.attempted.shard_deletes, 0);
  assert.equal(clean1b.state_updated, false);

  // Generation 2: G1 becomes retained rollback (must NOT be deleted).
  const ensure2 = await ensureWarehouseRouteScopedDigestShards({
    plan: planWarehouseRouteScopedDigestPublication({ deployed_revision: ROLLBACK_REVISION, materializations: makeMats("G2") }),
    invoke: invoker,
  });
  const clean2 = await cleanupSupersededWarehouseRouteScopedDigestShards({ ensure_receipt: ensure2, invoke: invoker });
  assert.equal(clean2.confirmed.shard_deletes, 0);
  const g1Key = ensure1.shards.find((s) => s.route === "zap-bbl").key;
  const g2Key = ensure2.shards.find((s) => s.route === "zap-bbl").key;
  assert.equal(store.has(g1Key), true, "retained rollback digest must stay in KV");
  assert.equal(store.has(g2Key), true, "active digest must stay in KV");

  // Generation 3: G2 becomes rollback, G1 is superseded and exact-cleared.
  const ensure3 = await ensureWarehouseRouteScopedDigestShards({
    plan: planWarehouseRouteScopedDigestPublication({ deployed_revision: REVISION, materializations: makeMats("G3") }),
    invoke: invoker,
  });
  const clean3 = await cleanupSupersededWarehouseRouteScopedDigestShards({ ensure_receipt: ensure3, invoke: invoker });
  assert.equal(clean3.confirmed.shard_deletes, 1);
  assert.equal(store.has(g1Key), false, "superseded owned G1 shard should be cleared");
  assert.equal(store.has(g2Key), true, "retained rollback G2 shard must stay in KV");

  // Generation 4 with foreign overwrite on G2 → leave-foreign abort.
  store.set(g2Key, '{"tampered":"foreign"}');
  const ensure4 = await ensureWarehouseRouteScopedDigestShards({
    plan: planWarehouseRouteScopedDigestPublication({ deployed_revision: ROLLBACK_REVISION, materializations: makeMats("G4") }),
    invoke: invoker,
  });
  const clean4 = await cleanupSupersededWarehouseRouteScopedDigestShards({ ensure_receipt: ensure4, invoke: invoker });
  assert.equal(clean4.confirmed.shard_deletes, 0);
  assert.equal(store.get(g2Key), '{"tampered":"foreign"}', "foreign value must never be deleted");
  assert.equal(clean4.actions.some((a) => a.key === g2Key && a.action === "leave-foreign" && a.foreign), true);

  assert.equal(planExactDigestShardClear({ ownedValueSha256: null, liveValue: "x" }).action, "refuse-missing-owned-value");
});

test("real CLI: deploy-ensure kill switch, publish-then-reuse 0-write path, and deploy-cleanup", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc06-cli-deploy-ensure-"));
  const kv = join(dir, "kv");
  mkdirSync(kv, { recursive: true });
  try {
    const ghOutKill = join(dir, "gh-kill.txt");
    const killRun = runDeployCli([
      "deploy-ensure", "--revision", REVISION,
      "--github-output", ghOutKill,
      "--out", join(dir, "kill-receipt.json"),
    ], {
      env: {
        CC06_OFFLINE_KV_STORE: kv,
        WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED: "true",
      },
    });
    const killReceipt = JSON.parse(killRun.stdout);
    assert.equal(killReceipt.decision, "disabled-by-kill-switch");
    assert.equal(killReceipt.enable_flag, false);
    assert.equal(killReceipt.attempted.kv_reads, 0);
    assert.match(readFileSync(ghOutKill, "utf8"), /enable_flag=false/);

    const ghOut1 = join(dir, "gh-1.txt");
    const receiptPath1 = join(dir, "ensure-1.json");
    runDeployCli([
      "deploy-ensure", "--revision", REVISION,
      "--intent", join(dir, "intent.json"),
      "--ledger", join(dir, "ledger.json"),
      "--checkpoint-dir", join(dir, "checkpoints"),
      "--github-output", ghOut1,
      "--out", receiptPath1,
    ], { env: { CC06_OFFLINE_KV_STORE: kv } });
    const ensure1 = JSON.parse(readFileSync(receiptPath1, "utf8"));
    assert.equal(ensure1.all_confirmed, true);
    assert.equal(ensure1.enable_flag, true);
    assert.equal(ensure1.confirmed.shard_puts, 3);
    const outText1 = readFileSync(ghOut1, "utf8");
    assert.match(outText1, /enable_flag=true/);
    assert.match(outText1, /WAREHOUSE_SHARD_SHA256_ZAP_BBL=[a-f0-9]{64}/);

    runDeployCli([
      "deploy-cleanup", "--ensure-receipt", receiptPath1,
      "--out", join(dir, "cleanup-1.json"),
    ], { env: { CC06_OFFLINE_KV_STORE: kv } });

    const receiptPath2 = join(dir, "ensure-2.json");
    runDeployCli([
      "deploy-ensure", "--revision", ROLLBACK_REVISION,
      "--out", receiptPath2,
    ], { env: { CC06_OFFLINE_KV_STORE: kv } });
    const ensure2 = JSON.parse(readFileSync(receiptPath2, "utf8"));
    assert.equal(ensure2.all_confirmed, true);
    assert.equal(ensure2.attempted.shard_puts, 0);

    const clean2Path = join(dir, "cleanup-2.json");
    runDeployCli([
      "deploy-cleanup", "--ensure-receipt", receiptPath2,
      "--out", clean2Path,
    ], { env: { CC06_OFFLINE_KV_STORE: kv } });
    const clean2 = JSON.parse(readFileSync(clean2Path, "utf8"));
    assert.equal(clean2.decision, "unchanged-noop");
    assert.equal(clean2.attempted.shard_puts, 0);
    assert.equal(clean2.attempted.shard_deletes, 0);

    const ghOutFail = join(dir, "gh-fail.txt");
    const failRun = runDeployCli([
      "deploy-ensure", "--revision", REVISION,
      "--github-output", ghOutFail,
      "--out", join(dir, "fail-receipt.json"),
    ], {
      env: {
        CC06_OFFLINE_KV_STORE: kv,
        CC06_OFFLINE_KV_FAIL_AT_GET: "1",
      },
    });
    assert.match(failRun.stdout, /::warning /);
    assert.match(readFileSync(ghOutFail, "utf8"), /enable_flag=false/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy-worker.yml runs deploy-ensure before deploy, gates --var enablement on confirmation, and runs deploy-cleanup after", () => {
  const wf = readFileSync(DEPLOY_WORKFLOW, "utf8");
  const ensureIdx = wf.indexOf("name: Ensure route-scoped warehouse shards");
  const deployIdx = wf.indexOf("name: Deploy\n");
  const cleanupIdx = wf.indexOf("name: Clean up superseded route-scoped warehouse shards");
  assert.ok(ensureIdx > 0 && deployIdx > ensureIdx, "deploy-ensure must precede Deploy");
  assert.ok(cleanupIdx > deployIdx, "deploy-cleanup must follow Deploy");
  assert.match(wf, /WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED:\s*\$\{\{\s*vars\.WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED\s*\}\}/);
  assert.match(wf, /--var "WAREHOUSE_ROUTE_SCOPED_SHARDS:enabled"/);
  assert.match(wf, /--var "WAREHOUSE_ROUTE_SCOPED_SHARDS:disabled"/);
  assert.match(wf, /--var "WAREHOUSE_SHARD_SHA256_ZAP_BBL:/);
  assert.match(wf, /--var "WAREHOUSE_SHARD_SHA256_ZAP_PROJECT:/);
  assert.match(wf, /--var "WAREHOUSE_SHARD_SHA256_DOING_BUSINESS:/);
  assert.match(wf, /warehouse_route_scoped_deploy\.mjs deploy-cleanup/);
});
