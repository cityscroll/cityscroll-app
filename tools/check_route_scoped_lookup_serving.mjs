#!/usr/bin/env node
/**
 * Read-only production check: are the route-scoped warehouse lookups
 * (`zap-bbl`, `zap-project`, `doing-business`) served from their KV shards
 * with no fallback to the bundled static JSON baseline?
 *
 * Three evidence legs, all read-only:
 *   1. The public GET /health payload names the deployed revision.
 *   2. The last successful deploy's retained shard ensure receipt proves that
 *      exact revision deployed with all three shards confirmed and the enable
 *      flag on (the deploy workflow retains it as release evidence).
 *   3. A bounded `wrangler tail` window captures the Worker's own
 *      `warehouse_route_scoped:` diagnostics while the check probes the public
 *      lookup routes. Any `static-baseline` or `abort-retain-baseline`
 *      diagnostic is a finding; the shard path is the expected observation.
 *
 * The check never writes KV, never flips a flag, and never invents coverage:
 * a route with no observed diagnostic is reported `not_observed`, which is
 * distinct from a clean shard-serving observation. `doing-business` resolves
 * only inside the vendor-profile cron (08:00 UTC block), so the scheduled
 * caller overlaps that cron; a window that misses it records the gap rather
 * than claiming coverage.
 *
 * Usage:
 *   node tools/check_route_scoped_lookup_serving.mjs \
 *     --ensure-receipt <ensure-receipt.json> --out <receipt.json> [--findings <findings.txt>]
 *     [--health-url <url>] [--probe-url <url>]... [--tail-seconds <n>]
 *     [--wait-for-routes <csv>] [--worker-name <name>]
 *   node tools/check_route_scoped_lookup_serving.mjs \
 *     --tail-capture <capture.(nd)json(.txt)> --deployed-revision <40-hex> \
 *     [--ensure-receipt <ensure-receipt.json>] --out <receipt.json>
 *
 * Exit 0: no findings. Exit 1: findings (see --findings file / receipt).
 * Exit 2: the check itself could not run (usage, credentials, infra).
 */

import { spawn } from "node:child_process";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { providerEventsFromWranglerTailStream } from "./lib/worker_cost_acquisition.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIRECTORY = join(ROOT, "worker");

export const LOOKUP_SERVING_CHECK_SCHEMA = "cityscroll.route_scoped_lookup_serving_check.v1";
export const LOOKUP_SERVING_ROUTES = Object.freeze(["zap-bbl", "zap-project", "doing-business"]);
export const SHARD_SERVING_PATH = "route-scoped-shards";
export const BASELINE_SERVING_PATHS = Object.freeze(["static-baseline", "abort-retain-baseline"]);
export const DIAGNOSTIC_TAG = "warehouse_route_scoped:";
export const DIAGNOSTIC_EVENT = "warehouse-route-scoped-lookup";

export const DEFAULT_HEALTH_URL = "https://api.cityscroll.org/health";
export const DEFAULT_PROBE_URLS = Object.freeze([
  // One zap-outcomes read resolves both the zap-project and the zap-bbl
  // lookup, so a single probe produces both routes' diagnostics.
  "https://api.cityscroll.org/zap-outcomes?id=2022M0258",
]);
export const DEFAULT_WORKER_NAME = "cityscroll-worker";
export const WRANGLER_VERSION = "4.126.0";

const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
const MAX_FINDING_DETAILS = 20;

function arg(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
}

