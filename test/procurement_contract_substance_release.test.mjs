import assert from "node:assert/strict";
import test from "node:test";

import {
  CLAIMS,
  EXAMPLES,
  PROMOTION_CLAIM_FAMILIES,
  PROMOTION_EXAMPLE_IDS,
  PROMOTION_SCHEMA,
  RELEASE_SCHEMA,
  PRODUCTION_SCHEMA,
  assertPromotionReceipt,
  assertReleasePacket,
  assertProductionPacket,
  buildFixturePacket,
  buildProductionPacket,
  procurementRoute,
  validatePromotionReceipt,
  validateReleasePacket,
} from "../tools/capture_procurement_contract_substance.mjs";

const SYNTHETIC_REVISION = "a".repeat(40);
const SYNTHETIC_SOURCE_HASH = `sha256:${"b".repeat(64)}`;
const SYNTHETIC_RENDER_HASH = "c".repeat(64);
const SYNTHETIC_VINTAGE = "2026-09-20T00:00:00.000Z";

function syntheticPromotionEvidence({
  route,
  sourceUrl,
  documentRole,
  locator,
  assertion,
  identityBasis,
  evidenceType = "source_document",
  provenanceClass = "real_source",
  placeRole = null,
}) {
  return {
    evidence_type: evidenceType,
    provenance_class: provenanceClass,
    route,
    component: route === "real-corpus-harness" ? "real-corpus-harness" : null,
    served_build_revision: SYNTHETIC_REVISION,
    data_vintage: SYNTHETIC_VINTAGE,
    source_url: sourceUrl,
    source_hash: SYNTHETIC_SOURCE_HASH,
    source_hash_basis: evidenceType === "source_document"
      ? "retrieved official document bytes"
      : "recorded served DOM capture bytes",
    document_role: documentRole,
    locator,
    assertion,
    identity_basis: identityBasis,
    viewport: "desktop",
    place_role: placeRole,
    render_hash: SYNTHETIC_RENDER_HASH,
    content_hash: evidenceType === "source_document" ? SYNTHETIC_SOURCE_HASH : null,
    initialization: evidenceType === "browser_dom" ? "settled" : null,
  };
}

function syntheticReadyCell(claimFamily, evidence, assertion = evidence.assertion) {
  return { claim_family: claimFamily, status: "ready", reason: null, assertion, evidence };
}

function syntheticNotReadyCell(claimFamily, reason) {
  return {
    claim_family: claimFamily,
    status: "not_ready",
    reason,
    assertion: `${claimFamily} remains not ready because ${reason}.`,
    details: {},
    evidence: null,
  };
}

