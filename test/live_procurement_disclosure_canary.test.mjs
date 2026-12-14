// Live use also requires CITYSCROLL_LIVE_CHECK=procurement-disclosure.
// Post-deploy / production-only canary for complete procurement disclosure
// reader-proof obligations. Explicit opt-in keeps the required offline glob
// free of live network reads.
//
//   LIVE_PROCUREMENT_DISCLOSURE_CANARY=1 \
//   CITYSCROLL_DISCLOSURE_BROWSER=1 \
//   node --test test/live_procurement_disclosure_canary.test.mjs
//
// Or collect and require readiness:
//   node tools/capture_procurement_disclosure_production_proof.mjs --production --require-ready

import "../tools/test_network.cjs";
import assert from "node:assert/strict";
import test from "node:test";

import {
  assertDisclosureCollection,
  collectProductionReadback,
  productionCollectionRequest,
} from "../tools/capture_procurement_disclosure_production_proof.mjs";

if (process.env.LIVE_PROCUREMENT_DISCLOSURE_CANARY !== "1") {
  test("production disclosure canary skipped without LIVE_PROCUREMENT_DISCLOSURE_CANARY=1", () => {});
} else {
  test("production disclosure read-back collects required obligations and reports readiness", async () => {
    const request = productionCollectionRequest();
    const envelope = await collectProductionReadback({
      site: request.site,
      api: request.api,
      pagesDeploy: request.pagesDeploy,
      collectBrowser: request.collectBrowser,
    });
    assertDisclosureCollection(envelope, { requireReady: false });
    // Promotional readiness is gated separately from structural collection.
    if (process.env.CITYSCROLL_DISCLOSURE_REQUIRE_READY === "1") {
      assertDisclosureCollection(envelope, { requireReady: true });
    }
  });
}