function argList(argv, name) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && argv[i + 1] != null) values.push(argv[i + 1]);
  }
  return values;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function parseDiagnosticParts(parts, scriptVersionId, timestamp, diagnostics) {
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (typeof part !== "string") continue;
    const trimmed = part.trim();
    let jsonText = null;
    if (trimmed === DIAGNOSTIC_TAG) {
      jsonText = typeof parts[i + 1] === "string" ? parts[i + 1] : null;
    } else if (trimmed.startsWith(DIAGNOSTIC_TAG)) {
      jsonText = trimmed.slice(DIAGNOSTIC_TAG.length).trim();
    }
    if (!jsonText) continue;
    let payload = null;
    try {
      payload = JSON.parse(jsonText);
    } catch {
      continue;
    }
    if (payload?.event !== DIAGNOSTIC_EVENT) continue;
    if (!LOOKUP_SERVING_ROUTES.includes(payload?.route)) continue;
    if (typeof payload?.path !== "string" || !payload.path) continue;
    diagnostics.push({
      route: payload.route,
      path: payload.path,
      status: typeof payload.status === "string" ? payload.status : null,
      reason: typeof payload.reason === "string" ? payload.reason : null,
      cache_state: typeof payload.cache_state === "string" ? payload.cache_state : null,
      key_mode: typeof payload.key_mode === "string" ? payload.key_mode : null,
      script_version_id: scriptVersionId,
      timestamp,
    });
  }
}

function extractDiagnosticsFromEvent(event, diagnostics) {
  const logs = Array.isArray(event?.logs) ? event.logs : [];
  const scriptVersionId = event?.$workers?.scriptVersion?.id
    || event?.scriptVersion?.id
    || null;
  for (const entry of logs) {
    const message = entry && typeof entry === "object" && !Array.isArray(entry)
      ? entry.message
      : entry;
    const parts = Array.isArray(message) ? message : [message];
    const timestamp = entry && typeof entry === "object" ? entry.timestamp ?? null : null;
    parseDiagnosticParts(parts, scriptVersionId, timestamp, diagnostics);
  }
}

/**
 * Pull the Worker's `warehouse_route_scoped:` diagnostic payloads out of
 * normalized tail events. console.log(tag, json) arrives as a two-element
 * message array; pretty/other framings arrive as one prefixed string.
 */
export function extractRouteScopedDiagnostics(events) {
  const diagnostics = [];
  for (const event of Array.isArray(events) ? events : []) {
    extractDiagnosticsFromEvent(event, diagnostics);
  }
  return diagnostics;
}

/**
 * Validate the retained deploy-time shard ensure receipt against the revision
 * the Worker actually reports. Returns findings (empty when the receipt proves
 * this revision deployed with all three shards confirmed and the flag on).
 */
export function validateShardEnsureReceipt(receipt, deployedRevision) {
  const findings = [];
  const routes = Array.isArray(receipt?.shards) ? receipt.shards : [];
  if (receipt?.schema !== "cityscroll.warehouse_route_scoped_deploy_ensure_receipt.v1") {
    findings.push({
      code: "deploy-evidence-unreadable",
      detail: "the retained shard ensure receipt is missing or has an unexpected schema",
    });
    return { ok: false, findings, summary: null };
  }
  if (receipt.deployed_revision !== deployedRevision) {
    findings.push({
      code: "deploy-evidence-mismatch",
      detail: `ensure receipt revision ${receipt.deployed_revision || "missing"} does not match the deployed revision ${deployedRevision}`,
    });
  }
  if (receipt.all_confirmed !== true || receipt.enable_flag !== true) {
    findings.push({
      code: "deploy-evidence-shards-unconfirmed",
      detail: `ensure receipt reports all_confirmed=${receipt.all_confirmed} enable_flag=${receipt.enable_flag}`,
    });
  }
  if (receipt.kill_switch_active === true) {
    findings.push({
      code: "deploy-evidence-kill-switch",
      detail: "the shard kill switch was active for the deployed revision",
    });
  }
  if (receipt?.vars?.WAREHOUSE_ROUTE_SCOPED_SHARDS !== "enabled") {
    findings.push({
      code: "deploy-evidence-flag-off",
      detail: "the deployed revision did not carry WAREHOUSE_ROUTE_SCOPED_SHARDS=enabled",
    });
  }
  for (const route of LOOKUP_SERVING_ROUTES) {
    const shard = routes.find((entry) => entry?.route === route);
    if (!shard || !SHA256_RE.test(String(shard?.payload_sha256 || ""))) {
      findings.push({
        code: "deploy-evidence-shard-missing",
        detail: `ensure receipt names no confirmed SHA-256 shard for ${route}`,
      });
    }
  }
  return {
    ok: findings.length === 0,
    findings,
    summary: {
      deployed_revision: receipt.deployed_revision || null,
      all_confirmed: receipt.all_confirmed === true,
      enable_flag: receipt.enable_flag === true,
      shards: LOOKUP_SERVING_ROUTES.map((route) => {
        const shard = routes.find((entry) => entry?.route === route);
        return { route, payload_sha256: shard?.payload_sha256 || null };
      }),
    },
  };
}