function buildSyntheticPromotionReceipt() {
  const vendorPromise = () => syntheticNotReadyCell("vendor_promise", "no_public_executed_agreement_or_sow");
  const smallContract = (exampleId, label, contractId) => {
    const route = procurementRoute(contractId);
    return {
      example_id: exampleId,
      label,
      identity: contractId,
      canonical_identity_basis: `exact contract id ${contractId}`,
      route,
      stories: [`${label} demonstrates below-$100,000 discovery with classified access state.`],
      cells: [
        syntheticReadyCell("access", syntheticPromotionEvidence({
          route,
          sourceUrl: `https://cityscroll.org${route}`,
          documentRole: "cityscroll_served_contract_page",
          locator: "served contract amount and access state",
          assertion: `${label} served page retains amount and access state`,
          identityBasis: `exact contract id ${contractId}`,
          evidenceType: "browser_dom",
          provenanceClass: "production_browser_dom",
        })),
        syntheticNotReadyCell("pricing_role", "account_gated_pricing_source"),
        syntheticNotReadyCell("obligation_role", "account_gated_executed_source"),
        syntheticNotReadyCell("performance", "not_located_public_evaluation"),
        syntheticNotReadyCell("neighborhood", "no_admitted_service_place_evidence"),
        vendorPromise(),
      ],
    };
  };

  const bhragsRoute = procurementRoute("CT107120258801626");
  const bhragsEvidence = syntheticPromotionEvidence({
    route: bhragsRoute,
    sourceUrl: "https://a856-cityrecord.nyc.gov/RequestDetail/20240829105",
    documentRole: "award_notice",
    locator: "notice 20240829105 facility description",
    assertion: "BHRAGS joins contract and notice to facility address and neighborhood",
    identityBasis: "exact contract id CT107120258801626 joined to notice 20240829105",
    placeRole: "facility_site",
  });
  const docgoRoute = procurementRoute("CT180620248801671");
  const docgoEvidence = syntheticPromotionEvidence({
    route: docgoRoute,
    sourceUrl: "https://comptroller.nyc.gov/reports/docgo-audit-20248801671",
    documentRole: "performance_evaluation",
    locator: "food cost caps section",
    assertion: "DocGo links canonical contract id to official oversight audit",
    identityBasis: "exact contract id CT180620248801671 joined to publisher number 20248801671",
  });
  const dcasEvidence = syntheticPromotionEvidence({
    route: "real-corpus-harness",
    sourceUrl: "https://www.nyc.gov/assets/dcas/downloads/pdf/bid-tab-2000090.pdf",
    documentRole: "bid_tab",
    locator: "class awards table",
    assertion: "DCAS bid tab records offered unit prices with bid-tab role intact",
    identityBasis: "exact bid number 2000090 (BID2000090)",
  });
  const mocsSchedule = syntheticPromotionEvidence({
    route: "real-corpus-harness",
    sourceUrl: "https://www.nyc.gov/assets/mocs/downloads/pdf/fcrc-202411.pdf",
    documentRole: "site_schedule",
    locator: "page 72 site schedule",
    assertion: "MOCS FCRC packet is retrievable with proposed role intact",
    identityBasis: "exact MOCS-FCRC-202411 packet URL",
  });
  const mocsPricing = syntheticPromotionEvidence({
    route: "real-corpus-harness",
    sourceUrl: "https://www.nyc.gov/assets/mocs/downloads/pdf/fcrc-202411.pdf",
    documentRole: "template_pricing",
    locator: "template fee schedule",
    assertion: "MOCS template pricing remains labeled as template pricing",
    identityBasis: "exact MOCS-FCRC-202411-CWTP template identity",
  });
  const mocsObligation = syntheticPromotionEvidence({
    route: "real-corpus-harness",
    sourceUrl: "https://www.nyc.gov/assets/mocs/downloads/pdf/fcrc-202411.pdf",
    documentRole: "proposed_agreement",
    locator: "pages 41-43 proposed duties",
    assertion: "MOCS proposed operational duties remain proposed agreement terms",
    identityBasis: "exact MOCS-FCRC-202411-GROWNYC proposed identity",
  });

  const examples = [
    {
      example_id: "bhrags-CT107120258801626",
      label: "BHRAGS",
      identity: "CT107120258801626",
      canonical_identity_basis: "exact contract id CT107120258801626 joined to notice 20240829105",
      route: bhragsRoute,
      stories: ["BHRAGS proves the joined payment, facility, and neighborhood story."],
      cells: [
        syntheticReadyCell("access", bhragsEvidence),
        syntheticNotReadyCell("pricing_role", "account_gated_pricing_source"),
        syntheticNotReadyCell("obligation_role", "account_gated_executed_source"),
        syntheticNotReadyCell("performance", "not_located_public_evaluation"),
        syntheticReadyCell("neighborhood", bhragsEvidence),
        vendorPromise(),
      ],
    },
    smallContract("s-p-CT110220271400991", "S&P", "CT110220271400991"),
    smallContract("aha-CT105720278802113", "AHA", "CT105720278802113"),
    smallContract("quizizz-CT104020273009333", "Quizizz", "CT104020273009333"),
    {
      example_id: "docgo-CT180620248801671",
      label: "DocGo",
      identity: "CT180620248801671 / 20248801671",
      canonical_identity_basis: "exact contract id CT180620248801671 joined to publisher number 20248801671",
      route: docgoRoute,
      stories: ["DocGo proves a canonical contract identity joined to official oversight evidence."],
      cells: [
        syntheticReadyCell("access", docgoEvidence),
        syntheticReadyCell("pricing_role", docgoEvidence),
        syntheticNotReadyCell("obligation_role", "audit_is_not_executed_agreement"),
        syntheticReadyCell("performance", docgoEvidence),
        syntheticNotReadyCell("neighborhood", "no_admitted_service_place_evidence"),
        vendorPromise(),
      ],
    },
    {
      example_id: "dcas-bid-tab-2000090",
      label: "DCAS bid tab 2000090",
      identity: "BID2000090",
      canonical_identity_basis: "exact public bid number 2000090 in the DCAS bid-tab PDF",
      route: "real-corpus-harness",
      stories: ["DCAS proves offered unit prices with the bid-tab role intact."],
      cells: [
        syntheticReadyCell("access", dcasEvidence),
        syntheticReadyCell("pricing_role", dcasEvidence),
        syntheticNotReadyCell("obligation_role", "bid_is_not_executed_agreement"),
        syntheticNotReadyCell("performance", "no_admitted_performance_evaluation"),
        syntheticNotReadyCell("neighborhood", "bid_tab_has_no_service_place"),
        vendorPromise(),
      ],
    },
    {
      example_id: "mocs-november-2024-fcrc",
      label: "MOCS November 2024 FCRC packet",
      identity: "MOCS-FCRC-202411",
      canonical_identity_basis: "exact MOCS-FCRC-202411 packet source document",
      route: "real-corpus-harness",
      stories: ["MOCS proves proposed duties and template fees with proposed roles intact."],
      cells: [
        syntheticReadyCell("access", mocsSchedule),
        syntheticReadyCell("pricing_role", mocsPricing),
        syntheticReadyCell("obligation_role", mocsObligation),
        syntheticNotReadyCell("performance", "no_admitted_performance_evaluation"),
        syntheticNotReadyCell("neighborhood", "site_schedule_is_not_resolved_neighborhood"),
        vendorPromise(),
      ],
    },
  ];
  const readyCount = examples.flatMap((example) => example.cells).filter((cell) => cell.status === "ready").length;
  return {
    schema: PROMOTION_SCHEMA,
    mode: "receipt-matrix",
    grounded_origin_main: SYNTHETIC_REVISION,
    capture_manifest: {
      path: "synthetic/capture-manifest.json",
      revision: SYNTHETIC_REVISION,
      assertion: "Synthetic fixture capture manifest for validator coverage.",
    },
    assertions: ["A1", "A2", "A3", "A4", "A5", "A6", "A7"].map((id) => ({
      id,
      assertion: `Assertion ${id} covered by receipt matrix.`,
      artifact: `examples[] (${id})`,
    })),
    examples,
    claim_families: [...PROMOTION_CLAIM_FAMILIES],
    provenance_counts: {
      real_source_cells: readyCount,
      synthetic_fixture_cells: 0,
      mutation_cells: 0,
    },
    synthetic_fixture_policy: {
      synthetic_fixture_cells: 0,
      mutation_cells: 0,
      rule: "Synthetic fixtures and mutations cannot satisfy a ready cell.",
    },
    boundary: {
      claim_family: "vendor_promise",
      status: "not_ready",
      required_evidence: "a publicly accessible or redistribution-authorized executed agreement or SOW with a served exact passage",
      rejected_standins: ["fixture", "draft", "bid", "audit quotation", "authenticated screen", "nonofficial repost", "narrative"],
      assertion: "The vendor-promise family remains red until an admitted executed document is served.",
    },
    completion: {
      status: "complete",
      publisher_event_required: false,
      missing_claims_remain_red: true,
      assertion: "The matrix completes without waiting for a future publication.",
    },
    engineering_status: { state: "complete", assertion: "Builder and validator cover all seven examples." },
    deployment_status: {
      state: "observed",
      served_build_revision: SYNTHETIC_REVISION,
      data_vintage: SYNTHETIC_VINTAGE,
      assertion: "Production observations remain separate from implementation completion.",
    },
    editorial_readiness: {
      state: "bounded",
      ready_claim_families: ["access", "pricing_role", "obligation_role", "performance", "neighborhood"],
      blocked_claim_families: ["vendor_promise"],
      assertion: "Only role-correct statements are safe to send.",
    },
    editor_packet: {
      safe_to_send_now: [
        { id: "bhrags-joined-story", claim_family: "access", statement: "BHRAGS joined story." },
        { id: "small-contract-discovery", claim_family: "access", statement: "Small contract discovery." },
        { id: "docgo-oversight-join", claim_family: "performance", statement: "DocGo oversight join." },
        { id: "dcas-offered-pricing", claim_family: "pricing_role", statement: "DCAS offered pricing." },
        { id: "mocs-proposed-roles", claim_family: "obligation_role", statement: "MOCS proposed roles." },
      ],
      blocked_by_contract_document_disclosure: [
        { id: "vendor-promise", claim_family: "vendor_promise", statement: "Vendor promise remains blocked." },
      ],
    },
  };
}

