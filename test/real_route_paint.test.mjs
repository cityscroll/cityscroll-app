import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

import {
  GOALS,
  KNOWN_MISS_BASELINE,
  ROUTES,
  RUNS_PER_ROUTE,
  evaluateFixture,
  median,
} from "../tools/real_route_paint.mjs";

const TOOL = fileURLToPath(new URL("../tools/real_route_paint.mjs", import.meta.url));

function passingSample(overrides = {}) {
  return {
    ttfbMs: 180,
    fcpMs: 800,
    lcpMs: 1600,
    cls: 0.01,
    transferBytes: 120000,
    telemetryBlocked: 1,
    ...overrides,
  };
}

function fixtureFrom(mutate) {
  const routes = {};
  for (const route of ROUTES) {
    routes[route] = Array.from({ length: RUNS_PER_ROUTE }, () => passingSample());
  }
  mutate(routes);
  return { origin: "https://fixture.example", routes };
}

test("median uses the middle of three ordered samples", () => {
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(median([1, 3]), 2);
});

test("six deployed routes are judged against the named baseline", () => {
  assert.deepEqual(ROUTES, [
    "/now/",
    "/meetings/",
    "/near-you/",
    "/search/?q=housing",
    "/browse/contracts/",
    "/wincitywork/live",
  ]);
  assert.equal(KNOWN_MISS_BASELINE.name, "real-route-paint-2026-12-22");
  assert.equal(GOALS.fcpMs, 1000);
  assert.equal(GOALS.lcpMs, 2500);
  assert.equal(GOALS.cls, 0.1);
  const report = evaluateFixture(fixtureFrom(() => {}));
  assert.equal(report.ok, true);
  assert.equal(report.routes.length, 6);
  assert.equal(report.routes[0].ttfbMs, 180);
  assert.equal(report.routes[0].transferBytes, 120000);
});

test("a run slower than its baseline fails the job", () => {
  const route = ROUTES[0];
  const known = KNOWN_MISS_BASELINE.routes[route] || {};
  const slower = passingSample({
    fcpMs: (known.fcpMs ?? GOALS.fcpMs) + 50,
    lcpMs: (known.lcpMs ?? GOALS.lcpMs) + 50,
    cls: (known.cls ?? GOALS.cls) + 0.05,
  });
  const fixture = fixtureFrom((routes) => {
    routes[route] = Array.from({ length: RUNS_PER_ROUTE }, () => ({ ...slower }));
  });
  const report = evaluateFixture(fixture);
  assert.equal(report.ok, false);
  const judged = report.routes.find((entry) => entry.route === route);
  assert.equal(judged.metrics.every((metric) => metric.regresses), true);

  withTempDirSync("real-route-paint", (directory) => {
    const fixturePath = join(directory, "slower.json");
    writeFileSync(fixturePath, JSON.stringify(fixture));
    const child = spawnSync(process.execPath, [TOOL, "--fixture", fixturePath], {
      encoding: "utf8",
    });
    assert.equal(child.status, 1, child.stderr || child.stdout);
    assert.match(child.stdout, /ok=false/);
  });
});

test("known-miss ceilings stay at or above the goals", () => {
  for (const [route, ceilings] of Object.entries(KNOWN_MISS_BASELINE.routes)) {
    assert.ok(ROUTES.includes(route), route);
    for (const [key, limit] of Object.entries(ceilings)) {
      assert.ok(limit > GOALS[key], `${route} ${key} baseline is not a known miss`);
    }
  }
});

test("workflow loads production on a schedule and after deploy without gating merges", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/real-route-paint.yml", import.meta.url),
    "utf8",
  );
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /cron: "43 6 \* \* \*"/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /Deploy Cloudflare Pages/);
  assert.match(workflow, /Deploy worker/);
  assert.doesNotMatch(workflow, /^  pull_request:\s*$/m);
  assert.doesNotMatch(workflow, /^  merge_group:\s*$/m);
  assert.match(workflow, /tools\/real_route_paint\.mjs/);
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.doesNotMatch(ci, /real-route-paint/);
});
