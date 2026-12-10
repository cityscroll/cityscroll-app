#!/usr/bin/env node
/**
 * Dedicated merge-queue throughput, runner-starvation, and critical-path audit.
 *
 * Measures over a rolling window (default 24h):
 *   - Merge throughput (merged PRs, merges/hour, lands per merge_group CI build)
 *   - Automation PR share of merge traffic
 *   - Merge-group CI wall-clock p50/p95/max and timeout-breach / cancellation rates
 *   - Runner starvation (sum of job queue-wait minutes vs sum of job execution minutes)
 *   - Checkout overhead and slowest critical-path jobs
 *   - Live merge-queue depth and oldest enqueued entry age
 *
 * Usage:
 *   node tools/merge_queue_audit.mjs --hours 24 --sample-runs 10 \
 *     --json-out /tmp/mq-audit.json --markdown-out /tmp/mq-audit.md
 *
 * Pure computation helpers are exported so unit tests exercise the audit logic
 * deterministically without network calls.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY_PATH = path.join(ROOT, "tools", "merge_queue_policy.json");

export const DEFAULT_WINDOW_HOURS = 24;
export const DEFAULT_SAMPLE_RUNS = 10;
export const DEFAULT_TIMEOUT_MINUTES = 60;
export const AUTOMATION_HEAD_PREFIXES = ["automation/", "data/"];

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return null;
  const clamped = Math.max(0, Math.min(1, p));
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(clamped * sortedValues.length) - 1),
  );
  return sortedValues[index];
}

function parseIsoMs(value) {
  if (!value) return NaN;
  return Date.parse(value);
}

export function isAutomationPullRequest(pr) {
  const head = String(pr?.headRefName || pr?.head?.ref || "");
  if (AUTOMATION_HEAD_PREFIXES.some((prefix) => head.startsWith(prefix))) {
    return true;
  }
  const title = String(pr?.title || "");
  return /^Record a Near You synthetic field-vitals probe slot\b/i.test(title)
    || /^Refresh citywide address index\b/i.test(title)
    || /^Record the scheduled connected-history cycle\b/i.test(title);
}

/**
 * Compute per-job queue wait, execution time, and checkout overhead from GitHub
 * Actions job objects for a sample of completed merge_group CI runs.
 */
export function summarizeJobTimings(sampledRunJobs = []) {
  const perJob = new Map();
  let runCount = 0;
  let totalNonSkippedJobs = 0;
  let totalWaitMin = 0;
  let totalExecMin = 0;
  let totalCheckoutExecMin = 0;

  for (const runJobs of sampledRunJobs) {
    const nonSkipped = (runJobs || []).filter(
      (job) => job && job.conclusion !== "skipped" && job.started_at && job.completed_at,
    );
    if (!nonSkipped.length) continue;
    runCount += 1;
    totalNonSkippedJobs += nonSkipped.length;

    for (const job of nonSkipped) {
      const createdMs = parseIsoMs(job.created_at);
      const startedMs = parseIsoMs(job.started_at);
      const completedMs = parseIsoMs(job.completed_at);
      const waitMin = Number.isFinite(createdMs) && Number.isFinite(startedMs)
        ? Math.max(0, (startedMs - createdMs) / 60000)
        : 0;
      const execMin = Number.isFinite(startedMs) && Number.isFinite(completedMs)
        ? Math.max(0, (completedMs - startedMs) / 60000)
        : 0;
      totalWaitMin += waitMin;
      totalExecMin += execMin;

      let checkoutMin = 0;
      for (const step of job.steps || []) {
        if (!step?.name || !/checkout/i.test(step.name)) continue;
        const s0 = parseIsoMs(step.started_at);
        const s1 = parseIsoMs(step.completed_at);
        if (Number.isFinite(s0) && Number.isFinite(s1)) {
          checkoutMin += Math.max(0, (s1 - s0) / 60000);
        }
      }
      totalCheckoutExecMin += checkoutMin;

      const entry = perJob.get(job.name) || { waits: [], execs: [], checkouts: [] };
      entry.waits.push(waitMin);
      entry.execs.push(execMin);
      entry.checkouts.push(checkoutMin);
      perJob.set(job.name, entry);
    }
  }

  const avgJobsPerRun = runCount ? round1(totalNonSkippedJobs / runCount) : null;
  const avgSumWaitMin = runCount ? round1(totalWaitMin / runCount) : null;
  const avgSumExecMin = runCount ? round1(totalExecMin / runCount) : null;
  const avgCheckoutMinPerRun = runCount ? round1(totalCheckoutExecMin / runCount) : null;
  const starvationRatio = totalExecMin > 0 ? round2(totalWaitMin / totalExecMin) : null;

  const jobs = [...perJob.entries()]
    .map(([name, stats]) => {
      const n = stats.execs.length;
      const avgWait = stats.waits.reduce((a, b) => a + b, 0) / n;
      const avgExec = stats.execs.reduce((a, b) => a + b, 0) / n;
      const avgCheckout = stats.checkouts.reduce((a, b) => a + b, 0) / n;
      return {
        name,
        samples: n,
        avg_wait_min: round1(avgWait),
        avg_exec_min: round1(avgExec),
        max_exec_min: round1(Math.max(...stats.execs)),
        avg_checkout_min: round1(avgCheckout),
      };
    })
    .sort((a, b) => (b.avg_exec_min + b.avg_wait_min) - (a.avg_exec_min + a.avg_wait_min));

  return {
    sampled_runs: runCount,
    avg_jobs_per_run: avgJobsPerRun,
    avg_sum_wait_min: avgSumWaitMin,
    avg_sum_exec_min: avgSumExecMin,
    avg_checkout_min_per_run: avgCheckoutMinPerRun,
    starvation_ratio: starvationRatio,
    slowest_jobs: jobs.slice(0, 10),
  };
}

