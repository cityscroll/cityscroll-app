// Offline contract tests for the read-only route-scoped lookup serving check.
// Every fixture here is synthetic: no production capture is committed.
//
//   node --test tools/test_route_scoped_lookup_serving.mjs

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { withTempDir } from "./lib/with_temp_dir.mjs";

import {
  BASELINE_SERVING_PATHS,
  classifyRouteScopedServing,
  extractRouteScopedDiagnostics,
  LOOKUP_SERVING_ROUTES,
  lookupServingVerdict,
  main,
  SHARD_SERVING_PATH,
  validateShardEnsureReceipt,
} from "./check_route_scoped_lookup_serving.mjs";
import { providerEventsFromWranglerTailStream } from "./lib/worker_cost_acquisition.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "test", "fixtures", "route-scoped-lookup-serving");
const REVISION = "a".repeat(40);
const DIGEST = "b".repeat(64);

function readFixture(name) {
  return readFileSync(join(FIXTURES, name), "utf8");
}

function ensureReceipt(overrides = {}) {
  return {
    schema: "cityscroll.warehouse_route_scoped_deploy_ensure_receipt.v1",
    decision: "confirmed",
    all_confirmed: true,
    enable_flag: true,
    kill_switch_active: false,
    deployed_revision: REVISION,
    vars: { WAREHOUSE_ROUTE_SCOPED_SHARDS: "enabled" },
    shards: LOOKUP_SERVING_ROUTES.map((route) => ({ route, payload_sha256: DIGEST })),
    ...overrides,
  };
}

test("extracts diagnostics from a classic wrangler tail capture", () => {
  const events = providerEventsFromWranglerTailStream(readFixture("tail-shard-serving.ndjson"));
  const diagnostics = extractRouteScopedDiagnostics(events);
  assert.equal(diagnostics.length, 3);
  const byRoute = Object.fromEntries(diagnostics.map((d) => [d.route, d]));
  for (const route of LOOKUP_SERVING_ROUTES) {
    assert.equal(byRoute[route]?.path, SHARD_SERVING_PATH, `${route} must be shard-served`);
  }
  assert.equal(byRoute["zap-project"].script_version_id, "11111111-2222-4333-8444-555555555555");
  assert.equal(typeof byRoute["zap-bbl"].timestamp, "number");
});

test("extracts diagnostics from a pretty-printed (multi-line) tail capture", () => {
  const pretty = JSON.stringify({
    wallTime: 4,
    cpuTime: 1,
    outcome: "ok",
    scriptVersion: { id: "11111111-2222-4333-8444-555555555555" },
    scriptName: "cityscroll-worker",
    logs: [{
      level: "log",
      timestamp: 1766602800000,
      missing: false,
      deprecated: false,
      message: ["warehouse_route_scoped:", JSON.stringify({
        event: "warehouse-route-scoped-lookup",
        route: "zap-bbl",
        path: "route-scoped-shards",
        status: "ok",
        reason: null,
        cache_state: "isolate-reuse-hit",
        key_mode: "sha256",
        kv_reads: 0,
      })],
    }],
    event: { request: { url: "https://api.cityscroll.org/zap-outcomes?id=2022M0258", method: "GET" } },
  }, null, 2);
  const diagnostics = extractRouteScopedDiagnostics(providerEventsFromWranglerTailStream(pretty));
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].route, "zap-bbl");
  assert.equal(diagnostics[0].cache_state, "isolate-reuse-hit");
});

test("extracts diagnostics from observability-shaped $workers events", () => {
  const events = [{
    $workers: {
      scriptVersion: { id: "99999999-8888-4777-8666-555555555555" },
      eventType: "cron",
      event: { cron: "0 8 * * *" },
    },
    logs: [{
      level: "log",
      timestamp: 1766613600000,
      missing: false,
      deprecated: false,
      message: ["warehouse_route_scoped:", JSON.stringify({
        event: "warehouse-route-scoped-lookup",
        route: "doing-business",
        path: "route-scoped-shards",
        status: "ok",
        cache_state: "index-cold-reset",
        key_mode: "sha256",
        kv_reads: 1,
      })],
    }],
  }];
  const diagnostics = extractRouteScopedDiagnostics(events);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].route, "doing-business");
  assert.equal(diagnostics[0].script_version_id, "99999999-8888-4777-8666-555555555555");
});

