import assert from "node:assert/strict";
import test from "node:test";
import {
  captureCurrentProduction,
  resolveRollbackTarget,
  rollbackProduction,
} from "../tools/pages_rollback.mjs";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "cfut_test_pages_rollback_token_only";

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

const SAMPLE_DEPLOYMENTS = [
  {
    id: "44853173-aaaa-4bbb-8ccc-111111111111",
    url: "https://44853173.cityscroll.pages.dev",
    environment: "production",
    created_on: "2026-12-15T00:07:05Z",
    latest_stage: { name: "deploy", status: "success" },
    deployment_trigger: { metadata: { branch: "main", commit_hash: "8601b2163" } },
  },
  {
    id: "99999999-aaaa-4bbb-8ccc-222222222222",
    url: "https://99999999.cityscroll.pages.dev",
    environment: "preview",
    created_on: "2026-12-14T22:00:00Z",
    latest_stage: { name: "deploy", status: "success" },
    deployment_trigger: { metadata: { branch: "feat/demo", commit_hash: "deadbeef" } },
  },
  {
    id: "5a679d72-aaaa-4bbb-8ccc-333333333333",
    url: "https://5a679d72.cityscroll.pages.dev",
    environment: "production",
    created_on: "2026-12-11T04:10:00Z",
    latest_stage: { name: "deploy", status: "success" },
    deployment_trigger: { metadata: { branch: "main", commit_hash: "d6a8517ed" } },
  },
];

test("captureCurrentProduction selects latest successful production deployment", async () => {
  const res = await captureCurrentProduction({
    accountId: ACCOUNT_ID,
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ success: true, result: SAMPLE_DEPLOYMENTS }),
  });
  assert.equal(res.deploymentId, "44853173-aaaa-4bbb-8ccc-111111111111");
  assert.equal(res.shortId, "44853173");
  assert.equal(res.commitHash, "8601b2163");
});

test("resolveRollbackTarget resolves previous_good, excludeUrl, and 8-char prefix", () => {
  const prodOnly = SAMPLE_DEPLOYMENTS.filter((d) => d.environment === "production");
  assert.equal(
    resolveRollbackTarget(prodOnly, { deploymentId: "previous_good" }).id,
    "5a679d72-aaaa-4bbb-8ccc-333333333333",
  );
  assert.equal(
    resolveRollbackTarget(prodOnly, {
      deploymentId: "previous_good",
      excludeUrl: "https://44853173.cityscroll.pages.dev",
    }).id,
    "5a679d72-aaaa-4bbb-8ccc-333333333333",
  );
  assert.equal(
    resolveRollbackTarget(prodOnly, { deploymentId: "5a679d72" }).id,
    "5a679d72-aaaa-4bbb-8ccc-333333333333",
  );
});

test("rollbackProduction calls Pages rollback POST and verifies external URLs", async () => {
  const calls = [];
  const res = await rollbackProduction({
    accountId: ACCOUNT_ID,
    token: TOKEN,
    deploymentId: "5a679d72",
    verifyUrls: ["https://cityscroll.pages.dev/", "https://cityscroll.pages.dev/meetings/"],
    retryDelayMs: 0,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method || "GET" });
      if (url.includes("/deployments?per_page=")) {
        return jsonResponse({ success: true, result: SAMPLE_DEPLOYMENTS });
      }
      if (url.endsWith("/deployments/5a679d72-aaaa-4bbb-8ccc-333333333333/rollback")) {
        return jsonResponse({
          success: true,
          result: SAMPLE_DEPLOYMENTS[2],
        });
      }
      if (url.startsWith("https://cityscroll.pages.dev/")) {
        return { ok: true, status: 200 };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(res.restoredShortId, "5a679d72");
  assert.equal(res.verified, true);
  assert.equal(res.checks.length, 2);
  assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/rollback")));
});

test("rollbackProduction reports verified=false when external probe returns 500", async () => {
  const res = await rollbackProduction({
    accountId: ACCOUNT_ID,
    token: TOKEN,
    deploymentId: "previous_good",
    verifyUrls: ["https://cityscroll.pages.dev/meetings/"],
    retries: 1,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes("/deployments?per_page=")) {
        return jsonResponse({ success: true, result: SAMPLE_DEPLOYMENTS });
      }
      if (url.endsWith("/rollback")) {
        return jsonResponse({ success: true, result: SAMPLE_DEPLOYMENTS[2] });
      }
      return { ok: false, status: 500 };
    },
  });
  assert.equal(res.verified, false);
  assert.equal(res.checks[0].status, 500);
});
