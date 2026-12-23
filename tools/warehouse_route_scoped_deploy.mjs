#!/usr/bin/env node
/**
 * Deploy-time CLI for content-addressed route-scoped warehouse lookup shards.
 *
 * Commands:
 *   deploy-ensure  — confirm or publish the three SHA-256-keyed lookup shards
 *                    before `wrangler deploy`; falls back to flag-off baseline
 *                    with a workflow warning if confirmation fails or the kill
 *                    switch (`WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED=true`) is set.
 *   deploy-cleanup — run after a successful deploy to exact-clear superseded
 *                    owned shards while protecting active and rollback digests.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createWranglerInvoker } from "./lib/wrangler_exec.mjs";
import {
  WAREHOUSE_ROUTE_SCOPED_DEPLOY_ENSURE_RECEIPT_SCHEMA,
  WAREHOUSE_ROUTE_SCOPED_MATERIALIZATION_PATHS,
  cleanupSupersededWarehouseRouteScopedDigestShards,
  ensureWarehouseRouteScopedDigestShards,
  loadRouteMaterialization,
  planWarehouseRouteScopedDigestPublication,
} from "./lib/warehouse_route_scoped_publication.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || fallback : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function usage() {
  return `usage:
  node tools/warehouse_route_scoped_deploy.mjs deploy-ensure --revision <40-hex> [--intent <path>] [--ledger <path>] [--checkpoint-dir <path>] [--attempt-id <id>] [--disabled-env <VAR>] [--github-output <path>] [--out <path>]
  node tools/warehouse_route_scoped_deploy.mjs deploy-cleanup --ensure-receipt <path> [--out <path>]`;
}

function emptyOps() {
  return { kv_reads: 0, shard_puts: 0, shard_deletes: 0 };
}

function writeJson(path, value) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function writeGithubOutputs(githubOutputPath, pairs) {
  if (!githubOutputPath) return;
  const lines = Object.entries(pairs).map(
    ([k, v]) => `${k}=${String(v ?? "").replace(/[\r\n]+/g, " ")}`,
  );
  appendFileSync(githubOutputPath, `${lines.join("\n")}\n`);
}

function loadDeployMaterializations(root) {
  return {
    "zap-bbl": loadRouteMaterialization(
      "zap-bbl",
      join(root, WAREHOUSE_ROUTE_SCOPED_MATERIALIZATION_PATHS["zap-bbl"]),
    ),
    "zap-project": loadRouteMaterialization(
      "zap-project",
      join(root, WAREHOUSE_ROUTE_SCOPED_MATERIALIZATION_PATHS["zap-project"]),
    ),
    "doing-business": loadRouteMaterialization(
      "doing-business",
      join(root, WAREHOUSE_ROUTE_SCOPED_MATERIALIZATION_PATHS["doing-business"]),
    ),
  };
}

function createOfflineKvInvoker(storeDir) {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  let gets = 0;
  let puts = 0;
  const failAtGet = process.env.CC06_OFFLINE_KV_FAIL_AT_GET
    ? Number(process.env.CC06_OFFLINE_KV_FAIL_AT_GET)
    : null;
  const failAtPut = process.env.CC06_OFFLINE_KV_FAIL_AT_PUT
    ? Number(process.env.CC06_OFFLINE_KV_FAIL_AT_PUT)
    : null;
  const keyPath = (key) => join(storeDir, Buffer.from(String(key)).toString("base64url"));
  return async (args) => {
    if (args[0] === "kv" && args[1] === "key" && args[2] === "get") {
      gets += 1;
      if (Number.isFinite(failAtGet) && gets === failAtGet) {
        const error = new Error("injected GET timeout");
        error.code = "ETIMEDOUT";
        throw error;
      }
      const path = keyPath(args[3]);
      if (!existsSync(path)) {
        const error = new Error("Value not found");
        error.status = 1;
        error.stdout = "Value not found";
        throw error;
      }
      return { stdout: readFileSync(path, "utf8"), stderr: "", status: 0 };
    }
    if (args[0] === "kv" && args[1] === "key" && args[2] === "put") {
      puts += 1;
      if (Number.isFinite(failAtPut) && puts === failAtPut) {
        throw new Error("injected put failure");
      }
      const pathIdx = args.indexOf("--path");
      if (pathIdx < 0) throw new Error("offline put requires --path");
      writeFileSync(keyPath(args[3]), readFileSync(args[pathIdx + 1], "utf8"), { mode: 0o600 });
      return { stdout: "", stderr: "", status: 0 };
    }
    if (args[0] === "kv" && args[1] === "key" && args[2] === "delete") {
      const path = keyPath(args[3]);
      if (existsSync(path)) unlinkSync(path);
      return { stdout: "", stderr: "", status: 0 };
    }
    throw new Error(`offline invoker unexpected args: ${args.join(" ")}`);
  };
}

function createCliInvoker() {
  const offlineDir = process.env.CC06_OFFLINE_KV_STORE || "";
  if (offlineDir) return createOfflineKvInvoker(offlineDir);
  return createWranglerInvoker({ cwd: ROOT, wranglerVersion: "4.126.0" });
}

async function runDeployEnsure() {
  const revision = arg("--revision");
  if (!revision) {
    console.error("--revision <40-hex> is required");
    console.error(usage());
    process.exit(2);
  }
  const outPath = arg("--out");
  const githubOutputPath = arg("--github-output");
  const disabledEnvName = arg("--disabled-env") || "WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED";
  const intentPath = arg("--intent");
  const ledgerPath = arg("--ledger");
  const checkpointDir = arg("--checkpoint-dir");
  const attemptId = arg("--attempt-id") || `deploy-ensure-${revision.slice(0, 12)}-${Date.now()}`;

  const disabledRaw = String(process.env[disabledEnvName] || "").trim().toLowerCase();
  if (disabledRaw === "true" || disabledRaw === "1") {
    const receipt = {
      schema: WAREHOUSE_ROUTE_SCOPED_DEPLOY_ENSURE_RECEIPT_SCHEMA,
      decision: "disabled-by-kill-switch",
      all_confirmed: false,
      enable_flag: false,
      kill_switch_active: true,
      kill_switch_env: disabledEnvName,
      failure_reason: null,
      attempt_id: attemptId,
      deployed_revision: revision,
      vars: { WAREHOUSE_ROUTE_SCOPED_SHARDS: "disabled" },
      shards: [],
      attempted: emptyOps(),
      confirmed: emptyOps(),
      unknown: emptyOps(),
      financial_savings_confirmed: false,
      shipped_savings_claimed: false,
    };
    writeJson(outPath, receipt);
    writeGithubOutputs(githubOutputPath, {
      enable_flag: "false",
      all_confirmed: "false",
      kill_switch_active: "true",
      decision: receipt.decision,
    });
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }

  try {
    const materializations = loadDeployMaterializations(ROOT);
    const plan = planWarehouseRouteScopedDigestPublication({
      deployed_revision: revision,
      materializations,
    });
    const invoke = createCliInvoker();
    const receipt = await ensureWarehouseRouteScopedDigestShards({
      plan,
      invoke,
      ledgerPath,
      intentPath,
      checkpointDir,
      attempt_id: attemptId,
    });
    writeJson(outPath, receipt);
    const outputs = {
      enable_flag: receipt.enable_flag ? "true" : "false",
      all_confirmed: receipt.all_confirmed ? "true" : "false",
      kill_switch_active: "false",
      decision: receipt.decision,
      failure_reason: receipt.failure_reason || "",
    };
    if (receipt.enable_flag) {
      const zapBbl = receipt.shards.find((s) => s.route === "zap-bbl");
      const zapProject = receipt.shards.find((s) => s.route === "zap-project");
      const doingBusiness = receipt.shards.find((s) => s.route === "doing-business");
      if (zapBbl) outputs[zapBbl.env_var] = zapBbl.payload_sha256;
      if (zapProject) outputs[zapProject.env_var] = zapProject.payload_sha256;
      if (doingBusiness) outputs[doingBusiness.env_var] = doingBusiness.payload_sha256;
    } else {
      console.log(
        `::warning title=Route-scoped warehouse shards unconfirmed::`
        + `Deploying revision ${revision} with WAREHOUSE_ROUTE_SCOPED_SHARDS=disabled `
        + `(${receipt.failure_reason || "shards unconfirmed"}).`,
      );
    }
    writeGithubOutputs(githubOutputPath, outputs);
    console.log(JSON.stringify(receipt, null, 2));
  } catch (error) {
    const reason = String(error?.message || error);
    const receipt = {
      schema: WAREHOUSE_ROUTE_SCOPED_DEPLOY_ENSURE_RECEIPT_SCHEMA,
      decision: "unconfirmed-fallback-baseline",
      all_confirmed: false,
      enable_flag: false,
      kill_switch_active: false,
      failure_reason: reason,
      attempt_id: attemptId,
      deployed_revision: revision,
      vars: { WAREHOUSE_ROUTE_SCOPED_SHARDS: "disabled" },
      shards: [],
      attempted: emptyOps(),
      confirmed: emptyOps(),
      unknown: emptyOps(),
      financial_savings_confirmed: false,
      shipped_savings_claimed: false,
    };
    writeJson(outPath, receipt);
    writeGithubOutputs(githubOutputPath, {
      enable_flag: "false",
      all_confirmed: "false",
      kill_switch_active: "false",
      decision: receipt.decision,
      failure_reason: reason,
    });
    console.log(
      `::warning title=Route-scoped warehouse shards ensure error::`
      + `Deploying revision ${revision} with WAREHOUSE_ROUTE_SCOPED_SHARDS=disabled (${reason}).`,
    );
    console.log(JSON.stringify(receipt, null, 2));
  }
}

async function runDeployCleanup() {
  const ensureReceiptPath = arg("--ensure-receipt");
  if (!ensureReceiptPath) {
    console.error("deploy-cleanup requires --ensure-receipt <path>");
    console.error(usage());
    process.exit(2);
  }
  const outPath = arg("--out");
  const ensureReceipt = JSON.parse(readFileSync(ensureReceiptPath, "utf8"));
  const invoke = createCliInvoker();
  const receipt = await cleanupSupersededWarehouseRouteScopedDigestShards({
    ensure_receipt: ensureReceipt,
    invoke,
  });
  writeJson(outPath, receipt);
  console.log(JSON.stringify(receipt, null, 2));
}

async function main() {
  const command = process.argv[2];
  if (!command || hasFlag("--help") || hasFlag("-h")) {
    console.log(usage());
    process.exit(command ? 0 : 2);
  }
  if (command === "deploy-ensure") {
    await runDeployEnsure();
    return;
  }
  if (command === "deploy-cleanup") {
    await runDeployCleanup();
    return;
  }
  console.error(usage());
  process.exit(2);
}

main().catch((error) => {
  console.error(String(error?.message || error));
  process.exit(1);
});