/**
 * Produce the structured merge-queue audit report from raw window data.
 */
export function summarizeMergeQueueWindow({
  repository = "cityscroll/cityscroll-app",
  windowHours = DEFAULT_WINDOW_HOURS,
  timeoutMinutes = DEFAULT_TIMEOUT_MINUTES,
  nowMs = Date.now(),
  mergeGroupRuns = [],
  mergedPullRequests = [],
  sampledRunJobs = [],
  liveQueue = null,
} = {}) {
  const cutoffMs = nowMs - windowHours * 3600 * 1000;

  const inWindowRuns = mergeGroupRuns.filter((run) => {
    const createdMs = parseIsoMs(run.created_at);
    return Number.isFinite(createdMs) && createdMs >= cutoffMs;
  });

  const ciRuns = inWindowRuns.filter((run) => run.name === "CI");
  const workflowCounts = {};
  for (const run of inWindowRuns) {
    workflowCounts[run.name] = (workflowCounts[run.name] || 0) + 1;
  }

  const completedCi = ciRuns.filter((run) => run.status === "completed");
  const conclusionCounts = { success: 0, failure: 0, cancelled: 0, timed_out: 0, other: 0 };
  const successDurationsMin = [];
  const allCompletedDurationsMin = [];
  let timeoutBreaches = 0;

  for (const run of completedCi) {
    const conclusion = run.conclusion || "other";
    if (Object.hasOwn(conclusionCounts, conclusion)) {
      conclusionCounts[conclusion] += 1;
    } else {
      conclusionCounts.other += 1;
    }
    const createdMs = parseIsoMs(run.created_at);
    const updatedMs = parseIsoMs(run.updated_at);
    if (Number.isFinite(createdMs) && Number.isFinite(updatedMs)) {
      const durMin = Math.max(0, (updatedMs - createdMs) / 60000);
      allCompletedDurationsMin.push(durMin);
      if (conclusion === "success") successDurationsMin.push(durMin);
      if (durMin >= timeoutMinutes) timeoutBreaches += 1;
    }
  }

  successDurationsMin.sort((a, b) => a - b);
  allCompletedDurationsMin.sort((a, b) => a - b);

  const inWindowMerged = mergedPullRequests.filter((pr) => {
    const mergedMs = parseIsoMs(pr.mergedAt || pr.merged_at);
    return Number.isFinite(mergedMs) && mergedMs >= cutoffMs;
  });
  const automationMerged = inWindowMerged.filter(isAutomationPullRequest);

  const completedCount = completedCi.length;
  const cancelledRate = completedCount > 0 ? round2(conclusionCounts.cancelled / completedCount) : null;
  const timeoutBreachRate = completedCount > 0 ? round2(timeoutBreaches / completedCount) : null;
  const mergesPerHour = windowHours > 0 ? round2(inWindowMerged.length / windowHours) : null;
  const landsPerCiBuild = completedCount > 0 ? round2(inWindowMerged.length / completedCount) : null;

  const jobTiming = summarizeJobTimings(sampledRunJobs);

  let queueSnapshot = null;
  if (liveQueue) {
    const entries = liveQueue.entries || [];
    const enqueuedAges = entries
      .map((entry) => parseIsoMs(entry.enqueuedAt))
      .filter(Number.isFinite)
      .map((ms) => Math.max(0, (nowMs - ms) / 60000));
    queueSnapshot = {
      depth: liveQueue.totalCount ?? entries.length,
      oldest_entry_age_min: enqueuedAges.length ? round1(Math.max(...enqueuedAges)) : 0,
      estimated_time_to_merge_min: Number.isFinite(liveQueue.nextEntryEstimatedTimeToMerge)
        ? round1(liveQueue.nextEntryEstimatedTimeToMerge / 60)
        : null,
      unmergeable_count: entries.filter((entry) => entry.state === "UNMERGEABLE").length,
    };
  }

  const wallP50Min = round1(percentile(successDurationsMin, 0.5));
  const wallP95Min = round1(percentile(successDurationsMin, 0.95));
  const wallMaxMin = successDurationsMin.length ? round1(successDurationsMin[successDurationsMin.length - 1]) : null;

  const alerts = assessHealth({
    timeoutMinutes,
    wallP95Min,
    timeoutBreaches,
    cancelledRate,
    starvationRatio: jobTiming.starvation_ratio,
    mergesPerHour,
    queueSnapshot,
  });

  return {
    schema: "cityscroll.merge-queue-audit.v1",
    generated_at: new Date(nowMs).toISOString(),
    repository,
    window_hours: windowHours,
    policy_timeout_minutes: timeoutMinutes,
    throughput: {
      merged_prs: inWindowMerged.length,
      merges_per_hour: mergesPerHour,
      automation_merged_prs: automationMerged.length,
      automation_share: inWindowMerged.length > 0 ? round2(automationMerged.length / inWindowMerged.length) : 0,
      merge_group_ci_runs_total: ciRuns.length,
      merge_group_ci_runs_completed: completedCount,
      lands_per_ci_build: landsPerCiBuild,
      merge_group_workflow_runs: workflowCounts,
    },
    ci_latency: {
      conclusions: conclusionCounts,
      wall_p50_min: wallP50Min,
      wall_p95_min: wallP95Min,
      wall_max_min: wallMaxMin,
      timeout_breaches: timeoutBreaches,
      timeout_breach_rate: timeoutBreachRate,
      cancelled_rate: cancelledRate,
    },
    runner_starvation: jobTiming,
    live_queue: queueSnapshot,
    status: alerts.length ? "degraded" : "healthy",
    alerts,
  };
}