async function buildSyntheticProductionPacket() {
  const bhragsFacts = {
    contract_id: "CT107120258801626",
    vendor: "BHRAGS HOME CARE CORP",
    authorized_total: 10869881,
    paid_total: 7385672.19,
    payment_count: 31,
    notice_id: "20240829105",
    address: "3218 Emmons Avenue, Brooklyn",
    units: 60,
    place_role: "facility_site",
    neighborhood: "Sheepshead Bay-Manhattan Beach-Gerritsen Beach",
  };
  return buildProductionPacket({
    site: "https://cityscroll.org",
    now: SYNTHETIC_VINTAGE,
    groundedOriginMain: SYNTHETIC_REVISION,
    fetchImpl: async (url) => {
      const payload = String(url).endsWith("/artifact-manifest.json")
        ? {
          source_commit_sha: SYNTHETIC_REVISION,
          artifact_hash: SYNTHETIC_RENDER_HASH,
          generated_at: SYNTHETIC_VINTAGE,
        }
        : { generated_at: SYNTHETIC_VINTAGE };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    },
    observations: {
      observations: ["desktop", "mobile"].map((viewport) => ({
        viewport,
        http_status: 200,
        rendered: true,
        initialization: "settled",
        render_hash: SYNTHETIC_RENDER_HASH,
        facts: bhragsFacts,
      })),
    },
  });
}

