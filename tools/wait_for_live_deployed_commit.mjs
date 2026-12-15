#!/usr/bin/env node

// Post-deploy gate: wait until the live health endpoint serves the commit this
// workflow run deployed, then confirm that commit is a real object in this
// checkout's history.
//
// A Worker promotion is not instantaneous at every edge location. A probe sent
// straight after the deploy step can be answered by the previous version, so
// the live MCP canary that follows would describe the wrong deployment. This
// tool closes that window with a bounded poll and keeps three failures apart:
//
//   deployed_commit_timeout    the endpoint never reached the deployed commit
//                              within the bound
//   deployed_commit_malformed  the endpoint reported a value that is not a
//                              commit id at all
//   deployed_commit_unknown    the endpoint reached the expected value, but it
//                              does not resolve to a commit in this repository
//
// The poll only ever waits; it never accepts a different commit as good enough.

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_HEALTH_ENDPOINT = "https://api.cityscroll.org/health";
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const DEFAULT_INTERVAL_SECONDS = 5;
// One matching answer can come from the first edge location to pick up the new
// version while its neighbours still serve the old one. Consecutive matches
// make the canary that runs next much less likely to land on a straggler.
export const DEFAULT_CONFIRMATIONS = 3;
const PROBE_TIMEOUT_MS = 10_000;

const REPORTED_COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_COMMIT_PATTERN = /^[0-9a-f]{40}$/i;

export class DeployedCommitError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "DeployedCommitError";
    this.code = code;
    this.detail = detail;
  }
}

