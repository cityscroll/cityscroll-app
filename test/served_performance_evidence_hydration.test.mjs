import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PERFORMANCE_EVIDENCE_DATASET_ID,
  PERFORMANCE_EVIDENCE_SCHEMA,
  restoreServedPerformanceEvidence,
} from "../tools/build_analytical_performance_evidence.mjs";

const RELEASE = `${PERFORMANCE_EVIDENCE_DATASET_ID}@20261219T124359Z-aabbccddeeff`;

function documentBytes() {
  return Buffer.from(`${JSON.stringify({
    schema: PERFORMANCE_EVIDENCE_SCHEMA,
    rows: [{ prime_contract_id: "CT1", evidence_state: "no-located-evidence" }],
  }, null, 2)}\n`);
}

function responseFor(body, { etag = null, plane = "r2", release = RELEASE, status = 200 } = {}) {
  const digest = createHash("sha256").update(body).digest("hex");
  const headers = new Headers({
    "content-type": "application/json",
    "x-cityscroll-data-plane": plane,
    "x-cityscroll-data-release": release,
    etag: etag === null ? `"${digest}"` : etag,
  });
  return new Response(body, { status, headers });
}

function fetchImpl(body, options) {
  return async (url) => {
    assert.equal(new URL(url).pathname, "/data/analytics_performance_evidence.json");
    return responseFor(body, options);
  };
}

test("a served performance-evidence release is kept only when its digest matches", async () => {
  const root = mkdtempSync(join(tmpdir(), "performance-evidence-"));
  try {
    const body = documentBytes();
    const receipt = await restoreServedPerformanceEvidence({
      root,
      origin: "http://127.0.0.1:9",
      disposableTree: true,
      fetchImpl: fetchImpl(body),
      receiptOut: ".artifacts/served-performance-evidence-receipt.json",
    });
    const written = readFileSync(join(root, "site/data/analytics_performance_evidence.json"));
    assert.deepEqual(written, body);
    assert.equal(receipt.action, "restored");
    assert.equal(receipt.release, RELEASE);
    assert.equal(receipt.sha256, createHash("sha256").update(body).digest("hex"));
    await assert.rejects(
      () => restoreServedPerformanceEvidence({
        root,
        origin: "http://127.0.0.1:9",
        disposableTree: true,
        fetchImpl: fetchImpl(body, { etag: "\"not-the-digest\"" }),
      }),
      /digest does not match/,
    );
    assert.deepEqual(readFileSync(join(root, "site/data/analytics_performance_evidence.json")), body);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a response that is not the data-plane release is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "performance-evidence-"));
  try {
    await assert.rejects(
      () => restoreServedPerformanceEvidence({
        root,
        origin: "http://127.0.0.1:9",
        disposableTree: true,
        fetchImpl: fetchImpl(documentBytes(), { plane: "pages" }),
      }),
      /not served by the data plane/,
    );
    await assert.rejects(
      () => restoreServedPerformanceEvidence({
        root,
        origin: "http://127.0.0.1:9",
        disposableTree: false,
        fetchImpl: fetchImpl(documentBytes()),
      }),
      /disposable-tree/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
