#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isolatedHistoryGitEnv, localObjectIds } from "./git_history.mjs";
import { resolveHistoryRequirements } from "./requirements.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function integerOption(value, fallback, minimum = 1) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

export { localObjectIds };

function errorSummary(result) {
  if (!result) return "no result";
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") return "timed out";
    return `${result.error.code ?? "error"}: ${String(result.error.message ?? "").trim().slice(0, 300)}`;
  }
  if (result.signal) return `terminated by ${result.signal}`;
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim().slice(0, 400);
    return `exit status ${result.status}${stderr ? `: ${stderr}` : ""}`;
  }
  return "unknown failure";
}

export function prefetchFetchArgs({ root, remote, timeoutMs }) {
  const lowSpeedSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return [
    "-C",
    root,
    "-c",
    "http.lowSpeedLimit=1",
    "-c",
    `http.lowSpeedTime=${lowSpeedSeconds}`,
    "-c",
    "fetch.negotiationAlgorithm=noop",
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--recurse-submodules=no",
    "--filter=blob:none",
    "--stdin",
    remote,
  ];
}

function defaultRunFetch({ root, remote, oids, timeoutMs, env }) {
  return spawnSync("git", prefetchFetchArgs({ root, remote, timeoutMs }), {
    cwd: root,
    env: env ?? isolatedHistoryGitEnv(),
    input: `${oids.join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
}

function describeObjects(objects, limit = 8) {
  const shown = objects.slice(0, limit).map((object) => `${object.revision}:${object.path}`);
  const extra = objects.length > limit ? `, ... ${objects.length - limit} more` : "";
  return `${shown.join(", ")}${extra}`;
}

export function prefetchObjectSet({
  root = ROOT,
  objects,
  remote = "origin",
  attempts = 3,
  attemptTimeoutMs = 45_000,
  totalTimeoutMs = 90_000,
  env = process.env,
  listLocal = () => localObjectIds(root),
  runFetch = defaultRunFetch,
  now = () => performance.now(),
} = {}) {
  const unique = new Map();
  for (const object of objects) if (!unique.has(object.oid)) unique.set(object.oid, object);
  if (unique.size === 0) {
    return { required: 0, missing: 0, fetched: 0, attempts: 0, skipped: true };
  }
  const local = listLocal();
  const missingMap = new Map([...unique.entries()].filter(([oid]) => !local.has(oid)));
  const initialMissing = missingMap.size;
  if (initialMissing === 0) {
    return { required: unique.size, missing: 0, fetched: 0, attempts: 0, skipped: true };
  }

  const deadline = now() + totalTimeoutMs;
  let remaining = [...missingMap.keys()];
  let usedAttempts = 0;
  let lastFailure = "";
  while (remaining.length && usedAttempts < attempts) {
    usedAttempts += 1;
    const leftMs = deadline - now();
    if (leftMs <= 0) {
      lastFailure = `total timeout of ${totalTimeoutMs}ms exceeded`;
      break;
    }
    const timeoutMs = Math.max(1, Math.min(attemptTimeoutMs, Math.floor(leftMs)));
    const result = runFetch({
      root,
      remote,
      oids: remaining,
      timeoutMs,
      env,
    });
    const succeeded = result && !result.error && !result.signal && result.status === 0;
    if (!succeeded) {
      lastFailure = errorSummary(result);
      const refreshed = listLocal();
      remaining = remaining.filter((oid) => !refreshed.has(oid));
      continue;
    }
    const refreshed = listLocal();
    const stillMissing = remaining.filter((oid) => !refreshed.has(oid));
    if (stillMissing.length === 0) {
      return {
        required: unique.size,
        missing: initialMissing,
        fetched: initialMissing,
        attempts: usedAttempts,
        skipped: false,
      };
    }
    remaining = stillMissing;
    lastFailure = `fetch reported success but ${remaining.length} object(s) remain missing`;
  }

  const missingObjects = remaining.map((oid) => missingMap.get(oid));
  throw new Error(
    `unit history prefetch failed after ${usedAttempts} attempt(s) `
      + `(${attemptTimeoutMs}ms per attempt, ${totalTimeoutMs}ms total bound): ${lastFailure || "objects remain missing"}. `
      + `Missing historical git objects: ${describeObjects(missingObjects)}`,
  );
}

export function prefetchHistory({
  root = ROOT,
  family = "site-node",
  shard = 1,
  shardCount = 1,
  remote = "origin",
  attempts = integerOption(process.env.UNIT_HISTORY_PREFETCH_ATTEMPTS, 3),
  attemptTimeoutMs = integerOption(process.env.UNIT_HISTORY_PREFETCH_ATTEMPT_TIMEOUT_MS, 45_000),
  totalTimeoutMs = integerOption(process.env.UNIT_HISTORY_PREFETCH_TOTAL_TIMEOUT_MS, 90_000),
  env = process.env,
  listLocal,
  runFetch,
} = {}) {
  const resolved = resolveHistoryRequirements({ root, family, shard, shardCount, env });
  const summary = prefetchObjectSet({
    root,
    objects: resolved.objects,
    remote,
    attempts,
    attemptTimeoutMs,
    totalTimeoutMs,
    env,
    ...(listLocal ? { listLocal } : {}),
    ...(runFetch ? { runFetch } : {}),
  });
  return {
    ...summary,
    family,
    shard,
    shardCount,
    entries: resolved.selectedEntries,
    objects: resolved.objects.length,
  };
}

function parseArgs(argv) {
  const options = {
    root: process.env.UNIT_HISTORY_PREFETCH_ROOT || ROOT,
    family: "site-node",
    shard: 1,
    shardCount: 1,
    remote: process.env.UNIT_HISTORY_PREFETCH_REMOTE || "origin",
    attempts: integerOption(process.env.UNIT_HISTORY_PREFETCH_ATTEMPTS, 3),
    attemptTimeoutMs: integerOption(process.env.UNIT_HISTORY_PREFETCH_ATTEMPT_TIMEOUT_MS, 45_000),
    totalTimeoutMs: integerOption(process.env.UNIT_HISTORY_PREFETCH_TOTAL_TIMEOUT_MS, 90_000),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    switch (arg) {
      case "--root":
        options.root = resolve(next);
        index += 1;
        break;
      case "--family":
        options.family = next;
        index += 1;
        break;
      case "--shard":
        options.shard = integerOption(next, options.shard);
        index += 1;
        break;
      case "--shard-count":
        options.shardCount = integerOption(next, options.shardCount);
        index += 1;
        break;
      case "--remote":
        options.remote = next;
        index += 1;
        break;
      case "--attempts":
        options.attempts = integerOption(next, options.attempts);
        index += 1;
        break;
      case "--attempt-timeout-ms":
        options.attemptTimeoutMs = integerOption(next, options.attemptTimeoutMs);
        index += 1;
        break;
      case "--total-timeout-ms":
        options.totalTimeoutMs = integerOption(next, options.totalTimeoutMs);
        index += 1;
        break;
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const summary = prefetchHistory(options);
  const scope = `${summary.family} shard ${summary.shard}/${summary.shardCount}`;
  if (summary.skipped) {
    console.log(`unit history prefetch (${scope}): all ${summary.required} required object(s) already present`);
    return;
  }
  console.log(
    `unit history prefetch (${scope}): fetched ${summary.fetched} object(s) after ${summary.attempts} attempt(s) `
      + `for ${summary.entries.length} recorded test/gate entr${summary.entries.length === 1 ? "y" : "ies"}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
