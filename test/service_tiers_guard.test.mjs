import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateServiceTiers } from "../tools/service_tiers_guard.mjs";
import {
  loadTier1RefreshArtifactIds,
  productionFreshnessFindings,
  selectedArtifactsForRun,
} from "../tools/first_class_refresh.mjs";
import { targetsFromCli } from "../tools/live_url_smoke.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

test("service_tiers_guard.mjs --check passes on the committed repository", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "tools/service_tiers_guard.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /OK: tiered monorepo service contract verified/);
});

test("evaluateServiceTiers rejects re-introducing Tier-2 blockers into Pages deploy or push triggers on monitor", () => {
  const manifest = JSON.parse(read("architecture/service-tiers.json"));
  const pagesWorkflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const monitorWorkflow = read(".github/workflows/tier2-civic-monitor.yml");
  const ciWorkflow = read(".github/workflows/ci.yml");

  assert.deepEqual(
    evaluateServiceTiers({ manifest, pagesWorkflow, monitorWorkflow, ciWorkflow }),
    [],
  );

  const pollutedPages = `${pagesWorkflow}\n      - run: python3 test/functional/49_carto_basemap_key_live.py\n`;
  const pollutedErrors = evaluateServiceTiers({
    manifest,
    pagesWorkflow: pollutedPages,
    monitorWorkflow,
    ciWorkflow,
  });
  assert.ok(
    pollutedErrors.some((e) => e.includes("49_carto_basemap_key_live.py")),
    "re-adding Land CARTO smoke to Pages deploy must fail the guard",
  );

  const pushTriggeredMonitor = monitorWorkflow.replace("on:\n", "on:\n  push:\n    branches: [main]\n");
  const monitorErrors = evaluateServiceTiers({
    manifest,
    pagesWorkflow,
    monitorWorkflow: pushTriggeredMonitor,
    ciWorkflow,
  });
  assert.ok(
    monitorErrors.some((e) => e.includes("never push or pull_request")),
    "making the Tier-2 monitor push-triggered must fail the guard",
  );
});

test("first_class_refresh tier1 scope isolates procurement artifacts from Tier-2 staleness", () => {
  const registry = JSON.parse(read("site/data/source_contracts.json"));
  const tier1Ids = loadTier1RefreshArtifactIds(ROOT);
  assert.ok(tier1Ids.size >= 20, "expected Tier-1 procurement artifact IDs");

  const tier1Selected = selectedArtifactsForRun(registry, ROOT, "2026-12-15T00:00:00Z", true, "tier1");
  const tier2Selected = selectedArtifactsForRun(registry, ROOT, "2026-12-15T00:00:00Z", true, "tier2");
  assert.ok(tier1Selected.length > 0 && tier2Selected.length > 0);
  assert.equal(tier1Selected.length + tier2Selected.length, registry.first_class_artifacts.length);
  assert.ok(tier1Selected.every((row) => tier1Ids.has(row.id)));
  assert.ok(tier2Selected.every((row) => !tier1Ids.has(row.id)));

  const fakeReport = {
    surfaces: [
      { id: "contracts-open", public_artifact_path: "site/data/money_default_open.json", freshness_state: "fresh", source_vintage: "2026-12-15T00:00:00Z" },
      { id: "bsa-calendar", public_artifact_path: "site/data/bsa_calendar.json", freshness_state: "stale", source_vintage: "2026-12-01T00:00:00Z" },
    ],
  };
  assert.deepEqual(productionFreshnessFindings(fakeReport, { tier: "tier1", root: ROOT }), []);
  assert.equal(productionFreshnessFindings(fakeReport, { tier: "all", root: ROOT }).length, 1);

  const build = read("tools/build_cloudflare_pages.mjs");
  assert.match(build, /"--tier",\s*"tier1"/);
});

test("live_url_smoke --skip-meetings omits Tier-2 meeting targets for Pages deploy smoke", () => {
  const withMeetings = targetsFromCli({ baseUrl: "https://abc123.cityscroll.pages.dev", skipMeetings: false });
  const withoutMeetings = targetsFromCli({ baseUrl: "https://abc123.cityscroll.pages.dev", skipMeetings: true });
  assert.ok(withMeetings.length > 2);
  assert.deepEqual(
    withoutMeetings.map((t) => t.url),
    [
      "https://abc123.cityscroll.pages.dev/",
      "https://abc123.cityscroll.pages.dev/about.html",
    ],
  );
});
