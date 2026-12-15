#!/usr/bin/env node
/**
 * Instant Cloudflare Pages rollback and active-deployment capture for the
 * canonical `cityscroll` production project.
 *
 * Uses the Cloudflare Pages REST API (`POST .../deployments/{id}/rollback`) so
 * rollback promotes a previously built immutable deployment in seconds without
 * rebuilding old code against newer data. The API token is read strictly from
 * `CLOUDFLARE_API_TOKEN` in the environment and is never logged or accepted on
 * argv.
 */

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  PRODUCTION_BRANCH,
  PROJECT_NAME,
  apiRequest,
  resolveAccountId,
} from "./ensure_stable_pages.mjs";

const DEFAULT_VERIFY_URLS = [
  "https://cityscroll.pages.dev/",
  "https://cityscroll.pages.dev/meetings/",
];

function isProductionSuccess(dep) {
  if (!dep || typeof dep !== "object") return false;
  if (dep.environment !== "production") return false;
  const branch = dep.deployment_trigger?.metadata?.branch;
  if (branch && branch !== PRODUCTION_BRANCH) return false;
  const stageStatus = dep.latest_stage?.status;
  return stageStatus === "success" || stageStatus === "active";
}

function deploymentShortId(dep) {
  const id = String(dep?.id || "");
  return id ? id.slice(0, 8) : "";
}

function extractIdFromUrl(deploymentUrl) {
  const raw = String(deploymentUrl || "").trim();
  const match = raw.match(/^https?:\/\/([0-9a-f]{8})\.[^/]+/i);
  return match ? match[1].toLowerCase() : "";
}

export async function listProductionDeployments({
  accountId,
  token,
  perPage = 25,
  fetchImpl = fetch,
}) {
  const id = await resolveAccountId({ accountId, token, fetchImpl });
  const rows = await apiRequest(
    `/accounts/${id}/pages/projects/${PROJECT_NAME}/deployments?per_page=${Math.max(1, Math.min(50, Number(perPage) || 25))}`,
    { token, fetchImpl },
  );
  const deployments = Array.isArray(rows) ? rows.filter(isProductionSuccess) : [];
  return { accountId: id, deployments };
}

export async function captureCurrentProduction({
  accountId,
  token,
  fetchImpl = fetch,
}) {
  const { accountId: id, deployments } = await listProductionDeployments({
    accountId,
    token,
    perPage: 15,
    fetchImpl,
  });
  const current = deployments[0] || null;
  return {
    accountId: id,
    project: PROJECT_NAME,
    deploymentId: current?.id || "",
    shortId: deploymentShortId(current),
    url: current?.url || "",
    createdOn: current?.created_on || "",
    commitHash: current?.deployment_trigger?.metadata?.commit_hash || "",
  };
}

export function resolveRollbackTarget(
  deployments,
  { deploymentId = "previous_good", excludeId = "", excludeUrl = "" } = {},
) {
  const requested = String(deploymentId || "previous_good").trim();
  const excludeIds = new Set();
  if (excludeId) excludeIds.add(String(excludeId).trim().toLowerCase());
  const urlPrefix = extractIdFromUrl(excludeUrl);
  if (urlPrefix) excludeIds.add(urlPrefix);

  const matchesExclude = (dep) => {
    const full = String(dep?.id || "").toLowerCase();
    return Boolean(full) && (excludeIds.has(full) || excludeIds.has(full.slice(0, 8)));
  };

  if (!requested || requested === "previous_good") {
    const candidates = deployments.filter((dep) => !matchesExclude(dep));
    // When no explicit exclude was provided, index 0 is the current production
    // deployment and index 1 is the previous successful production deployment.
    const target = excludeIds.size > 0 ? candidates[0] : candidates[1];
    if (!target) {
      throw new Error("No previous successful production deployment found to roll back to");
    }
    return target;
  }

  const needle = requested.toLowerCase();
  const urlNeedle = extractIdFromUrl(requested);
  const exact = deployments.find((dep) => {
    const full = String(dep?.id || "").toLowerCase();
    return (
      full === needle
      || full.startsWith(needle)
      || (urlNeedle && full.startsWith(urlNeedle))
    );
  });
  if (!exact) {
    throw new Error(
      `Deployment ${requested} was not found among recent successful production deployments for ${PROJECT_NAME}`,
    );
  }
  return exact;
}

