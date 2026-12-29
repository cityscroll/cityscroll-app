#!/usr/bin/env node
/**
 * Measure deployed public routes the way a throttled phone loads them.
 *
 * The pull-request performance job serves a local static tree with no network
 * throttle. This tool loads the live origin at 390px, 1.6 Mbps, 150 ms
 * latency, and 4x CPU, three times per route, and compares medians with the
 * paint goals. Known misses are the named baseline below. A median slower
 * than that baseline fails the process. The baseline may only be edited
 * downward.
 *
 *   node tools/real_route_paint.mjs --out artifacts/real-route-paint/report.json
 *   node tools/real_route_paint.mjs --fixture samples.json
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const ORIGIN = "https://cityscroll.org";

export const ROUTES = Object.freeze([
  "/now/",
  "/meetings/",
  "/near-you/",
  "/search/?q=housing",
  "/browse/contracts/",
  "/wincitywork/live",
]);

export const GOALS = Object.freeze({
  fcpMs: 1000,
  lcpMs: 2500,
  cls: 0.1,
});

export const VIEWPORT_WIDTH_PX = 390;
export const VIEWPORT_HEIGHT_PX = 844;
export const DOWNLOAD_BITS_PER_SECOND = 1_600_000;
export const LATENCY_MS = 150;
export const CPU_SLOWDOWN = 4;
export const RUNS_PER_ROUTE = 3;

/**
 * Named ceilings for metrics that missed the goals on the 2026-12-22
 * production sample (median of three throttled loads of https://cityscroll.org).
 * Headroom above each median is 10 percent, at least 50 ms or 0.02 CLS,
 * rounded up to 50 ms or 0.01 CLS. Later edits may only lower a ceiling.
 *
 * Measured medians → ceiling:
 * /now/ FCP and LCP 2716 → 3000
 * /meetings/ FCP and LCP 2684 → 3000
 * /near-you/ FCP 1128 → 1250; CLS 0.258 → 0.29
 * /search/?q=housing FCP 1084 → 1200
 * /browse/contracts/ FCP 1064 → 1200
 * /wincitywork/live CLS 0.218 → 0.24
 */
export const KNOWN_MISS_BASELINE = Object.freeze({
  name: "real-route-paint-2026-12-22",
  routes: Object.freeze({
    "/now/": Object.freeze({ fcpMs: 3000, lcpMs: 3000 }),
    "/meetings/": Object.freeze({ fcpMs: 3000, lcpMs: 3000 }),
    "/near-you/": Object.freeze({ fcpMs: 1250, cls: 0.29 }),
    "/search/?q=housing": Object.freeze({ fcpMs: 1200 }),
    "/browse/contracts/": Object.freeze({ fcpMs: 1200 }),
    "/wincitywork/live": Object.freeze({ cls: 0.24 }),
  }),
});

const GOAL_KEYS = Object.freeze(["fcpMs", "lcpMs", "cls"]);
const SAMPLE_KEYS = Object.freeze(["ttfbMs", "fcpMs", "lcpMs", "cls", "transferBytes"]);

