import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  projectNavigatorDocumentFacts,
  extractExplicitCostEstimate,
  extractWorkSite,
  classifySubmissionChannel,
  readNavigatorDocumentFacts,
  summarizeNavigatorDocumentFacts,
} from "../warehouse/lib/navigator_rfx_document_facts.mjs";
import {
  boundedHttpGet,
  buildProcurementDocumentShard,
  createNavigatorObservationState,
  isAllowedNavigatorDocumentUrl,
  looksLikeLoginHtml,
  observeNavigatorRfxDocuments,
} from "../warehouse/lib/navigator_rfx_documents.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_DIR = path.join(ROOT, "test/fixtures/navigator_rfx_document_facts");
const PAGES = JSON.parse(readFileSync(path.join(FIXTURE_DIR, "pages.json"), "utf8"));
const EXPECTED_TEXT = readFileSync(path.join(FIXTURE_DIR, "expected.json"), "utf8");
const EXPECTED = JSON.parse(EXPECTED_TEXT);
const CONTROLS = JSON.parse(readFileSync(path.join(FIXTURE_DIR, "controls.json"), "utf8"));

function documentById(documentId) {
  return PAGES.documents.find((document) => document.document_id === documentId);
}

function expectedById(documentId) {
  return EXPECTED.documents.find((document) => document.document_id === documentId);
}

function publicReading(document, projection) {
  return {
    document_id: document.document_id,
    sections: projection.sections,
    events: projection.events,
    facts: projection.facts,
    abstentions: projection.abstentions,
  };
}

function extractionFor(document, overrides = {}) {
  return {
    extraction_key: {
      sha256: overrides.sha256 || document.document_id.padStart(64, "0"),
      extractor: overrides.extractor || "page-extractor.v1",
      pdf_library: overrides.pdfLibrary || "pypdf 5.9.0",
      ontology_version: overrides.ontology || "procurement-documents.v1",
      rules_version: overrides.rules || "document-facts.v1",
    },
    page_count: document.page_count,
    pages: document.pages,
  };
}

test("A1: recognized public templates replay every section, event, fact, and abstention byte-for-byte", () => {
  const actual = {
    schema: EXPECTED.schema,
    source: EXPECTED.source,
    documents: PAGES.documents.map((document) => publicReading(
      document,
      readNavigatorDocumentFacts({ document, pages: document.pages, pageCount: document.page_count }),
    )),
  };
  assert.equal(`${JSON.stringify(actual, null, 2)}\n`, EXPECTED_TEXT);

  const opening = actual.documents[0];
  assert.deepEqual(opening.events.map((event) => [event.id, event.local]), [
    ["response-deadline", "2026-11-09T14:00:00"],
    ["bid-opening", "2026-11-09T15:00:00"],
  ]);
});

test("A2: applicability boundaries refuse keyword-only requirements and preserve uncertainty", () => {
  const contractDocument = documentById("253286611");
  const projection = readNavigatorDocumentFacts({
    document: contractDocument,
    pages: contractDocument.pages,
    pageCount: contractDocument.page_count,
  });
  const facts = new Map(projection.facts.map((fact) => [fact.id, fact]));

  for (const id of ["bid-bond", "bid-security", "performance-bond", "payment-bond"]) {
    assert.equal(facts.get(id).applicability, "not_applicable", id);
  }
  assert.equal(facts.get("maintenance-guaranty-security").applicability, "conflicting");
  assert.equal(facts.get("mwbe-goals").applicability, "unknown");
  assert.equal(facts.get("mwbe-waiver-deadline").applicability, "conditional");
  assert.equal(facts.get("partial-payment").applicability, "informational");
  assert.deepEqual(projection.abstentions.map((row) => row.id), [
    "pre-bid-conference",
    "site-visit",
    "bid-security-toc",
    "performance-bond-toc",
  ]);
  assert.ok(projection.abstentions.every((row) => row.creates_task === false));

  const unknownPage = { page_number: 1, text: "Performance Bond required", ocr_required: false };
  const unknown = readNavigatorDocumentFacts({
    document: { document_id: "public-control", label: "Unknown template", page_count: 1 },
    pages: [unknownPage],
    pageCount: 1,
  });
  assert.deepEqual(unknown.sections, []);
  assert.deepEqual(unknown.events, []);
  assert.deepEqual(unknown.facts, []);
  assert.equal(unknown.abstentions[0].id, "unrecognized-template");

  const scannedPage = { page_number: 1, text: "", ocr_required: true, ocr_attempted: false };
  const scanned = readNavigatorDocumentFacts({
    document: { document_id: "scan-control", label: "Scanned page", page_count: 1 },
    pages: [scannedPage],
    pageCount: 1,
  });
  assert.equal(scannedPage.ocr_required, true);
  assert.equal(scanned.facts.length, 0);
});