export function assessHealth({
  timeoutMinutes = DEFAULT_TIMEOUT_MINUTES,
  wallP95Min = null,
  timeoutBreaches = 0,
  cancelledRate = null,
  starvationRatio = null,
  mergesPerHour = null,
  queueSnapshot = null,
} = {}) {
  const alerts = [];
  if (timeoutBreaches > 0) {
    alerts.push({
      code: "timeout_eviction_pressure",
      severity: "high",
      message: `${timeoutBreaches} completed merge_group CI run(s) reached or exceeded the ${timeoutMinutes}m check_response_timeout_minutes limit.`,
    });
  } else if (wallP95Min !== null && wallP95Min >= timeoutMinutes * 0.85) {
    alerts.push({
      code: "approaching_timeout_ceiling",
      severity: "medium",
      message: `p95 merge_group CI wall time (${wallP95Min}m) is >= 85% of the ${timeoutMinutes}m timeout.`,
    });
  }
  if (starvationRatio !== null && starvationRatio >= 1.0) {
    alerts.push({
      code: "runner_starvation",
      severity: "high",
      message: `Runner queue wait exceeds execution time (starvation ratio ${starvationRatio}x).`,
    });
  }
  if (cancelledRate !== null && cancelledRate >= 0.2) {
    alerts.push({
      code: "high_cancellation_churn",
      severity: "medium",
      message: `${Math.round(cancelledRate * 100)}% of completed merge_group CI runs were cancelled (rebuild churn).`,
    });
  }
  if (queueSnapshot && queueSnapshot.depth >= 4 && mergesPerHour !== null && mergesPerHour < 1.0) {
    alerts.push({
      code: "queue_backlog_low_throughput",
      severity: "high",
      message: `Live queue depth is ${queueSnapshot.depth} while throughput is ${mergesPerHour} merges/hour.`,
    });
  }
  return alerts;
}

