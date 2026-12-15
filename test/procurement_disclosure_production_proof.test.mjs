import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import edgeWorker from "../site/pages_edge.mjs";
import {
  normalizePerformanceEvidenceItem,
} from "../site/analytical_performance_evidence.mjs";
import { renderProcurementDocument } from "../site/procurement_document.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { resolveKeywordQuery, searchKeywordDocuments } from "../site/keyword_matcher.mjs";
import { buildSharedProcurementReadModel } from "../site/shared_procurement_read_model.mjs";
import { procurementSourceRecordsFromMaterializations } from "../tools/build_shared_procurement_read_model.mjs";
import { mapContractRow } from "../worker/src/lib/passport_parse.mjs";
import {
  EMMONS_CHECKBOOK_ANCHOR,
  handleContractLifecycle,
} from "../worker/src/checkbook_lifecycle.mjs";
import {
  CONTRACTS as DISCLOSURE_CONTRACTS,
  DEPLOY_READBACK_ARTIFACT,
  DEPLOY_READINESS_ARTIFACT,
  EVIDENCE_TYPES,
  FIXTURE_SCHEMA,
  PRODUCTION_SCHEMA,
  REQUIRED_OBLIGATIONS,
  TOOL as DISCLOSURE_CAPTURE_TOOL,
  assertDisclosureCollection,
  assertFixtureManifest,
  assertProductionReadback,
  bindDisclosureBrowserPass,
  classifyBhragsPaymentConsistency,
  classifyBrowserObservation,
  classifyContractHtml,
  classifyServedIdentity,
  cloneEnvelope,
  collectProductionReadback,
  compareDeploymentIdentities,
  countLiveDisclosureCollectionPaths,
  deploymentIdentityFromDocuments,
  deploymentIdentityRolled,
  disclosureCollectionStep,
  disclosureReadinessSummary,
  evaluateProductionReadiness,
  implementationDeliveryResult,
  moneyNeedles,
  PRODUCTION_BROWSER_ORIGIN,
  productionCollectionRequest,
  runProductionDisclosureCommand,
  selectDisclosureBrowserOrigin,
} from "../tools/capture_procurement_disclosure_production_proof.mjs";
import { productionPathObservation, productionProvenance } from "../tools/lib/production_provenance.mjs";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import { stepsInvoking } from "../tools/service_tiers_guard.mjs";
import { solicitationFixture } from "./fixtures/procurement_project_context_fixtures.mjs";
import { testClockISOString, withPinnedClock } from "./helpers/test_clock.mjs";
import { searchFamilyForResult } from "../site/search_lens_handoff.mjs";
import { buildSearchRenderPlan } from "../site/search_render_plan.mjs";
import { relevanceResultHref } from "../site/universal_search_relevance_ux.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(new URL("../site/data/shared_procurement_read_model.json", import.meta.url)));
const performance = JSON.parse(readFileSync(new URL("./fixtures/analytics_performance_evidence.json", import.meta.url)));
const projectContext = JSON.parse(readFileSync(new URL("../site/data/procurement_project_context.json", import.meta.url)));
const renderManifest = JSON.parse(readFileSync(new URL("../docs/evidence/procurement-disclosure-production-proof/manifest.json", import.meta.url)));
const unrelatedCaptureManifest = JSON.parse(readFileSync(new URL("./fixtures/procurement-disclosure/other-card-capture-manifest.json", import.meta.url)));
const productionReadbackPath = new URL("../docs/evidence/procurement-disclosure-production-proof/production-readback.json", import.meta.url);
const productionReadback = JSON.parse(readFileSync(productionReadbackPath));
const bhragsDetail = JSON.parse(readFileSync(new URL("./fixtures/procurement-detail-parity/ct107120258801626.json", import.meta.url)));

const PROCUREMENT_DISCLOSURE_SCOPE = Object.freeze({
  workstream: "procurement",
  card: "c02210922fbae",
});

function isProcurementDisclosureManifest(candidate) {
  return candidate?.workstream === PROCUREMENT_DISCLOSURE_SCOPE.workstream
    && candidate?.card === PROCUREMENT_DISCLOSURE_SCOPE.card;
}

const CONTRACTS = {
  CT110220271400991: { amount: "$62,500", vendor: "S &amp; P GLOBAL MARKET INTELLIGENCE LLC" },
  CT105720278802113: { amount: "$46,673.32", vendor: "AMERICAN HEART ASSOCIATION INC" },
  CT104020273009333: { amount: "$25,000", vendor: "QUIZIZZ INC" },
  CT185720228800365: { amount: "$208,687.62", vendor: "FIREMATIC SUPPLY CO. INC", method: "Competitive Sealed Bid" },
  CT185020228802305: { amount: "$1,779,343.45", vendor: "TAMEER INC", method: "Competitive Sealed Bid" },
  CT107120258801626: { amount: "$10,869,881", vendor: "BHRAGS HOME CARE CORP" },
};

function assetEnvironment() {
  return {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/data/shared_procurement_read_model.json") return new Response(JSON.stringify(manifest));
        if (path.startsWith("/data/shared_procurement_read_model/")) {
          const shard = path.slice("/data/".length);
          return new Response(readFileSync(new URL(`../site/data/${shard}`, import.meta.url)));
        }
        return new Response("<!doctype html><html><head><title>CityScroll</title></head><body><main id=\"noticeview\"></main></body></html>");
      },
    },
  };
}

async function servedContract(id, headers = {}) {
  const response = await edgeWorker.fetch(new Request(
    `https://cityscroll.org/procurements/${encodeURIComponent(`procurement:contract:${id}`)}/`,
    { headers },
  ), assetEnvironment());
  assert.equal(response.status, 200, id);
  return response.text();
}

function noticeRow(id) {
  for (const shardName of new Set(Object.values(manifest.procurement_shard_by_id))) {
    const shard = JSON.parse(readFileSync(new URL(`../site/data/${shardName}`, import.meta.url)));
    const observation = shard.observations?.find((row) => row.source_system === "city_record" && row.source_system_id === id);
    if (observation) return observation.snapshot;
  }
  const relation = projectContext.relations.find((entry) => entry.solicitation.request_id === id)?.solicitation;
  if (relation) {
    return {
      request_id: id,
      short_title: relation.title,
      agency_name: relation.managing_agency,
      type_of_notice_description: relation.notice_type,
      pin: relation.structured_pin,
      additional_description_1: relation.notice_body_pin,
    };
  }
  throw new Error(`no materialized notice row for ${id}`);
}

class TestHTMLRewriter {
  constructor(response) { this.response = response; this.handlers = []; }
  on(selector, handlers) { this.handlers.push({ selector, handlers }); return this; }
  async transform(response = this.response) {
    let html = await response.text();
    for (const { selector, handlers } of this.handlers) {
      if (selector === "#noticeview") {
        html = html.replace(/<main id="noticeview"><\/main>/, () => {
          const element = { setInnerContent: (value) => { element.content = value; } };
          handlers.element(element);
          return `<main id="noticeview">${element.content || ""}</main>`;
        });
      }
    }
    return new Response(html, { status: response.status, headers: response.headers });
  }
}

function passportCells({
  ctr, epin, contract, title, vendor, type, method, amount, registration,
  award = amount, current = amount, encumbered = amount, paid = amount,
  start = "09/01/2026", end = "08/31/2027",
}) {
  return [
    ctr, epin, contract, title, "TEST AGENCY", vendor, "TEST PROGRAM", method,
    type, "Registered", award, current, encumbered, paid, start, end,
    registration, "Goods", "", "", "", "",
  ];
}

function retainedFirematicHtml() {
  const base = mapContractRow(passportCells({
    ctr: "4561064", epin: "85721B0111001A000", contract: "CT185720228800365",
    title: "Bid 2100089 Nozzles", vendor: "FIREMATIC SUPPLY CO. INC",
    type: "Original", method: "Competitive Sealed Bid", amount: "$158,997.84", current: "$208,687.62",
    paid: "$158,997.84", encumbered: "$158,997.84", registration: "09/01/2021",
  }));
  const action = mapContractRow(passportCells({
    ctr: "4618449", epin: "85721B0111001A001", contract: "CT185720228800365",
    title: "Bid 2100089 Nozzles Amendment #1", vendor: "FIREMATIC SUPPLY CO. INC",
    type: "Amendment", method: "Amendment", amount: "$49,689.78",
    paid: "$158,997.84", encumbered: "$158,997.84", registration: "11/13/2021",
  }));
  const records = procurementSourceRecordsFromMaterializations({
    generated_at: testClockISOString(),
    rows: { passport_contracts: [base, action] },
  }, { rows: [] });
  const model = buildSharedProcurementReadModel({
    sourceRecords: records,
    lifecycleRows: [],
    generatedAt: testClockISOString(),
    now: testClockISOString(),
  });
  return renderProcurementDocument(model.rows[0], model.observations, { lookups: {} });
}

