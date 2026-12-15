import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  classifyProjectConnectionsResponse,
  runProjectConnectionsSmoke,
} from "../tools/project_connections_smoke.mjs";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import {
  stepsInvoking,
  workflowUsesAction,
} from "../tools/service_tiers_guard.mjs";

const availableBody = {
  ok: true,
  sections: { project_connections: { schema_version: 1, status: "available" } },
  record: {
    project_id: "2022M0258",
    project_connections: {
      schema_version: 1,
      status: "bounded",
      project_ref: "project:2022M0258",
      groups: ["applicant", "parcels", "meetings", "council_matters", "decisions", "notices", "mih"]
        .map((id) => ({ id })),
    },
  },
};

test("deploy contract accepts complete data or an explicit unavailable declaration", () => {
  assert.deepEqual(classifyProjectConnectionsResponse(availableBody, "2022M0258"), { ok: true, state: "available" });
  const legacyComplete = structuredClone(availableBody);
  delete legacyComplete.sections;
  assert.deepEqual(classifyProjectConnectionsResponse(legacyComplete, "2022M0258"), { ok: true, state: "available" });
  assert.deepEqual(classifyProjectConnectionsResponse({
    ok: true,
    sections: {
      project_connections: {
        schema_version: 1,
        status: "unavailable",
        reason: "read_model_unavailable",
      },
    },
    record: { project_id: "2022M0258" },
  }, "2022M0258"), { ok: true, state: "unavailable" });
});

test("successful-but-incomplete 200 fails loudly", () => {
  const result = classifyProjectConnectionsResponse(
    { ok: true, record: { project_id: "2022M0258" } },
    "2022M0258",
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /incomplete 200/i);
});

test("smoke retries incomplete responses until the contract is complete", async () => {
  let calls = 0;
  let now = 0;
  const result = await runProjectConnectionsSmoke({
    timeoutMs: 20,
    intervalMs: 10,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify(calls === 1
        ? { ok: true, record: { project_id: "2022M0258" } }
        : availableBody), { status: 200 });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
});

test("Worker deploy and the Tier-2 monitor verify project connections without blocking Pages deploys", () => {
  const [pages] = parseWorkflowText(readFileSync(new URL("../.github/workflows/deploy-cloudflare-pages.yml", import.meta.url), "utf8"));
  const [worker] = parseWorkflowText(readFileSync(new URL("../.github/workflows/deploy-worker.yml", import.meta.url), "utf8"));
  const [monitor] = parseWorkflowText(readFileSync(new URL("../.github/workflows/tier2-civic-monitor.yml", import.meta.url), "utf8"));
  assert.equal(stepsInvoking(pages, "tools/project_connections_smoke.mjs").length, 0);
  assert.equal(stepsInvoking(pages, "test/functional/27_project_connections_live.py").length, 0);
  for (const workflow of [worker, monitor]) {
    assert.equal(stepsInvoking(workflow, "tools/project_connections_smoke.mjs").length, 1);
    assert.ok(workflowUsesAction(workflow, "./.github/actions/setup-playwright"));
    const browser = stepsInvoking(workflow, "test/functional/27_project_connections_live.py");
    assert.equal(browser.length, 1);
    assert.equal(browser[0].env.CROL_PROJECT_CONNECTIONS_ID, "2022M0258");
  }
});