export function formatMarkdownSummary(report) {
  const lines = [
    `## Merge-Queue Throughput & Starvation Audit (${report.repository})`,
    "",
    `- **Generated:** ${report.generated_at} (rolling ${report.window_hours}h window)`,
    `- **Status:** \`${report.status}\` (policy timeout: ${report.policy_timeout_minutes}m)`,
    "",
    "### Throughput & Batching",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Merged PRs (${report.window_hours}h) | ${report.throughput.merged_prs} (${report.throughput.merges_per_hour ?? "n/a"}/hr) |`,
    `| Automation PR share | ${report.throughput.automation_merged_prs}/${report.throughput.merged_prs} (${Math.round((report.throughput.automation_share || 0) * 100)}%) |`,
    `| Completed merge_group CI runs | ${report.throughput.merge_group_ci_runs_completed} (total: ${report.throughput.merge_group_ci_runs_total}) |`,
    `| Lands per CI build | ${report.throughput.lands_per_ci_build ?? "n/a"} |`,
    `| CI wall-clock p50 / p95 / max | ${report.ci_latency.wall_p50_min ?? "n/a"}m / ${report.ci_latency.wall_p95_min ?? "n/a"}m / ${report.ci_latency.wall_max_min ?? "n/a"}m |`,
    `| Runs >= ${report.policy_timeout_minutes}m timeout | ${report.ci_latency.timeout_breaches} (${report.ci_latency.timeout_breach_rate !== null ? `${Math.round(report.ci_latency.timeout_breach_rate * 100)}%` : "n/a"}) |`,
    `| Cancelled run rate | ${report.ci_latency.cancelled_rate !== null ? `${Math.round(report.ci_latency.cancelled_rate * 100)}%` : "n/a"} |`,
  ];

  if (report.live_queue) {
    lines.push(
      `| Live queue depth / oldest age | ${report.live_queue.depth} entries / ${report.live_queue.oldest_entry_age_min}m (est. merge: ${report.live_queue.estimated_time_to_merge_min ?? "n/a"}m) |`,
    );
  }

  const rs = report.runner_starvation;
  lines.push(
    "",
    `### Runner Starvation (${rs.sampled_runs} sampled CI runs)`,
    "",
    `- **Avg active jobs/run:** ${rs.avg_jobs_per_run ?? "n/a"}`,
    `- **Avg sum queue-wait vs execution:** ${rs.avg_sum_wait_min ?? "n/a"}m wait vs ${rs.avg_sum_exec_min ?? "n/a"}m exec (**starvation ratio: ${rs.starvation_ratio ?? "n/a"}x**)`,
    `- **Avg checkout time per run:** ${rs.avg_checkout_min_per_run ?? "n/a"} runner-min`,
  );

  if (rs.slowest_jobs?.length) {
    lines.push(
      "",
      "| Job | Avg Wait | Avg Exec | Max Exec | Avg Checkout |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const job of rs.slowest_jobs) {
      lines.push(
        `| ${job.name} | ${job.avg_wait_min}m | ${job.avg_exec_min}m | ${job.max_exec_min}m | ${job.avg_checkout_min}m |`,
      );
    }
  }

  if (report.alerts.length) {
    lines.push("", "### Alerts", "");
    for (const alert of report.alerts) {
      lines.push(`- **[${alert.severity.toUpperCase()}] \`${alert.code}\`:** ${alert.message}`);
    }
  } else {
    lines.push("", "### Alerts", "", "- None — merge queue within target latency and starvation thresholds.");
  }

  return `${lines.join("\n")}\n`;
}

export function parseArgs(argv) {
  const args = {
    hours: DEFAULT_WINDOW_HOURS,
    sampleRuns: DEFAULT_SAMPLE_RUNS,
    repository: process.env.GITHUB_REPOSITORY || "cityscroll/cityscroll-app",
    apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
    policyPath: DEFAULT_POLICY_PATH,
    jsonOut: "",
    markdownOut: "",
    failOnBreach: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--hours") args.hours = Number(argv[(i += 1)]);
    else if (token === "--sample-runs") args.sampleRuns = Number(argv[(i += 1)]);
    else if (token === "--repo") args.repository = argv[(i += 1)];
    else if (token === "--api-url") args.apiUrl = argv[(i += 1)];
    else if (token === "--policy") args.policyPath = argv[(i += 1)];
    else if (token === "--json-out") args.jsonOut = argv[(i += 1)];
    else if (token === "--markdown-out") args.markdownOut = argv[(i += 1)];
    else if (token === "--fail-on-breach") args.failOnBreach = true;
    else throw new Error(`unknown argument: ${token}`);
  }
  if (!Number.isFinite(args.hours) || args.hours <= 0) {
    throw new Error(`--hours must be a positive number, got ${args.hours}`);
  }
  if (!Number.isFinite(args.sampleRuns) || args.sampleRuns < 0) {
    throw new Error(`--sample-runs must be a non-negative integer, got ${args.sampleRuns}`);
  }
  return args;
}