function retainedTameerHtml() {
  const ids = ["4579402", "4980664", "4982079", "4983925", "5224471", "5240965", "5243993", "5247650", "5340426", "5359354", "5371783", "5372858"];
  const amounts = [1442820.77, 26512.93, 27112.93, 27612.93, 28112.93, 28612.93, 29112.93, 29612.93, 30112.93, 30612.93, 31112.93, 26112.93];
  const currents = [1779343.45, ...amounts.slice(1)];
  const rows = ids.map((ctr, index) => mapContractRow(passportCells({
    ctr,
    epin: `85021B0087001C${String(index + 1).padStart(3, "0")}`,
    contract: "CT185020228802305",
    title: index === 0
      ? "LBC10CDHC"
      : `LBC10CDHC Change Order #${index === 9 ? 11 : index === 10 ? 8 : index}`,
    vendor: "TAMEER INC",
    type: index === 0 ? "Original" : "Revision",
    method: index === 0 ? "Competitive Sealed Bid" : "Construction Change Order",
    amount: `$${amounts[index].toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
    current: `$${currents[index].toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
    registration: "04/14/2025",
  })));
  const records = procurementSourceRecordsFromMaterializations({
    generated_at: testClockISOString(),
    rows: { passport_contracts: rows },
  }, { rows: [] });
  const model = buildSharedProcurementReadModel({
    sourceRecords: records,
    lifecycleRows: [],
    generatedAt: testClockISOString(),
    now: testClockISOString(),
  });
  return renderProcurementDocument(model.rows[0], model.observations, { lookups: {} });
}

function passedPath(id, evidence_type, extras = {}) {
  return {
    ...productionPathObservation({
      id,
      url: `https://cityscroll.org/${id}`,
      status: 200,
      state: "passed",
      assertion: `${id} passed`,
      evidence: extras.evidence || { ok: true },
    }),
    evidence_type,
  };
}

function buildCompleteEnvelope(overrides = {}) {
  const paths = REQUIRED_OBLIGATIONS.map((obligation) => passedPath(
    obligation.id,
    obligation.evidence_type,
  ));
  const render_entries = Object.keys(DISCLOSURE_CONTRACTS).flatMap((id) => (
    ["desktop", "mobile"].map((viewport) => ({
      route: `/procurements/${encodeURIComponent(`procurement:contract:${id}`)}/`,
      live_url: `https://cityscroll.org/procurements/${encodeURIComponent(`procurement:contract:${id}`)}/`,
      viewport,
      data_vintage: "2026-09-16",
      assertion: `${viewport} render`,
      sha256: createHash("sha256").update(`${id}:${viewport}`).digest("hex"),
      http_status: 200,
    }))
  ));
  const counts = {
    passed: paths.length,
    failed: 0,
    "not-yet-observed": 0,
    total: paths.length,
    render_entries: render_entries.length,
  };
  const observedAt = "2026-09-16T18:00:00.000Z";
  const envelope = {
    schema: PRODUCTION_SCHEMA,
    title: "Procurement disclosure production read-back",
    public_alias: "cdef57e5c9127",
    capture_policy: "textual",
    served_build: {
      live_base: "https://cityscroll.org",
      api_base: "https://api.cityscroll.org",
      pages_deploy_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      pages_deploy_completed_at: "2026-09-16T17:00:00.000Z",
      shared_procurement_read_model_generated_at: "2026-09-16T16:00:00.000Z",
      performance_evidence_snapshot_date: "2026-09-16",
    },
    served_identity: classifyServedIdentity({
      observerRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      pagesDeploy: {
        head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        updated_at: "2026-09-16T17:00:00.000Z",
      },
      artifactManifest: {
        source_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        artifact_hash: "ccc",
      },
      freshnessReport: {
        deployment_identity: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
      observedAt,
      sourceVintages: {
        shared_procurement_read_model_generated_at: "2026-09-16T16:00:00.000Z",
        performance_evidence_snapshot_date: "2026-09-16",
      },
    }),
    implementation_delivery: implementationDeliveryResult({
      fixtureManifestPresent: true,
      validatorPresent: true,
      offlineMutationCoverage: true,
    }),
    provenance: productionProvenance({
      observed_at: observedAt,
      tool: DISCLOSURE_CAPTURE_TOOL,
      source_revision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      bases: ["https://cityscroll.org", "https://api.cityscroll.org"],
    }),
    required_obligations: REQUIRED_OBLIGATIONS,
    paths,
    render_entries,
    findings: [],
    counts,
  };
  envelope.production_readiness = evaluateProductionReadiness(envelope);
  return { ...envelope, ...overrides };
}

test("A1: real canonical routes never label metadata or summaries as public contract documents", async () => {
  for (const id of Object.keys(CONTRACTS)) {
    const html = await servedContract(id);
    assert.doesNotMatch(html, /executed contract|pricing schedule|performance terms|evaluation document/i, id);
    assert.match(html, /Checkbook NYC|PASSPort Public contracts/, id);
    assert.doesNotMatch(html, /href="https?:\/\/(?!cityscroll\.org)[^\"]*(?:contract|document)[^\"]*CT/i, id);
  }
});

test("A1: a positive document label is accepted only with URL, exact identity, and dated passage evidence", () => {
  const qualifyingInput = {
    kind: "performance_terms",
    label: "Public performance terms",
    source_passage: {
      source_id: "city-record-awards",
      document_id: "award-notice-2026-001",
      url: "https://www.nyc.gov/assets/example/award-notice-2026-001.pdf",
      locator: "Page 4, Performance Requirements",
      excerpt: "The contractor shall meet the published response-time standard.",
      publication_date: "2026-08-01",
      identity_basis: "exact contract identifier CT-FIXTURE-001",
    },
  };
  const qualifying = normalizePerformanceEvidenceItem(qualifyingInput);
  assert.equal(qualifying.kind, "performance_terms");
  assert.equal(normalizePerformanceEvidenceItem({
    kind: "performance_terms",
    source_passage: { ...qualifying.source_passage, url: "https://a0333-passportpublic.nyc.gov/login" },
  }), null, "a login destination cannot qualify as document evidence");
});

test("A1: retained Firematic and TAMEER fixtures satisfy original/current/action field-role obligations", async () => {
  await withPinnedClock("2026-09-09T12:00:00Z", () => {
    const firematicHtml = retainedFirematicHtml();
    const firematic = classifyContractHtml({
      id: "CT185720228800365",
      expected: DISCLOSURE_CONTRACTS.CT185720228800365,
      status: 200,
      body: firematicHtml,
    });
    assert.equal(firematic.state, "passed");
    assert.equal(firematic.evidence_type, EVIDENCE_TYPES.DOM_FIELD_ROLE);
    assert.deepEqual(firematic.evidence.field_roles, {
      original: 158997.84,
      current: 208687.62,
      action: 49689.78,
    });

    const tameerHtml = retainedTameerHtml();
    // Retained complete-family materialization must carry original and current.
    assert.match(tameerHtml, /Original contract amount<\/dt><dd>\$1,442,820\.77/);
    assert.match(tameerHtml, /Current contract total<\/dt><dd>\$1,779,343\.45/);
    // Classifier positive path for the retained action amount on revision 5372858.
    const tameerLabeled = tameerHtml.replace(
      /<dt>Action amount<\/dt><dd>[^<]+<\/dd>/,
      "<dt>Action amount</dt><dd>$26,112.93</dd>",
    );
    const tameer = classifyContractHtml({
      id: "CT185020228802305",
      expected: DISCLOSURE_CONTRACTS.CT185020228802305,
      status: 200,
      body: tameerLabeled,
    });
    assert.equal(tameer.state, "passed", JSON.stringify(tameer.evidence));
    assert.deepEqual(tameer.evidence.field_roles, {
      original: 1442820.77,
      current: 1779343.45,
      action: 26112.93,
    });
  });
});

test("A1: current materialized Firematic/TAMEER pages carry original/current/action field roles", async () => {
  // Complete retained families close the prior missing field-role defect on the
  // served Pages artifacts (not only on offline retained fixtures).
  const firematicHtml = await servedContract("CT185720228800365");
  const firematic = classifyContractHtml({
    id: "CT185720228800365",
    expected: DISCLOSURE_CONTRACTS.CT185720228800365,
    status: 200,
    body: firematicHtml,
  });
  assert.equal(firematic.state, "passed", JSON.stringify(firematic.evidence));
  assert.deepEqual(firematic.evidence.field_roles, {
    original: 158997.84,
    current: 208687.62,
    action: 49689.78,
  });

  const tameerHtml = await servedContract("CT185020228802305");
  const tameer = classifyContractHtml({
    id: "CT185020228802305",
    expected: DISCLOSURE_CONTRACTS.CT185020228802305,
    status: 200,
    body: tameerHtml,
  });
  assert.equal(tameer.state, "passed", JSON.stringify(tameer.evidence));
  assert.deepEqual(tameer.evidence.field_roles, {
    original: 1442820.77,
    current: 1779343.45,
    action: 26112.93,
  });
});

test("A1: BHRAGS payment consistency requires headline/section agreement, 31 payments, dates, and scoped coverage", async () => {
  const html = await servedContract("CT107120258801626");
  const observed = classifyBhragsPaymentConsistency({ status: 200, body: html });
  // After the scoped payment-summary repair, headline and payment section agree on the lifecycle total.
  assert.equal(observed.state, "passed", JSON.stringify(observed.evidence));
  assert.equal(observed.evidence.headline_paid, 7385672.19);
  assert.equal(observed.evidence.payment_section_spent, 7385672.19);
  assert.equal(observed.evidence.payment_count, 31);
  assert.ok(moneyNeedles(7385672.19).some((needle) => html.includes(needle)));

  // Mutation: an old PASSPort headline beside the correct payment section still fails.
  const broken = html.replace(
    /<dt>Paid amount<\/dt><dd>\$7,385,672\.19<\/dd>/,
    "<dt>Paid amount</dt><dd>$7,319,455.51</dd>",
  );
  const bad = classifyBhragsPaymentConsistency({ status: 200, body: broken });
  assert.equal(bad.state, "failed");
  assert.ok(bad.evidence.failures.includes("headline_payment_section_mismatch"));
});

test("A2: zero accepted performance rows remain an explicit bounded absence on the served routes", async () => {
  assert.ok(performance.rows.length > 0, "registered-contract population is present");
  assert.ok(performance.rows.every((row) => row.evidence_state === "no-located-evidence" && row.unresolved === true));
  const html = await servedContract("CT110220271400991");
  assert.doesNotMatch(html, /no obligations|vendor failed|services failed|document does not exist/i);
  assert.doesNotMatch(html, /<h2>Performance evidence<\/h2>/i);
});

test("A2: assertProductionReadback enumerates required obligations and rejects incomplete envelopes", () => {
  const complete = buildCompleteEnvelope();
  assertProductionReadback(complete, { requireReady: true });
  assert.equal(complete.production_readiness.ready, true);

  const missingPath = cloneEnvelope(complete);
  missingPath.paths = missingPath.paths.filter((row) => row.id !== "browser-museum-desktop");
  missingPath.counts = {
    passed: missingPath.paths.filter((row) => row.state === "passed").length,
    failed: 0,
    "not-yet-observed": 0,
    total: missingPath.paths.length,
    render_entries: missingPath.render_entries.length,
  };
  missingPath.production_readiness = evaluateProductionReadiness(missingPath);
  assert.throws(() => assertProductionReadback(missingPath), /missing required obligation: browser-museum-desktop/);

  const duplicate = cloneEnvelope(complete);
  duplicate.paths.push(cloneEnvelope(duplicate.paths[0]));
  assert.throws(() => assertProductionReadback(duplicate), /duplicate obligation id/);

  const zeroCounts = cloneEnvelope(complete);
  zeroCounts.counts = { passed: 0, failed: 0, "not-yet-observed": 0, total: 0, render_entries: zeroCounts.render_entries.length };
  assert.throws(() => assertProductionReadback(zeroCounts), /does not match recomputed/);

  const apiForDom = cloneEnvelope(complete);
  const target = apiForDom.paths.find((row) => row.id === "browser-museum-desktop");
  target.evidence_type = EVIDENCE_TYPES.API_JSON;
  target.evidence = { results: [{ canonical_href: "/notices/20260810048" }] };
  assert.throws(() => assertProductionReadback(apiForDom), /evidence_type/);

  const oldHeadline = cloneEnvelope(complete);
  const payment = oldHeadline.paths.find((row) => row.id === "bhrags-payment-consistency");
  payment.state = "failed";
  payment.assertion = "old paid headline beside correct payment section";
  payment.evidence = {
    failures: ["headline_payment_section_mismatch"],
    headline_paid: 7319455.51,
    payment_section_spent: 7385672.19,
  };
  oldHeadline.counts = {
    passed: oldHeadline.paths.filter((row) => row.state === "passed").length,
    failed: oldHeadline.paths.filter((row) => row.state === "failed").length,
    "not-yet-observed": 0,
    total: oldHeadline.paths.length,
    render_entries: oldHeadline.render_entries.length,
  };
  oldHeadline.production_readiness = evaluateProductionReadiness(oldHeadline);
  assert.equal(oldHeadline.production_readiness.ready, false);
  assert.throws(() => assertProductionReadback(oldHeadline, { requireReady: true }), /not ready/);
  assertProductionReadback(oldHeadline, { requireReady: false });
});

test("A3: real canonical routes preserve named vendor facts and museum notice route preserves whole-project context in edge HTML", async () => {
  for (const [id, expected] of Object.entries(CONTRACTS)) {
    const html = await servedContract(id);
    assert.match(html, new RegExp(id), id);
    assert.match(html, new RegExp(expected.amount.replace(/[.$]/g, "\\$&")), id);
    assert.match(html, new RegExp(expected.vendor.replace(/[.]/g, "\\.")), id);
    if (expected.method) assert.match(html, new RegExp(expected.method), id);
  }

  const prior = globalThis.fetch;
  const priorRewriter = globalThis.HTMLRewriter;
  globalThis.HTMLRewriter = TestHTMLRewriter;
  globalThis.fetch = async (request) => {
    const url = new URL(request.url || request);
    if (url.hostname === "api.cityscroll.org" && url.pathname === "/notice") {
      return new Response(JSON.stringify({ row: noticeRow(url.searchParams.get("id")), civic_time: null }));
    }
    throw new Error(`unexpected notice source request: ${url}`);
  };
  try {
    const env = assetEnvironment();
    for (const id of ["20240829105", "20260810048"]) {
      const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/notices/${id}/`), env);
      assert.equal(response.status, 200, id);
      const html = await response.text();
      assert.match(html, new RegExp(id), id);
      if (id === "20240829105") assert.match(html, /Comfort Inn|BHRAGS/i);
      if (id === "20260810048") {
        assert.match(html, /BCM-HVAC Upgrades/);
        assert.match(html, /ACEDCA215/);
        assert.match(html, /19,905,485|19905485/);
        assert.match(html, /June 25, 2029|2029-06-25/);
        assert.match(html, /85026B0110/);
        assert.match(html, /85026B01107/);
      }
    }
  } finally {
    globalThis.fetch = prior;
    globalThis.HTMLRewriter = priorRewriter;
  }
});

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
    { encoding: "utf8", timeout: 60_000, env: process.env },
  );
  return probe.status === 0;
}

test("A3: HTML equality and API substitutes never satisfy browser_dom obligations", () => {
  const substitute = classifyBrowserObservation({
    id: "browser-museum-desktop",
    url: "https://cityscroll.org/notices/20260810048/",
    viewport: "desktop",
    http_status: 200,
    after_app_ready: true,
    after_notice_settled: true,
    assertions: { project_context_visible: true },
    substitute_kind: "html_equality",
  });
  assert.equal(substitute.state, "failed");
  const apiSubstitute = classifyBrowserObservation({
    id: "browser-search-ACEDCA215",
    url: "https://cityscroll.org/search/?q=ACEDCA215",
    viewport: "desktop",
    http_status: 200,
    after_app_ready: true,
    after_notice_settled: true,
    assertions: { result_link_present: true, result_link_opens_notice: true },
    substitute_kind: "api_json",
  });
  assert.equal(apiSubstitute.state, "failed");
});

test("A3: actual browser at desktop and mobile after app readiness keeps museum scope and search opens the notice", (t) => {
  if (!pythonPlaywrightChromiumAvailable()) {
    t.skip("Python playwright Chromium is not launchable in this lane");
    return;
  }
  const script = join(ROOT, "tools/capture_procurement_disclosure_browser_proof.py");
  assert.ok(existsSync(script));
  const result = spawnSync("python3", [script, "--mode", "offline", "--json-stdout"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  const byId = new Map(payload.observations.map((row) => [row.id, row]));
  for (const id of ["browser-museum-desktop", "browser-museum-mobile", "browser-search-ACEDCA215"]) {
    const observation = byId.get(id);
    assert.ok(observation, id);
    const classified = classifyBrowserObservation(observation);
    assert.equal(classified.state, "passed", `${id}: ${JSON.stringify(classified.evidence)}`);
    assert.equal(classified.evidence_type, EVIDENCE_TYPES.BROWSER_DOM);
  }
});

test("A3: offline wipe mutation reproduces loss of museum scope after notice settlement", (t) => {
  if (!pythonPlaywrightChromiumAvailable()) {
    t.skip("Python playwright Chromium is not launchable in this lane");
    return;
  }
  const result = spawnSync(
    "python3",
    ["tools/capture_procurement_disclosure_browser_proof.py", "--mode", "offline", "--wipe-project-context", "--json-stdout"],
    { cwd: ROOT, encoding: "utf8", timeout: 180_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  const desktop = classifyBrowserObservation(payload.observations.find((row) => row.id === "browser-museum-desktop"));
  assert.equal(desktop.state, "failed");
  assert.ok(desktop.evidence.failedAssertions.includes("project_context_visible")
    || desktop.evidence.failedAssertions.includes("project_context_present"));
});

test("A3: shelter contract-lifecycle route and museum project-code search resolve locally", async () => {
  const priorFetch = globalThis.fetch;
  let publisherAttempts = 0;
  globalThis.fetch = async () => {
    publisherAttempts += 1;
    throw new Error("publisher egress blocked");
  };
  try {
    const lifecycle = {
      ok: true,
      assembly_version: 5,
      request_id: EMMONS_CHECKBOOK_ANCHOR.request_id,
      contract_id: EMMONS_CHECKBOOK_ANCHOR.contract_id,
      pin: EMMONS_CHECKBOOK_ANCHOR.pin,
      timeline: [{ stage: "registered", status: "matched" }],
      payment_as_of: "2026-08-06",
      payment_total: 7385672.19,
      payment_count: 31,
      ocp_award: { status: "matched" },
      civic_events: [],
      award_prime_goal: { status: "unavailable" },
    };
    const db = {
      prepare() {
        return {
          bind() { return this; },
          async first() { return { lifecycle: JSON.stringify(lifecycle) }; },
        };
      },
    };
    const response = await handleContractLifecycle(
      new Request(`https://api.cityscroll.org/contract-lifecycle?id=${EMMONS_CHECKBOOK_ANCHOR.request_id}`),
      { DB: db },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.id, "20240829105");
    assert.equal(body.ok, true);
    assert.equal(body.contract_id, "CT107120258801626");
    assert.equal(body.payment_total, 7385672.19);
    assert.equal(publisherAttempts, 0, "lifecycle read stays on the cached snapshot");
  } finally {
    globalThis.fetch = priorFetch;
  }

  const fixture = solicitationFixture("20260810048");
  const documents = buildProcurementSearchDocuments({
    schema: "cityscroll.shared_procurement_read_model.v1",
    rows: [{ ...fixture.object, object_type: "procurement" }],
    observations: fixture.observations,
    sources: {},
  }).documents;
  const matches = searchKeywordDocuments(documents, resolveKeywordQuery("ACEDCA215"), { limit: 100 });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].provenance.notice_evidence[0].request_id, "20260810048");
});

test("A3: evidence-only ACEDCA215 federated hit keeps a usable notice result link in the Search plan", async () => {
  await withPinnedClock("2026-09-18T12:00:00Z", () => {
    assert.equal(testClockISOString(), "2026-09-18T12:00:00.000Z");
    const museumHit = {
      schema: "cityscroll.search_document.v1",
      object_ref: "notice:20260810048",
      object_type: "unclassified",
      domain: null,
      canonical_href: "/notices/20260810048",
      title: "ACEDCA215 Brooklyn Children s Museum HVAC Upgrade",
      source_family: "city_record_notice",
      outcome: "evidence_only",
      lens: "notices",
      matched_lenses: ["notices"],
    };
    assert.equal(searchFamilyForResult(museumHit), "contracts");
    assert.equal(relevanceResultHref(museumHit), "/notices/20260810048");
    const plan = buildSearchRenderPlan({
      state: "legacy",
      payload: {
        schema: "cityscroll.keyword_search_response.v1",
        match_mode: "keyword",
        lanes: [{ id: "contracts", status: "matched", count: 1 }],
        results: [museumHit],
      },
      coverage: null,
    });
    const contracts = plan.families.find((family) => family.id === "contracts");
    assert.equal(plan.rendered_count, 1);
    assert.equal(contracts?.items[0]?.row?.canonical_href, "/notices/20260810048");
    assert.match(contracts?.items[0]?.row?.title || "", /ACEDCA215/);
  });
});

test("A4: served identity binds observer revision, artifact commit, and source vintages separately", () => {
  const matched = classifyServedIdentity({
    observerRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    pagesDeploy: { head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", updated_at: "2026-09-16T17:00:00Z" },
    artifactManifest: { source_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", artifact_hash: "h" },
    freshnessReport: { deployment_identity: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    observedAt: "2026-09-16T18:00:00Z",
    sourceVintages: { performance_evidence_snapshot_date: "2026-09-16" },
  });
  assert.equal(matched.status, "matched");
  assert.equal(matched.observer_revision, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal(matched.source_acquisition_vintages.performance_evidence_snapshot_date, "2026-09-16");

  const unproven = classifyServedIdentity({
    observerRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    observedAt: "2026-09-16T18:00:00Z",
  });
  assert.equal(unproven.status, "unproven");

  const pre = classifyServedIdentity({
    observerRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    pagesDeploy: { head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", updated_at: "2026-09-16T19:00:00Z" },
    artifactManifest: { source_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    observedAt: "2026-09-16T18:00:00Z",
  });
  assert.equal(pre.status, "pre_deployment");

  const unrelated = classifyServedIdentity({
    observerRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    pagesDeploy: { head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", updated_at: "2026-09-16T17:00:00Z" },
    artifactManifest: { source_commit_sha: "dddddddddddddddddddddddddddddddddddddddd" },
    observedAt: "2026-09-16T18:00:00Z",
  });
  assert.equal(unrelated.status, "mismatched");
});

test("A4: real canonical routes credit source handoffs and refuse misleading revision/base claims", async () => {
  const sp = await servedContract("CT110220271400991");
  assert.match(sp, /checkbooknyc\.com\/smart_search\/citywide\?search_term=CT110220271400991/);
  assert.doesNotMatch(sp, /City Record notice/);
  const cityRecord = sp.match(/data-source-system="city_record"[^>]*data-coverage-state="([^"]+)"[\s\S]*?<\/li>/i);
  assert.ok(cityRecord, "S&P retains a City Record coverage row");
  assert.equal(cityRecord[1], "checked-no-match");
  assert.match(cityRecord[0], /City Record/);
  assert.match(cityRecord[0], /Checked \d{4}-\d{2}-\d{2}/);
  assert.match(cityRecord[0], /data-coverage-state="checked-no-match"/);
  assert.doesNotMatch(cityRecord[0], /lookup as of|exact_pin|Importer coverage:/);
  assert.match(sp, /10220272001881/, "City Record absence stays bound to the PIN that was checked");
  assert.match(sp, /data-coverage-reader-projection="1"/);
  assert.doesNotMatch(sp, /never (?:published|appeared) in (?:the )?City Record|absent from City Record forever/i);
  assert.doesNotMatch(sp, /Importer coverage:/);
  const aha = await servedContract("CT105720278802113");
  assert.match(aha, /PASSPort Public contracts/);
  const bhrags = await servedContract("CT107120258801626");
  assert.match(bhrags, /checkbooknyc\.com|Checkbook NYC/);
  assert.match(bhrags, /\$10,869,881/);
  assert.match(bhrags, /20240829105/);
  assert.match(bhrags, /Paid amount<\/dt><dd>\$7,385,672\.19/);
  assert.match(bhrags, /data-payment-total-spent="7385672\.19"/);
  // Retained newer PASSPort observation (paid 7385672.19 / encumbered 7385672.52);
  // acquisition timestamps stay on the older spine vintage rather than being
  // relabeled as a fresh publisher pull.
  assert.match(bhrags, /Encumbered amount<\/dt><dd>\$7,385,672\.52/);
  assert.match(bhrags, /data-retained-paid-amount="7385672\.19"/);
  assert.match(bhrags, /Showing 12 of 31 payments on this contract/);
  assert.match(bhrags, /20270016167-1-DSB-EFT/);
  assert.match(bhrags, /\$66,591\.17/);
  assert.match(bhrags, /\$54,214\.14/);
  const bhragsSpending = bhrags.match(/data-source-system="checkbook_spending"[\s\S]*?<\/li>/)?.[0] || "";
  assert.match(bhragsSpending, /No exact match in analytics spending lookup/);
  assert.match(bhragsSpending, /Checked \d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(bhrags, /had no exact payment match in this snapshot/);
  const firematic = await servedContract("CT185720228800365");
  assert.match(firematic, /Action amount/);
  assert.match(firematic, /\$49,689\.78/);
  assert.match(firematic, /\$158,997\.84/);
  assert.match(firematic, /\$208,687\.62/);
  assert.doesNotMatch(firematic, /small base contract|overall contract value/i);
  const tameer = await servedContract("CT185020228802305");
  assert.match(tameer, /Action amount|CO#/);
  assert.match(tameer, /\$26,112\.93/);
  assert.match(tameer, /\$1,442,820\.77|\$1,779,343\.45/);
  assert.doesNotMatch(tameer, /small base contract|overall contract value/i);
  for (const id of Object.keys(CONTRACTS)) {
    const html = await servedContract(id);
    const canonical = `https://cityscroll.org/procurements/${encodeURIComponent(`procurement:contract:${id}`)}`;
    const cityscrollUrls = [...html.matchAll(/https:\/\/cityscroll\.org\/[^\s"'<>]*/g)].map((match) => match[0]);
    assert.ok(cityscrollUrls.every((url) => url === canonical || !/\/procurements\//.test(url)), `${id} invents no other procurement canonical URL`);
    assert.doesNotMatch(html, /better than (?:Checkbook|PASSPort)|unlike (?:Checkbook|PASSPort)|more (?:complete|detailed) than (?:Checkbook|PASSPort)/i, `${id} makes no unsupported comparison claim`);
  }
});

test("A4: later attributable source observation may update amounts without silently rewriting the pin", () => {
  const expected = {
    ...DISCLOSURE_CONTRACTS.CT185720228800365,
    field_roles: { original: 158997.84, current: 210000.00, action: 49689.78 },
    field_role_observation: {
      kind: "dated_newer_source",
      observed_at: "2026-09-16T12:00:00Z",
      note: "Newer PASSPort current total with attributable acquisition evidence.",
    },
  };
  const body = `
    CT185720228800365
    <dt>Original contract amount</dt><dd>$158,997.84</dd>
    <dt>Current contract total</dt><dd>$210,000.00</dd>
    <dt>Action amount</dt><dd>$49,689.78</dd>
    <dt>Vendor</dt><dd>FIREMATIC SUPPLY CO. INC</dd>
    Amendment Checkbook NYC
    <a href="https://example.test">source</a>
  `;
  const classified = classifyContractHtml({
    id: "CT185720228800365",
    expected,
    status: 200,
    body,
  });
  assert.equal(classified.state, "passed");
  assert.equal(classified.evidence.field_role_observation.kind, "dated_newer_source");
  assert.notEqual(classified.evidence.field_roles.current, 208687.62);
});

test("A5: optional enrichment failure retains the record, facts, and a working source link", async () => {
  await withPinnedClock("2026-09-09T06:33:01.880Z", () => {
    const html = renderProcurementDocument(bhragsDetail.object, bhragsDetail.observations, { lookups: {} });
    assert.match(html, /CT107120258801626/);
    assert.match(html, /BHRAGS HOME CARE CORP/);
    assert.match(html, /href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20240829105"/);
  });
});

test("A5 regression: an unscoped capture-manifest scan rejects a valid manifest from another card", () => {
  assert.throws(
    () => [renderManifest, unrelatedCaptureManifest].forEach(assertFixtureManifest),
    /fixture manifest schema must be cityscroll\.render_evidence_manifest\.v1/,
  );
});

test("A5: committed fixture manifest records each route, viewport, vintage, assertion, and render hash", async () => {
  const manifests = [renderManifest, unrelatedCaptureManifest].filter(isProcurementDisclosureManifest);
  assert.equal(manifests.length, 1, "A5 selects only the procurement disclosure card manifest");
  const procurementManifest = manifests[0];
  assertFixtureManifest(procurementManifest);
  assert.equal(procurementManifest.schema, FIXTURE_SCHEMA);
  await withPinnedClock(procurementManifest.capture_clock, async () => {
    const entries = new Map(procurementManifest.entries.map((entry) => [`${entry.route}|${entry.viewport}`, entry]));
    assert.equal(entries.size, Object.keys(CONTRACTS).length * 2);
    assert.match(String(performance.snapshot_date || ""), /^\d{4}-\d{2}-\d{2}$/);
    for (const id of Object.keys(CONTRACTS)) {
      for (const [viewport, header] of [["desktop", "1440x900"], ["mobile", "390x844"]]) {
        const html = await servedContract(id, { "X-Test-Viewport": header });
        const route = `/procurements/procurement%3Acontract%3A${id}/`;
        const entry = entries.get(`${route}|${viewport}`);
        assert.ok(entry, `${route} ${viewport} manifest entry`);
        // Manifest vintage is a frozen capture clock; live performance snapshot
        // may refresh independently. Require ISO day shape on both sides.
        assert.match(String(entry.data_vintage || ""), /^\d{4}-\d{2}-\d{2}$/);
        const hash = createHash("sha256").update(html).digest("hex");
        assert.match(entry.sha256, /^[0-9a-f]{64}$/);
        assert.equal(hash.length, 64);
        assert.match(html, /Checked \d{4}-\d{2}-\d{2}/);
      }
    }
  });
});

test("A5: live disclosure canary is opt-in and excluded from the always-on required glob posture", () => {
  const canary = readFileSync(join(ROOT, "test/live_procurement_disclosure_canary.test.mjs"), "utf8");
  assert.match(canary, /LIVE_PROCUREMENT_DISCLOSURE_CANARY/);
  assert.match(canary, /CITYSCROLL_DISCLOSURE_BROWSER/);
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-cloudflare-pages.yml"), "utf8");
  assert.match(workflow, /live_procurement_disclosure_canary|capture_procurement_disclosure_production_proof/);
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /test\/\*\.test\.mjs/);
  // The live canary must require explicit opt-in so the required glob stays offline.
  assert.match(canary, /LIVE_PROCUREMENT_DISCLOSURE_CANARY !== ["']1["']/);
});

test("A6: implementation delivery and production readiness stay separate", () => {
  const complete = buildCompleteEnvelope();
  assert.equal(complete.implementation_delivery.complete, true);
  assert.equal(complete.production_readiness.ready, true);

  const notReady = cloneEnvelope(complete);
  const firematic = notReady.paths.find((row) => row.id === "contract-CT185720228800365");
  firematic.state = "failed";
  firematic.evidence = { fieldRoleMissing: [{ role: "original", expected: 158997.84 }] };
  notReady.counts = {
    passed: notReady.paths.filter((row) => row.state === "passed").length,
    failed: notReady.paths.filter((row) => row.state === "failed").length,
    "not-yet-observed": 0,
    total: notReady.paths.length,
    render_entries: notReady.render_entries.length,
  };
  notReady.production_readiness = evaluateProductionReadiness(notReady);
  assert.equal(notReady.implementation_delivery.complete, true);
  assert.equal(notReady.production_readiness.ready, false);
  assert.ok(notReady.production_readiness.reason_codes.some((code) => code.includes("contract-CT185720228800365")));

  // A shared-model timestamp alone never marks examples ready.
  const timestampOnly = buildCompleteEnvelope();
  timestampOnly.paths = timestampOnly.paths.filter((row) => !row.id.startsWith("browser-"));
  timestampOnly.counts = {
    passed: timestampOnly.paths.filter((row) => row.state === "passed").length,
    failed: 0,
    "not-yet-observed": 0,
    total: timestampOnly.paths.length,
    render_entries: timestampOnly.render_entries.length,
  };
  timestampOnly.served_build.shared_procurement_read_model_generated_at = "2026-09-16T16:00:00.000Z";
  timestampOnly.production_readiness = evaluateProductionReadiness(timestampOnly);
  assert.equal(timestampOnly.production_readiness.ready, false);
});

test("A3: retained production read-back browser obligations pass at 1440x900 and 390x844 with ACEDCA215 search link", () => {
  assert.equal(productionReadback.schema, PRODUCTION_SCHEMA);
  assertProductionReadback(productionReadback, { requireReady: false });
  const byId = new Map((productionReadback.paths || []).map((row) => [row.id, row]));
  for (const id of ["browser-museum-desktop", "browser-museum-mobile", "browser-search-ACEDCA215"]) {
    const row = byId.get(id);
    assert.ok(row, id);
    assert.equal(row.evidence_type, EVIDENCE_TYPES.BROWSER_DOM, id);
    assert.equal(row.state, "passed", `${id}: ${JSON.stringify(row.evidence)}`);
  }
  const museumDesktop = byId.get("browser-museum-desktop");
  const museumMobile = byId.get("browser-museum-mobile");
  assert.equal(museumDesktop.evidence?.viewport, "desktop");
  assert.equal(museumMobile.evidence?.viewport, "mobile");
  assert.equal(museumDesktop.evidence?.assertions?.project_context_visible, true);
  assert.equal(museumMobile.evidence?.assertions?.project_context_visible, true);
  const search = byId.get("browser-search-ACEDCA215");
  assert.equal(search.evidence?.assertions?.result_link_present, true);
  assert.equal(search.evidence?.assertions?.result_link_opens_notice, true);
  assert.match(search.url || "", /ACEDCA215/);
  assert.equal(search.evidence?.desktop?.assertions?.result_link_present, true);
  assert.equal(search.evidence?.desktop?.assertions?.result_link_opens_notice, true);
  assert.equal(search.evidence?.mobile?.assertions?.result_link_present, true);
  assert.equal(search.evidence?.mobile?.assertions?.result_link_opens_notice, true);
});

test("A5/A6: committed production read-back is structurally valid under the complete-reader schema when present as v2", () => {
  if (productionReadback.schema !== PRODUCTION_SCHEMA) {
    // Historical v1 envelopes are intentionally rejected until regenerated.
    assert.throws(
      () => assertProductionReadback(productionReadback),
      /v1 envelopes are incomplete|must use/,
    );
    return;
  }
  assertProductionReadback(productionReadback, { requireReady: false });
  assert.equal(productionReadback.provenance.observer.tool, DISCLOSURE_CAPTURE_TOOL);
  assert.ok(productionReadback.served_identity);
  assert.equal(typeof productionReadback.production_readiness.ready, "boolean");
  assert.equal(typeof productionReadback.implementation_delivery.complete, "boolean");
  // Delivery may be complete while production readiness remains false until repairs land.
  if (productionReadback.implementation_delivery.complete && !productionReadback.production_readiness.ready) {
    assert.ok(productionReadback.production_readiness.reason_codes.length > 0);
  }
});

function sealEnvelope(envelope) {
  envelope.production_readiness = evaluateProductionReadiness(envelope);
  envelope.failure_reasons = envelope.production_readiness.failure_reasons;
  return envelope;
}

function notReadyEnvelope() {
  const envelope = buildCompleteEnvelope();
  const row = envelope.paths.find((entry) => entry.id === "contract-CT185720228800365");
  row.state = "failed";
  row.evidence = { fieldRoleMissing: [{ role: "original", expected: 158997.84 }] };
  envelope.counts = {
    passed: envelope.paths.filter((entry) => entry.state === "passed").length,
    failed: envelope.paths.filter((entry) => entry.state === "failed").length,
    "not-yet-observed": envelope.paths.filter((entry) => entry.state === "not-yet-observed").length,
    total: envelope.paths.length,
    render_entries: envelope.render_entries.length,
  };
  return sealEnvelope(envelope);
}

test("pages deploy collects live disclosure proof once per non-preview deployment", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-cloudflare-pages.yml"), "utf8");
  const canary = readFileSync(join(ROOT, "test/live_procurement_disclosure_canary.test.mjs"), "utf8");
  const step = disclosureCollectionStep(workflow);
  const collections = countLiveDisclosureCollectionPaths(workflow, canary);
  assert.equal(collections, 1, `live disclosure collection paths=${collections}; the production CLI and the opt-in canary must not both run`);
  assert.match(step, /if: needs\.deploy\.outputs\.is_preview != 'true'/);
  assert.match(step, /node tools\/capture_procurement_disclosure_production_proof\.mjs --production --artifacts-dir \.artifacts/);
  assert.match(canary, /collectProductionReadback\s*\(/);
  assert.match(canary, /assertDisclosureCollection/);
  assert.doesNotMatch(step, /node --test test\/live_procurement_disclosure_canary\.test\.mjs/);
  assert.doesNotMatch(step, /\bcp\b/);
  assert.doesNotMatch(step, /readFileSync/);
  for (const key of [
    "CITYSCROLL_DISCLOSURE_BROWSER",
    "CITYSCROLL_PROCUREMENT_BASE_URL",
    "CITYSCROLL_PROCUREMENT_API_BASE_URL",
    "CITYSCROLL_PAGES_DEPLOY_COMMIT",
    "CITYSCROLL_PAGES_DEPLOY_URL",
  ]) {
    assert.match(step, new RegExp(key));
  }
  assert.match(workflow, new RegExp(`\\.artifacts/${DEPLOY_READBACK_ARTIFACT}`));
  assert.match(workflow, new RegExp(`\\.artifacts/${DEPLOY_READINESS_ARTIFACT}`));
  const [monitor] = parseWorkflowText(readFileSync(join(ROOT, ".github/workflows/tier2-civic-monitor.yml"), "utf8"));
  const freshness = stepsInvoking(monitor, "test/functional/48_contracts_freshness_live.py");
  assert.equal(freshness.length, 1);
  assert.equal(freshness[0]["continue-on-error"], true);
  assert.equal(freshness[0].env.CROL_CONTRACTS_FRESHNESS_STRICT, "1");
});

test("production collection request binds deployment URL, API, browser, and commit", () => {
  const request = productionCollectionRequest({
    CITYSCROLL_PROCUREMENT_BASE_URL: "https://deploy.example/",
    CITYSCROLL_PROCUREMENT_API_BASE_URL: "https://api.example/",
    CITYSCROLL_PAGES_DEPLOY_COMMIT: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    CITYSCROLL_PAGES_DEPLOY_COMPLETED_AT: "2026-09-16T17:00:00.000Z",
    CITYSCROLL_PAGES_DEPLOY_URL: "https://deploy.example",
    CITYSCROLL_DISCLOSURE_BROWSER: "0",
  });
  assert.equal(request.site, "https://deploy.example");
  assert.equal(request.api, "https://api.example");
  assert.deepEqual(request.pagesDeploy, {
    head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    updated_at: "2026-09-16T17:00:00.000Z",
    html_url: "https://deploy.example",
  });
  assert.equal(request.collectBrowser, false);
  assert.equal(request.browserOrigin, null);
  assert.equal(productionCollectionRequest({}).pagesDeploy, null);
  assert.equal(productionCollectionRequest({}).collectBrowser, true);
  assert.equal(productionCollectionRequest({}).browserOrigin, null);
  const immutable = "https://8f99586c.cityscroll.pages.dev";
  const bound = productionCollectionRequest({
    CITYSCROLL_PROCUREMENT_BASE_URL: `${immutable}/`,
    CITYSCROLL_DISCLOSURE_BROWSER_ORIGIN: "https://cityscroll.org/",
  });
  assert.equal(bound.site, immutable);
  assert.equal(bound.browserOrigin, PRODUCTION_BROWSER_ORIGIN);
});

test("one offline collection is validated, retained, and not replayed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "disclosure-once-"));
  const evidenceFile = join(dir, "production-readback.json");
  const stale = join(dir, DEPLOY_READBACK_ARTIFACT);
  writeFileSync(stale, `${JSON.stringify({ schema: "stale-on-disk" })}\n`);
  let calls = 0;
  let captured;
  try {
    const proof = await runProductionDisclosureCommand({
      artifactsDir: dir,
      evidenceFile,
      collect: async () => {
        calls += 1;
        captured = sealEnvelope(buildCompleteEnvelope());
        return captured;
      },
    });
    assert.equal(calls, 1);
    assert.equal(proof.collections, 1);
    assert.equal(proof.exitCode, 0);
    assert.equal(proof.envelope, captured);
    assert.equal(readFileSync(evidenceFile, "utf8"), proof.serialized);
    assert.equal(readFileSync(join(dir, DEPLOY_READBACK_ARTIFACT), "utf8"), proof.serialized);
    assert.deepEqual(JSON.parse(proof.serialized), JSON.parse(JSON.stringify(captured)));
    assert.deepEqual(proof.summary, disclosureReadinessSummary(captured));
    assert.equal(
      readFileSync(join(dir, DEPLOY_READINESS_ARTIFACT), "utf8"),
      `${JSON.stringify(proof.summary, null, 2)}\n`,
    );
    assert.equal(calls, 1);
    assertDisclosureCollection(proof.envelope, { requireReady: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed disclosure collection fails before any artifact is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "disclosure-bad-"));
  const evidenceFile = join(dir, "production-readback.json");
  let calls = 0;
  try {
    await assert.rejects(
      () => runProductionDisclosureCommand({
        artifactsDir: dir,
        evidenceFile,
        collect: async () => {
          calls += 1;
          return { schema: "not-a-readback" };
        },
      }),
      /production read-back schema/,
    );
    assert.equal(calls, 1);
    assert.equal(existsSync(evidenceFile), false);
    assert.equal(existsSync(join(dir, DEPLOY_READBACK_ARTIFACT)), false);
    assert.equal(existsSync(join(dir, DEPLOY_READINESS_ARTIFACT)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness false stays on the same envelope and require-ready still fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "disclosure-not-ready-"));
  const evidenceFile = join(dir, "production-readback.json");
  let calls = 0;
  let captured;
  try {
    const reported = await runProductionDisclosureCommand({
      artifactsDir: dir,
      evidenceFile,
      collect: async () => {
        calls += 1;
        captured = notReadyEnvelope();
        return captured;
      },
    });
    assert.equal(calls, 1);
    assert.equal(reported.exitCode, 0);
    assert.equal(reported.envelope, captured);
    assert.equal(reported.summary.ready, false);
    assert.equal(reported.summary.failed > 0, true);
    assert.ok(reported.summary.failure_reasons["contract-CT185720228800365"]);
    assert.equal(readFileSync(evidenceFile, "utf8"), reported.serialized);
    assert.equal(readFileSync(join(dir, DEPLOY_READBACK_ARTIFACT), "utf8"), reported.serialized);
    const summary = JSON.parse(readFileSync(join(dir, DEPLOY_READINESS_ARTIFACT), "utf8"));
    assert.equal(summary.ready, false);
    assert.equal(calls, 1);

    const gated = await runProductionDisclosureCommand({
      requireReady: true,
      artifactsDir: dir,
      evidenceFile,
      collect: async () => {
        calls += 1;
        return captured;
      },
    });
    assert.equal(calls, 2);
    assert.equal(gated.exitCode, 1);
    assert.match(gated.readinessError, /production readiness failed/);
    assert.equal(gated.summary.ready, false);
    assert.equal(gated.envelope, captured);
    assert.equal(readFileSync(join(dir, DEPLOY_READBACK_ARTIFACT), "utf8"), gated.serialized);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stored disclosure envelope is refused and does not replay collection", async () => {
  let calls = 0;
  await assert.rejects(
    () => runProductionDisclosureCommand({
      envelopePath: "docs/evidence/procurement-disclosure-production-proof/production-readback.json",
      collect: async () => {
        calls += 1;
        return sealEnvelope(buildCompleteEnvelope());
      },
    }),
    /refuses a stored envelope/,
  );
  assert.equal(calls, 0);
});

const IMMUTABLE_ORIGIN = "https://8f99586c.cityscroll.pages.dev";
const EXPECTED_REVISION = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SERVED_HASH = "f984ca5805fc16a8403ea203a1ae9425a56fa68de2ff2c6ce3d3ca0c36544dd5";
const STALE_HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function identityResponse({ status = 200, url, body = "", location = null }) {
  return {
    status,
    url,
    type: status >= 300 && status < 400 ? "opaqueredirect" : "basic",
    headers: {
      get(name) {
        return String(name).toLowerCase() === "location" ? location : null;
      },
    },
    async text() {
      return body;
    },
  };
}

function identityPair(commit, artifactHash, deploymentIdentity = commit) {
  return deploymentIdentityFromDocuments({
    origin: IMMUTABLE_ORIGIN,
    manifestStatus: 200,
    manifestUrl: `${IMMUTABLE_ORIGIN}/artifact-manifest.json`,
    manifest: { source_commit_sha: commit, artifact_hash: artifactHash },
    freshnessStatus: 200,
    freshnessUrl: `${IMMUTABLE_ORIGIN}/data/first_class_freshness_report.json`,
    freshness: { deployment_identity: deploymentIdentity },
  });
}

function scriptedIdentityFetch({
  immutableHash = SERVED_HASH,
  productionHash = SERVED_HASH,
  immutableCommit = EXPECTED_REVISION,
  productionCommit = EXPECTED_REVISION,
  immutableDeployment = EXPECTED_REVISION,
  productionDeployment = EXPECTED_REVISION,
  productionStatus = 200,
  redirectProductionTo = null,
  afterProductionHash = null,
} = {}) {
  let productionManifests = 0;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, redirect: init.redirect || null });
    const parsed = new URL(href);
    if (parsed.hostname === "cityscroll.org" && redirectProductionTo) {
      return identityResponse({ status: 302, url: href, location: redirectProductionTo });
    }
    if (parsed.pathname.endsWith("/artifact-manifest.json") && parsed.hostname === "cityscroll.org") {
      productionManifests += 1;
    }
    const rolled = afterProductionHash && productionManifests > 1;
    const commit = parsed.hostname === "cityscroll.org" ? productionCommit : immutableCommit;
    const deployment = parsed.hostname === "cityscroll.org" ? productionDeployment : immutableDeployment;
    let hash = parsed.hostname === "cityscroll.org" ? productionHash : immutableHash;
    if (rolled && parsed.hostname === "cityscroll.org") hash = afterProductionHash;
    if (parsed.pathname.endsWith("/artifact-manifest.json")) {
      return identityResponse({
        status: parsed.hostname === "cityscroll.org" ? productionStatus : 200,
        url: href,
        body: productionStatus === 200 || parsed.hostname !== "cityscroll.org"
          ? JSON.stringify({ source_commit_sha: commit, artifact_hash: hash })
          : "",
      });
    }
    if (parsed.pathname.endsWith("/first_class_freshness_report.json")) {
      return identityResponse({
        status: parsed.hostname === "cityscroll.org" ? productionStatus : 200,
        url: href,
        body: productionStatus === 200 || parsed.hostname !== "cityscroll.org"
          ? JSON.stringify({ deployment_identity: deployment })
          : "",
      });
    }
    if (parsed.pathname.endsWith("/shared_procurement_read_model.json")) {
      return identityResponse({
        status: 200,
        url: href,
        body: JSON.stringify({ generated_at: "2026-09-16T16:00:00.000Z" }),
      });
    }
    if (parsed.pathname.endsWith("/analytics_performance_evidence.json")) {
      return identityResponse({
        status: 200,
        url: href,
        body: JSON.stringify({ snapshot_date: "2026-09-16", generated_at: "2026-09-16T16:00:00.000Z" }),
      });
    }
    return identityResponse({
      status: 200,
      url: href,
      body: "<!doctype html><html><body><a href=\"/x\">x</a></body></html>",
    });
  };
  return { fetchImpl, calls };
}

test("immutable deployment URL is the wrong disclosure browser origin", () => {
  const matched = compareDeploymentIdentities({
    immutable: identityPair(EXPECTED_REVISION, SERVED_HASH),
    production: identityPair(EXPECTED_REVISION, SERVED_HASH),
    expectedRevision: EXPECTED_REVISION,
  });
  assert.equal(matched.ok, true);
  const wrong = selectDisclosureBrowserOrigin({
    httpSite: IMMUTABLE_ORIGIN,
    requestedBrowserOrigin: IMMUTABLE_ORIGIN,
    comparison: matched,
  });
  assert.equal(wrong.bound, false);
  assert.equal(wrong.browserOrigin, IMMUTABLE_ORIGIN);
  const selected = selectDisclosureBrowserOrigin({
    httpSite: IMMUTABLE_ORIGIN,
    requestedBrowserOrigin: PRODUCTION_BROWSER_ORIGIN,
    comparison: matched,
  });
  assert.equal(selected.ok, true);
  assert.equal(selected.browserOrigin, "https://cityscroll.org");
  const preview = selectDisclosureBrowserOrigin({
    httpSite: "https://feature-branch.cityscroll.pages.dev",
    requestedBrowserOrigin: PRODUCTION_BROWSER_ORIGIN,
    comparison: matched,
  });
  assert.equal(preview.ok, false);
  assert.equal(preview.browserOrigin, null);
});

test("stale, unbound, redirected, and env-only aliases do not select the production browser", () => {
  const immutable = identityPair(EXPECTED_REVISION, SERVED_HASH);
  const stale = compareDeploymentIdentities({
    immutable,
    production: identityPair(EXPECTED_REVISION, STALE_HASH),
    expectedRevision: EXPECTED_REVISION,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, "stale");
  assert.equal(selectDisclosureBrowserOrigin({
    httpSite: IMMUTABLE_ORIGIN,
    requestedBrowserOrigin: PRODUCTION_BROWSER_ORIGIN,
    comparison: stale,
  }).browserOrigin, null);

  const unbound = compareDeploymentIdentities({
    immutable,
    production: deploymentIdentityFromDocuments({
      origin: PRODUCTION_BROWSER_ORIGIN,
      manifestStatus: 404,
      manifestUrl: `${PRODUCTION_BROWSER_ORIGIN}/artifact-manifest.json`,
      freshnessStatus: 404,
      freshnessUrl: `${PRODUCTION_BROWSER_ORIGIN}/data/first_class_freshness_report.json`,
    }),
    expectedRevision: EXPECTED_REVISION,
  });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.status, "unbound");
  assert.equal(selectDisclosureBrowserOrigin({
    httpSite: IMMUTABLE_ORIGIN,
    requestedBrowserOrigin: PRODUCTION_BROWSER_ORIGIN,
    comparison: unbound,
  }).browserOrigin, null);

  const redirected = compareDeploymentIdentities({
    immutable,
    production: deploymentIdentityFromDocuments({
      origin: PRODUCTION_BROWSER_ORIGIN,
      manifestStatus: 302,
      manifestUrl: `${IMMUTABLE_ORIGIN}/artifact-manifest.json`,
      manifestRedirected: true,
      freshnessStatus: 302,
      freshnessUrl: `${IMMUTABLE_ORIGIN}/data/first_class_freshness_report.json`,
      freshnessRedirected: true,
    }),
    expectedRevision: EXPECTED_REVISION,
  });
  assert.equal(redirected.status, "redirected");
  assert.equal(redirected.ok, false);

  const envOnly = compareDeploymentIdentities({
    immutable: deploymentIdentityFromDocuments({
      origin: IMMUTABLE_ORIGIN,
      manifestStatus: 200,
      manifestUrl: `${IMMUTABLE_ORIGIN}/artifact-manifest.json`,
      manifest: { source_commit_sha: EXPECTED_REVISION },
      freshnessStatus: 200,
      freshnessUrl: `${IMMUTABLE_ORIGIN}/data/first_class_freshness_report.json`,
      freshness: { deployment_identity: EXPECTED_REVISION },
    }),
    production: deploymentIdentityFromDocuments({
      origin: PRODUCTION_BROWSER_ORIGIN,
      manifestStatus: 200,
      manifestUrl: `${PRODUCTION_BROWSER_ORIGIN}/artifact-manifest.json`,
      manifest: { source_commit_sha: EXPECTED_REVISION },
      freshnessStatus: 200,
      freshnessUrl: `${PRODUCTION_BROWSER_ORIGIN}/data/first_class_freshness_report.json`,
      freshness: { deployment_identity: EXPECTED_REVISION },
    }),
    expectedRevision: EXPECTED_REVISION,
  });
  assert.equal(envOnly.ok, false);
  assert.equal(envOnly.status, "unbound");
  assert.ok(envOnly.reasons.some((reason) => reason.includes("missing_artifact_hash")));
});

test("a verified production alias is browsed once and a bad alias is not browsed", async () => {
  let calls = 0;
  const matchedFetch = scriptedIdentityFetch();
  const matched = await bindDisclosureBrowserPass({
    httpSite: IMMUTABLE_ORIGIN,
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    expectedRevision: EXPECTED_REVISION,
    fetchImpl: matchedFetch.fetchImpl,
    collectBrowserImpl: ({ site }) => {
      calls += 1;
      return {
        observations: [{
          id: "browser-museum-desktop",
          url: `${site}/notices/20260810048/`,
          viewport: "desktop",
        }],
        error: null,
        raw: { site },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(matched.proof.browser_invocations, 1);
  assert.equal(matched.proof.status, "matched");
  assert.equal(matched.proof.actual_browser_origin, "https://cityscroll.org");
  assert.equal(matched.browserOrigin, "https://cityscroll.org");
  assert.ok(matchedFetch.calls.filter((call) => call.href.includes("artifact-manifest")).length >= 4);
  assert.ok(matchedFetch.calls.every((call) => !call.href.includes("artifact-manifest") || call.redirect === "manual"));

  calls = 0;
  const staleFetch = scriptedIdentityFetch({ productionHash: STALE_HASH });
  const stale = await bindDisclosureBrowserPass({
    httpSite: IMMUTABLE_ORIGIN,
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    expectedRevision: EXPECTED_REVISION,
    fetchImpl: staleFetch.fetchImpl,
    collectBrowserImpl: () => {
      calls += 1;
      throw new Error("stale alias must not be browsed");
    },
  });
  assert.equal(calls, 0);
  assert.equal(stale.proof.browser_invocations, 0);
  assert.equal(stale.proof.status, "stale");
  assert.equal(stale.browserOrigin, null);

  calls = 0;
  const unboundFetch = scriptedIdentityFetch({ productionStatus: 404 });
  const unbound = await bindDisclosureBrowserPass({
    httpSite: IMMUTABLE_ORIGIN,
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    expectedRevision: EXPECTED_REVISION,
    fetchImpl: unboundFetch.fetchImpl,
    collectBrowserImpl: () => {
      calls += 1;
      return { observations: [], error: null, raw: null };
    },
  });
  assert.equal(calls, 0);
  assert.equal(unbound.proof.status, "unbound");

  calls = 0;
  const redirectFetch = scriptedIdentityFetch({
    redirectProductionTo: `${IMMUTABLE_ORIGIN}/artifact-manifest.json`,
  });
  const redirected = await bindDisclosureBrowserPass({
    httpSite: IMMUTABLE_ORIGIN,
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    expectedRevision: EXPECTED_REVISION,
    fetchImpl: redirectFetch.fetchImpl,
    collectBrowserImpl: () => {
      calls += 1;
      return { observations: [], error: null, raw: null };
    },
  });
  assert.equal(calls, 0);
  assert.equal(redirected.proof.status, "redirected");
  assert.equal(redirected.proof.before.production.artifact_hash, null);

  calls = 0;
  const rolledFetch = scriptedIdentityFetch({ afterProductionHash: STALE_HASH });
  const rolled = await bindDisclosureBrowserPass({
    httpSite: IMMUTABLE_ORIGIN,
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    expectedRevision: EXPECTED_REVISION,
    fetchImpl: rolledFetch.fetchImpl,
    collectBrowserImpl: ({ site }) => {
      calls += 1;
      return {
        observations: [{ id: "browser-museum-desktop", url: `${site}/notices/20260810048/` }],
        error: null,
        raw: { site },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(rolled.proof.browser_invocations, 1);
  assert.equal(rolled.proof.status, "rolled");
  assert.equal(deploymentIdentityRolled(rolled.proof.before, rolled.proof.after).rolled, true);
  assert.equal(rolled.browserBundle.observations.length, 1);

  calls = 0;
  const preview = await bindDisclosureBrowserPass({
    httpSite: "https://preview.cityscroll.pages.dev",
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    expectedRevision: EXPECTED_REVISION,
    fetchImpl: () => {
      throw new Error("preview must not probe production");
    },
    collectBrowserImpl: () => {
      calls += 1;
      return { observations: [], error: null, raw: null };
    },
  });
  assert.equal(calls, 0);
  assert.equal(preview.proof.reasons[0], "refused_non_immutable_http_site");

  const legacy = await bindDisclosureBrowserPass({
    httpSite: IMMUTABLE_ORIGIN,
    browserOrigin: null,
    collectBrowserImpl: ({ site }) => ({ observations: [], error: null, raw: { site } }),
    fetchImpl: () => {
      throw new Error("an unbound collection must not probe the alias");
    },
  });
  assert.equal(legacy.bound, false);
  assert.equal(legacy.browserOrigin, IMMUTABLE_ORIGIN);
  assert.equal(legacy.proof.browser_invocations, 1);
});

test("non-preview disclosure keeps HTTP on the immutable URL and still uploads an unready envelope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "disclosure-origin-"));
  const evidenceFile = join(dir, "production-readback.json");
  const scripted = scriptedIdentityFetch({ productionHash: STALE_HASH });
  let browserCalls = 0;
  try {
    const proof = await runProductionDisclosureCommand({
      artifactsDir: dir,
      evidenceFile,
      collect: () => collectProductionReadback({
        site: IMMUTABLE_ORIGIN,
        api: "https://api.cityscroll.org",
        pagesDeploy: {
          head_sha: EXPECTED_REVISION,
          updated_at: "2020-01-01T00:00:00.000Z",
          html_url: IMMUTABLE_ORIGIN,
        },
        browserOrigin: PRODUCTION_BROWSER_ORIGIN,
        collectBrowser: true,
        sourceRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        fetchImpl: scripted.fetchImpl,
        collectBrowserImpl: () => {
          browserCalls += 1;
          throw new Error("stale alias must not be browsed");
        },
      }),
    });
    assert.equal(browserCalls, 0);
    assert.equal(proof.collections, 1);
    assert.equal(proof.exitCode, 0);
    assert.equal(proof.summary.ready, false);
    assert.equal(proof.envelope.served_build.live_base, IMMUTABLE_ORIGIN);
    assert.equal(proof.envelope.served_build.browser_origin, null);
    assert.equal(proof.envelope.served_identity.production_browser_origin.status, "stale");
    assert.equal(proof.envelope.production_readiness.ready, false);
    assert.ok(proof.envelope.production_readiness.reason_codes.some((code) => code.startsWith("browser-origin:")));
    assert.equal(proof.envelope.paths.length >= 22, true);
    for (const entry of proof.envelope.render_entries) {
      assert.equal(new URL(entry.live_url).hostname, "8f99586c.cityscroll.pages.dev");
    }
    const pageReads = scripted.calls.filter((call) => !/artifact-manifest|first_class_freshness_report/.test(call.href));
    assert.ok(pageReads.length > 0);
    for (const call of pageReads) {
      const host = new URL(call.href).hostname;
      assert.notEqual(host, "cityscroll.org");
    }
    assert.equal(readFileSync(join(dir, DEPLOY_READBACK_ARTIFACT), "utf8"), proof.serialized);
    assert.equal(existsSync(join(dir, DEPLOY_READINESS_ARTIFACT)), true);
    const summary = JSON.parse(readFileSync(join(dir, DEPLOY_READINESS_ARTIFACT), "utf8"));
    assert.equal(summary.ready, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disclosure collection browses the production origin and leaves smoke and the detail canary on the deploy URL", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-cloudflare-pages.yml"), "utf8");
  const canary = readFileSync(join(ROOT, "test/live_procurement_disclosure_canary.test.mjs"), "utf8");
  const step = disclosureCollectionStep(workflow);
  assert.equal(
    (step.match(/CITYSCROLL_DISCLOSURE_BROWSER_ORIGIN:\s*(\S+)/) || [])[1],
    "https://cityscroll.org",
  );
  assert.match(step, /CITYSCROLL_PROCUREMENT_BASE_URL:\s*\$\{\{ steps\.origin\.outputs\.base_host \}\}/);
  assert.match(step, /CITYSCROLL_PAGES_DEPLOY_URL:\s*\$\{\{ steps\.origin\.outputs\.base_host \}\}/);
  assert.match(workflow, /Prefer the immutable deployment URL when present/);
  assert.match(workflow, /--base-url \$\{\{ steps\.origin\.outputs\.base_host \}\}/);
  const detail = workflow.slice(
    workflow.indexOf("- name: Post-deploy procurement detail parity canary"),
    workflow.indexOf("- name: Post-deploy procurement disclosure reader-proof collection"),
  );
  assert.match(detail, /CITYSCROLL_PROCUREMENT_BASE_URL: \$\{\{ steps\.origin\.outputs\.base_host \}\}/);
  assert.doesNotMatch(detail, /CITYSCROLL_DISCLOSURE_BROWSER_ORIGIN/);
  assert.doesNotMatch(canary, /browserOrigin/);
  assert.doesNotMatch(canary, /CITYSCROLL_DISCLOSURE_BROWSER_ORIGIN/);
  assert.equal(countLiveDisclosureCollectionPaths(workflow, canary), 1);
});