function recordBaselineFallback(entries, route, path, reason) {
  const normalizedReason = reason || null;
  const existing = entries.find((item) => (
    item.route === route && item.path === path && item.reason === normalizedReason
  ));
  if (existing) {
    existing.count += 1;
    return;
  }
  if (entries.length < MAX_FINDING_DETAILS) {
    entries.push({ route, path, reason: normalizedReason, count: 1 });
  }
}

function collectFallbackFindings(entries) {
  const findings = [];
  for (const route of LOOKUP_SERVING_ROUTES) {
    for (const item of entries) {
      if (item.route !== route) continue;
      findings.push({
        code: "baseline-fallback-observed",
        route: item.route,
        path: item.path,
        reason: item.reason,
        count: item.count,
        detail: `${item.route} resolved ${item.count} lookup(s) through ${item.path}${item.reason ? ` (${item.reason})` : ""} instead of its route-scoped shard`,
      });
    }
  }
  return findings;
}

/**
 * Classify observed diagnostics into the check verdict. Baseline-path events
 * are findings. Probe-backed routes with zero observations are coverage
 * findings (the probe guarantees a lookup attempt, so silence means the check
 * saw nothing); routes no probe can reach (doing-business) stay an honest
 * `not_observed` gap instead.
 */
export function classifyRouteScopedServing(diagnostics, { probedRoutes = [] } = {}) {
  const perRoute = {};
  for (const route of LOOKUP_SERVING_ROUTES) {
    perRoute[route] = {
      observed: 0,
      [SHARD_SERVING_PATH]: 0,
      "static-baseline": 0,
      "abort-retain-baseline": 0,
      other_path: 0,
    };
  }
  const fallbackEntries = [];
  let otherEvents = 0;
  for (const diagnostic of Array.isArray(diagnostics) ? diagnostics : []) {
    const bucket = perRoute[diagnostic.route];
    if (!bucket) continue;
    bucket.observed += 1;
    if (diagnostic.path === SHARD_SERVING_PATH) {
      bucket[SHARD_SERVING_PATH] += 1;
    } else if (BASELINE_SERVING_PATHS.includes(diagnostic.path)) {
      bucket[diagnostic.path] += 1;
      recordBaselineFallback(fallbackEntries, diagnostic.route, diagnostic.path, diagnostic.reason);
    } else {
      bucket.other_path += 1;
      otherEvents += 1;
    }
  }
  for (const route of LOOKUP_SERVING_ROUTES) {
    const bucket = perRoute[route];
    if (bucket.observed === 0) bucket.status = "not_observed";
    else if (bucket["static-baseline"] > 0 || bucket["abort-retain-baseline"] > 0) bucket.status = "baseline-fallback";
    else if (bucket[SHARD_SERVING_PATH] === bucket.observed) bucket.status = "shard-served";
    else bucket.status = "other-path";
  }
  const findings = collectFallbackFindings(fallbackEntries);
  for (const route of probedRoutes) {
    if ((perRoute[route]?.observed || 0) === 0) {
      findings.push({
        code: "coverage-missing",
        route,
        detail: `the probe window produced no ${route} diagnostic, so shard serving could not be confirmed`,
      });
    }
  }
  return {
    per_route: perRoute,
    findings,
    totals: {
      diagnostics: diagnostics.length,
      shard_served: diagnostics.filter((d) => d.path === SHARD_SERVING_PATH).length,
      baseline_served: diagnostics.filter((d) => BASELINE_SERVING_PATHS.includes(d.path)).length,
      other_path: otherEvents,
    },
  };
}

