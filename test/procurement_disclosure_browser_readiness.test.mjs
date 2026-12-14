// Route-specific browser proof: document notices, SPA settlement, and isolated failures.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  EVIDENCE_TYPES,
  browserObservationsFromProcess,
  classifyBrowserBundle,
  classifyBrowserObservation,
  describeBrowserProofProcess,
} from "../tools/capture_procurement_disclosure_production_proof.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "tools/capture_procurement_disclosure_browser_proof.py");

function pythonPlaywrightChromiumAvailable() {
  const probe = spawnSync(
    "python3",
    [
      "-c",
      "from tools.cityscroll_browser import sync_playwright\n"
      + "with sync_playwright() as p:\n"
      + "    browser = p.chromium.launch(headless=True)\n"
      + "    browser.close()\n",
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  return probe.status === 0;
}

test("subprocess timeout records null status, signal, and error code", () => {
  const described = describeBrowserProofProcess({
    status: null,
    signal: "SIGTERM",
    error: { code: "ETIMEDOUT" },
    stdout: "",
    stderr: "",
  });
  assert.match(described, /timed out/);
  assert.match(described, /status=null/);
  assert.match(described, /signal=SIGTERM/);
  assert.match(described, /error=ETIMEDOUT/);
  assert.doesNotMatch(described, /exited null/);
  const parsed = browserObservationsFromProcess({
    status: null,
    signal: "SIGTERM",
    error: { code: "ETIMEDOUT" },
    stdout: JSON.stringify({
      observations: [{
        id: "browser-museum-mobile",
        url: "https://cityscroll.org/notices/20260810048/",
        viewport: "mobile",
        http_status: 200,
        after_app_ready: true,
        after_notice_settled: true,
        assertions: { project_context_visible: true, project_context_present: true, has_BCM_HVAC: true, has_ACEDCA215: true, has_budget: true },
      }],
    }),
    stderr: "",
  });
  assert.equal(parsed.observations.length, 1);
  assert.match(parsed.error, /signal=SIGTERM/);
  const rows = classifyBrowserBundle(parsed, "https://cityscroll.org");
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.get("browser-museum-mobile").state, "passed");
  assert.equal(byId.get("browser-museum-desktop").state, "not-yet-observed");
  assert.match(byId.get("browser-museum-desktop").evidence.browser_error, /signal=SIGTERM/);
  assert.equal(byId.get("browser-search-ACEDCA215").state, "not-yet-observed");
  assert.match(byId.get("browser-search-ACEDCA215").evidence.browser_error, /error=ETIMEDOUT/);
});

test("one failed viewport observation is kept beside a passing one", () => {
  const rows = classifyBrowserBundle({
    error: "desktop navigation failed",
    observations: [
      {
        id: "browser-museum-desktop",
        url: "https://cityscroll.org/notices/20260810048/",
        viewport: "desktop",
        http_status: 500,
        after_app_ready: false,
        after_notice_settled: false,
        error: "HTTP 500",
        assertions: { project_context_visible: false },
      },
      {
        id: "browser-museum-mobile",
        url: "https://cityscroll.org/notices/20260810048/",
        viewport: "mobile",
        http_status: 200,
        after_app_ready: true,
        after_notice_settled: true,
        assertions: {
          project_context_present: true,
          project_context_visible: true,
          has_BCM_HVAC: true,
          has_ACEDCA215: true,
          has_budget: true,
        },
        evidence: { readiness: { mode: "notice-document", app_ready_attr: false } },
      },
    ],
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.get("browser-museum-desktop").state, "failed");
  assert.equal(byId.get("browser-museum-desktop").evidence.error, "HTTP 500");
  assert.equal(byId.get("browser-museum-mobile").state, "passed");
  assert.equal(byId.get("browser-museum-mobile").evidence.readiness.mode, "notice-document");
  assert.equal(byId.get("browser-search-ACEDCA215").state, "not-yet-observed");
  assert.match(byId.get("browser-search-ACEDCA215").note, /desktop navigation failed/);
  assert.equal(byId.get("browser-museum-mobile").evidence_type, EVIDENCE_TYPES.BROWSER_DOM);
});

test("document and SPA browser scenarios settle only on route evidence", (t) => {
  if (!pythonPlaywrightChromiumAvailable()) {
    t.skip("Python playwright Chromium is not launchable in this lane");
    return;
  }
  const result = spawnSync("python3", [
    SCRIPT,
    "--json-stdout",
    "--scenario", "document",
    "--scenario", "wrong-notice",
    "--scenario", "absent",
    "--scenario", "transient",
    "--scenario", "slow-hydration",
    "--scenario", "deadline",
    "--scenario", "http-failure",
    "--scenario", "partial",
    "--scenario", "generic-main",
  ], { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  const scenarios = payload.scenarios;

  const documentRows = Object.fromEntries(scenarios.document.observations.map((row) => [row.id, row]));
  for (const id of ["browser-museum-desktop", "browser-museum-mobile"]) {
    const row = documentRows[id];
    assert.equal(classifyBrowserObservation(row).state, "passed", JSON.stringify(row));
    assert.equal(row.evidence.readiness.mode, "notice-document");
    assert.equal(row.evidence.readiness.app_ready_attr, false);
    assert.equal(row.http_status, 200);
    assert.match(row.evidence.readiness.module_scripts.join(" "), /report_issue/);
  }
  const search = documentRows["browser-search-ACEDCA215"];
  assert.equal(classifyBrowserObservation(search).state, "passed", JSON.stringify(search));
  assert.equal(search.evidence.desktop.evidence.clicked, true);
  assert.equal(search.evidence.mobile.evidence.clicked, true);
  assert.equal(search.evidence.desktop.assertions.result_link_opens_notice, true);
  assert.equal(search.evidence.mobile.assertions.result_link_opens_notice, true);
  assert.match(search.evidence.desktop.evidence.opened_url, /\/notices\/20260810048/);
  assert.match(search.evidence.mobile.evidence.opened_url, /\/notices\/20260810048/);

  for (const id of ["browser-museum-desktop", "browser-museum-mobile"]) {
    const wrong = scenarios["wrong-notice"].observations.find((row) => row.id === id);
    assert.equal(wrong.after_app_ready, false);
    assert.equal(wrong.after_notice_settled, false);
    assert.match(wrong.error, /00000000000/);
    assert.equal(classifyBrowserObservation(wrong).state, "failed");
  }

  const absent = scenarios.absent.observations.find((row) => row.id === "browser-museum-desktop");
  assert.equal(absent.after_notice_settled, true);
  assert.equal(absent.assertions.project_context_present, false);
  assert.equal(classifyBrowserObservation(absent).state, "failed");
  assert.ok(classifyBrowserObservation(absent).evidence.failedAssertions.includes("project_context_present"));

  const transient = scenarios.transient.observations.find((row) => row.id === "browser-museum-desktop");
  assert.equal(transient.after_notice_settled, true);
  assert.equal(transient.assertions.project_context_visible, false);
  assert.equal(classifyBrowserObservation(transient).state, "failed");

  for (const id of ["browser-museum-desktop", "browser-museum-mobile"]) {
    const slow = scenarios["slow-hydration"].observations.find((row) => row.id === id);
    assert.equal(classifyBrowserObservation(slow).state, "passed", JSON.stringify(slow));
    assert.equal(slow.evidence.readiness.mode, "spa");
    assert.equal(slow.evidence.readiness.app_ready_attr, true);
  }

  for (const name of ["deadline", "generic-main"]) {
    for (const row of scenarios[name].observations) {
      assert.equal(row.after_app_ready, false, `${name} ${row.id}`);
      assert.equal(row.after_notice_settled, false, `${name} ${row.id}`);
      assert.match(row.error || "", /deadline exceeded/);
      assert.equal(classifyBrowserObservation(row).state, "failed");
    }
    assert.ok(scenarios[name].elapsed_ms < 20_000, `${name} elapsed ${scenarios[name].elapsed_ms}`);
  }

  for (const row of scenarios["http-failure"].observations) {
    assert.equal(row.http_status, 500);
    assert.equal(row.after_app_ready, false);
    assert.match(row.error, /HTTP 500/);
    assert.notEqual(classifyBrowserObservation(row).state, "passed");
  }

  const partial = Object.fromEntries(scenarios.partial.observations.map((row) => [row.id, row]));
  assert.equal(partial["browser-museum-desktop"].http_status, 500);
  assert.equal(partial["browser-museum-desktop"].after_app_ready, false);
  assert.equal(classifyBrowserObservation(partial["browser-museum-mobile"]).state, "passed");
  assert.equal(classifyBrowserObservation(partial["browser-search-ACEDCA215"]).state, "passed");
  assert.equal(scenarios.partial.observations.length, 3);
});
