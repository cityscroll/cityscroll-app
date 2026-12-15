import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  evaluateServiceTiers,
  parseWorkflow,
  stepsInvoking,
  workflowSteps,
} from "../tools/service_tiers_guard.mjs";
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
  const pagesWorkflow = parseWorkflow(read(".github/workflows/deploy-cloudflare-pages.yml"));
  const monitorWorkflow = parseWorkflow(read(".github/workflows/tier2-civic-monitor.yml"));
  const ciWorkflow = parseWorkflow(read(".github/workflows/ci.yml"));

  assert.deepEqual(
    evaluateServiceTiers({ manifest, pagesWorkflow, monitorWorkflow, ciWorkflow }),
    [],
  );

  const pollutedPages = structuredClone(pagesWorkflow);
  pollutedPages.jobs.smoke.steps.push({ run: "python3 test/functional/49_carto_basemap_key_live.py" });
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

  const pushTriggeredMonitor = structuredClone(monitorWorkflow);
  pushTriggeredMonitor.on.push = { branches: ["main"] };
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

  const commentedOnly = structuredClone(monitorWorkflow);
  commentedOnly.jobs.observe.steps = commentedOnly.jobs.observe.steps.filter((step) => (
    !stepsInvoking({ jobs: { observe: { steps: [step] } } }, "test/functional/20_demo_links.py").length
  ));
  commentedOnly.jobs.observe.steps.push({ run: "# python3 test/functional/20_demo_links.py" });
  assert.ok(evaluateServiceTiers({
    manifest,
    pagesWorkflow,
    monitorWorkflow: commentedOnly,
    ciWorkflow,
  }).some((e) => e.includes("20_demo_links.py")));
});

test("production checks must run after deploy and monitor commands must be enabled", () => {
  const inputs = {
    manifest: JSON.parse(read("architecture/service-tiers.json")),
    pagesWorkflow: parseWorkflow(read(".github/workflows/deploy-cloudflare-pages.yml")),
    monitorWorkflow: parseWorkflow(read(".github/workflows/tier2-civic-monitor.yml")),
    ciWorkflow: parseWorkflow(read(".github/workflows/ci.yml")),
  };
  function rejects(change, expected) {
    const copy = structuredClone(inputs);
    change(copy);
    assert.match(evaluateServiceTiers(copy).join("\n"), expected);
  }
  rejects(({ pagesWorkflow: w }) => { w.jobs.smoke.needs = []; }, /Tier-1/);
  rejects(({ pagesWorkflow: w }) => { w.jobs.smoke.if = false; }, /Tier-1/);
  rejects(({ pagesWorkflow: w }) => {
    w.jobs.smoke.steps.find((s) => s.run?.includes("tools/pages_route_parity.mjs")).if = "false";
  }, /pages_route_parity/);
  rejects(({ monitorWorkflow: w }) => { w.jobs.observe.if = false; }, /20_demo_links/);
  rejects(({ ciWorkflow: w }) => {
    const s = Object.values(w.jobs).flatMap((job) => job.steps || []).find((step) => step.id === "scope");
    s.run = s.run.replace("needs.changes.outputs.tier2_land", "needs.changes.outputs.frontend");
  }, /land-interaction/);
  rejects(({ ciWorkflow: w }) => {
    const s = w.jobs["reading-level"].steps.find((step) => step.run?.includes("property_a11y_census.mjs"));
    s.run = s.run.replace("needs.changes.outputs.tier2_property", "needs.changes.outputs.frontend");
  }, /property_a11y_census/);
});

test("a scoped refresh cannot silently lose its release gates", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "service-tiers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = { first_class_artifacts: [{ id: "contracts-open" }, { id: "bsa-calendar" }] };
  const select = (tier) => selectedArtifactsForRun(registry, root, "2026-12-15T00:00:00Z", true, tier);
  assert.deepEqual(select("all"), registry.first_class_artifacts);
  assert.throws(() => select("tier1"), /service-tiers/);
  assert.throws(() => select("tier2"), /service-tiers/);
  mkdirSync(path.join(root, "architecture"));
  const manifest = JSON.parse(read("architecture/service-tiers.json"));
  for (const ids of [[], [" "], "contracts-open", ["contracts-open", "contracts-open"]]) {
    manifest.tiers.tier1.refresh_artifact_ids = ids;
    writeFileSync(path.join(root, "architecture/service-tiers.json"), JSON.stringify(manifest));
    assert.throws(() => productionFreshnessFindings({ surfaces: [] }, { tier: "tier1", root }), /refresh_artifact_ids/);
  }
  for (const ids of [["contracts-opne"], ["contracts-open", "bsa-calendar"]]) {
    manifest.tiers.tier1.refresh_artifact_ids = ids;
    writeFileSync(path.join(root, "architecture/service-tiers.json"), JSON.stringify(manifest));
    assert.throws(() => select("tier1"), /unknown IDs|empty Tier-2 scoped selection/);
  }
});

test("Tier-2 path filters include shared harness inputs and unpatterned shard tests", () => {
  const ci = parseWorkflow(read(".github/workflows/ci.yml"));
  const filterStep = workflowSteps(ci).find((step) => step.uses === "dorny/paths-filter@v3");
  const filters = parseWorkflow(filterStep.with.filters, "ci.yml#paths-filter");
  const shared = [
    "test/functional/cityscroll_browser.py",
    "tools/cityscroll_browser.py",
    "tools/test_network.json",
    ".github/actions/setup-playwright/**",
    ".github/actions/use-site-artifact/**",
    ".github/workflows/ci.yml",
    ".node-version",
  ];
  for (const name of ["tier2_land", "tier2_near_you"]) {
    for (const dependency of shared) assert.ok(filters[name].includes(dependency), `${name}: ${dependency}`);
  }
  assert.ok(filters.tier2_land.includes("test/functional/capture_qr_share.py"));
  for (const path of ["tools/property_a11y_census.mjs", "test/property_a11y_census*", "tools/near_you_reading_level.mjs", "tools/test_network.json"]) {
    assert.ok(filters.frontend.includes(path), path);
  }
  assert.ok(filters.tier2_near_you.includes("test/functional/assets/route_response_text.py"));
  assert.ok(filters.tier2_near_you.includes("test/functional/60_route_response_gzip.py"));
});

test("first_class_refresh tier1 scope isolates procurement artifacts from Tier-2 staleness", () => {
  const registry = JSON.parse(read("site/data/source_contracts.json"));
  const tier1Ids = loadTier1RefreshArtifactIds(ROOT);
  assert.ok(tier1Ids.size >= 20, "expected Tier-1 procurement artifact IDs");

  const tier1Selected = selectedArtifactsForRun(registry, ROOT, "2026-12-15T00:00:00Z", true, "tier1");
  const tier2Selected = selectedArtifactsForRun(registry, ROOT, "2026-12-15T00:00:00Z", true, "tier2");
  assert.deepEqual(new Set(tier1Selected.map((row) => row.id)), tier1Ids);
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
  fakeReport.surfaces[0].freshness_state = "stale";
  assert.match(productionFreshnessFindings(fakeReport, { tier: "tier1", root: ROOT }).join(), /money_default_open/);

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
