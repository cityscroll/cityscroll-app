#!/usr/bin/env node

import { extractNamedJsonFromZip } from "./lib/zip_json.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FIRST_CLASS_REFRESH_ISSUE_MARKER = "<!-- cityscroll:first-class-refresh-health -->";
export const FIRST_CLASS_REFRESH_ISSUE_TITLE = "First-class dataset refresh needs attention";
export const FIRST_CLASS_REFRESH_FAILURE_THRESHOLD = 2;
export const FIRST_CLASS_REFRESH_STALE_HOURS = 36;

const completed = (run) => run?.status === "completed" && run?.conclusion;
const succeeded = (run) => run.conclusion === "success";

// Only a repair started after the latest scheduled attempt can attest to
// recovery. A failed manual experiment never increments the scheduled streak.
function eligibleRepair(run, latestScheduled, now, staleHours) {
  const started = Date.parse(run.created_at);
  const finished = Date.parse(run.updated_at);
  return run.event === "workflow_dispatch" && run.head_branch === "main"
    && completed(run) && succeeded(run)
    && started > Date.parse(latestScheduled?.created_at || "1970-01-01")
    && started <= finished && finished <= now && now - finished < staleHours * 3_600_000;
}

export function evaluateFirstClassRefreshHealth(runs, {
  asOf = new Date().toISOString(),
  failureThreshold = FIRST_CLASS_REFRESH_FAILURE_THRESHOLD,
  staleHours = FIRST_CLASS_REFRESH_STALE_HOURS,
} = {}) {
  const now = Date.parse(asOf);
  if (!Number.isFinite(now)) throw new Error("first-class refresh health requires a valid evaluation timestamp");
  const scheduled = [...(runs || [])]
    .filter((run) => run?.event === "schedule" && completed(run))
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
  const recovery = (runs || []).filter((run) => eligibleRepair(run, scheduled[0], now, staleHours)
    && run.display_title === "First-class dataset refresh (all)")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  const recentFailures = [];
  for (const run of scheduled) {
    if (recovery || succeeded(run)) break;
    recentFailures.push(run);
  }
  const lastSuccess = recovery || scheduled.find(succeeded) || null;
  const lastSuccessAt = lastSuccess?.updated_at || lastSuccess?.created_at || null;
  const successAgeHours = lastSuccessAt ? (now - Date.parse(lastSuccessAt)) / 3_600_000 : null;
  const failureStreak = recentFailures.length >= failureThreshold;
  const successOverdue = lastSuccessAt == null || successAgeHours >= staleHours;
  const reasons = [];
  if (failureStreak) reasons.push(`${recentFailures.length} consecutive scheduled runs failed`);
  if (successOverdue) reasons.push(lastSuccessAt
    ? `no successful scheduled run for ${Math.floor(successAgeHours)} hours`
    : "no successful scheduled run is visible");
  return {
    healthy: reasons.length === 0,
    reasons,
    consecutive_failures: recentFailures.length,
    recent_failures: recentFailures,
    last_success: lastSuccess,
    last_success_at: lastSuccessAt,
    success_age_hours: successAgeHours,
  };
}

function firstFailingStep(jobs) {
  for (const job of jobs || []) {
    const step = (job.steps || []).find((candidate) => candidate.conclusion === "failure");
    if (step) return `${job.name}: ${step.name}`;
    if (job.conclusion === "failure") return job.name;
  }
  return "Unavailable from the run jobs API";
}

// The structured receipt survives a failed acquisition even when the combined
// run history and publication steps never run. Publish identifiers only. CLI
// arguments, diagnostics and publisher payloads are not issue-safe.
function identifier(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,159}$/.test(value) ? value : "unknown";
}