async function githubFetch(url, token, { method = "GET", body = null } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "cityscroll-merge-queue-audit",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`GitHub API ${method} ${url} failed (${response.status}): ${text.slice(0, 300)}`);
  }
  return response.json();
}

async function fetchLiveAuditInputs({ apiUrl, repository, hours, sampleRuns, token, nowMs }) {
  const sinceIso = new Date(nowMs - hours * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const base = apiUrl.replace(/\/$/, "");
  const [owner, repo] = repository.split("/");

  // 1. Fetch merge_group runs in window (up to 3 pages = 300 runs)
  const mergeGroupRuns = [];
  for (let page = 1; page <= 3; page += 1) {
    const data = await githubFetch(
      `${base}/repos/${repository}/actions/runs?event=merge_group&created=%3E%3D${encodeURIComponent(sinceIso)}&per_page=100&page=${page}`,
      token,
    );
    const batch = data.workflow_runs || [];
    mergeGroupRuns.push(...batch);
    if (batch.length < 100) break;
  }

  // 2. Fetch recently updated closed PRs to find those merged within window
  const mergedPullRequests = [];
  for (let page = 1; page <= 3; page += 1) {
    const batch = await githubFetch(
      `${base}/repos/${repository}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=${page}`,
      token,
    );
    if (!Array.isArray(batch) || !batch.length) break;
    for (const pr of batch) {
      if (pr.merged_at) mergedPullRequests.push(pr);
    }
    const oldestUpdated = parseIsoMs(batch[batch.length - 1]?.updated_at);
    if (batch.length < 100 || (Number.isFinite(oldestUpdated) && oldestUpdated < nowMs - hours * 3600 * 1000)) {
      break;
    }
  }

  // 3. Sample job timings from the most recent completed merge_group CI runs
  const completedCi = mergeGroupRuns
    .filter((run) => run.name === "CI" && run.status === "completed")
    .slice(0, sampleRuns);
  const sampledRunJobs = [];
  for (const run of completedCi) {
    const data = await githubFetch(
      `${base}/repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`,
      token,
    );
    sampledRunJobs.push(data.jobs || []);
  }

  // 4. Live merge queue snapshot via GraphQL (best-effort if token has access)
  let liveQueue = null;
  if (token) {
    try {
      const gqlUrl = base.endsWith("/api/v3") ? `${base.slice(0, -3)}/graphql` : `${base}/graphql`;
      const query = `query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
          mergeQueue(branch: "main") {
            nextEntryEstimatedTimeToMerge
            entries(first: 25) {
              totalCount
              nodes { position state enqueuedAt }
            }
          }
        }
      }`;
      const gql = await githubFetch(gqlUrl, token, { method: "POST", body: { query, variables: { owner, repo } } });
      const mq = gql?.data?.repository?.mergeQueue;
      if (mq) {
        liveQueue = {
          nextEntryEstimatedTimeToMerge: mq.nextEntryEstimatedTimeToMerge,
          totalCount: mq.entries?.totalCount ?? 0,
          entries: mq.entries?.nodes || [],
        };
      }
    } catch (error) {
      console.error(`Live mergeQueue GraphQL snapshot skipped: ${error.message}`);
    }
  }

  return { mergeGroupRuns, mergedPullRequests, sampledRunJobs, liveQueue };
}

async function readTimeoutFromPolicy(policyPath) {
  try {
    const raw = await readFile(policyPath, "utf8");
    const parsed = JSON.parse(raw);
    const value = Number(parsed?.merge_queue?.check_response_timeout_minutes);
    if (Number.isFinite(value) && value > 0) return value;
  } catch {
    // Fall back to default when policy file is absent in a standalone invocation.
  }
  return DEFAULT_TIMEOUT_MINUTES;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  const nowMs = Date.now();
  const timeoutMinutes = await readTimeoutFromPolicy(args.policyPath);
  const live = await fetchLiveAuditInputs({
    apiUrl: args.apiUrl,
    repository: args.repository,
    hours: args.hours,
    sampleRuns: args.sampleRuns,
    token,
    nowMs,
  });

  const report = summarizeMergeQueueWindow({
    repository: args.repository,
    windowHours: args.hours,
    timeoutMinutes,
    nowMs,
    ...live,
  });
  const markdown = formatMarkdownSummary(report);

  if (args.jsonOut) {
    await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (args.markdownOut) {
    await writeFile(args.markdownOut, markdown, "utf8");
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await writeFile(process.env.GITHUB_STEP_SUMMARY, markdown, { encoding: "utf8", flag: "a" });
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (args.failOnBreach && report.alerts.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  });
}
