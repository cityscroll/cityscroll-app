#!/usr/bin/env node
// Structured terminal evidence for a worker-deploy queue catch-up.
//
// GitHub cancels a pending run in a concurrency group when a newer run arrives,
// even when cancel-in-progress is false. A cancelled or queued run, a stale
// receipt, a failing canary, partial publication, or an unchanged older healthy
// commit is not a new live release. A later commit counts only when ancestry
// shows it contains the waiting commits and both required deployment boundaries
// plus live health name that same production commit.

import {
  CLOUDFLARE_PAGES_BOUNDARY,
  CLOUDFLARE_WORKER_BOUNDARY,
  evaluateDeploymentHealthReceipt,
} from "./deployment_health_receipt.mjs";

export const RELEASE_CATCHUP_PROOF_SCHEMA = "cityscroll.release-catchup-proof.v1";

// Same public Checkbook anchor as worker/src/checkbook_lifecycle.mjs
// (EMMONS_CHECKBOOK_ANCHOR). Kept as literals so this proof does not load the
// Worker graph.
export const REQUIRED_EXACT_IDENTIFIERS = Object.freeze([
  "CT107120258801626",
  "07124E0044001",
]);

export const REQUIRED_DEPLOYMENT_ROLES = Object.freeze([
  "worker_deploy",
  "pages_deploy",
  "live_smoke",
]);

const SUCCESS = new Set(["success", "succeeded", "pass", "passed"]);
const CANCELLED = new Set(["cancelled", "canceled"]);
const QUEUED = new Set(["queued", "pending", "waiting"]);
const HARD_STOP = new Set(["failure", "failed", "timed_out", "startup_failure"]);

function sha(value) {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

function time(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : null;
}

function parentsOf(ancestry, commit) {
  const row = ancestry?.[commit];
  if (Array.isArray(row)) return row.map(sha).filter(Boolean);
  if (Array.isArray(row?.parents)) return row.parents.map(sha).filter(Boolean);
  return [];
}

export function commitContains(ancestry, descendant, ancestor) {
  const start = sha(descendant);
  const target = sha(ancestor);
  if (!start || !target) return false;
  if (start === target) return true;
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const current = stack.pop();
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const parent of parentsOf(ancestry, current)) {
      if (!seen.has(parent)) stack.push(parent);
    }
  }
  return false;
}

function jobConclusion(run, role) {
  const jobs = Array.isArray(run?.jobs) ? run.jobs : [];
  const job = jobs.find((row) => row?.role === role);
  if (!job) return null;
  return String(job.conclusion || "").toLowerCase();
}

function laterRunExists(run, runs) {
  const created = time(run?.created_at);
  return runs.some((other) => {
    if (other === run || String(other?.id) === String(run?.id)) return false;
    const otherCreated = time(other?.created_at);
    return created != null && otherCreated != null && otherCreated > created;
  });
}

function exactIdentifierFindings(liveHealth) {
  const observed = liveHealth?.exact_identifiers || {};
  return REQUIRED_EXACT_IDENTIFIERS.filter((id) => !SUCCESS.has(String(observed[id] || "").toLowerCase()))
    .map((id) => `exact identifier ${id} is not a successful live probe`);
}

function receiptFindings(receipts, commit) {
  const findings = [];
  for (const boundary of [CLOUDFLARE_PAGES_BOUNDARY, CLOUDFLARE_WORKER_BOUNDARY]) {
    const matches = (receipts || []).filter((row) => row?.boundary === boundary);
    const receipt = matches.find((row) => sha(row?.merged_source_sha) === commit);
    if (!receipt) {
      findings.push(`${boundary} deployment-health receipt for ${commit} is missing or stale`);
      continue;
    }
    const evaluated = evaluateDeploymentHealthReceipt(receipt, { expectedMergedSourceSha: commit });
    if (!evaluated.verifiable) {
      findings.push(...evaluated.findings.map((finding) => `${boundary}: ${finding}`));
    }
  }
  return findings;
}