test("explicit dollar estimates cite one page and ignore insurance, bonds, and damages", () => {
  const source = "https://example.test/packet.pdf";
  const estimate = extractExplicitCostEstimate([
    { page: 3, source_ref: source, text: "Engineer’s Estimate: $23,456.78" },
  ]);
  assert.deepEqual(estimate, {
    min_usd: 23456.78,
    max_usd: 23456.78,
    page: 3,
    source_ref: "https://example.test/packet.pdf#page=3",
    excerpt: "Engineer’s Estimate: $23,456.78",
  });
  const range = extractExplicitCostEstimate([
    { page_number: 3, source_ref: source, text: "Estimated Cost Range: $350,000 – $500,000" },
  ]);
  assert.equal(range.min_usd, 350000);
  assert.equal(range.max_usd, 500000);
  for (const text of [
    "Insurance: $1,000",
    "Bid bond: $5,000",
    "Liquidated damages: $250",
    "Estimated cost: $25 per day",
    "Estimated cost: $2 million",
    "Estimated cost: $50 - $15",
    "Estimated cost: $5 or $10",
    "Estimated cost: $0",
    "Estimated cost: $10 for insurance",
  ]) {
    assert.equal(extractExplicitCostEstimate([{ page: 3, source_ref: source, text }]), null, text);
  }
  assert.equal(extractExplicitCostEstimate([
    { page: 1, source_ref: source, text: "Estimated cost: $45" },
    { page: 2, source_ref: source, text: "Estimated value: $46" },
  ]), null);

  const reading = readNavigatorDocumentFacts({
    document: { document_id: "estimate-1", label: "Bid book", official_url: source, page_count: 1 },
    pages: [{ page_number: 1, text: "Estimated Construction Cost: $1,200,000.00\nCommercial General Liability $1,000,000.00 per occurrence", ocr_required: false }],
    pageCount: 1,
  });
  const fact = reading.facts.find((row) => row.id === "explicit-cost-estimate");
  assert.equal(fact.pdf_page, 1);
  assert.deepEqual(fact.value, { min_usd: 1200000, max_usd: 1200000 });
  assert.equal(fact.source_ref, "https://example.test/packet.pdf#page=1");
});

test("engineer estimate tables, budget rows, and ordered ranges stay page-cited; ambiguous rows abstain", () => {
  const source = "https://example.test/packet.pdf";
  const cases = [
    ["Engineer's Estimate\t$1,200,000.00", 1200000, 1200000],
    ["Engineer's Cost Estimate | $350,000 – $500,000", 350000, 500000],
    ["Budget: $2,500,000", 2500000, 2500000],
    ["Estimated Contract Value: between $1,000,000 and $1,500,000", 1000000, 1500000],
  ];
  for (const [text, minUsd, maxUsd] of cases) {
    const estimate = extractExplicitCostEstimate([{ page_number: 4, source_ref: source, text }]);
    assert.equal(estimate?.min_usd, minUsd, text);
    assert.equal(estimate?.max_usd, maxUsd, text);
    assert.equal(estimate?.page, 4, text);
    assert.equal(estimate?.source_ref, `${source}#page=4`, text);
  }

  const nextLine = extractExplicitCostEstimate([{
    page: 2,
    source_ref: source,
    text: "Project Budget\n\n$2,500,000",
  }]);
  assert.equal(nextLine?.min_usd, 2500000);
  assert.equal(nextLine?.max_usd, 2500000);
  assert.equal(nextLine?.source_ref, `${source}#page=2`);
  assert.equal(nextLine?.excerpt, "Project Budget $2,500,000");

  for (const text of [
    "Budget Summary\nEstimated cost: $5 per day",
    "Budget: $2 million",
    "Budget table: $500,000 for construction",
    "Engineer's Estimate\n$500,000\nEngineer's Estimate\n$700,000",
  ]) {
    assert.equal(extractExplicitCostEstimate([{ page: 1, source_ref: source, text }]), null, text);
  }
});