test("ignores unrelated logs, malformed payloads, and unknown routes", () => {
  const events = providerEventsFromWranglerTailStream(readFixture("tail-unrelated.ndjson"));
  assert.equal(extractRouteScopedDiagnostics(events).length, 0);
  const mixed = [{
    $workers: { scriptVersion: { id: "11111111-2222-4333-8444-555555555555" } },
    logs: [
      { level: "log", message: ["warehouse_route_scoped:", "{not json"] },
      { level: "log", message: ["warehouse_route_scoped:", JSON.stringify({ event: "warehouse-route-scoped-lookup", route: "health", path: "route-scoped-shards" })] },
      { level: "log", message: ["warehouse_route_scoped:", JSON.stringify({ event: "something-else", route: "zap-bbl", path: "route-scoped-shards" })] },
      { level: "log", message: "warehouse_route_scoped: {\"event\":\"warehouse-route-scoped-lookup\",\"route\":\"zap-bbl\",\"path\":\"route-scoped-shards\"}" },
    ],
  }];
  const diagnostics = extractRouteScopedDiagnostics(mixed);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].route, "zap-bbl");
});

test("classify: all routes shard-served with probes covered yields no findings", () => {
  const diagnostics = extractRouteScopedDiagnostics(
    providerEventsFromWranglerTailStream(readFixture("tail-shard-serving.ndjson")),
  );
  const serving = classifyRouteScopedServing(diagnostics, { probedRoutes: ["zap-bbl", "zap-project"] });
  assert.equal(serving.totals.baseline_served, 0);
  assert.equal(serving.totals.shard_served, 3);
  assert.equal(serving.findings.length, 0);
  assert.equal(lookupServingVerdict({ ensureFindings: [], serving }), "shard-serving-observed");
});

test("classify: a baseline-path diagnostic is a finding, never a clean pass", () => {
  const diagnostics = extractRouteScopedDiagnostics(
    providerEventsFromWranglerTailStream(readFixture("tail-baseline-fallback.ndjson")),
  );
  const serving = classifyRouteScopedServing(diagnostics, { probedRoutes: ["zap-bbl", "zap-project"] });
  assert.equal(serving.totals.baseline_served, 1);
  const finding = serving.findings.find((f) => f.code === "baseline-fallback-observed");
  assert.ok(finding, "baseline serving must be a finding");
  assert.equal(finding.route, "zap-project");
  assert.ok(BASELINE_SERVING_PATHS.includes(finding.path));
  assert.equal(lookupServingVerdict({ ensureFindings: [], serving }), "baseline-fallback-observed");
});

test("classify: a probed route with zero diagnostics is a coverage finding", () => {
  const diagnostics = extractRouteScopedDiagnostics(
    providerEventsFromWranglerTailStream(readFixture("tail-shard-serving.ndjson")),
  ).filter((d) => d.route === "zap-bbl");
  const serving = classifyRouteScopedServing(diagnostics, { probedRoutes: ["zap-bbl", "zap-project"] });
  const finding = serving.findings.find((f) => f.code === "coverage-missing");
  assert.ok(finding, "an unobserved probed route must be a coverage finding");
  assert.equal(finding.route, "zap-project");
  // doing-business is never probe-backed, so its absence is not a finding.
  assert.ok(!serving.findings.some((f) => f.route === "doing-business"));
  assert.equal(lookupServingVerdict({ ensureFindings: [], serving }), "coverage-incomplete");
});

test("ensure receipt validation accepts a confirmed enabled deploy", () => {
  const validation = validateShardEnsureReceipt(ensureReceipt(), REVISION);
  assert.equal(validation.ok, true);
  assert.equal(validation.findings.length, 0);
  assert.equal(validation.summary.shards.length, 3);
});