export async function verifyExternalUrls(
  urls,
  { fetchImpl = fetch, retries = 3, retryDelayMs = 3000 } = {},
) {
  const results = [];
  for (const url of urls) {
    let lastStatus = 0;
    let lastError = "";
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        const res = await fetchImpl(url, {
          method: "GET",
          redirect: "follow",
          headers: { "cache-control": "no-cache" },
        });
        lastStatus = Number(res?.status || 0);
        if (lastStatus === 200) {
          lastError = "";
          break;
        }
        lastError = `HTTP ${lastStatus}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (attempt < retries && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
    results.push({ url, ok: lastStatus === 200, status: lastStatus, error: lastError });
  }
  return results;
}

export async function rollbackProduction({
  accountId,
  token,
  deploymentId = "previous_good",
  excludeId = "",
  excludeUrl = "",
  verifyUrls = DEFAULT_VERIFY_URLS,
  retries = 3,
  retryDelayMs = 3000,
  fetchImpl = fetch,
}) {
  const { accountId: id, deployments } = await listProductionDeployments({
    accountId,
    token,
    perPage: 25,
    fetchImpl,
  });
  const target = resolveRollbackTarget(deployments, {
    deploymentId,
    excludeId,
    excludeUrl,
  });
  const rolledBack = await apiRequest(
    `/accounts/${id}/pages/projects/${PROJECT_NAME}/deployments/${target.id}/rollback`,
    { token, method: "POST", body: {}, fetchImpl },
  );
  const checks = verifyUrls.length
    ? await verifyExternalUrls(verifyUrls, { fetchImpl, retries, retryDelayMs })
    : [];
  const allOk = checks.every((c) => c.ok);
  return {
    accountId: id,
    project: PROJECT_NAME,
    restoredDeploymentId: rolledBack?.id || target.id,
    restoredShortId: deploymentShortId(rolledBack || target),
    restoredUrl: rolledBack?.url || target.url || "",
    restoredCommitHash:
      rolledBack?.deployment_trigger?.metadata?.commit_hash
      || target.deployment_trigger?.metadata?.commit_hash
      || "",
    verified: allOk,
    checks,
  };
}

function parseFlags(argv) {
  const flags = { verifyUrls: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--deployment-id") flags.deploymentId = argv[++i];
    else if (arg === "--exclude-id") flags.excludeId = argv[++i];
    else if (arg === "--exclude-url") flags.excludeUrl = argv[++i];
    else if (arg === "--verify-url") {
      const val = String(argv[++i] || "").trim();
      if (val) flags.verifyUrls.push(val);
    } else if (arg === "--no-verify") flags.noVerify = true;
    else if (arg === "--github-output") flags.githubOutput = argv[++i];
  }
  return flags;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const options = {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
  };

  if (command === "capture-current") {
    const result = await captureCurrentProduction(options);
    if (flags.githubOutput) {
      appendFileSync(
        flags.githubOutput,
        `deployment_id=${result.deploymentId}\nshort_id=${result.shortId}\nurl=${result.url}\n`,
      );
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "rollback") {
    const verifyUrls = flags.noVerify
      ? []
      : [...DEFAULT_VERIFY_URLS, ...flags.verifyUrls];
    const result = await rollbackProduction({
      ...options,
      deploymentId: flags.deploymentId || "previous_good",
      excludeId: flags.excludeId || "",
      excludeUrl: flags.excludeUrl || "",
      verifyUrls,
    });
    if (flags.githubOutput) {
      appendFileSync(
        flags.githubOutput,
        `restored_deployment_id=${result.restoredDeploymentId}\nrestored_short_id=${result.restoredShortId}\nrestored_url=${result.restoredUrl}\nverified=${result.verified}\n`,
      );
    }
    console.log(JSON.stringify(result, null, 2));
    if (!result.verified) {
      throw new Error(
        `Post-rollback verification failed: ${result.checks.filter((c) => !c.ok).map((c) => `${c.url} (${c.error})`).join(", ")}`,
      );
    }
    return;
  }

  throw new Error(
    "usage: pages_rollback.mjs <capture-current|rollback> [--deployment-id <id|previous_good>] [--exclude-id <id>] [--exclude-url <url>] [--verify-url <url>] [--no-verify] [--github-output <path>]",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