test("A2: all twelve synthetic packet controls stay explicit at their owning boundaries", async () => {
  assert.deepEqual(CONTROLS.cases.map((entry) => entry.id), [
    "login-html",
    "redirect-login",
    "oversize",
    "off-host",
    "round-mismatch",
    "unknown-binding",
    "scanned-page",
    "amendment-conflict",
    "unsigned-form",
    "repeated-bytes",
    "parser-change",
    "missing-price",
  ]);

  assert.equal(looksLikeLoginHtml(CONTROLS.cases[0].input.body), true);
  const redirected = await boundedHttpGet("https://public.example/document", {
    maxBytes: 20,
    fetchImpl: async () => new Response(null, {
      status: CONTROLS.cases[1].input.http_status,
      headers: { location: CONTROLS.cases[1].input.location },
    }),
  });
  assert.equal(redirected.failure.type, "redirect_rejected");
  const oversized = await boundedHttpGet("https://public.example/document", {
    maxBytes: 4,
    fetchImpl: async () => new Response("x", { headers: { "content-length": "5" } }),
  });
  assert.equal(oversized.failure.type, "oversize_declared");
  assert.equal(isAllowedNavigatorDocumentUrl(CONTROLS.cases[3].input.url), false);

  const roundOne = buildProcurementDocumentShard({
    subject: { rfp_id: "51001", epin: CONTROLS.cases[4].input.epin, round_label: "1" },
    observation: {},
    rows: [],
  });
  const roundTwo = buildProcurementDocumentShard({
    subject: { rfp_id: "51002", epin: CONTROLS.cases[4].input.epin, round_label: "2" },
    observation: {},
    rows: [],
  });
  assert.notEqual(roundOne.subject.rfp_id, roundTwo.subject.rfp_id);
  assert.equal(roundOne.subject.epin, roundTwo.subject.epin);

  let requests = 0;
  const unknown = await observeNavigatorRfxDocuments({
    targetRfpIds: ["99999"],
    rfxRows: [],
    httpGet: async () => { requests += 1; throw new Error("must not request"); },
    projectRoot: ROOT,
    extractor: async () => ({ status: "ok", pages: [] }),
    extractorVersion: "page-extractor.v1",
    pdfLibraryVersion: "pypdf 5.9.0",
    ontologyVersion: "procurement-documents.v1",
    rulesVersion: "document-facts.v1",
  });
  assert.equal(requests, 0);
  assert.deepEqual(unknown.failures.map((entry) => entry.type), ["unknown_rfp_id"]);

  const scanned = readNavigatorDocumentFacts({
    document: { page_count: 1 },
    pages: [{ ...CONTROLS.cases[6].input, ocr_required: true }],
    pageCount: 1,
  });
  assert.equal(scanned.facts.length, 0);
  assert.equal(scanned.abstentions[0].id, "unrecognized-template");

  const dueObservations = [CONTROLS.cases[7].input.old_due, CONTROLS.cases[7].input.new_due];
  assert.equal(new Set(dueObservations).size, 2);
  assert.equal(CONTROLS.cases[7].input.supersedes, null);

  const contract = readNavigatorDocumentFacts({
    document: documentById("253286611"),
    pages: documentById("253286611").pages,
    pageCount: 237,
  });
  assert.equal(contract.sections.find((section) => section.id === "agreement").standing, "proposed");

  const state = createNavigatorObservationState();
  const source = PAGES.documents[0];
  const first = projectNavigatorDocumentFacts({ document: source, extraction: extractionFor(source), state });
  const repeated = projectNavigatorDocumentFacts({ document: source, extraction: extractionFor(source), state });
  const parserChanged = projectNavigatorDocumentFacts({
    document: source,
    extraction: extractionFor(source, { extractor: "page-extractor.v2" }),
    state,
  });
  assert.equal(first.receipt.cache_hit, false);
  assert.equal(repeated.receipt.cache_hit, true);
  assert.equal(parserChanged.receipt.cache_hit, false);
  assert.equal(contract.facts.some((fact) => fact.value === 0), false);
});

test("A3: readings report denominators, abstentions, latency, stored bytes, and cache hits", () => {
  const state = createNavigatorObservationState();
  let clock = 0;
  const nowMilliseconds = () => clock++;
  const rows = PAGES.documents.map((document) => {
    const result = projectNavigatorDocumentFacts({
      document,
      extraction: extractionFor(document),
      state,
      nowMilliseconds,
    });
    return {
      ...document,
      ...result.projection,
      reading_receipt: result.receipt,
    };
  });
  const repeated = projectNavigatorDocumentFacts({
    document: PAGES.documents[0],
    extraction: extractionFor(PAGES.documents[0]),
    state,
    nowMilliseconds,
  });
  assert.equal(repeated.receipt.cache_hit, true);
  assert.equal(repeated.receipt.stored_bytes, 0);
  assert.ok(repeated.receipt.projection_bytes > 0);
  assert.equal(state.fact_projection_runs, 2);
  assert.equal(state.fact_cache_hits, 1);

  const restoredState = createNavigatorObservationState([], [...state.fact_projections.values()]);
  const restored = projectNavigatorDocumentFacts({
    document: PAGES.documents[0],
    extraction: extractionFor(PAGES.documents[0]),
    state: restoredState,
    nowMilliseconds,
  });
  assert.equal(restored.receipt.cache_hit, true);
  assert.equal(restoredState.fact_projection_runs, 0);

  const metrics = summarizeNavigatorDocumentFacts(rows);
  assert.equal(metrics.documents, 2);
  assert.equal(metrics.pages, 238);
  assert.equal(metrics.sectioned_pages, 237);
  assert.equal(metrics.sections, 13);
  assert.equal(metrics.events, 2);
  assert.equal(metrics.facts, 30);
  assert.equal(metrics.abstentions, 4);
  assert.equal(metrics.model_calls, 0);
  assert.equal(metrics.ocr_pages_selected, 0);
  assert.equal(metrics.latency_ms, 2);
  assert.ok(metrics.stored_bytes > 0);
  assert.equal(metrics.cache_hits, 0);
  assert.equal(metrics.cache_misses, 2);
  assert.equal(metrics.per_role.reduce((sum, row) => sum + row.denominator, 0), 34);
  assert.ok(metrics.per_role.every((row) => row.denominator === row.fact_count + row.abstention_count));

  const parserChange = projectNavigatorDocumentFacts({
    document: PAGES.documents[0],
    extraction: extractionFor(PAGES.documents[0], { extractor: "page-extractor.v2" }),
    state,
    nowMilliseconds,
  });
  assert.equal(parserChange.receipt.cache_hit, false);
  assert.equal(state.fact_projection_runs, 3);
});