/** True only when the id resolves to a commit object in the checkout at `cwd`. */
export function commitExistsInHistory(commitSha, { cwd = ROOT } = {}) {
  if (!REPORTED_COMMIT_PATTERN.test(commitSha || "")) return false;
  try {
    // Answer from the fetched history only. In a partial clone a missing
    // object would otherwise trigger an on-demand fetch from the remote.
    execFileSync("git", ["cat-file", "-e", `${commitSha}^{commit}`], {
      cwd,
      stdio: "ignore",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    return true;
  } catch {
    return false;
  }
}

function defaultSleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function probeReportedCommit(healthEndpoint, fetchImpl, probeTimeoutMs) {
  try {
    const response = await fetchImpl(healthEndpoint, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
    const body = await response.json().catch(() => null);
    if (response.status !== 200) return { state: `http_${response.status}`, commit: null };
    if (body?.commit === undefined || body?.commit === null) return { state: "no_commit_reported", commit: null };
    return { state: "reported", commit: body.commit };
  } catch (error) {
    // A reset or timeout while versions swap is the condition being waited out.
    return { state: `probe_error: ${String(error?.cause?.message || error?.message || error)}`, commit: null };
  }
}

/**
 * Polls `healthEndpoint` until it reports `expectedCommit` on `confirmations`
 * consecutive probes, or throws. The wait is bounded by `timeoutMs` measured on
 * a monotonic clock; `fetchImpl`, `sleep`, and `now` exist so the race can be
 * rehearsed against a stub endpoint without touching production.
 */
export async function waitForDeployedCommit({
  expectedCommit,
  healthEndpoint = DEFAULT_HEALTH_ENDPOINT,
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000,
  intervalMs = DEFAULT_INTERVAL_SECONDS * 1000,
  confirmations = DEFAULT_CONFIRMATIONS,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = () => performance.now(),
} = {}) {
  if (!FULL_COMMIT_PATTERN.test(expectedCommit || "")) {
    throw new DeployedCommitError("expected_commit_invalid", "the deployed commit to wait for must be a full 40-character commit id");
  }
  for (const [name, value] of Object.entries({ timeoutMs, intervalMs })) {
    if (!Number.isFinite(value) || value <= 0) throw new DeployedCommitError("wait_bound_invalid", `${name} must be a positive finite number`);
  }
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) {
    throw new DeployedCommitError("wait_bound_invalid", "confirmations must be a positive integer");
  }

  const expected = expectedCommit.toLowerCase();
  const startedAt = now();
  const observed = [];
  let attempts = 0;
  let consecutive = 0;
  let last = { state: "not_probed", commit: null };

  while (true) {
    const remainingMs = timeoutMs - (now() - startedAt);
    if (remainingMs <= 0) break;
    attempts += 1;
    last = await probeReportedCommit(healthEndpoint, fetchImpl, Math.max(1, Math.ceil(Math.min(PROBE_TIMEOUT_MS, remainingMs))));

    if (last.state === "reported") {
      if (typeof last.commit !== "string" || !REPORTED_COMMIT_PATTERN.test(last.commit)) {
        throw new DeployedCommitError(
          "deployed_commit_malformed",
          `live endpoint reported a malformed commit (${JSON.stringify(last.commit).slice(0, 80)}); refusing to wait on a value that is not a commit id`,
          { attempts, reported: last.commit },
        );
      }
      const reported = last.commit.toLowerCase();
      if (observed.at(-1) !== reported) observed.push(reported);
      consecutive = reported === expected ? consecutive + 1 : 0;
      if (consecutive >= confirmations) {
        return {
          status: "reached",
          commit: expected,
          attempts,
          confirmations,
          waited_ms: Math.round(now() - startedAt),
          observed_commits: observed,
        };
      }
    } else {
      consecutive = 0;
    }

    const afterProbeRemainingMs = timeoutMs - (now() - startedAt);
    if (afterProbeRemainingMs <= 0) break;
    await sleep(Math.min(intervalMs, afterProbeRemainingMs));
  }

  const seconds = Math.round(timeoutMs / 100) / 10;
  const lastSeen = last.state === "reported" ? `last reported commit ${last.commit}` : `last probe: ${last.state}`;
  throw new DeployedCommitError(
    "deployed_commit_timeout",
    `live endpoint never reached the deployed commit ${expected} within ${seconds} seconds (${attempts} probes; ${lastSeen})`,
    { attempts, observed_commits: observed, last },
  );
}

/** The whole gate: wait for the deployed commit, then require it to be a real commit in this history. */
export async function verifyLiveDeployedCommit({ commitExists = commitExistsInHistory, ...waitOptions } = {}) {
  const reached = await waitForDeployedCommit(waitOptions);
  if (!commitExists(reached.commit)) {
    throw new DeployedCommitError(
      "deployed_commit_unknown",
      `live endpoint reports commit ${reached.commit}, which is not a known commit in this repository's history`,
      reached,
    );
  }
  return { ...reached, commit_verified_in_git_history: true };
}

function parseArgs(argv) {
  const args = {
    expectedCommit: process.env.GITHUB_SHA || "",
    healthEndpoint: DEFAULT_HEALTH_ENDPOINT,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    intervalSeconds: DEFAULT_INTERVAL_SECONDS,
    confirmations: DEFAULT_CONFIRMATIONS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = () => {
      if (argv[i + 1] === undefined) throw new Error(`${argv[i]} requires a value`);
      return argv[++i];
    };
    if (argv[i] === "--expected-commit") args.expectedCommit = value();
    else if (argv[i] === "--health-url") args.healthEndpoint = value();
    else if (argv[i] === "--timeout-seconds") args.timeoutSeconds = Number(value());
    else if (argv[i] === "--interval-seconds") args.intervalSeconds = Number(value());
    else if (argv[i] === "--confirmations") args.confirmations = Number(value());
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = await verifyLiveDeployedCommit({
      expectedCommit: args.expectedCommit,
      healthEndpoint: args.healthEndpoint,
      timeoutMs: args.timeoutSeconds * 1000,
      intervalMs: args.intervalSeconds * 1000,
      confirmations: args.confirmations,
    });
    process.stdout.write(
      `live endpoint serves deployed commit ${result.commit} after ${result.attempts} probes (${result.waited_ms} ms)\n`,
    );
  } catch (error) {
    console.error(`${error?.code || "error"}: ${String(error?.message || error)}`);
    process.exitCode = 1;
  }
}
