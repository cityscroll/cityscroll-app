#!/usr/bin/env node
// Consume a verified retirement decision before any hosted schedule is skipped.
// A pull-request checkout never deactivates a trigger. Missing or rejected
// evidence leaves the shipped schedules and writers exactly as they are.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadManifest, DEFAULT_MANIFEST_PATH } from "./refresh_owner_epoch.mjs";

export const SCHEMA = "cityscroll.schedule_retirement.v1";
export const DECISION_SCHEMA = "cityscroll.retirement_decision.v1";
export const ROLLBACK_SCHEMA = "cityscroll.schedule_retirement_rollback.v1";
export const JOURNAL_SCHEMA = "cityscroll.schedule_retirement_journal.v1";
export const ROLLBACK_VERSION = 1;
export const SUPERSEDED_TRIGGERS = Object.freeze(["hosted-all-tier", "warehouse-data-pr"]);
// The environment variable each caller uses to name the decision file. The
// hosted workflow fills it from a repository variable and the warehouse tail
// from the orchestrator's environment. Unset keeps every schedule.
export const DECISION_ENV = "CITYSCROLL_RETIREMENT_DECISION";
// Each gate caller names its surface. A surface is skipped only when the plan
// removes that surface's own trigger.
export const SURFACE_TRIGGERS = Object.freeze({
  hosted: "hosted-all-tier",
  warehouse: "warehouse-data-pr",
});
const SURFACE_LABELS = Object.freeze({
  hosted: "hosted refresh",
  warehouse: "warehouse data pull request",
});
// Runner events that check out proposed code. A decision read under one of
// them is evaluated as a pull-request workspace whatever the file declares.
const PROPOSED_CODE_EVENTS = new Set(["pull_request", "pull_request_target", "merge_group"]);
export const VERIFY_COMMANDS = Object.freeze([
  "node --test test/schedule_retirement.test.mjs",
  "node tools/schedule_retirement.mjs --verify",
]);
export const REVERSAL_COMMANDS = Object.freeze([
  "node tools/schedule_retirement.mjs reversal",
  "git revert HEAD",
]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function stamp(value) {
  const ms = Date.parse(value);
  return typeof value === "string" && Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

export function inertRollback() {
  return {
    schema: ROLLBACK_SCHEMA,
    version: ROLLBACK_VERSION,
    inert: true,
    apply: false,
    schedules: "unchanged",
    commands: [...REVERSAL_COMMANDS],
  };
}

function shell(extra) {
  return {
    schema: SCHEMA,
    ok: false,
    deactivate: false,
    applied: false,
    writes: false,
    schedules: "unchanged",
    removed: [],
    preservedJobs: [],
    cohortWrites: [],
    readback: "operational",
    rollback: inertRollback(),
    condition: null,
    ...extra,
  };
}

export function applicablePairs(manifest) {
  const loaded = loadManifest(manifest);
  const pairs = [];
  for (const clock of loaded.schedules) {
    if (clock.kind === "workflow_dispatch") continue;
    if (clock.status !== "unchanged") continue;
    const groups = loaded.members
      .filter((member) => (member.schedule_ids || []).includes(clock.id))
      .map((member) => member.id);
    for (const group of groups) pairs.push({ clock: clock.id, group });
  }
  return pairs;
}

function executionOk(row, now) {
  if (!row || row.admission !== "scheduled") return "manual_only";
  if (row.pending === true || row.status === "pending" || row.initial === true) return "pending_initial";
  if (row.status === "missed" || row.missed === true) return "missed_interval";
  if (row.status !== "completed" || row.installed !== true || row.source !== "installed") return "not_installed";
  if (row.fixture === true || row.merge === true) return "not_installed";
  const until = stamp(row.authorized_until);
  if (!Number.isFinite(until) || until <= now || row.authorization === "stale") return "stale_authorization";
  if (typeof row.writer !== "string" || !row.writer) return "duplicate_writers";
  if (Array.isArray(row.writers) && row.writers.length !== 1) return "duplicate_writers";
  return null;
}

function bindExecutions(pairs, executions, now) {
  if (!Array.isArray(executions) || executions.length === 0) return "missing_execution";
  for (const pair of pairs) {
    const matches = executions.filter((row) => row?.clock === pair.clock && row?.group === pair.group);
    if (!matches.length) return "missing_execution";
    const scheduled = matches.filter((row) => row.admission === "scheduled");
    if (!scheduled.length) {
      if (matches.every((row) => row.delivery === "healthy")) return "manual_only";
      return "manual_only";
    }
    if (scheduled.length !== 1) return "double_fire";
    const problem = executionOk(scheduled[0], now);
    if (problem) return problem;
  }
  return null;
}

function productionOk(production) {
  if (!production || production.workflow !== "present") return "workflow_unverified";
  if (production.installed !== true) return "not_installed";
  if (production.fires !== 1) return production.fires > 1 ? "double_fire" : "pending_initial";
  if (production.dataOnlyAppDeploy === true) return "data_only_deploy";
  if (production.receiptsVerified !== true) return "receipts_unverified";
  if (typeof production.revision !== "string" || !production.revision) return "receipts_unverified";
  return null;
}

function provenWrites(cohorts) {
  if (!Array.isArray(cohorts)) return { ok: false, condition: "missing_cohort", writes: [] };
  const writes = [];
  for (const cohort of cohorts) {
    if (!cohort || typeof cohort.id !== "string") return { ok: false, condition: "missing_cohort", writes: [] };
    if (cohort.proven !== true) continue;
    if (typeof cohort.hook !== "string" || !cohort.hook) return { ok: false, condition: "missing_hook", writes: [] };
    if (typeof cohort.dataPrPath !== "string" || !cohort.dataPrPath) return { ok: false, condition: "missing_data_pr", writes: [] };
    writes.push({ id: cohort.id, hook: cohort.hook, dataPrPath: cohort.dataPrPath });
  }
  if (!writes.length) return { ok: false, condition: "missing_cohort", writes: [] };
  return { ok: true, condition: null, writes };
}

export function planRetirement(input = {}, manifest = null) {
  const loaded = manifest || JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, "utf8"));
  const pairs = applicablePairs(loaded);
  const preservedJobs = Array.isArray(input.jobs)
    ? input.jobs.filter((job) => job && !SUPERSEDED_TRIGGERS.includes(job.id)).map((job) => job.id)
    : [];
  const base = shell({ preservedJobs, pairs });
  if (input.workspace === "pull_request" || input.workspace === "ci") {
    return { ...base, condition: "pr_workspace" };
  }
  if (input.apply === true && input.workspace !== "deployed") {
    return { ...base, condition: "pr_workspace" };
  }
  const decision = input.decision;
  if (!decision || decision.schema !== DECISION_SCHEMA) return { ...base, condition: "missing_decision" };
  if (decision.ok !== true || decision.ready !== true || decision.resumed !== true) {
    return { ...base, condition: decision.condition || "decision_blocked" };
  }
  if (decision.retires !== false || decision.applied !== false || decision.writes !== false) {
    return { ...base, condition: "decision_mutates" };
  }
  if (!Number.isInteger(input.attempt) || input.attempt < 1) return { ...base, condition: "bad_attempt" };
  if (input.retryPending === true) return { ...base, condition: "retry_pending" };
  const now = stamp(input.asOf);
  if (!Number.isFinite(now)) return { ...base, condition: "stale_authorization" };
  const bound = bindExecutions(pairs, input.executions, now);
  if (bound) return { ...base, condition: bound };
  const cohorts = provenWrites(input.cohorts);
  if (!cohorts.ok) return { ...base, condition: cohorts.condition };
  const deployed = productionOk(input.production);
  if (deployed) return { ...base, condition: deployed };
  if (input.workspace !== "deployed") return { ...base, condition: "not_deployed" };
  return {
    ...base,
    ok: true,
    deactivate: true,
    condition: null,
    removed: [...SUPERSEDED_TRIGGERS],
    cohortWrites: cohorts.writes,
    status: input.attempt > 1 ? "retried" : "retired",
    revision: input.production.revision,
  };
}