export function refreshDiagnostics(receipt, rebuild, previous, annotate) {
  const valid = receipt?.schema === "cityscroll.first_class_refresh_receipt.v1" && Array.isArray(receipt.commands);
  const commands = valid ? receipt.commands : [];
  const steps = rebuild?.schema === "cityscroll.first_class_rebuild_receipt.v1" && Array.isArray(rebuild.steps)
    ? rebuild.steps : [];
  const failures = [];
  const blocked = new Set();
  const annotateFailure = (level, file, stage, output) => {
    if (typeof annotate === "function") annotate(`::${level} file=${file},title=${stage} failed::${output}`);
  };
  for (const row of commands) {
    const tool = identifier(row.command?.[1]);
    if (row.status === "failed") {
      const sources = (row.source_contract_ids || []).map(identifier).join(", ");
      const datasets = (row.artifact_paths || []).map(path => identifier(path).split("/").pop()).join(", ");
      const stage = identifier(row.kind);
      const output = datasets || "unknown";
      failures.push(`| ${output} | ${sources || "unknown"} | ${stage} | \`${tool}\` |`);
      annotateFailure(receipt.status === "partial" ? "warning" : "error", tool, stage, output);
    } else if (row.status === "skipped" && row.blocked_by) {
      blocked.add(tool);
    }
  }
  for (const row of steps) {
    if (row.status === "failed") {
      const output = identifier(row.id);
      const tool = identifier(row.tool);
      failures.push(`| ${output} | — | rebuild | \`${tool}\` |`);
      annotateFailure("error", tool, "rebuild", output);
    }
    if (row.status === "skipped" && row.skip_reason !== "visual_captures_skipped") blocked.add(identifier(row.id));
  }
  if (rebuild?.schema === "cityscroll.first_class_rebuild_receipt.v1") {
    for (const row of rebuild.verification?.families || []) {
      if (row.status === "failed") failures.push(`| ${identifier(row.family)} | — | verification | Test suite |`);
    }
  }
  const lines = [];
  if (!valid) lines.push("Refresh receipt unavailable. Check the failed job before assigning a dataset.");
  if (failures.length) {
    lines.push(`${failures.length} direct failure${failures.length === 1 ? "" : "s"}`, "",
      "| Affected output | Source | Stage | Failing command |", "| --- | --- | --- | --- |", ...failures);
  }
  if (valid && receipt.required_failure_paths?.length) {
    lines.push("", "Required outputs affected — " + receipt.required_failure_paths.map(identifier).join(", "));
  }
  if (valid && previous?.schema === receipt.schema && Array.isArray(previous.commands)) {
    const recovered = new Set();
    for (const old of previous.commands.filter(row => row.status === "failed")) {
      for (const path of old.artifact_paths || []) {
        const matching = commands.filter(row => row.kind === old.kind && row.command?.[1] === old.command?.[1]
          && row.artifact_paths?.includes(path));
        if (matching.length && matching.every(row => row.status === "succeeded")) {
          recovered.add(`${identifier(old.kind)} ${identifier(path)}`);
        }
      }
    }
    if (recovered.size) lines.push("", "Succeeded on retry — " + [...recovered].join(", "));
  }
  if (blocked.size) lines.push("", `Blocked downstream (${blocked.size}) — ${[...blocked].map(name => "\`" + name + "\`").join(", ")}`);
  return lines.join("\n");
}

async function loadReceipts(run, request) {
  try {
    const { artifacts } = await request("GET", `/actions/runs/${run.id}/artifacts?per_page=100`);
    const item = artifacts.find((a) => a.name === `first-class-refresh-receipts-${run.id}` && !a.expired);
    if (!item || !Number.isSafeInteger(item.id)) return {};
    const bytes = await request("GET", `/actions/artifacts/${item.id}/zip`);
    return {
      receipt: extractNamedJsonFromZip(bytes, ".artifacts/first-class-refresh-receipt.json"),
      rebuild: extractNamedJsonFromZip(bytes, ".artifacts/first-class-rebuild-receipt.json"),
    };
  } catch {
    // Expiry or a partial archive cannot prevent the health alert itself.
    return {};
  }
}

async function runDiagnostics([latest, previous], request) {
  const { receipt, rebuild } = await loadReceipts(latest, request);
  const prior = receipt && previous ? await loadReceipts(previous, request) : {};
  try {
    return refreshDiagnostics(receipt, rebuild, prior.receipt);
  } catch {
    return refreshDiagnostics(null);
  }
}