export function median(values) {
  const sorted = [...values].map(Number).sort((a, b) => a - b);
  if (sorted.length === 0) {
    throw new Error("median of an empty sample");
  }
  if (sorted.some((value) => !Number.isFinite(value))) {
    throw new Error("median requires finite numbers");
  }
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeSamples(samples) {
  if (!Array.isArray(samples) || samples.length !== RUNS_PER_ROUTE) {
    throw new Error(`each route needs ${RUNS_PER_ROUTE} samples`);
  }
  const summary = { runs: samples.length };
  for (const key of SAMPLE_KEYS) {
    summary[key] = median(samples.map((sample) => sample[key]));
  }
  summary.telemetryBlocked = samples.reduce(
    (sum, sample) => sum + Number(sample.telemetryBlocked || 0),
    0,
  );
  return summary;
}

function limitFor(route, key) {
  const known = KNOWN_MISS_BASELINE.routes[route];
  if (known && Object.hasOwn(known, key)) return known[key];
  return GOALS[key];
}

export function judgeRoute(route, summary) {
  const metrics = GOAL_KEYS.map((key) => {
    const value = summary[key];
    const goal = GOALS[key];
    const limit = limitFor(route, key);
    return {
      key,
      value,
      goal,
      limit,
      missesGoal: value > goal,
      regresses: value > limit,
    };
  });
  return {
    route,
    ok: metrics.every((metric) => !metric.regresses),
    metrics,
    ttfbMs: summary.ttfbMs,
    transferBytes: summary.transferBytes,
    telemetryBlocked: summary.telemetryBlocked,
  };
}

export function evaluateFixture(fixture) {
  const routes = fixture?.routes;
  if (!routes || typeof routes !== "object") {
    throw new Error("fixture.routes must be an object");
  }
  const missing = ROUTES.filter((route) => !Object.hasOwn(routes, route));
  if (missing.length) {
    throw new Error(`fixture is missing routes: ${missing.join(", ")}`);
  }
  const judged = ROUTES.map((route) => judgeRoute(route, summarizeSamples(routes[route])));
  return {
    schema: "cityscroll.real_route_paint.v1",
    origin: fixture.origin || null,
    baseline: KNOWN_MISS_BASELINE.name,
    goals: GOALS,
    profile: profile(),
    ok: judged.every((route) => route.ok),
    routes: judged,
  };
}

export function profile() {
  return {
    viewportWidthPx: VIEWPORT_WIDTH_PX,
    viewportHeightPx: VIEWPORT_HEIGHT_PX,
    downloadBitsPerSecond: DOWNLOAD_BITS_PER_SECOND,
    latencyMs: LATENCY_MS,
    cpuSlowdown: CPU_SLOWDOWN,
    runsPerRoute: RUNS_PER_ROUTE,
  };
}

function pythonDriver() {
  return String.raw`
import json, sys
from playwright.sync_api import sync_playwright

spec = json.loads(sys.stdin.read())
download_bps = spec["downloadBitsPerSecond"] / 8.0

init = """
(() => {
  window.__realRoutePaint = { cls: 0, lcpMs: 0 };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) window.__realRoutePaint.cls += entry.value || 0;
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch (error) {}
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) window.__realRoutePaint.lcpMs = entries[entries.length - 1].startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch (error) {}
})();
"""

out = []
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        for route in spec["routes"]:
            # Prime cold post-deploy Worker isolates / edge caches with one unmeasured
            # warmup visit (telemetry blocked) so transient cold-start TTFB spikes do
            # not cause false paint regressions immediately after deploy.
            warm_ctx = browser.new_context(
                viewport={"width": spec["viewportWidth"], "height": spec["viewportHeight"]},
                device_scale_factor=1,
            )
            try:
                warm_page = warm_ctx.new_page()
                warm_session = warm_ctx.new_cdp_session(warm_page)
                warm_session.send("Network.enable")
                warm_session.send("Network.setBlockedURLs", {"urls": [
                    "*performance-events*",
                    "*cloudflareinsights.com*",
                    "*clarity.ms*",
                    "*google-analytics.com*",
                    "*googletagmanager.com*",
                ]})
                print(f"warming {route}", file=sys.stderr, flush=True)
                warm_page.goto(spec["origin"].rstrip("/") + route, wait_until="domcontentloaded", timeout=60000)
            except Exception as err:
                print(f"warmup note for {route}: {err}", file=sys.stderr, flush=True)
            finally:
                warm_ctx.close()
            samples = []
            for run_index in range(spec["runs"]):
                blocked = {"n": 0}
                context = browser.new_context(
                    viewport={"width": spec["viewportWidth"], "height": spec["viewportHeight"]},
                    device_scale_factor=1,
                )
                page = context.new_page()
                page.add_init_script(init)
                session = context.new_cdp_session(page)
                session.send("Network.enable")
                session.send("Network.emulateNetworkConditions", {
                    "offline": False,
                    "latency": spec["latencyMs"],
                    "downloadThroughput": download_bps,
                    "uploadThroughput": download_bps,
                })
                session.send("Network.setBlockedURLs", {"urls": [
                    "*performance-events*",
                    "*cloudflareinsights.com*",
                    "*clarity.ms*",
                    "*google-analytics.com*",
                    "*googletagmanager.com*",
                ]})
                def on_failed(event, counter=blocked):
                    if event.get("blockedReason"):
                        counter["n"] += 1
                session.on("Network.loadingFailed", on_failed)
                session.send("Emulation.setCPUThrottlingRate", {"rate": spec["cpuSlowdown"]})
                print(f"loading {route} run {run_index + 1}", file=sys.stderr, flush=True)
                page.goto(spec["origin"].rstrip("/") + route, wait_until="domcontentloaded", timeout=120000)
                try:
                    page.wait_for_load_state("load", timeout=20000)
                except Exception:
                    print(f"load event still open for {route} run {run_index + 1}", file=sys.stderr, flush=True)
                page.wait_for_timeout(750)
                metrics = page.evaluate("""() => {
                  const nav = performance.getEntriesByType("navigation")[0];
                  const paints = performance.getEntriesByType("paint");
                  const fcp = paints.find((entry) => entry.name === "first-contentful-paint");
                  const resources = performance.getEntriesByType("resource");
                  const transfer = (nav ? nav.transferSize || 0 : 0)
                    + resources.reduce((sum, entry) => sum + (entry.transferSize || 0), 0);
                  return {
                    ttfbMs: nav ? nav.responseStart - nav.startTime : 0,
                    fcpMs: fcp ? fcp.startTime : 0,
                    lcpMs: window.__realRoutePaint.lcpMs || 0,
                    cls: window.__realRoutePaint.cls || 0,
                    transferBytes: transfer,
                  };
                }""")
                metrics["telemetryBlocked"] = blocked["n"]
                samples.append(metrics)
                context.close()
            out.append({"route": route, "samples": samples})
    finally:
        browser.close()
json.dump({"routes": {item["route"]: item["samples"] for item in out}}, sys.stdout)
`;
}

export function measureLive({ origin = ORIGIN, python = "python3" } = {}) {
  const spec = {
    origin,
    routes: ROUTES,
    runs: RUNS_PER_ROUTE,
    viewportWidth: VIEWPORT_WIDTH_PX,
    viewportHeight: VIEWPORT_HEIGHT_PX,
    downloadBitsPerSecond: DOWNLOAD_BITS_PER_SECOND,
    latencyMs: LATENCY_MS,
    cpuSlowdown: CPU_SLOWDOWN,
  };
  const child = spawnSync(python, ["-c", pythonDriver()], {
    input: JSON.stringify(spec),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.status !== 0) {
    throw new Error(
      `live paint driver failed (${child.status}): ${(child.stderr || child.stdout || "").slice(-4000)}`,
    );
  }
  const fixture = JSON.parse(child.stdout);
  fixture.origin = origin;
  return fixture;
}

function metricsByKey(metrics) {
  return Object.fromEntries(metrics.map((metric) => [metric.key, metric]));
}

function goalMissKeys(metrics) {
  return metrics.filter((metric) => metric.missesGoal).map((metric) => metric.key);
}

function formatRouteLine(route) {
  const byKey = metricsByKey(route.metrics);
  const misses = goalMissKeys(route.metrics);
  return [
    route.route,
    Math.round(route.ttfbMs),
    Math.round(byKey.fcpMs.value),
    Math.round(byKey.lcpMs.value),
    byKey.cls.value.toFixed(3),
    Math.round(route.transferBytes),
    misses.join(",") || "none",
  ].join(" | ");
}

function printReport(report) {
  const lines = [
    `baseline ${report.baseline} ok=${report.ok}`,
    "route | ttfb ms | fcp ms | lcp ms | cls | transfer bytes | goal misses",
  ];
  for (const route of report.routes) lines.push(formatRouteLine(route));
  return lines.join("\n");
}

function usage() {
  return `Usage: node tools/real_route_paint.mjs [--origin URL] [--out file] [--fixture file] [--report-only]`;
}

function main(argv) {
  let origin = ORIGIN;
  let outPath = "";
  let fixturePath = "";
  let reportOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--origin") origin = argv[++index];
    else if (arg === "--out") outPath = argv[++index];
    else if (arg === "--fixture") fixturePath = argv[++index];
    else if (arg === "--report-only") reportOnly = true;
    else if (arg === "--help") {
      console.log(usage());
      return 0;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  const fixture = fixturePath
    ? JSON.parse(readFileSync(fixturePath, "utf8"))
    : measureLive({ origin });
  if (!fixture.origin) fixture.origin = origin;
  const report = evaluateFixture(fixture);
  report.measuredAt = new Date().toISOString();
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text);
  }
  console.log(printReport(report));
  if (reportOnly) return 0;
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
