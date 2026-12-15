#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_REL = "architecture/service-tiers.json";
const PAGES_WORKFLOW_REL = ".github/workflows/deploy-cloudflare-pages.yml";
const CI_WORKFLOW_REL = ".github/workflows/ci.yml";

export function evaluateServiceTiers({
  manifest,
  pagesWorkflow,
  monitorWorkflow,
  ciWorkflow,
}) {
  const errors = [];

  if (manifest?.schema !== "cityscroll.service_tiers.v1") {
    errors.push(`Unexpected service-tiers schema: ${manifest?.schema || "(missing)"}`);
    return errors;
  }

  const tier1 = manifest.tiers?.tier1;
  const tier2 = manifest.tiers?.tier2;
  if (!tier1 || tier1.release_blocking !== true) {
    errors.push("Tier-1 service tier must declare release_blocking=true.");
  }
  if (!tier2 || tier2.release_blocking !== false) {
    errors.push("Tier-2 service tier must declare release_blocking=false.");
  }

  // 1. Pages deploy workflow must retain required Tier-1 checks.
  for (const required of tier1?.required_pages_deploy_checks || []) {
    if (!pagesWorkflow.includes(required)) {
      errors.push(`Pages deploy workflow is missing required Tier-1 check "${required}".`);
    }
  }

  // Pages live_url_smoke must skip Tier-2 meeting pin checks so retired meeting
  // datasets cannot block static deploys on *.pages.dev.
  if (!/live_url_smoke\.mjs[\s\S]{0,240}--base-url[\s\S]{0,240}--skip-meetings/.test(pagesWorkflow)) {
    errors.push('Pages deploy workflow must invoke tools/live_url_smoke.mjs with "--base-url" and "--skip-meetings".');
  }

  // 2. Pages deploy workflow must NOT hard-gate on Tier-2 smokes or upstream freshness.
  for (const forbidden of tier2?.forbidden_pages_deploy_blockers || []) {
    if (pagesWorkflow.includes(forbidden)) {
      errors.push(`Tier-2 / freshness blocker "${forbidden}" must not appear in ${PAGES_WORKFLOW_REL}.`);
    }
  }

  // 3. Dedicated observational Tier-2 monitor workflow must exist, never trigger on push/PR,
  //    and keep its checks non-blocking (continue-on-error: true).
  if (!monitorWorkflow) {
    errors.push(`Missing Tier-2 observational monitor workflow "${tier2?.monitor_workflow}".`);
  } else {
    if (/^\s+push:/m.test(monitorWorkflow) || /^\s+pull_request:/m.test(monitorWorkflow) || /^\s+merge_group:/m.test(monitorWorkflow)) {
      errors.push("Tier-2 monitor workflow must trigger only on schedule / workflow_dispatch, never push or pull_request.");
    }
    if (!/^\s+schedule:/m.test(monitorWorkflow) || !/^\s+workflow_dispatch:/m.test(monitorWorkflow)) {
      errors.push("Tier-2 monitor workflow must declare both schedule and workflow_dispatch triggers.");
    }
    if (!/continue-on-error:\s*true/.test(monitorWorkflow)) {
      errors.push("Tier-2 monitor workflow must mark observational steps continue-on-error: true.");
    }
    for (const monitored of tier2?.forbidden_pages_deploy_blockers || []) {
      if (!monitorWorkflow.includes(monitored)) {
        errors.push(`Tier-2 monitor workflow is missing demoted observational check "${monitored}".`);
      }
    }
  }

  // 4. CI must domain-scope Tier-2 browser shards and Tier-2 reading-level checks.
  for (const [shard, filterOutput] of Object.entries(tier2?.domain_scoped_ci_shards || {})) {
    if (!ciWorkflow.includes(`${filterOutput}:`)) {
      errors.push(`CI workflow is missing domain path filter "${filterOutput}" for Tier-2 shard "${shard}".`);
    }
    if (!ciWorkflow.includes(`needs.changes.outputs.${filterOutput}`)) {
      errors.push(`CI workflow must gate Tier-2 shard "${shard}" on needs.changes.outputs.${filterOutput}.`);
    }
  }
  for (const [toolPath, filterOutput] of Object.entries(tier2?.domain_scoped_reading_level_tools || {})) {
    if (!ciWorkflow.includes(`${filterOutput}:`)) {
      errors.push(`CI workflow is missing domain path filter "${filterOutput}" for "${toolPath}".`);
    }
    const toolLinePattern = new RegExp(`outputs\\.${filterOutput}[\\s\\S]{0,400}${toolPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
    if (!toolLinePattern.test(ciWorkflow)) {
      errors.push(`CI workflow must scope "${toolPath}" behind needs.changes.outputs.${filterOutput}.`);
    }
  }

  return errors;
}

export function runGuard(rootDir = REPO_ROOT) {
  const manifestPath = path.join(rootDir, MANIFEST_REL);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const pagesWorkflow = readFileSync(path.join(rootDir, PAGES_WORKFLOW_REL), "utf8");
  const ciWorkflow = readFileSync(path.join(rootDir, CI_WORKFLOW_REL), "utf8");
  const monitorRel = manifest.tiers?.tier2?.monitor_workflow || ".github/workflows/tier2-civic-monitor.yml";
  const monitorAbs = path.join(rootDir, monitorRel);
  const monitorWorkflow = existsSync(monitorAbs) ? readFileSync(monitorAbs, "utf8") : "";
  const errors = evaluateServiceTiers({ manifest, pagesWorkflow, monitorWorkflow, ciWorkflow });
  return { ok: errors.length === 0, errors, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ok, errors, manifest } = runGuard();
  if (!ok) {
    console.error("FAIL: tiered monorepo service contract violated:");
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `OK: tiered monorepo service contract verified (`
    + `${manifest.tiers.tier1.required_pages_deploy_checks.length} Tier-1 deploy gates, `
    + `${manifest.tiers.tier2.forbidden_pages_deploy_blockers.length} Tier-2 checks isolated to observational monitor).`,
  );
}