export function renderFirstClassRefreshIssue(evaluation, failures = []) {
  const latest = failures.find((item) => item.diagnostics);
  const detail = latest ? [
    `### Latest failed ${latest.run.event === "workflow_dispatch" ? "manual" : "scheduled"} [run ${latest.run.run_number}](${latest.run.html_url})`,
    latest.failingStep, latest.diagnostics,
  ].join("\n\n") : "";
  const scheduled = failures.filter(({ run }) => run.event === "schedule");
  const rows = scheduled.length
    ? scheduled.map(({ run, failingStep }) => `| [${run.run_number}](${run.html_url}) | ${run.conclusion} | ${failingStep} |`).join("\n")
    : "| — | — | No failed run is currently visible |";
  return `${FIRST_CLASS_REFRESH_ISSUE_MARKER}
The scheduled First-class dataset refresh is unhealthy.

- ${evaluation.reasons.join("\n- ")}
- Last successful scheduled run: ${evaluation.last_success?.html_url ? `[${evaluation.last_success.run_number}](${evaluation.last_success.html_url})` : "none visible"}

${detail ? detail + "\n\n" : ""}| Scheduled run | Conclusion | First failing step |
| --- | --- | --- |
${rows}

This issue is maintained automatically and will close after a successful scheduled refresh or a newer successful manual refresh of all tiers on main restores the health window.
`;
}

function managedIssue(issue) {
  return !issue?.pull_request && String(issue?.body || "").includes(FIRST_CLASS_REFRESH_ISSUE_MARKER);
}

/** Load every managed issue, not only the first page shared with open pull requests. */
export async function loadManagedFirstClassRefreshIssues(request) {
  const issues = [];
  for (let page = 1; ; page += 1) {
    const payload = await request("GET", `/issues?state=open&per_page=100&page=${page}`);
    issues.push(...payload.filter(managedIssue));
    if (payload.length < 100) return issues;
  }
}

function canonicalIssue(issues) {
  return [...issues].sort((left, right) => Number(right.number) - Number(left.number))[0] || null;
}

async function closeIssue(request, issue, body) {
  await request("PATCH", `/issues/${issue.number}`, { state: "closed", body });
}

export async function reconcileFirstClassRefreshIssue({
  evaluation,
  failures = [],
  openIssue = null,
  openIssues = null,
  request,
}) {
  const managedIssues = openIssues || (openIssue ? [openIssue] : []);
  const canonical = canonicalIssue(managedIssues);
  const duplicates = managedIssues.filter((issue) => issue.number !== canonical?.number);
  if (evaluation.healthy) {
    if (!canonical) return { action: "none" };
    const proof = evaluation.last_success;
    const trigger = proof?.event === "workflow_dispatch" ? "manual all-tier" : "scheduled";
    const link = proof?.html_url ? ` [run ${proof.run_number}](${proof.html_url})` : "";
    for (const issue of managedIssues) {
      await closeIssue(
        request,
        issue,
        `${issue.body || FIRST_CLASS_REFRESH_ISSUE_MARKER}\n\nRecovered after a successful ${trigger} refresh${link}.`,
      );
    }
    return {
      action: "closed",
      issue_number: canonical.number,
      closed_issue_numbers: managedIssues.map((issue) => issue.number),
    };
  }
  const body = renderFirstClassRefreshIssue(evaluation, failures);
  if (!canonical) {
    const issue = await request("POST", "/issues", { title: FIRST_CLASS_REFRESH_ISSUE_TITLE, body });
    return { action: "created", issue_number: issue.number };
  }
  let action = "unchanged";
  if (canonical.title !== FIRST_CLASS_REFRESH_ISSUE_TITLE || canonical.body !== body) {
    await request("PATCH", `/issues/${canonical.number}`, { title: FIRST_CLASS_REFRESH_ISSUE_TITLE, body });
    action = "updated";
  }
  for (const duplicate of duplicates) {
    await closeIssue(
      request,
      duplicate,
      `${duplicate.body || FIRST_CLASS_REFRESH_ISSUE_MARKER}\n\nSuperseded by #${canonical.number} after automated reconciliation found more than one open issue for this condition.`,
    );
  }
  return {
    action: duplicates.length && action === "unchanged" ? "deduplicated" : action,
    issue_number: canonical.number,
    duplicate_issue_numbers: duplicates.map((issue) => issue.number),
  };
}