function classifyRun(run, context) {
  const commit = sha(run?.head_sha || run?.sha);
  const conclusion = String(run?.conclusion || "").toLowerCase();
  const status = String(run?.status || "").toLowerCase();
  const base = {
    id: run?.id == null ? null : String(run.id),
    head_sha: commit,
    counts_as_new_live_release: false,
    findings: [],
  };
  if (!commit) return { ...base, terminal: "incomplete", findings: ["run has no commit"] };
  if (QUEUED.has(conclusion) || QUEUED.has(status)) {
    return { ...base, terminal: "queued", findings: ["queued job is not a live release"] };
  }
  if (CANCELLED.has(conclusion)) {
    const superseded = laterRunExists(run, context.runs);
    return {
      ...base,
      terminal: superseded ? "superseded" : "stopped",
      findings: [superseded
        ? "cancelled run is not a live release"
        : "cancelled run stopped without a newer run"],
    };
  }
  if (HARD_STOP.has(conclusion)) {
    return { ...base, terminal: "stopped", findings: [`run conclusion ${conclusion} stopped the release`] };
  }
  if (!SUCCESS.has(conclusion)) {
    return { ...base, terminal: "incomplete", findings: [`run conclusion ${conclusion || "missing"} is not success`] };
  }

  const findings = [];
  for (const role of REQUIRED_DEPLOYMENT_ROLES) {
    if (!SUCCESS.has(jobConclusion(run, role) || "")) findings.push(`required job ${role} did not succeed`);
  }
  const canary = jobConclusion(run, "canary");
  if (canary && canary !== "skipped" && !SUCCESS.has(canary)) findings.push("failing canary is not a live release");
  const data = jobConclusion(run, "data_publication");
  if (data === "partial") findings.push("partially published data is not a live release");
  else if (!SUCCESS.has(data || "")) findings.push("data publication did not succeed");

  const liveCommit = sha(context.liveHealth?.commit || context.liveHealth?.production_commit);
  const liveOk = liveCommit === commit && SUCCESS.has(String(context.liveHealth?.status || "").toLowerCase());
  if (!liveOk) findings.push("live health is not correlated to this production commit");
  if (liveOk) findings.push(...exactIdentifierFindings(context.liveHealth));
  const receipts = receiptFindings(context.receipts, commit);
  findings.push(...receipts);

  if (findings.length === 0 && context.priorProductionSha && commit === context.priorProductionSha) {
    return {
      ...base,
      terminal: "older-healthy",
      findings: ["unchanged older healthy commit is not a new live release"],
    };
  }
  if (findings.length === 0) {
    return { ...base, terminal: "recovered", counts_as_new_live_release: true, findings: [] };
  }
  const terminal = receipts.length && findings.every((finding) => receipts.includes(finding) || /live health|exact identifier/.test(finding))
    ? "stale"
    : "incomplete";
  return { ...base, terminal, findings };
}

export function proveReleaseCatchup({
  headSha,
  priorProductionSha = null,
  ancestry = {},
  runs = [],
  receipts = [],
  liveHealth = null,
  observedAt,
} = {}) {
  const head = sha(headSha);
  const prior = sha(priorProductionSha);
  const list = Array.isArray(runs) ? runs : [];
  const classified = list.map((run) => classifyRun(run, {
    runs: list,
    liveHealth,
    receipts,
    priorProductionSha: prior,
  }));

  const covering = classified.filter((row) => (
    row.counts_as_new_live_release
    && head
    && commitContains(ancestry, row.head_sha, head)
  ));
  const coveringCommit = covering.length === 1
    ? covering[0].head_sha
    : covering.map((row) => row.head_sha).find((commit) => covering.every((row) => commitContains(ancestry, commit, row.head_sha)))
      || null;

  const queueVictims = classified.filter((row) => ["superseded", "stopped", "queued"].includes(row.terminal));
  const covered = [];
  const uncovered = [];
  for (const row of queueVictims) {
    if (row.head_sha && coveringCommit && commitContains(ancestry, coveringCommit, row.head_sha) && row.head_sha !== coveringCommit) {
      covered.push(row.head_sha);
    } else if (row.head_sha) uncovered.push(row.head_sha);
  }

  const headRun = classified.find((row) => row.head_sha === head);
  let status = "incomplete";
  if (coveringCommit) status = "recovered";
  else if (headRun?.terminal === "stopped") status = "stopped";
  else if (headRun?.terminal === "superseded" || (!headRun && classified.some((row) => row.terminal === "superseded"))) status = "superseded";
  else if (classified.some((row) => row.terminal === "stopped")) status = "stopped";

  const findings = [];
  if (!head) findings.push("head commit is missing or invalid");
  if (!observedAt || !Number.isFinite(Date.parse(observedAt))) findings.push("observed_at is missing or invalid");
  if (!coveringCommit && classified.some((row) => row.terminal === "older-healthy")) {
    findings.push("unchanged older healthy commit is not a new live release");
  }
  for (const row of classified) {
    if (row.head_sha === head || row.terminal === "older-healthy") findings.push(...row.findings);
  }
  if (coveringCommit) {
    const skipped = classified
      .filter((row) => row.head_sha && row.head_sha !== coveringCommit && !commitContains(ancestry, coveringCommit, row.head_sha))
      .map((row) => row.head_sha);
    if (skipped.length) findings.push("a successful commit that is not an ancestor of the candidate does not cover it");
  }

  const uniqueFindings = [...new Set(findings)];
  return {
    schema: RELEASE_CATCHUP_PROOF_SCHEMA,
    status,
    new_live_release: Boolean(coveringCommit),
    head_sha: head,
    prior_production_sha: prior,
    production_commit: coveringCommit || sha(liveHealth?.commit || liveHealth?.production_commit) || prior,
    covering_commit: coveringCommit,
    covered_commits: [...new Set(covered)],
    uncovered_commits: [...new Set(uncovered)],
    runs: classified,
    required_exact_identifiers: [...REQUIRED_EXACT_IDENTIFIERS],
    findings: coveringCommit
      ? uniqueFindings.filter((finding) => finding.startsWith("a successful commit"))
      : uniqueFindings,
    observed_at: observedAt || null,
    reason: coveringCommit
      ? `covering descendant ${coveringCommit} has successful required deployment jobs and live health on that commit`
      : (uniqueFindings[0] || "no covering descendant is proven"),
  };
}