test("ensure receipt validation flags revision mismatch, flag-off, kill switch, and missing shards", () => {
  const mismatch = validateShardEnsureReceipt(ensureReceipt({ deployed_revision: "c".repeat(40) }), REVISION);
  assert.ok(mismatch.findings.some((f) => f.code === "deploy-evidence-mismatch"));

  const disabled = validateShardEnsureReceipt(ensureReceipt({
    all_confirmed: false,
    enable_flag: false,
    vars: { WAREHOUSE_ROUTE_SCOPED_SHARDS: "disabled" },
  }), REVISION);
  assert.ok(disabled.findings.some((f) => f.code === "deploy-evidence-shards-unconfirmed"));
  assert.ok(disabled.findings.some((f) => f.code === "deploy-evidence-flag-off"));

  const killed = validateShardEnsureReceipt(ensureReceipt({ kill_switch_active: true }), REVISION);
  assert.ok(killed.findings.some((f) => f.code === "deploy-evidence-kill-switch"));

  const missing = validateShardEnsureReceipt(ensureReceipt({
    shards: [{ route: "zap-bbl", payload_sha256: DIGEST }],
  }), REVISION);
  assert.equal(missing.findings.filter((f) => f.code === "deploy-evidence-shard-missing").length, 2);

  const unreadable = validateShardEnsureReceipt(null, REVISION);
  assert.ok(unreadable.findings.some((f) => f.code === "deploy-evidence-unreadable"));
});

async function runCli(args) {
  return withTempDir("serving-check-test", async (dir) => {
    const out = join(dir, "receipt.json");
    const findings = join(dir, "findings.txt");
    const code = await main([...args, "--out", out, "--findings", findings], { env: {} });
    return {
      code,
      receipt: JSON.parse(readFileSync(out, "utf8")),
      findings: readFileSync(findings, "utf8"),
    };
  });
}

test("CLI offline: clean capture with matching ensure receipt exits 0", async () => {
  await withTempDir("serving-check-cli", async (dir) => {
    const ensure = join(dir, "ensure.json");
    writeFileSync(ensure, JSON.stringify(ensureReceipt()));
    const { code, receipt } = await runCli([
      "--tail-capture", join(FIXTURES, "tail-shard-serving.ndjson"),
      "--deployed-revision", REVISION,
      "--ensure-receipt", ensure,
    ]);
    assert.equal(code, 0);
    assert.equal(receipt.schema, "cityscroll.route_scoped_lookup_serving_check.v1");
    assert.equal(receipt.verdict, "shard-serving-observed");
    assert.equal(receipt.deployed_revision, REVISION);
    assert.equal(receipt.totals.shard_served, 3);
    assert.equal(receipt.mode, "offline-capture");
  });
});

test("CLI offline: baseline fallback in the capture exits 1 and names the route", async () => {
  await withTempDir("serving-check-cli", async (dir) => {
    const ensure = join(dir, "ensure.json");
    writeFileSync(ensure, JSON.stringify(ensureReceipt()));
    const { code, receipt, findings } = await runCli([
      "--tail-capture", join(FIXTURES, "tail-baseline-fallback.ndjson"),
      "--deployed-revision", REVISION,
      "--ensure-receipt", ensure,
    ]);
    assert.equal(code, 1);
    assert.equal(receipt.verdict, "baseline-fallback-observed");
    assert.match(findings, /zap-project/);
    assert.match(findings, /abort-retain-baseline/);
  });
});

test("CLI offline: missing ensure receipt is a finding, never assumed confirmed", async () => {
  const { code, receipt } = await runCli([
    "--tail-capture", join(FIXTURES, "tail-shard-serving.ndjson"),
    "--deployed-revision", REVISION,
  ]);
  assert.equal(code, 1);
  assert.equal(receipt.verdict, "deploy-evidence-mismatch");
  assert.ok(receipt.findings.some((f) => f.code === "deploy-evidence-missing"));
});

test("CLI offline: a capture with no diagnostics never claims shard serving", async () => {
  await withTempDir("serving-check-cli", async (dir) => {
    const ensure = join(dir, "ensure.json");
    writeFileSync(ensure, JSON.stringify(ensureReceipt()));
    const { code, receipt } = await runCli([
      "--tail-capture", join(FIXTURES, "tail-unrelated.ndjson"),
      "--deployed-revision", REVISION,
      "--ensure-receipt", ensure,
    ]);
    assert.equal(code, 1, "a window with no diagnostics is a finding, never a clean pass");
    assert.equal(receipt.totals.diagnostics, 0);
    assert.equal(receipt.verdict, "no-diagnostics-observed");
    assert.ok(receipt.findings.some((finding) => finding.code === "no-diagnostics-observed"));
    for (const route of LOOKUP_SERVING_ROUTES) {
      assert.equal(receipt.per_route[route].status, "not_observed");
    }
  });
});
