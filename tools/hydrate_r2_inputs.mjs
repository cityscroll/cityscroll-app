#!/usr/bin/env node
/**
 * Unified R2 input hydrator for CityScroll builds, hosted refreshes, warehouse
 * refreshes, and Dagster cohort runs.
 *
 * All R2-retired cohorts are hydrated in deterministic dependency order through
 * one single entrypoint so operator hosts, GitHub Actions, and local builds cannot drift
 * when new cohorts move out of Git onto the R2 data plane.
 *
 * Usage:
 *   node tools/hydrate_r2_inputs.mjs --disposable-tree [options]
 *
 * Options:
 *   --source-dir <dir>           target checkout root (default: repo root)
 *   --disposable-tree            required safety flag acknowledging site/data replacement
 *   --cohorts <a,b,...>          comma-separated subset of pinned cohorts
 *                                (default: meetings,contracts_awards,org_entity_geo,lookup_tail)
 *   --include-procurement        also hydrate the active procurement release group
 *   --procurement-group-id <id>  group id or `head` (default: head)
 *   --allow-stale-procurement    pass --allow-stale to procurement hydration (SWR)
 *   --list                       print ordered cohort steps as JSON and exit 0
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PINNED_R2_COHORTS = Object.freeze([
  { id: "meetings", script: "tools/hydrate_meetings_release.mjs" },
  { id: "contracts_awards", script: "tools/hydrate_contracts_awards_release.mjs" },
  { id: "org_entity_geo", script: "tools/hydrate_org_entity_geo_release.mjs" },
  { id: "lookup_tail", script: "tools/hydrate_lookup_tail_release.mjs" },
]);

export function buildHydrationPlan({
  sourceDir = ROOT,
  cohorts = null,
  includeProcurement = false,
  procurementGroupId = "head",
  allowStaleProcurement = false,
} = {}) {
  const selectedIds = cohorts
    ? new Set(cohorts.map((c) => c.trim()).filter(Boolean))
    : null;
  const knownIds = new Set(PINNED_R2_COHORTS.map((c) => c.id));
  if (selectedIds) {
    for (const id of selectedIds) {
      if (!knownIds.has(id)) {
        throw new Error(`unknown R2 cohort '${id}'; expected one of: ${[...knownIds].join(", ")}`);
      }
    }
  }

  const steps = [];
  for (const cohort of PINNED_R2_COHORTS) {
    if (selectedIds && !selectedIds.has(cohort.id)) continue;
    const scriptPath = path.resolve(sourceDir, cohort.script);
    steps.push({
      id: cohort.id,
      script: cohort.script,
      scriptPath,
      args: [scriptPath, "--source-dir", sourceDir, "--disposable-tree"],
    });
  }

  if (includeProcurement) {
    const script = "tools/hydrate_procurement_release.mjs";
    const scriptPath = path.resolve(sourceDir, script);
    const args = [
      scriptPath,
      "--source-dir", sourceDir,
      "--group-id", procurementGroupId,
      "--disposable-tree",
    ];
    if (allowStaleProcurement) args.push("--allow-stale");
    steps.push({
      id: "procurement",
      script,
      scriptPath,
      args,
    });
  }
  return steps;
}

function parseArgs(argv) {
  const out = {
    sourceDir: ROOT,
    disposableTree: false,
    cohorts: null,
    includeProcurement: false,
    procurementGroupId: "head",
    allowStaleProcurement: false,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--disposable-tree") { out.disposableTree = true; continue; }
    if (arg === "--include-procurement") { out.includeProcurement = true; continue; }
    if (arg === "--allow-stale-procurement") { out.allowStaleProcurement = true; continue; }
    if (arg === "--list") { out.list = true; continue; }
    if (arg === "--source-dir") { out.sourceDir = path.resolve(argv[++i] || ""); continue; }
    if (arg === "--cohorts") { out.cohorts = (argv[++i] || "").split(","); continue; }
    if (arg === "--procurement-group-id") { out.procurementGroupId = argv[++i] || "head"; continue; }
    throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

function main(argv) {
  const opts = parseArgs(argv);
  const plan = buildHydrationPlan(opts);
  if (opts.list) {
    console.log(JSON.stringify(plan.map(({ id, script }) => ({ id, script })), null, 2));
    return;
  }
  if (!opts.disposableTree) {
    throw new Error("--disposable-tree is required: hydration replaces retired R2 paths under <source-dir>/site/data");
  }
  for (const step of plan) {
    if (!existsSync(step.scriptPath)) {
      throw new Error(`hydration script missing for cohort '${step.id}': ${step.scriptPath}`);
    }
    console.log(`[hydrate-r2-inputs] hydrating ${step.id} (${step.script})...`);
    const result = spawnSync(process.execPath, step.args, {
      cwd: opts.sourceDir,
      stdio: "inherit",
    });
    if (result.status !== 0) {
      console.error(`[hydrate-r2-inputs] cohort '${step.id}' failed with exit code ${result.status ?? 1}`);
      process.exit(result.status ?? 1);
    }
  }
  console.log(`[hydrate-r2-inputs] hydrated ${plan.length} R2 cohort(s) cleanly.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(String(error?.stack || error));
    process.exit(2);
  }
}
