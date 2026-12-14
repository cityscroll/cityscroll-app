import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EXTERNAL_BRIDGES_SCHEMA,
  externalOriginReturnLink,
  externalReturnSpec,
  formatBridgeHref,
  isSafeSameOriginPath,
  parseExternalBridges,
  resolveProcurementBridge,
} from "../site/external_bridge.mjs";

const FIXTURE_BRIDGE = {
  schema: EXTERNAL_BRIDGES_SCHEMA,
  procurement: {
    id: "partner",
    label: "Partner Procurement",
    basePath: "/partner/",
    browseBannerText: "Bidding on a city RFP? Open Partner Procurement →",
    noticeFitHrefTemplate: "/partner/?request_id={request_id}",
    noticeFitLabel: "Check bid fit in Partner Procurement →",
    noticeDocsHrefTemplate: "/partner/documents?id=notice:{request_id}",
    noticeDocsLabel: "Open cited clauses in Partner Procurement →",
    agencyHrefTemplate: "/partner/?agency={agency_id}#agencies",
    agencyLabel: "Open buyer view in Partner Procurement",
    moneyReadinessLabel: "Check readiness in Partner Procurement",
    returnFromParam: "partner",
    returnLabel: "← Return to Partner Procurement",
  },
};

test("resolveProcurementBridge returns null by default and parses explicit or env JSON descriptors", () => {
  assert.equal(resolveProcurementBridge(), null);
  assert.equal(resolveProcurementBridge({ env: { EXTERNAL_BRIDGES_JSON: "not-json" } }), null);

  const fromEnv = resolveProcurementBridge({
    env: { EXTERNAL_BRIDGES_JSON: JSON.stringify(FIXTURE_BRIDGE) },
  });
  assert.equal(fromEnv.label, "Partner Procurement");
  assert.equal(fromEnv.basePath, "/partner/");
  assert.equal(fromEnv.returnFromParam, "partner");

  const direct = parseExternalBridges(FIXTURE_BRIDGE.procurement);
  assert.equal(direct.procurement.agencyLabel, "Open buyer view in Partner Procurement");
});

test("bridge rejects unsafe cross-origin or protocol URLs", () => {
  assert.equal(isSafeSameOriginPath("/partner/live"), true);
  assert.equal(isSafeSameOriginPath("//evil.example/path"), false);
  assert.equal(isSafeSameOriginPath("https://evil.example/path"), false);
  assert.equal(isSafeSameOriginPath("javascript:alert(1)"), false);

  assert.equal(
    parseExternalBridges({ label: "Bad", basePath: "https://evil.example/" }),
    null,
  );
  assert.equal(
    formatBridgeHref("/partner/?id={request_id}", { request_id: "20261015010" }),
    "/partner/?id=20261015010",
  );
});

test("externalReturnSpec and externalOriginReturnLink enforce configured bridge matching and safe paths", () => {
  assert.equal(externalReturnSpec("https://cityscroll.org/notices/123/?from=partner"), null);

  const matched = externalReturnSpec("https://cityscroll.org/notices/123/?from=partner", {
    externalBridge: FIXTURE_BRIDGE,
  });
  assert.deepEqual(matched, { href: "/partner/", label: "← Return to Partner Procurement" });

  assert.equal(
    externalReturnSpec("https://cityscroll.org/notices/123/?from=other", { externalBridge: FIXTURE_BRIDGE }),
    null,
  );

  assert.deepEqual(
    externalOriginReturnLink("/partner/demo", { externalBridge: FIXTURE_BRIDGE }),
    { href: "/partner/demo", label: "← Return to Partner Procurement" },
  );
  assert.deepEqual(
    externalOriginReturnLink("/other/view"),
    { href: "/other/view", label: "← Return" },
  );
  assert.equal(externalOriginReturnLink("https://evil.example/"), null);
});