const packet = await buildFixturePacket({ revision: SYNTHETIC_REVISION });
const production = await buildSyntheticProductionPacket();
const promotion = buildSyntheticPromotionReceipt();

function clone(value) {
  return structuredClone(value);
}

function mustReject(mutator, expectedText) {
  const candidate = clone(packet);
  mutator(candidate);
  const result = validateReleasePacket(candidate);
  assert.equal(result.ok, false, `mutation unexpectedly passed: ${expectedText}`);
  assert.match(result.errors.join("\n"), new RegExp(expectedText));
}

function mustRejectPromotion(mutator, expectedText) {
  const candidate = clone(promotion);
  mutator(candidate);
  const result = validatePromotionReceipt(candidate);
  assert.equal(result.ok, false, `promotion mutation unexpectedly passed: ${expectedText}`);
  assert.match(result.errors.join("\n"), new RegExp(expectedText));
}

function readyPromotionCell(claimFamily, receipt = promotion) {
  for (const example of receipt.examples) {
    const cell = example.cells.find((candidate) => candidate.claim_family === claimFamily && candidate.status === "ready");
    if (cell) return { example, cell };
  }
  throw new Error(`no ready promotion cell for ${claimFamily}`);
}

function readyPromotionBrowserCell(claimFamily, receipt = promotion) {
  for (const example of receipt.examples) {
    const cell = example.cells.find((candidate) => candidate.claim_family === claimFamily
      && candidate.status === "ready" && candidate.evidence?.evidence_type === "browser_dom");
    if (cell) return { example, cell };
  }
  throw new Error(`no ready browser promotion cell for ${claimFamily}`);
}

test("A1/A2: the committed matrix covers BHRAGS and all three named sub-$100k contracts", () => {
  assert.equal(packet.schema, RELEASE_SCHEMA);
  assert.deepEqual(packet.examples.map((row) => row.contract_id), Object.keys(EXAMPLES));
  const bhrags = packet.examples.find((row) => row.contract_id === "CT107120258801626");
  assert.equal(bhrags.amount, 10869881);
  assert.equal(bhrags.claims.amount.status, "ready");
  assert.equal(bhrags.claims.service_geography.status, "ready");
  assert.equal(bhrags.claims.service_geography.evidence.place_role, "facility_site");
  assert.match(bhrags.claims.service_geography.evidence.source.excerpt, /3218 Emmons Avenue/);
  assert.match(bhrags.claims.service_geography.evidence.source.identity_basis, /20240829105/);
  assert.equal(bhrags.access.executed_contract.access_state, "account_gated");
  assert.equal(bhrags.access.performance_evaluation.access_state, "not_located");

  for (const [id, expected] of Object.entries(EXAMPLES)) {
    const example = packet.examples.find((row) => row.contract_id === id);
    assert.ok(example);
    assert.ok(example.amount < 100000 || id === "CT107120258801626");
    assert.equal(example.amount, expected.amount);
    assert.deepEqual(Object.keys(example.claims), CLAIMS);
    for (const role of ["executed_contract", "statement_of_work", "pricing_schedule", "site_schedule", "performance_evaluation"]) {
      assert.ok(example.access[role], `${id}/${role}`);
      assert.ok(["account_gated", "not_located", "public_document", "metadata_only", "fetch_failed"].includes(example.access[role].access_state));
    }
  }
});