export function journal(plan) {
  return {
    schema: JOURNAL_SCHEMA,
    handoff: plan?.deactivate === true
      ? "deactivation authorized for the deployed service"
      : "defaults retained",
    reversal: [...REVERSAL_COMMANDS],
    verify: [...VERIFY_COMMANDS],
    condition: plan?.condition || null,
    revision: plan?.revision || null,
    removed: plan?.removed || [],
    cohortWrites: plan?.cohortWrites || [],
  };
}

export function reverseRetirement(plan, { fence, workspace } = {}) {
  const rollback = inertRollback();
  if (workspace === "pull_request" || workspace === "ci" || workspace !== "deployed") {
    return { ...rollback, ok: false, condition: "pr_workspace" };
  }
  if (!fence || fence.held !== true || typeof fence.writer !== "string" || fence.writer !== fence.expected) {
    return { ...rollback, ok: false, condition: "writer_fence" };
  }
  if (fence.epoch !== ROLLBACK_VERSION || plan?.rollback?.version !== ROLLBACK_VERSION) {
    return { ...rollback, ok: false, condition: "writer_fence" };
  }
  return {
    ...rollback,
    ok: true,
    condition: null,
    handoff: "reversal journaled; schedules stay unchanged until a fenced writer applies them",
  };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function flagValue(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return typeof value === "string" && !value.startsWith("--") ? value : "";
}

// Decide whether one surface's schedule is skipped. Every path that cannot
// prove a verified deployed retirement returns deactivate false: no decision
// named, a blank path, an unknown surface, an unreadable or malformed file, a
// pull-request workspace, or a plan that does not remove this surface's
// trigger. A warning is returned only when a named decision could not be
// evaluated, so a quiet default stays quiet.
export function evaluateWorkflowGate({ args = [], env = {}, read = readJson, root = ROOT } = {}) {
  const requested = flagValue(args, "--surface");
  const surface = requested === undefined ? "hosted" : requested;
  const label = SURFACE_LABELS[surface] || "schedule";
  const named = flagValue(args, "--decision");
  const decisionPath = String(named === undefined ? env[DECISION_ENV] ?? "" : named).trim();
  const retained = (extra = {}) => ({ deactivate: false, surface, plan: null, warning: null, ...extra });
  if (!decisionPath) return retained();
  const trigger = Object.hasOwn(SURFACE_TRIGGERS, surface) ? SURFACE_TRIGGERS[surface] : null;
  if (!trigger) {
    return retained({ warning: `unknown surface; ${label} stays scheduled (${surface || "none named"})` });
  }
  try {
    const input = read(path.resolve(root, decisionPath));
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("decision is not an object");
    if (input.workspace == null || PROPOSED_CODE_EVENTS.has(env.GITHUB_EVENT_NAME)) input.workspace = "pull_request";
    const plan = planRetirement(input);
    return retained({
      plan,
      deactivate: plan.deactivate === true && Array.isArray(plan.removed) && plan.removed.includes(trigger),
    });
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "invalid decision";
    return retained({ warning: `evaluation failed; ${label} stays scheduled (${detail})` });
  }
}

function emitDeactivate(value) {
  const line = `deactivate=${value ? "true" : "false"}`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
  process.stdout.write(`${line}\n`);
}

function warnEvaluation(message) {
  const text = String(message).replace(/[\r\n]+/g, " ");
  process.stderr.write(`::warning title=Schedule retirement gate::${text}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Schedule retirement gate: ${text}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes("--apply") && !args.includes("--decision")) {
    emitDeactivate(false);
    console.error(JSON.stringify(journal(shell({ condition: "pr_workspace" }))));
    process.exitCode = 0;
  } else if (args[0] === "reversal" || args.includes("reversal")) {
    for (const line of REVERSAL_COMMANDS) console.log(line);
  } else if (args.includes("--verify")) {
    for (const line of VERIFY_COMMANDS) console.log(line);
  } else if (args.includes("--workflow-gate")) {
    const gate = evaluateWorkflowGate({ args, env: process.env });
    if (gate.plan) console.error(JSON.stringify(journal(gate.plan)));
    if (gate.warning) warnEvaluation(gate.warning);
    emitDeactivate(gate.deactivate);
    process.exitCode = 0;
  } else {
    console.log(JSON.stringify(shell({ status: "inert", readback: "operational" })));
  }
}