// Dispatches already running when scoped titles shipped have no tier in
// the runs API. Accept only the runner's exact all-tier command preamble.
async function legacyAllTierRun(run, request) {
  const { jobs } = await request("GET", `/actions/runs/${run.id}/jobs?per_page=100`);
  const job = jobs.find((row) => row.name === "Refresh due first-class datasets" && succeeded(row));
  if (!job) return false;
  const logs = await request("GET", `/actions/jobs/${job.id}/logs`);
  if (!logs) return false;
  const lines = logs.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "");
  const step = lines.split("##[group]Run set -o pipefail").slice(1)
    .map((group) => group.split("##[endgroup]")[0])
    .find((group) => group.includes("node tools/first_class_refresh.mjs"));
  return /^tier="all"\r?\nnode tools\/first_class_refresh\.mjs "\$mode" --rail hosted --tier "\$tier"(?: --isolate-publication)?\r?$/m.test(step || "");
}

export async function checkFirstClassRefreshHealth({
  repository = process.env.GITHUB_REPOSITORY,
  token = process.env.GITHUB_TOKEN,
  apiUrl = process.env.GITHUB_API_URL || "https://api.github.com",
  asOf = new Date().toISOString(),
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  const prefix = `/repos/${repository}`;
  const request = async (method, path, body = null) => {
    const response = await fetchImpl(`${apiUrl}${prefix}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (path.endsWith("/logs")) return response.ok ? response.text() : null;
    if (!response.ok) throw new Error(`GitHub API ${method} ${path} failed: HTTP ${response.status}`);
    if (path.endsWith("/zip")) return response.arrayBuffer();
    return response.status === 204 ? null : response.json();
  };
  const runPayload = await request("GET", "/actions/workflows/first-class-refresh.yml/runs?event=schedule&per_page=50");
  const runs = runPayload.workflow_runs;
  let evaluation = evaluateFirstClassRefreshHealth(runs, { asOf });
  let manualFailures = [];
  if (!evaluation.healthy) {
    const dispatches = await request("GET", "/actions/workflows/first-class-refresh.yml/runs?event=workflow_dispatch&branch=main&per_page=50");
    const manual = dispatches.workflow_runs;
    manualFailures = manual.filter((run) => run.event === "workflow_dispatch" && run.head_branch === "main"
      && completed(run) && run.conclusion === "failure"
      && Date.parse(run.created_at) > Date.parse(evaluation.recent_failures[0]?.created_at || evaluation.last_success_at || "1970-01-01"))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    evaluation = evaluateFirstClassRefreshHealth([...runs, ...manual], { asOf });
    if (!evaluation.healthy) {
      const legacyCandidates = manual.filter((run) => run.display_title === "First-class dataset refresh"
        && eligibleRepair(run, evaluation.recent_failures[0] || evaluation.last_success, Date.parse(asOf), FIRST_CLASS_REFRESH_STALE_HOURS))
        .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
      let legacy = null;
      for (const candidate of legacyCandidates) {
        if (await legacyAllTierRun(candidate, request)) {
          legacy = candidate;
          break;
        }
      }
      if (legacy) {
        evaluation = evaluateFirstClassRefreshHealth([...runs, { ...legacy, display_title: "First-class dataset refresh (all)" }], { asOf });
        evaluation.last_success = legacy;
      }
    }
  }
  const failures = [];
  const recent = evaluation.recent_failures.slice(0, 5);
  if (!evaluation.healthy && manualFailures.length) recent.unshift(manualFailures[0]);
  for (const run of recent) {
    const jobs = await request("GET", `/actions/runs/${run.id}/jobs?per_page=100`);
    const diagnostics = run === recent[0] ? await runDiagnostics([run, manualFailures[1] || recent[1]], request) : null;
    failures.push({ run, failingStep: firstFailingStep(jobs.jobs), diagnostics });
  }
  const openIssues = await loadManagedFirstClassRefreshIssues(request);
  return reconcileFirstClassRefreshIssue({
    evaluation,
    failures,
    openIssues,
    request: (method, path, body) => request(method, path, body),
  });
}

async function main() {
  const result = await checkFirstClassRefreshHealth();
  console.log(`first-class refresh health: ${result.action}${result.issue_number ? ` issue=${result.issue_number}` : ""}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