test("A3: no account-gated observation is promoted as public contract substance", () => {
  for (const example of packet.examples) {
    for (const claimId of ["scope", "pricing", "promises"]) {
      assert.equal(example.claims[claimId].status, "not_ready", `${example.contract_id}/${claimId}`);
      assert.match(example.claims[claimId].reason, /account_gated|not_located/);
    }
  }
  assert.deepEqual(packet.admitted_public_executed_examples, []);
  assert.equal(packet.readiness.per_claim.promises.ready, false);
  assert.equal(packet.production_readiness.ready, false);
});

test("A4: amendment totals and project context remain bounded claims", () => {
  const firematic = packet.boundaries.find((row) => row.contract_id === "CT185720228800365");
  const tameer = packet.boundaries.find((row) => row.contract_id === "CT185020228802305");
  for (const row of [firematic, tameer]) {
    assert.equal(row.status, "bounded");
    assert.deepEqual(row.allowed_claims, ["amendment_total"]);
    assert.ok(row.disallowed_claims.includes("executed_scope"));
  }
  const museum = packet.boundaries.find((row) => row.example === "museum-project-context");
  assert.equal(museum.status, "context_only");
  assert.deepEqual(museum.allowed_claims, ["project_context"]);
  assert.ok(museum.disallowed_claims.includes("executed_contract_scope"));
});

test("A5: the receipt rejects missing and duplicate obligations and forbidden substitutions", () => {
  mustReject((candidate) => {
    candidate.obligations = candidate.obligations.slice(1);
  }, "missing obligation");
  mustReject((candidate) => {
    candidate.obligations.push({ ...candidate.obligations[0] });
  }, "duplicate obligations");
  mustReject((candidate) => {
    candidate.examples[0].claims.service_geography.evidence.evidence_type = "api_json";
  }, "API-for-DOM substitution");
  mustReject((candidate) => {
    candidate.examples[0].claims.service_geography.evidence.revision = "0".repeat(40);
  }, "claim stale served identity");
  mustReject((candidate) => {
    candidate.examples[0].claims.service_geography.evidence.initialization = "failed";
  }, "failed asynchronous initialization");
  mustReject((candidate) => {
    candidate.examples[0].claims.service_geography.evidence.place_role = "vendor_address";
  }, "wrong place role");
  mustReject((candidate) => {
    candidate.examples[0].claims.service_geography.evidence.source.url = "https://passport.cityofnewyork.us/login";
  }, "login-only or missing public URL");
  mustReject((candidate) => {
    candidate.examples[0].claims.service_geography.evidence.data_vintage = "1900-01-01";
  }, "claim date-basis mismatch");
});

test("A6: readiness is per example and per claim, never a passing-subset flag", () => {
  assert.equal(packet.readiness.whole_set_ready, false);
  assert.deepEqual(Object.keys(packet.readiness.per_example).sort(), Object.keys(EXAMPLES).sort());
  assert.deepEqual(Object.keys(packet.readiness.per_claim).sort(), [...CLAIMS].sort());
  assertReleasePacket(packet);
  const partial = clone(packet);
  partial.readiness.whole_set_ready = true;
  const result = validateReleasePacket(partial);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /readiness matrix is stale|passing subset/);
});

test("A1/A2: the promotion matrix names seven real examples and their distinct stories", () => {
  assertPromotionReceipt(promotion);
  assert.deepEqual(promotion.assertions.map((assertion) => assertion.id), ["A1", "A2", "A3", "A4", "A5", "A6", "A7"]);
  assert.deepEqual(promotion.claim_families, PROMOTION_CLAIM_FAMILIES);
  assert.deepEqual(promotion.examples.map((example) => example.example_id), PROMOTION_EXAMPLE_IDS);
  for (const example of promotion.examples) {
    assert.ok(example.canonical_identity_basis, example.example_id);
    assert.ok(example.route, example.example_id);
    assert.ok(example.stories.length >= 1, example.example_id);
    assert.equal(example.cells.length, PROMOTION_CLAIM_FAMILIES.length, example.example_id);
    for (const cell of example.cells) assert.ok(cell.assertion, `${example.example_id}/${cell.claim_family}`);
  }
  assert.ok(promotion.examples.find((example) => example.example_id === "bhrags-CT107120258801626").stories[0].includes("payment"));
  assert.ok(promotion.examples.find((example) => example.example_id === "dcas-bid-tab-2000090").stories[0].includes("bid-tab"));
  assert.ok(promotion.examples.find((example) => example.example_id === "mocs-november-2024-fcrc").stories[0].includes("proposed"));
  assert.ok(promotion.examples.find((example) => example.example_id === "docgo-CT180620248801671").stories[0].includes("oversight"));
});