export function lookupServingVerdict({ ensureFindings = [], serving }) {
  if ((serving?.totals?.baseline_served || 0) > 0) return "baseline-fallback-observed";
  if (ensureFindings.length > 0) return "deploy-evidence-mismatch";
  if ((serving?.findings || []).some((finding) => finding.code === "coverage-missing")) {
    return "coverage-incomplete";
  }
  if ((serving?.totals?.diagnostics || 0) === 0) return "no-diagnostics-observed";
  return "shard-serving-observed";
}

async function readDeployedRevision(fetchImpl, healthUrl) {
  const response = await fetchImpl(healthUrl, {
    cache: "no-store",
    redirect: "error",
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
  });
  if (!response.ok) throw new Error(`health endpoint returned HTTP ${response.status}`);
  const payload = await response.json();
  const commit = String(payload?.commit || "").trim().toLowerCase();
  if (!COMMIT_RE.test(commit)) {
    throw new Error("health endpoint did not report a full deployable commit");
  }
  return commit;
}

async function runProbe(fetchImpl, url, timeoutMs = 30000) {
  const separator = url.includes("?") ? "&" : "?";
  const probeUrl = `${url}${separator}_serving_check=${Date.now()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(probeUrl, {
      cache: "no-store",
      redirect: "error",
      headers: { "Cache-Control": "no-cache", "User-Agent": "cityscroll-route-scoped-serving-check/1.0" },
      signal: controller.signal,
    });
    await response.arrayBuffer().catch(() => null);
    return { url, ok: response.ok, status: response.status };
  } catch (error) {
    return {
      url,
      ok: false,
      status: null,
      error: error?.name === "AbortError" ? "request timeout" : String(error?.message || error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function terminate(child) {
  return new Promise((resolvePromise) => {
    if (child.exitCode != null || child.signalCode != null) return resolvePromise();
    const killer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, 5000);
    child.once("close", () => {
      clearTimeout(killer);
      resolvePromise();
    });
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  });
}

/** Bounded (≤3 route names) set-membership check for the tail poll loop. */
function allRoutesObserved(observedRoutes, waitForRoutes) {
  return waitForRoutes.every((route) => observedRoutes.has(route));
}

/**
 * Capture one bounded tail window. Spawns `wrangler tail --format json`,
 * probes the public lookup routes, and stops early once every wait-for route
 * has produced a diagnostic. Only the extracted diagnostics leave this
 * function; the raw capture (which can carry unrelated traffic) stays local
 * and is never uploaded.
 */
export async function captureTailWindow({
  workerName = DEFAULT_WORKER_NAME,
  tailSeconds = 1200,
  settleMs = 8000,
  probes = DEFAULT_PROBE_URLS,
  waitForRoutes = LOOKUP_SERVING_ROUTES,
  fetchImpl = globalThis.fetch,
  env = process.env,
  spawnImpl = spawn,
  sleepImpl = sleep,
} = {}) {
  const captureDir = mkdtempSync(join(tmpdir(), "route-scoped-tail-"));
  const capturePath = join(captureDir, "capture.ndjson");
  const stderrPath = join(captureDir, "stderr.txt");
  const out = createWriteStream(capturePath, { mode: 0o600 });
  const err = createWriteStream(stderrPath, { mode: 0o600 });
  const child = spawnImpl("npx", [`wrangler@${WRANGLER_VERSION}`, "tail", workerName, "--format", "json"], {
    cwd: WORKER_DIRECTORY,
    env: { ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(err);
  let childExit = null;
  child.once("close", (code, signal) => {
    childExit = { code, signal };
  });

  const startedAt = Date.now();
  const deadline = startedAt + tailSeconds * 1000;
  const probeResults = [];
  let earlyExit = false;
  let stopReason = "deadline";
  try {
    await sleepImpl(settleMs);
    if (childExit != null) {
      stopReason = "tail-exited";
      return {
        capturePath,
        probeResults,
        earlyExit,
        stopReason,
        window_ms: Date.now() - startedAt,
        tail_exit: childExit,
      };
    }
    for (const url of probes) {
      probeResults.push(await runProbe(fetchImpl, url));
    }
    // Poll until every wait-for route has a diagnostic or the deadline hits.
    while (Date.now() < deadline) {
      await sleepImpl(2000);
      if (childExit != null) {
        stopReason = "tail-exited";
        break;
      }
      let text = "";
      try {
        text = readFileSync(capturePath, "utf8");
      } catch {
        continue;
      }
      const diagnostics = extractRouteScopedDiagnostics(providerEventsFromWranglerTailStream(text));
      const observedRoutes = new Set(diagnostics.map((d) => d.route));
      if (allRoutesObserved(observedRoutes, waitForRoutes)) {
        earlyExit = true;
        stopReason = "all-routes-observed";
        break;
      }
    }
    return {
      capturePath,
      probeResults,
      earlyExit,
      stopReason,
      window_ms: Date.now() - startedAt,
      tail_exit: childExit,
    };
  } finally {
    await terminate(child);
    out.end();
    err.end();
  }
}

function readCapture(capturePath) {
  const text = readFileSync(capturePath, "utf8");
  if (Buffer.byteLength(text, "utf8") > MAX_CAPTURE_BYTES) {
    throw new Error("tail capture exceeded the bounded size");
  }
  return providerEventsFromWranglerTailStream(text);
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function writeFindings(path, findings) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const lines = findings.slice(0, MAX_FINDING_DETAILS).map((finding) => finding.detail);
  writeFileSync(path, `${lines.join("\n")}${lines.length ? "\n" : ""}`, { mode: 0o600 });
}

export async function main(argv = process.argv.slice(2), {
  fetchImpl = globalThis.fetch,
  env = process.env,
  spawnImpl = spawn,
  sleepImpl = sleep,
} = {}) {
  const outPath = arg(argv, "--out");
  const findingsPath = arg(argv, "--findings");
  const ensureReceiptPath = arg(argv, "--ensure-receipt");
  const healthUrl = arg(argv, "--health-url", DEFAULT_HEALTH_URL);
  const captureArg = arg(argv, "--tail-capture");
  const revisionArg = String(arg(argv, "--deployed-revision", "") || "").trim().toLowerCase();
  const tailSeconds = Math.min(Math.max(Number(arg(argv, "--tail-seconds", "1200")) || 1200, 30), 1800);
  const workerName = arg(argv, "--worker-name", DEFAULT_WORKER_NAME);
  const probeUrls = argList(argv, "--probe-url").length ? argList(argv, "--probe-url") : [...DEFAULT_PROBE_URLS];
  const waitForRoutes = (arg(argv, "--wait-for-routes", LOOKUP_SERVING_ROUTES.join(",")) || "")
    .split(",").map((route) => route.trim()).filter(Boolean);
  for (const route of waitForRoutes) {
    if (!LOOKUP_SERVING_ROUTES.includes(route)) {
      console.error(`--wait-for-routes entries must be among ${LOOKUP_SERVING_ROUTES.join(", ")}`);
      return 2;
    }
  }
  if (!outPath) {
    console.error("--out <receipt.json> is required");
    return 2;
  }
  if (!captureArg && !env.CLOUDFLARE_API_TOKEN) {
    console.error("CLOUDFLARE_API_TOKEN is required for a live tail window (or pass --tail-capture)");
    return 2;
  }

  // Routes whose lookups a public probe always triggers. doing-business only
  // resolves inside the vendor-profile cron, so it is never probe-backed.
  const probeBackedRoutes = probeUrls.length ? ["zap-bbl", "zap-project"] : [];
  const checkedAt = new Date().toISOString();
  const receipt = {
    schema: LOOKUP_SERVING_CHECK_SCHEMA,
    checked_at: checkedAt,
    mode: captureArg ? "offline-capture" : "live-tail",
    deployed_revision: null,
    ensure: null,
    window: null,
    probes: [],
    totals: null,
    per_route: null,
    coverage: { probed_routes: probeBackedRoutes, wait_for_routes: waitForRoutes },
    verdict: null,
    findings: [],
  };
  const finish = (verdict, findings, exitCode) => {
    receipt.verdict = verdict;
    receipt.findings = findings;
    writeJson(outPath, receipt);
    writeFindings(findingsPath, findings);
    for (const finding of findings) console.error(`finding: ${finding.detail}`);
    console.log(JSON.stringify({ verdict, findings: findings.length }, null, 2));
    return exitCode;
  };

  try {
    // Leg 1+2: deployed revision and the retained deploy-time ensure receipt.
    const deployedRevision = captureArg
      ? revisionArg
      : await readDeployedRevision(fetchImpl, healthUrl);
    if (!COMMIT_RE.test(deployedRevision)) {
      console.error("the deployed revision could not be determined as a full commit");
      return 2;
    }
    receipt.deployed_revision = deployedRevision;

    const ensureFindings = [];
    if (ensureReceiptPath) {
      let ensureReceipt = null;
      try {
        ensureReceipt = JSON.parse(readFileSync(ensureReceiptPath, "utf8"));
      } catch (error) {
        ensureFindings.push({
          code: "deploy-evidence-unreadable",
          detail: `ensure receipt could not be read: ${String(error?.message || error)}`,
        });
      }
      if (ensureReceipt) {
        const validation = validateShardEnsureReceipt(ensureReceipt, deployedRevision);
        receipt.ensure = validation.summary;
        ensureFindings.push(...validation.findings);
      }
    } else {
      ensureFindings.push({
        code: "deploy-evidence-missing",
        detail: "no shard ensure receipt was provided, so deploy-time confirmation is unverified",
      });
    }

    // Leg 3: bounded tail window (live or a saved capture) → diagnostics.
    let events;
    let windowInfo = null;
    if (captureArg) {
      events = readCapture(captureArg);
      receipt.window = { mode: "offline-capture", source: "saved-capture" };
    } else {
      windowInfo = await captureTailWindow({
        workerName,
        tailSeconds,
        probes: probeUrls,
        waitForRoutes,
        fetchImpl,
        env,
        spawnImpl,
        sleepImpl,
      });
      receipt.window = {
        mode: "live-tail",
        seconds_requested: tailSeconds,
        window_ms: windowInfo.window_ms,
        early_exit: windowInfo.earlyExit,
        stop_reason: windowInfo.stopReason,
        tail_exit: windowInfo.tail_exit,
      };
      receipt.probes = windowInfo.probeResults;
      events = readCapture(windowInfo.capturePath);
      if (windowInfo.probeResults.some((probe) => !probe.ok)) {
        ensureFindings.push(...windowInfo.probeResults.filter((probe) => !probe.ok).map((probe) => ({
          code: "probe-failed",
          route: null,
          detail: `lookup probe ${probe.url} failed (${probe.status != null ? `HTTP ${probe.status}` : probe.error})`,
        })));
      }
    }

    const diagnostics = extractRouteScopedDiagnostics(events);
    const serving = classifyRouteScopedServing(diagnostics, { probedRoutes: captureArg ? [] : probeBackedRoutes });
    receipt.totals = serving.totals;
    receipt.per_route = serving.per_route;

    const findings = [...ensureFindings, ...serving.findings];
    const verdict = lookupServingVerdict({ ensureFindings, serving });
    if (verdict === "no-diagnostics-observed") {
      findings.push({
        code: "no-diagnostics-observed",
        detail: "the tail window contained no route-scoped lookup diagnostics, so shard serving was not confirmed",
      });
    }
    const clean = verdict === "shard-serving-observed" && findings.length === 0;
    return finish(verdict, findings, clean ? 0 : 1);
  } catch (error) {
    console.error(`route-scoped lookup serving check could not run: ${String(error?.message || error)}`);
    receipt.verdict = "check-error";
    writeJson(outPath, receipt);
    writeFindings(findingsPath, []);
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 2;
  }
}