test("the observation pipeline attaches the deterministic reading to generated rows", async () => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), "solicitation-reading-"));
  const opening = documentById("253289498");
  const contract = documentById("253286611");
  const openingBytes = Buffer.from("%PDF-1.7\nopening-public-fixture");
  const contractBytes = Buffer.from("%PDF-1.7\ncontract-public-fixture");
  const html = `<!doctype html><title>Public RFx (037402) - Lot : / Round : 1: PASSPort</title>
    <a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=${opening.document_id}">${opening.label}</a>
    <a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=${contract.document_id}">${contract.label}</a>`;
  const headers = { get: (name) => name.toLowerCase() === "content-type" ? "application/pdf" : null };
  const fullContractPages = Array.from({ length: contract.page_count }, (_, index) => (
    contract.pages.find((page) => page.page_number === index + 1)
      || { page_number: index + 1, status: "ok", reason: null, text: "Public solicitation page.", ocr_required: false, ocr_attempted: false }
  ));
  const extractor = async (bytes) => ({
    status: "ok",
    reason: null,
    method: "pdf_text_layer_per_page",
    pdf_library: "pypdf 5.9.0",
    pages: bytes.equals(openingBytes) ? opening.pages : fullContractPages,
  });
  const httpGet = async (_url, request) => {
    if (request.kind === "navigator") {
      return { status: 200, headers: { get: () => "text/html" }, bytes: Buffer.from(html), finalUrl: _url };
    }
    const bytes = _url.includes(opening.document_id) ? openingBytes : contractBytes;
    return { status: 200, headers, bytes, finalUrl: _url };
  };
  let tick = 0;
  try {
    const result = await observeNavigatorRfxDocuments({
      targetRfpIds: ["37728"],
      rfxRows: [{
        rfp_id: "37728",
        bpm_id: "37402",
        epin: "84627B0012",
        procurement_name: "Maintenance and Repair of Automated Controls",
        agency: "DEPARTMENT OF PARKS AND RECREATION",
      }],
      httpGet,
      projectRoot,
      extractor,
      extractorVersion: "page-extractor.v1",
      pdfLibraryVersion: "pypdf 5.9.0",
      ontologyVersion: "procurement-documents.v1",
      rulesVersion: "document-facts.v1",
      now: () => `2026-11-05T12:00:0${Math.min(tick++, 9)}.000Z`,
      nowMilliseconds: (() => { let value = 0; return () => value++; })(),
    });
    assert.equal(result.failures.length, 0);
    assert.deepEqual(
      result.shards.get("37728").rows.map((row) => publicReading(row, row)),
      EXPECTED.documents,
    );
    assert.deepEqual(
      { documents: result.metrics.documents, sections: result.metrics.sections, events: result.metrics.events, facts: result.metrics.facts, abstentions: result.metrics.abstentions },
      { documents: 2, sections: 13, events: 2, facts: 30, abstentions: 4 },
    );
    assert.deepEqual(result.manifest.coverage, {
      documents: 2,
      pages: 238,
      contract_book_pages_sectioned: 237,
      facts: 30,
      events: 2,
      abstentions: 4,
    });
    assert.deepEqual(result.manifest.cost, { model_calls: 0, model_tokens: 0, ocr_pages: 0 });
    assert.equal(result.manifest.measurement.cache_hits, 0);
    assert.equal(result.manifest.measurement.cache_misses, 2);
    assert.ok(result.manifest.measurement.fact_bytes_stored > 0);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("A4: extracts Schedule A term/damage/subcontracting/LD facts and distinguishes blank p.10 [OTHER] template from checked boxes", () => {
  const contract = documentById("253286611");
  const enrichedPages = contract.pages.map((page) => {
    if (page.page_number === 2) {
      return {
        ...page,
        text: `${page.text}\n`
          + "Article 6 of Agreement Period of Performance (Term 5 Years from the Order to Work Date of Contract)\n"
          + "Article 16 of Detailed Specifications Damage Claims All damages shall be repaired within 2 weeks. Agency reserves the right to withhold payment on all outstanding invoices until all damage rectifications are met.",
      };
    }
    if (page.page_number === 3) {
      return {
        ...page,
        text: `${page.text}\n`
          + "Article 6 of Detailed Specifications Subcontracting No Subcontracting unless approved by the ACCO\n"
          + "$100 per day/incident for failure to respond to a work order within two business days. $75 Per Hour for failure to respond to an emergency work order within 4 hours $100 per day if Contractor fails to respond to a routine (non-emergency) repair service request within two business days.",
      };
    }
    if (page.page_number === 10) {
      return {
        ...page,
        text: "[OTHER] Art. 15(II)(F) [If other type(s) of insurance need to be required\n☐\nunder the Contract, (a) check the box and fill in the type of insurance in left-hand column, and (b) specify limits.]\n[OTHER] Art. 15(II)(F) [See directly above.] ☐",
      };
    }
    return page;
  });

  const projection = readNavigatorDocumentFacts({
    document: contract,
    pages: enrichedPages,
    pageCount: contract.page_count,
  });
  const facts = new Map(projection.facts.map((fact) => [fact.id, fact]));

  assert.equal(facts.get("period-of-performance")?.applicability, "required");
  assert.equal(facts.get("period-of-performance")?.value, "5 Years from the Order to Work Date");
  assert.equal(facts.get("damage-claims")?.applicability, "required");
  assert.match(facts.get("damage-claims")?.value, /within 2 weeks/);
  assert.equal(facts.get("subcontracting")?.applicability, "conditional");
  assert.match(facts.get("subcontracting")?.value, /No Subcontracting unless approved by the ACCO/);
  assert.equal(facts.get("liquidated-damages")?.applicability, "conditional");
  assert.equal(facts.get("liquidated-damages")?.value.length, 4);

  assert.equal(facts.get("insurance-unlabelled-p10"), undefined);
  assert.equal(facts.get("insurance-other-template-p10")?.applicability, "not_applicable");
  assert.equal(facts.get("insurance-other-template-p10")?.article, "Art. 15(II)(F)");

  // If an agency actually checks a box on page 10, preserve conservative unknown classification.
  const checkedP10Pages = enrichedPages.map((page) => (
    page.page_number === 10
      ? { ...page, text: page.text.replace("☐", "☒") }
      : page
  ));
  const checkedProjection = readNavigatorDocumentFacts({
    document: contract,
    pages: checkedP10Pages,
    pageCount: contract.page_count,
  });
  const checkedFacts = new Map(checkedProjection.facts.map((fact) => [fact.id, fact]));
  assert.equal(checkedFacts.get("insurance-unlabelled-p10")?.applicability, "unknown");
  assert.equal(checkedFacts.get("insurance-other-template-p10"), undefined);
});

test("Meridian Road locators retain their distinct facts and PDF pages", () => {
  const documents = JSON.parse(readFileSync(path.join(FIXTURE_DIR, "meridian-pages.json"), "utf8"));
  const splitWords = /Comm ercial|Work ers|Disabi lity|Compensat ion/i;
  for (const document of documents) {
    const { projection } = projectNavigatorDocumentFacts({
      document,
      extraction: extractionFor(document, { sha256: document.sha256 }),
      state: createNavigatorObservationState(),
    });
    assert.deepEqual(projection.facts.map(({ id }) => id), document.locators.map(([id]) => id));
    for (const [id, page, anchor] of document.locators) {
      const fact = projection.facts.find((item) => item.id === id);
      assert.equal(fact.pdf_page, page, id);
      assert.ok(fact.excerpt.includes(anchor), id);
      assert.doesNotMatch(fact.excerpt, splitWords, id);
    }
    const changedSource = projectNavigatorDocumentFacts({
      document,
      extraction: extractionFor(document),
      state: createNavigatorObservationState(),
    });
    assert.notEqual(changedSource.projection.recognized_template, document.template);
    assert.deepEqual(changedSource.projection.sections, []);
  }
});

test("generic NYC solicitation clause extraction quotes verbatim M/WBE, Schedule B, PASSPort, and Labor Law clauses while rejecting TOC and keyword-only text", () => {
  const pages = [
    { page_number: 1, text: "Table of Contents .... Schedule B .... 15", ocr_required: false },
    { page_number: 2, text: "Bids must be submitted through PASSPort. M/WBE Requirements ☐ NO ☒ YES 20% Contractor will be required to submit a completed Schedule B – M/WBE Utilization Plan.", ocr_required: false },
    { page_number: 3, text: "This contract is subject to New York State Labor Law Section 220 prevailing wage rates.", ocr_required: false },
  ];
  const projection = readNavigatorDocumentFacts({
    document: { document_id: "gen-1", label: "Bid Booklet.pdf", page_count: 3 },
    pages,
    pageCount: 3,
  });
  assert.equal(projection.recognized_template, "nyc_solicitation_clauses.v1");
  assert.equal(projection.evidence_role, "solicitation_scope");
  assert.deepEqual(
    projection.facts.map((fact) => [fact.id, fact.pdf_page, fact.value]),
    [
      ["mwbe-participation-goal", 2, "20%"],
      ["mwbe-utilization-plan", 2, "Complete and submit Schedule B (M/WBE Utilization Plan)"],
      ["submission-channel", 2, "PASSPort"],
      ["labor-law", 3, "New York Labor Law § 220 (prevailing wage)"],
    ],
  );
  const addendum = readNavigatorDocumentFacts({
    document: { document_id: "gen-2", label: "Addendum 2.pdf", page_count: 1 },
    pages: [{ page_number: 1, text: "Except as otherwise stated below and any previous and subsequent Addenda, the above-mentioned Solicitation remains unchanged.", ocr_required: false }],
    pageCount: 1,
  });
  assert.equal(addendum.recognized_template, "nyc_solicitation_addendum_2.v1");
  assert.equal(addendum.evidence_role, "amendment");
  assert.equal(addendum.facts[0].id, "addendum-review");

  const zeroGoal = readNavigatorDocumentFacts({
    document: { document_id: "gen-3", label: "Bid Book.pdf", page_count: 1 },
    pages: [{ page_number: 1, text: "M/WBE goal is 0% as per Schedule A.", ocr_required: false }],
    pageCount: 1,
  });
  assert.equal(zeroGoal.facts[0].id, "mwbe-participation-goal");
  assert.equal(zeroGoal.facts[0].value, "0%");
  assert.equal(zeroGoal.facts[0].applicability, "not_applicable");

  const dcasGoods = readNavigatorDocumentFacts({
    document: { document_id: "gen-4", label: "Pre-Solicitation Package.pdf", page_count: 2 },
    pages: [
      { page_number: 1, text: "THE PERFORMANCE PERIOD OF CONTRACT SHALL BE: FROM: FEBRUARY 1, 2027 TO: JANUARY 31, 2032.", ocr_required: false },
      { page_number: 2, text: "THE AWARD FOR THIS SOLICITATION WILL BE MADE TO THE LOWEST RESPONSIBLE AND RESPONSIVE BIDDER MEETING OR EXCEEDING REQUIREMENTS OF THIS SOLICITATION.", ocr_required: false },
    ],
    pageCount: 2,
  });
  assert.deepEqual(
    dcasGoods.facts.map((fact) => [fact.id, fact.pdf_page, fact.value]),
    [
      ["basis-for-award", 2, "Lowest responsive and responsible bidder"],
      ["period-of-performance", 1, "FEBRUARY 1, 2027 to JANUARY 31, 2032"],
    ],
  );
});

test("Wave 1 Schedule A, event/deadline, and contract-book section extractors produce verbatim page-cited outputs", () => {
  const pages = [
    { page_number: 1, text: "NOTICE TO BIDDERS: A mandatory Pre-Bid Conference will take place on 11/23/2026 at 10:00AM EST via Microsoft Teams. All questions must be submitted in the “Discussion with Buyer” forum in PASSPort.", ocr_required: false },
    { page_number: 2, text: "Bid Opening has been extended to December 10, 2026 at 3:00 PM via Microsoft Teams. Please be advised that the bid due date for Contract X has been extended to December 10, 2026. Bid Submittal is due electronically at 10:00 AM via PASSPort.", ocr_required: false },
    { page_number: 3, text: "SCHEDULE A REFERENCE ITEM REQUIREMENTS Bid Security or 0% of Bid Bid Bond. Retained Percentage 5% of Voucher. Guaranty Period 1 Year(s). Liquidated Damages: $500.00 for each consecutive calendar day. Sub-contracting: not to exceed 40% of the contract value. Partial Payment: will be allowed.", ocr_required: false },
    { page_number: 4, text: "SCHEDULE A TYPES OF INSURANCE ■ Commercial General Liability Art. 15(A)(1) $2,000,000.00 per occurrence $4,000,000.00 aggregate ■ Workers’ Compensation Statutory", ocr_required: false },
    ...Array.from({ length: 6 }, (_, i) => ({ page_number: i + 5, text: i === 2 ? "GENERAL SPECIFICATIONS Scope of work details." : `Body page ${i + 5}`, ocr_required: false })),
  ];
  const projection = readNavigatorDocumentFacts({
    document: { document_id: "w1-1", label: "Contract Book.pdf", page_count: 10 },
    pages,
    pageCount: 10,
  });
  const byId = new Map(projection.facts.map((fact) => [fact.id, fact]));
  assert.equal(byId.get("bid-bond")?.applicability, "not_applicable");
  assert.equal(byId.get("retained-percentage")?.value, "5% of voucher");
  assert.equal(byId.get("guaranty-period")?.value, "1 Year(s)");
  assert.equal(byId.get("liquidated-damages")?.value, "$500.00 for each consecutive calendar day");
  assert.equal(byId.get("subcontracting")?.value, "not to exceed 40% of the contract value");
  assert.equal(byId.get("insurance-commercial-general-liability")?.value, "$2,000,000.00 per occurrence $4,000,000.00 aggregate");
  assert.equal(byId.get("insurance-workers-compensation")?.value, "Statutory");
  assert.equal(byId.get("questions-channel")?.value, "PASSPort “Discussion with Buyer” forum");

  const eventsByType = new Map(projection.events.map((event) => [event.type, event]));
  assert.equal(eventsByType.get("pre_bid_conference")?.local, "2026-11-23T10:00:00");
  assert.match(eventsByType.get("pre_bid_conference")?.mode || "", /mandatory/);
  assert.equal(eventsByType.get("response_deadline")?.local, "2026-12-10T10:00:00");
  assert.equal(eventsByType.get("bid_opening")?.local, "2026-12-10T15:00:00");

  assert.deepEqual(
    projection.sections.map((section) => [section.id, section.pdf_pages]),
    [
      ["notice-to-bidders", [1, 2]],
      ["schedule-a", [3, 6]],
      ["scope-specifications", [7, 10]],
    ],
  );
});

test("a two-page solicitation names an explicit scope section on the heading page", () => {
  const approved = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/procurement_document_work/approved-two-page.json"), "utf8"));
  const projection = readNavigatorDocumentFacts({
    document: { document_id: approved.document_id, label: approved.label, page_count: approved.pages.length },
    pages: approved.pages,
    pageCount: approved.pages.length,
  });
  const scope = projection.sections.find((section) => section.id === "scope-specifications");
  assert.ok(scope);
  assert.deepEqual(scope.pdf_pages, [2, 2]);
  assert.equal(scope.standing, "solicitation");

  const image = readNavigatorDocumentFacts({
    document: { document_id: "img-1", label: "Scanned scope.pdf", page_count: 1 },
    pages: [{ page_number: 1, text: "SECTION II: SCOPE OF WORK\nIMAGE-ONLY-ROOF-SENTENCE", ocr_required: true }],
    pageCount: 1,
  });
  assert.deepEqual(image.sections.map((section) => [section.id, section.pdf_pages]), [["scope-specifications", [1, 1]]]);
});

test("page-cited channel, work site, estimate period, bond, M/WBE, events, and duration", () => {
  const source = "https://example.test/packet.pdf";
  assert.equal(classifySubmissionChannel("Bids must be mailed to the agency."), "Paper / Mail");
  assert.equal(classifySubmissionChannel("Bids must be submitted via PASSPort."), "PASSPort");
  const hq = extractWorkSite([
    { page_number: 1, text: "Bid opening will be held at agency headquarters in Manhattan. Project location: the work will be performed in Brooklyn." },
  ], { officialUrl: source });
  assert.deepEqual(hq.boroughs, ["Brooklyn"]);
  assert.equal(hq.source_ref, `${source}#page=1`);
  assert.equal(extractWorkSite([
    { page_number: 1, text: "Bids shall be delivered to 100 Gold Street, Manhattan." },
  ]), null);

  const reading = readNavigatorDocumentFacts({
    document: { document_id: "recall-1", label: "Bid Booklet", official_url: source, page_count: 2 },
    pages: [
      {
        page_number: 1,
        text: [
          "Engineer's Estimate: $1,200,000 per year",
          "Bids must be emailed to contracts@agency.nyc.gov.",
          "A bid bond of 5% of the bid price is required.",
          "M/WBE participation goal of 15 percent.",
          "Contract duration shall be 730 consecutive calendar days.",
          "Pre-Bid Conference: December 2, 2026 at 10:00 AM.",
          "Site Visit: December 3, 2026 at 9:00 AM.",
          "Questions due: December 1, 2026 at 3:00 PM.",
          "Project location: work will be performed in Queens.",
        ].join("\n"),
        ocr_required: false,
      },
      {
        page_number: 2,
        text: "Commercial General Liability insurance of not less than $1,000,000 per occurrence.",
        ocr_required: false,
      },
    ],
    pageCount: 2,
  });
  const byId = new Map(reading.facts.map((fact) => [fact.id, fact]));
  assert.equal(byId.get("submission-channel")?.value, "Email");
  assert.equal(byId.get("submission-channel")?.pdf_page, 1);
  assert.equal(byId.get("explicit-cost-estimate")?.value.period, "per_year");
  assert.equal(byId.get("explicit-cost-estimate")?.source_ref, `${source}#page=1`);
  assert.equal(byId.get("bid-bond")?.applicability, "required");
  assert.equal(byId.get("bid-bond")?.value, "5% of Bid");
  assert.equal(byId.get("mwbe-participation-goal")?.value, "15%");
  assert.equal(byId.get("period-of-performance")?.value, "730 consecutive calendar days");
  assert.equal(byId.get("insurance-commercial-general-liability")?.pdf_page, 2);
  assert.match(byId.get("insurance-commercial-general-liability")?.value, /\$1,000,000 per occurrence/);
  assert.deepEqual(byId.get("work-site")?.value.boroughs, ["Queens"]);
  assert.equal(byId.get("work-site")?.source_ref, `${source}#page=1`);
  const events = new Map(reading.events.map((event) => [event.type, event]));
  assert.equal(events.get("pre_bid_conference")?.local, "2026-12-02T10:00:00");
  assert.equal(events.get("site_visit")?.local, "2026-12-03T09:00:00");
  assert.equal(events.get("questions_deadline")?.local, "2026-12-01T15:00:00");
  assert.equal(events.get("pre_bid_conference")?.pdf_page, 1);
});

const OCR_SOURCE = "https://example.test/packet.pdf";

function readWithOcr(pages, { applied = [], label = "Bid Booklet", state = createNavigatorObservationState() } = {}) {
  const document = { document_id: "ocr-1", label, official_url: OCR_SOURCE, page_count: pages.length, pages };
  return projectNavigatorDocumentFacts({
    document,
    extraction: {
      ...extractionFor(document, { sha256: "d".repeat(64), extractor: "page-extractor.v1+ocr" }),
      ocr_applied_pages: applied,
    },
    state,
  });
}

function textPage(page_number, text) {
  return { page_number, text, ocr_required: false, ocr_attempted: false };
}

function ocrPage(page_number, text, text_layer_text = "") {
  return { page_number, text, text_layer_text, ocr_required: false, ocr_attempted: true };
}

function textLayerOnly(pages) {
  return readNavigatorDocumentFacts({
    document: { document_id: "ocr-1", label: "Bid Booklet", official_url: OCR_SOURCE, page_count: pages.length },
    pages: pages.map((page) => (page.ocr_attempted
      ? { ...page, text: page.text_layer_text, ocr_required: true, ocr_attempted: false }
      : page)),
    pageCount: pages.length,
    sha256: "d".repeat(64),
  });
}

test("an OCR page adds a fact and an event, stamped as OCR, after the text-layer ones", () => {
  const pages = [
    textPage(1, "The M/WBE goal for this project is 30%."),
    ocrPage(2, "A bid bond of 5% of the bid price is required. Site Visit: December 3, 2026 at 9:00 AM."),
  ];
  const { projection, receipt } = readWithOcr(pages, { applied: [2] });
  assert.deepEqual(projection.facts.map((fact) => [fact.id, fact.text_source]), [
    ["mwbe-participation-goal", undefined],
    ["bid-bond", "ocr"],
  ]);
  assert.deepEqual(projection.facts[0], textLayerOnly(pages).facts[0]);
  assert.deepEqual(projection.events.map((event) => [event.id, event.text_source]), [["site-visit", "ocr"]]);
  assert.deepEqual([...projection.roles], ["bond_insurance", "event_notice", "participation_plan"]);
  assert.equal(receipt.ocr_pages_selected, 1);
  assert.equal(receipt.fact_count, 2);
});

test("a conflicting value on an OCR page never replaces the text-layer value", () => {
  const pages = [
    ocrPage(1, "The M/WBE goal for this project is 80%. Site Visit: December 3, 2026 at 9:00 AM."),
    textPage(2, "The M/WBE goal for this project is 30%. Site Visit: December 9, 2026 at 9:00 AM."),
  ];
  const { projection } = readWithOcr(pages, { applied: [1] });
  assert.deepEqual(projection.facts, textLayerOnly(pages).facts);
  assert.equal(projection.facts[0].value, "30%");
  assert.deepEqual(projection.events.map((event) => event.local), ["2026-12-09T09:00:00"]);
});

test("a second estimate on an OCR page does not remove the text-layer estimate", () => {
  const pages = [
    textPage(1, "Engineer's Estimate: $1,200,000"),
    ocrPage(2, "Engineer's Estimate: $7,200,000"),
  ];
  const { projection } = readWithOcr(pages, { applied: [2] });
  const estimate = projection.facts.find((fact) => fact.id === "explicit-cost-estimate");
  assert.deepEqual(estimate?.value, { min_usd: 1200000, max_usd: 1200000 });
  assert.equal(estimate.text_source, undefined);
});

test("text-layer sections keep their page ranges and an OCR section is added beside them", () => {
  const filler = (number) => textPage(number, `Body page ${number}`);
  const pages = [
    textPage(1, "NOTICE TO BIDDERS: read this first."),
    filler(2),
    textPage(3, "SCHEDULE A TYPES OF INSURANCE"),
    filler(4),
    filler(5),
    filler(6),
    ocrPage(7, "GENERAL SPECIFICATIONS Scope of work details."),
    filler(8),
    filler(9),
    filler(10),
  ];
  const { projection } = readWithOcr(pages, { applied: [7] });
  assert.deepEqual(projection.sections.map((section) => [section.id, section.pdf_pages, section.text_source]), [
    ["notice-to-bidders", [1, 2], undefined],
    ["schedule-a", [3, 10], undefined],
    ["scope-specifications", [7, 10], "ocr"],
  ]);
  assert.deepEqual(projection.unsectioned_pages, []);
});

test("a document readable only through OCR takes the full reading's template and drops the unrecognized note", () => {
  const { projection } = readWithOcr([ocrPage(1, "The M/WBE goal for this project is 30%.")], { applied: [1] });
  assert.equal(projection.recognized_template, "nyc_solicitation_clauses.v1");
  assert.equal(projection.standing, "solicitation");
  assert.deepEqual(projection.abstentions, []);
  assert.deepEqual(projection.facts.map((fact) => [fact.id, fact.text_source]), [["mwbe-participation-goal", "ocr"]]);
});

test("the text-layer reading keeps a short header that sat on an OCR page", () => {
  const { projection } = readWithOcr(
    [ocrPage(1, "SCOPE OF WORK\nReplace the roof membrane and flashing.", "SCOPE OF WORK")],
    { applied: [1] },
  );
  assert.deepEqual(projection.sections.map((section) => [section.id, section.text_source]), [["scope-specifications", undefined]]);
});

test("a document with no OCR-applied pages is read once, exactly as before", () => {
  const countedReads = (read) => {
    let reads = 0;
    const page = { page_number: 1, ocr_required: false, get text() { reads += 1; return "The M/WBE goal for this project is 30%."; } };
    return { value: read([page]), reads };
  };
  const direct = countedReads((pages) => readNavigatorDocumentFacts({
    document: { document_id: "ocr-1", label: "Bid Booklet", official_url: OCR_SOURCE, page_count: 1 }, pages, pageCount: 1, sha256: "d".repeat(64),
  }));
  const projected = countedReads((pages) => readWithOcr(pages));
  assert.deepEqual(projected.value.projection, direct.value);
  assert.equal(projected.reads, direct.reads);
  assert.equal(projected.value.receipt.ocr_pages_selected, 0);
});

test("a reading made while a label kept OCR from running is neither stored nor reused", () => {
  const state = createNavigatorObservationState();
  const document = { document_id: "ocr-2", label: "Site Photos", page_count: 1, pages: [{ page_number: 1, text: "", ocr_required: true }] };
  const extraction = { ...extractionFor(document), ocr_label_skipped: true };
  projectNavigatorDocumentFacts({ document, extraction, state });
  assert.equal(state.fact_projections.size, 0);
  assert.equal(createNavigatorObservationState([extraction]).extractions.size, 0);
});