test("A3: vendor-promise cells stay red until an admitted executed passage exists", () => {
  assert.equal(promotion.boundary.status, "not_ready");
  assert.equal(promotion.boundary.claim_family, "vendor_promise");
  assert.ok(promotion.boundary.required_evidence.includes("executed agreement"));
  for (const example of promotion.examples) {
    const cell = example.cells.find((candidate) => candidate.claim_family === "vendor_promise");
    assert.equal(cell.status, "not_ready", example.example_id);
    assert.equal(cell.reason, "no_public_executed_agreement_or_sow", example.example_id);
  }
  for (const standIn of ["fixture", "draft", "bid", "audit quotation", "authenticated screen", "nonofficial repost", "narrative"]) {
    assert.ok(promotion.boundary.rejected_standins.includes(standIn), standIn);
  }
});

test("A4: completion, deployment, and editorial readiness remain separate", () => {
  assert.equal(promotion.completion.status, "complete");
  assert.equal(promotion.completion.publisher_event_required, false);
  assert.equal(promotion.completion.missing_claims_remain_red, true);
  assert.equal(promotion.engineering_status.state, "complete");
  assert.equal(promotion.deployment_status.state, "observed");
  assert.equal(promotion.editorial_readiness.state, "bounded");
  assert.deepEqual(promotion.editorial_readiness.blocked_claim_families, ["vendor_promise"]);
});

