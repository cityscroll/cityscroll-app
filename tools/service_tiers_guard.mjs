#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  normalizedExecutables,
  parseWorkflowText,
} from "./check_github_workflows_yaml.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_REL = "architecture/service-tiers.json";
const PAGES_WORKFLOW_REL = ".github/workflows/deploy-cloudflare-pages.yml";
const CI_WORKFLOW_REL = ".github/workflows/ci.yml";

export function parseWorkflow(text, filename = "<workflow>") {
  return parseWorkflowText(text, { filename })[0];
}

export function workflowSteps(workflow) {
  return Object.entries(workflow?.jobs || {}).flatMap(([jobId, job]) => (
    (job?.steps || []).map((step) => ({ ...step, jobId }))
  ));
}

export function executableArgvs(step) {
  if (typeof step?.run !== "string") return [];
  try {
    return normalizedExecutables(step.run).filter((argv) => argv[0] && !argv[0].startsWith("#"));
  } catch {
    return [];
  }
}

export function stepsInvoking(workflow, executablePath) {
  return workflowSteps(workflow).filter((step) => (
    executableArgvs(step).some((argv) => argv.includes(executablePath))
  ));
}

export function workflowUsesAction(workflow, action) {
  return workflowSteps(workflow).some((step) => step.uses === action);
}

function pathFilters(ciWorkflow) {
  const filterStep = workflowSteps(ciWorkflow).find((step) => step.uses === "dorny/paths-filter@v3");
  const source = filterStep?.with?.filters;
  if (typeof source !== "string") return {};
  return parseWorkflow(source, `${CI_WORKFLOW_REL}#paths-filter`);
}

function outputIsForwarded(ciWorkflow, output) {
  return Object.values(ciWorkflow?.jobs?.changes?.outputs || []).includes(
    "${{ steps.filter.outputs." + output + " }}",
  );
}

function enabled(condition) {
  return condition === undefined || condition === true || condition === "always()" || condition === "success()";
}

// Match the controlling shell test, not comments or skip diagnostics that also name the output.
function gatesCommand(step, output, command) {
  const lines = (step?.run || "").split("\n").map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const predicate = 'if [ "${{ needs.changes.outputs.' + output + ' }}" ';
  return lines.some((line, i) => command
    ? line.startsWith(predicate + '= "true" ]') && lines[i + 1]?.startsWith("node " + command + " ")
    : line === predicate + '!= "true" ]; then' && lines[i + 1] === "run=false");
}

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

  const smoke = pagesWorkflow?.jobs?.smoke;
  const deploy = pagesWorkflow?.jobs?.deploy;
  const afterDeploy = [smoke?.needs].flat().includes("deploy") && deploy && enabled(deploy.if)
    && enabled(smoke.if) && !smoke["continue-on-error"] && !deploy["continue-on-error"];
  for (const required of tier1?.required_pages_deploy_checks || []) {
    const steps = stepsInvoking(pagesWorkflow, required);
    if (!afterDeploy || !steps.some((step) => step.jobId === "smoke" && !step["continue-on-error"]
      && (enabled(step.if) || step.if === "needs.deploy.outputs.is_preview != 'true'"))) {
      errors.push(`Pages deploy workflow is missing blocking Tier-1 check "${required}".`);
    }
  }

  const liveSmoke = stepsInvoking(pagesWorkflow, "tools/live_url_smoke.mjs");
  if (!liveSmoke.some((step) => executableArgvs(step).some((argv) => (
    argv.includes("--base-url") && argv.includes("--skip-meetings")
  )))) {
    errors.push('Pages deploy workflow must invoke tools/live_url_smoke.mjs with "--base-url" and "--skip-meetings".');
  }

  for (const forbidden of tier2?.forbidden_pages_deploy_blockers || []) {
    if (stepsInvoking(pagesWorkflow, forbidden).length) {
      errors.push(`Tier-2 / freshness blocker "${forbidden}" must not execute in ${PAGES_WORKFLOW_REL}.`);
    }
  }

  if (!monitorWorkflow) {
    errors.push(`Missing Tier-2 observational monitor workflow "${tier2?.monitor_workflow}".`);
  } else {
    const triggers = Object.keys(monitorWorkflow.on || {}).sort();
    if (triggers.some((trigger) => ["push", "pull_request", "merge_group"].includes(trigger))) {
      errors.push("Tier-2 monitor workflow must trigger only on schedule / workflow_dispatch, never push or pull_request.");
    }
    if (!triggers.includes("schedule") || !triggers.includes("workflow_dispatch")) {
      errors.push("Tier-2 monitor workflow must declare both schedule and workflow_dispatch triggers.");
    }
    for (const monitored of tier2?.forbidden_pages_deploy_blockers || []) {
      const steps = stepsInvoking(monitorWorkflow, monitored);
      if (!steps.some((step) => enabled(step.if) && enabled(monitorWorkflow.jobs[step.jobId].if))) {
        errors.push(`Tier-2 monitor workflow is missing demoted observational check "${monitored}".`);
      } else if (steps.some((step) => step["continue-on-error"] !== true)) {
        errors.push(`Tier-2 monitor check "${monitored}" must set continue-on-error: true on its executable step.`);
      }
    }
  }

  const filters = pathFilters(ciWorkflow);
  const scopeStep = workflowSteps(ciWorkflow).find((step) => step.id === "scope");
  for (const [shard, filterOutput] of Object.entries(tier2?.domain_scoped_ci_shards || {})) {
    if (!Array.isArray(filters[filterOutput]) || !filters[filterOutput].length || !outputIsForwarded(ciWorkflow, filterOutput)) {
      errors.push(`CI workflow is missing domain path filter "${filterOutput}" for Tier-2 shard "${shard}".`);
    }
    if (!enabled(scopeStep?.if) || !gatesCommand(scopeStep, filterOutput)) {
      errors.push(`CI workflow must gate Tier-2 shard "${shard}" on needs.changes.outputs.${filterOutput}.`);
    }
  }
  for (const [toolPath, filterOutput] of Object.entries(tier2?.domain_scoped_reading_level_tools || {})) {
    if (!Array.isArray(filters[filterOutput]) || !filters[filterOutput].length || !outputIsForwarded(ciWorkflow, filterOutput)) {
      errors.push(`CI workflow is missing domain path filter "${filterOutput}" for "${toolPath}".`);
    }
    const steps = stepsInvoking(ciWorkflow, toolPath);
    if (!steps.length || !steps.every((step) => gatesCommand(step, filterOutput, toolPath))) {
      errors.push(`CI workflow must scope "${toolPath}" behind needs.changes.outputs.${filterOutput}.`);
    }
  }

  return errors;
}

export function runGuard(rootDir = REPO_ROOT) {
  const manifestPath = path.join(rootDir, MANIFEST_REL);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const pagesWorkflow = parseWorkflow(
    readFileSync(path.join(rootDir, PAGES_WORKFLOW_REL), "utf8"),
    PAGES_WORKFLOW_REL,
  );
  const ciWorkflow = parseWorkflow(
    readFileSync(path.join(rootDir, CI_WORKFLOW_REL), "utf8"),
    CI_WORKFLOW_REL,
  );
  const monitorRel = manifest.tiers?.tier2?.monitor_workflow || ".github/workflows/tier2-civic-monitor.yml";
  const monitorAbs = path.join(rootDir, monitorRel);
  const monitorWorkflow = existsSync(monitorAbs)
    ? parseWorkflow(readFileSync(monitorAbs, "utf8"), monitorRel)
    : null;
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