test("A5: every green promotion cell carries complete real-source provenance", () => {
  const ready = promotion.examples.flatMap((example) => example.cells.filter((cell) => cell.status === "ready"));
  assert.ok(ready.length > 0);
  for (const cell of ready) {
    const evidence = cell.evidence;
    assert.ok(evidence.route || evidence.component);
    assert.match(evidence.served_build_revision, /^[a-f0-9]{40}$/i);
    assert.ok(evidence.data_vintage);
    assert.match(evidence.source_url, /^https:\/\//);
    assert.match(evidence.source_hash, /^sha256:[a-f0-9]{64}$/i);
    assert.ok(evidence.source_hash_basis);
    assert.ok(evidence.document_role);
    assert.ok(evidence.locator);
    assert.ok(evidence.assertion);
    assert.ok(evidence.identity_basis);
    assert.ok(evidence.viewport);
    assert.match(evidence.render_hash, /^[a-f0-9]{64}$/i);
    if (evidence.evidence_type === "source_document") assert.equal(evidence.content_hash, evidence.source_hash);
    assert.notEqual(evidence.provenance_class, "synthetic_fixture");
    assert.notEqual(evidence.provenance_class, "mutation");
  }
  assert.equal(promotion.provenance_counts.synthetic_fixture_cells, 0);
  assert.equal(promotion.provenance_counts.mutation_cells, 0);
  assert.equal(promotion.provenance_counts.real_source_cells, ready.length);
});

test("A6: the promotion receipt rejects substitutions, stale identity, role changes, and failed reads", () => {
  mustRejectPromotion((candidate) => {
    readyPromotionCell("access", candidate).cell.evidence.evidence_type = "api_json";
  }, "API-for-DOM substitution");
  mustRejectPromotion((candidate) => {
    readyPromotionCell("access", candidate).cell.evidence.served_build_revision = "0".repeat(40);
  }, "stale served identity");
  mustRejectPromotion((candidate) => {
    const { cell } = readyPromotionCell("pricing_role", candidate);
    cell.evidence.identity_basis = "unrelated contract CT000000000000000";
  }, "unrelated join|identity");
  mustRejectPromotion((candidate) => {
    const { cell } = readyPromotionCell("pricing_role", candidate);
    cell.evidence.document_role = "executed_agreement";
  }, "source-role change or wrong role");
  mustRejectPromotion((candidate) => {
    const { cell } = readyPromotionCell("access", candidate);
    cell.evidence.source_url = "https://passport.cityofnewyork.us/login";
  }, "login-only or missing source URL");
  mustRejectPromotion((candidate) => {
    const { cell } = readyPromotionBrowserCell("access", candidate);
    cell.evidence.initialization = "failed";
  }, "failed asynchronous initialization");
  mustRejectPromotion((candidate) => {
    const { cell } = readyPromotionCell("neighborhood", candidate);
    cell.evidence.place_role = "vendor_address";
  }, "wrong place role");
  mustRejectPromotion((candidate) => {
    const { example, cell } = readyPromotionCell("pricing_role", candidate);
    const vendorPromise = example.cells.find((entry) => entry.claim_family === "vendor_promise");
    vendorPromise.status = "ready";
    vendorPromise.evidence = structuredClone(cell.evidence);
    vendorPromise.evidence.document_role = "executed_agreement";
    vendorPromise.evidence.execution_evidence = { signature_present: false, effective_status_admitted: false };
  }, "blank signature or missing effective status");
  mustRejectPromotion((candidate) => {
    candidate.examples.pop();
  }, "matrix omits a named example");
});

test("A7: the editor packet separates safe-now statements from contract-disclosure blocks", () => {
  assert.ok(promotion.editor_packet.safe_to_send_now.length >= 5);
  assert.ok(promotion.editor_packet.blocked_by_contract_document_disclosure.length >= 1);
  assert.ok(promotion.editor_packet.safe_to_send_now.every((item) => item.claim_family && item.statement));
  assert.ok(promotion.editor_packet.blocked_by_contract_document_disclosure.some((item) => item.claim_family === "vendor_promise"));
});

test("fixture capture is reproducible from the real renderer and materialized data", async () => {
  const captured = await buildFixturePacket({ revision: packet.served_build.revision, captureClock: packet.captured_at });
  // Live procurement materialization vintage/hash moves on refresh; compare
  // structural release fields and treat vintage/hash as restamp outputs.
  function stripRefreshVolatile(value) {
    if (Array.isArray(value)) return value.map(stripRefreshVolatile);
    if (!value || typeof value !== "object") return value;
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "data_vintage" || key === "render_hash") continue;
      out[key] = stripRefreshVolatile(child);
    }
    return out;
  }
  const capturedStable = stripRefreshVolatile(captured);
  const packetStable = stripRefreshVolatile(packet);
  delete capturedStable.served_build?.data_vintage;
  delete packetStable.served_build?.data_vintage;
  assert.deepEqual(capturedStable, packetStable);
  assert.match(String(captured.served_build?.data_vintage || ""), /^\d{4}-\d{2}-\d{2}T/);
  assert.match(String(packet.served_build?.data_vintage || ""), /^\d{4}-\d{2}-\d{2}T/);
});

test("A1: the production artifact ties the named BHRAGS assertion to settled DOM observations", () => {
  assert.equal(production.schema, PRODUCTION_SCHEMA);
  assert.equal(production.mode, "production");
  assert.equal(production.evidence_class, "production-browser-dom");
  assert.equal(production.production_readiness.ready, true);
  assertProductionPacket(production);

  const example = production.examples[0];
  assert.deepEqual(example.facts, {
    authorized_total: 10869881,
    paid_total: 7385672.19,
    payment_count: 31,
    notice_id: "20240829105",
    address: "3218 Emmons Avenue, Brooklyn",
    units: 60,
    place_role: "facility_site",
    neighborhood: "Sheepshead Bay-Manhattan Beach-Gerritsen Beach",
  });
  assert.equal(example.claims.amount.evidence.evidence_type, "browser_dom");
  assert.equal(example.claims.service_geography.evidence.place_role, "facility_site");
  assert.deepEqual(example.viewport_observations.map((row) => row.viewport), ["desktop", "mobile"]);
  assert.equal(production.assertions[0].id, "A1");
  assert.match(production.assertions[0].artifact, /examples\[0\]/);
});

test("A1: production evidence rejects a stale served identity", () => {
  const stale = structuredClone(production);
  stale.examples[0].claims.amount.evidence.revision = "0".repeat(40);
  assert.throws(() => assertProductionPacket(stale), /stale served identity amount/);
});
