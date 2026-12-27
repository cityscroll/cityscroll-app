import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { listNavigatorDocuments } from "../tools/lib/open_notice_document_listing.mjs";
import {
  createExtractionDiskCache,
  MAX_DOCUMENT_BYTES,
  NAVIGATOR_RFX_OBSERVATION_SCHEMA,
  boundedHttpGet,
  buildProcurementDocumentShard,
  carryVerifiedSolicitationReading,
  createNavigatorObservationState,
  observeCityRecordNoticeDocuments,
  observeNavigatorRfxDocuments,
  observeOpenPassportRfxDetails,
  parseNavigatorRfxDetailFields,
  parseEstimatedProcurementValue,
  parseNavigatorRfxHtml,
  solicitationBudgetFact,
} from "../warehouse/lib/navigator_rfx_documents.mjs";
import { runWithDocumentReader } from "../warehouse/lib/document_reader.mjs";
import * as fixtureOfficeReader from "./helpers/fixture_office_reader.mjs";
import { textDocx, textXlsx } from "./helpers/office_files.mjs";
import { buildRfxPackageDocumentSurface } from "../worker/src/lib/rfx_documents_join.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_DIR = path.join(ROOT, "test/fixtures/navigator_rfx_documents");
const ANONYMOUS_HTML = readFileSync(path.join(FIXTURE_DIR, "anonymous-rfx.html"), "utf8");
const ESTIMATED_VALUE_HTML = readFileSync(path.join(FIXTURE_DIR, "estimated-procurement-value.html"), "utf8");
const BLANK_ESTIMATED_VALUE_HTML = readFileSync(path.join(FIXTURE_DIR, "estimated-procurement-value-blank.html"), "utf8");
const ESTIMATED_VALUE_CONTROL = "body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpEpv";
const EXPECTED = JSON.parse(readFileSync(path.join(FIXTURE_DIR, "expected-shard.json"), "utf8"));
const PDF_A = Buffer.from("%PDF-1.7\npublic fixture a");
const PDF_B = Buffer.from("%PDF-1.7\npublic fixture b");
const BASE_ROW = Object.freeze({
  rfp_id: "37728",
  bpm_id: "37402",
  epin: "84627B0012",
  procurement_name: "Maintenance and Repair of Automated Controls",
  agency: "DEPARTMENT OF PARKS AND RECREATION",
});

function headers(values = {}) {
  const normalized = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return { get: (key) => normalized[String(key).toLowerCase()] ?? null };
}

function response(bytes, options = {}) {
  return {
    status: options.status ?? 200,
    headers: headers({ "content-type": options.contentType || "application/pdf", ...options.headers }),
    bytes: Buffer.from(bytes),
    finalUrl: options.finalUrl,
    redirected: options.redirected ?? false,
  };
}

function oneDocumentHtml({
  displayedId = "037402",
  round = "1",
  url = "https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=9001",
  label = "Solicitation document",
} = {}) {
  return `<!doctype html><title>Public RFx (${displayedId}) - Lot : / Round : ${round}: PASSPort</title><a href="${url}">${label}</a>`;
}

function extractorWithPages(
  pages = [{ page_number: 1, status: "ok", reason: null, text: "Public solicitation text", ocr_required: false, ocr_attempted: false }],
  pdfLibrary = "pypdf 5.9.0",
) {
  return async () => ({ status: "ok", reason: null, method: "pdf_text_layer_per_page", pdf_library: pdfLibrary, pages });
}

async function runObservation({
  html = oneDocumentHtml(),
  rows = [BASE_ROW],
  targets = [BASE_ROW.rfp_id],
  documentResponse = response(PDF_A),
  state = createNavigatorObservationState(),
  useDefaultExtractor = false,
  extractor = useDefaultExtractor ? undefined : extractorWithPages(),
  extractorVersion = "page-extractor.v1",
  pdfLibraryVersion = "pypdf 5.9.0",
  maxDocumentBytes = MAX_DOCUMENT_BYTES,
  httpGet: customHttpGet = null,
  priorShards = null,
} = {}) {
  const projectRoot = mkdtempSync(path.join(tmpdir(), "navigator-rfx-documents-"));
  const timestamps = [
    "2026-11-05T12:00:00.000Z",
    "2026-11-05T12:00:01.000Z",
    "2026-11-05T12:00:02.000Z",
    "2026-11-05T12:00:03.000Z",
    "2026-11-05T12:00:04.000Z",
  ];
  let tick = 0;
  const httpGet = customHttpGet || (async (_url, request) => (
    request.kind === "navigator"
      ? response(Buffer.from(html), { contentType: "text/html" })
      : documentResponse
  ));
  try {
    const observe = () => observeNavigatorRfxDocuments({
      targetRfpIds: targets,
      rfxRows: rows,
      httpGet,
      projectRoot,
      state,
      extractor,
      extractorVersion,
      pdfLibraryVersion,
      ontologyVersion: "procurement-documents.v1",
      rulesVersion: "observation-only.v1",
      now: () => timestamps[Math.min(tick++, timestamps.length - 1)],
      maxDocumentBytes,
      priorShards,
    });
    // The default extractor is the shared reader. These tests supply one, because this repository ships none.
    const result = await (useDefaultExtractor ? runWithDocumentReader(fixtureOfficeReader, observe) : observe());
    return { result, projectRoot };
  } catch (error) {
    rmSync(projectRoot, { recursive: true, force: true });
    throw error;
  }
}

function cleanup(run) {
  rmSync(run.projectRoot, { recursive: true, force: true });
}

function publicRowFields(row) {
  return Object.fromEntries([
    "document_id",
    "label",
    "official_url",
    "sha256",
    "bytes",
    "page_count",
    "pages_with_text",
    "ocr_required_pages",
  ].map((key) => [key, row[key]]));
}

test("Estimated Procurement Value is kept when the public control is numeric and omitted when blank", () => {
  const pageUrl = "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/38283";
  const parsed = parseNavigatorRfxHtml(ESTIMATED_VALUE_HTML, { navigatorUrl: pageUrl });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.estimated_procurement_value.raw, "2,000,000.00");
  assert.equal(parsed.estimated_procurement_value.amount_usd, 2000000);
  assert.equal(parsed.estimated_procurement_value.source_ref, `${pageUrl}#${ESTIMATED_VALUE_CONTROL}`);
  const published = solicitationBudgetFact(parsed.estimated_procurement_value);
  assert.deepEqual(published, {
    meaning: "solicitation_budget",
    origin: "published",
    raw: "2,000,000.00",
    amount_usd: 2000000,
    currency: "USD",
    source_ref: `${pageUrl}#${ESTIMATED_VALUE_CONTROL}`,
  });

  const blank = parseNavigatorRfxHtml(BLANK_ESTIMATED_VALUE_HTML, {
    navigatorUrl: "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/37467",
  });
  assert.equal(blank.ok, true);
  assert.equal(blank.estimated_procurement_value.raw, null);
  assert.equal(blank.estimated_procurement_value.amount_usd, null);
  assert.equal(solicitationBudgetFact(blank.estimated_procurement_value).origin, "missing");
  assert.equal(solicitationBudgetFact(blank.estimated_procurement_value).amount_usd, null);

  const absent = parseNavigatorRfxHtml(ANONYMOUS_HTML);
  assert.equal(absent.estimated_procurement_value, null);
  assert.equal(solicitationBudgetFact(null).origin, "missing");
  assert.equal(solicitationBudgetFact(null).amount_usd, null);
  assert.equal(solicitationBudgetFact(null).raw, null);

  const listed = listNavigatorDocuments(ESTIMATED_VALUE_HTML);
  assert.equal(listed.estimated_procurement_value.amount_usd, 2000000);
  assert.equal(listNavigatorDocuments(BLANK_ESTIMATED_VALUE_HTML).estimated_procurement_value.amount_usd, null);

  const rejected = (value) => parseNavigatorRfxHtml(
    ESTIMATED_VALUE_HTML.replace('value="2,000,000.00"', `value="${value}"`),
    { navigatorUrl: pageUrl },
  );
  for (const value of ["0", "0.00", "-5", "1e6", "$", "2,000,000.000"]) {
    const result = rejected(value);
    assert.equal(result.estimated_procurement_value.amount_usd, null, value);
    assert.equal(solicitationBudgetFact(result.estimated_procurement_value).origin, "missing", value);
    assert.equal(solicitationBudgetFact(result.estimated_procurement_value).amount_usd, null, value);
  }
  const withDollar = rejected("$2,000,000.00");
  assert.equal(withDollar.estimated_procurement_value.raw, "$2,000,000.00");
  assert.equal(withDollar.estimated_procurement_value.amount_usd, 2000000);
});

test("Estimated Procurement Value accepts colon labels, wrapping controls, and ARIA-labelled controls", () => {
  const pageUrl = "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/38912";
  const variants = [
    `<label for="epv">Estimated Procurement Value:</label><input id="epv" value="1,500,000.00" />`,
    `<label for="epv"><span>Estimated Procurement Value (USD)</span></label><input id="epv" value="$1,500,000.00" />`,
    `<label>Estimated Procurement Value <input id="epv" value="1,500,000.00" /></label>`,
    `<label id="epvLabel">Estimated Procurement Value</label><textarea id="epv" aria-labelledby="epvLabel">1,500,000.00</textarea>`,
    `<span id="epv" data-iv-role="control">1,500,000.00</span><label for="epv">Estimated Procurement Value</label>`,
  ];
  for (const markup of variants) {
    const parsed = parseEstimatedProcurementValue(markup, { navigatorUrl: pageUrl });
    assert.ok(parsed, markup);
    assert.equal(parsed.amount_usd, 1_500_000, markup);
    assert.equal(parsed.source_ref, `${pageUrl}#epv`, markup);
  }
  const blankWrapping = parseEstimatedProcurementValue(
    `<label>Estimated Procurement Value <input id="epv" value="" /></label>`,
    { navigatorUrl: pageUrl },
  );
  assert.equal(blankWrapping.amount_usd, null);
  assert.equal(blankWrapping.source_ref, `${pageUrl}#epv`);
  assert.equal(parseEstimatedProcurementValue(
    `<label for="other">Contract count</label><input id="other" value="1.00" />`,
    { navigatorUrl: pageUrl },
  ), null);
});

test("saved anonymous HTML preserves round identity and the two official document links", () => {
  const parsed = parseNavigatorRfxHtml(ANONYMOUS_HTML, { navigatorUrl: EXPECTED.source.navigator_url });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.displayed_id, EXPECTED.subject.displayed_id);
  assert.equal(parsed.round_label, EXPECTED.subject.round_label);
  assert.deepEqual(
    parsed.documents,
    EXPECTED.rows.map(({ document_id, label, official_url }) => ({ document_id, label, official_url })),
  );
});

test("the generated shard contract retains the measured public row fields exactly", () => {
  const shard = buildProcurementDocumentShard({
    subject: EXPECTED.subject,
    observation: {
      access_mode: EXPECTED.source.access_mode,
      round_label: EXPECTED.subject.round_label,
      capture_receipt: { request_url: EXPECTED.source.navigator_url, retrieved_at: EXPECTED.source.observed_at },
    },
    rows: EXPECTED.rows,
  });
  assert.deepEqual(shard.rows.map(publicRowFields), EXPECTED.rows);
  assert.notEqual(shard.subject.rfp_id, shard.subject.bpm_id);
  assert.equal(shard.subject.displayed_id, `0${shard.subject.bpm_id}`);
});

test("positive acquisition stores bytes by hash, extracts pages, and retains a complete capture receipt", async () => {
  const run = await runObservation();
  try {
    assert.equal(run.result.failures.length, 0);
    const shard = run.result.shards.get(BASE_ROW.rfp_id);
    assert.equal(shard.rows.length, 1);
    const row = shard.rows[0];
    assert.match(row.raw_object_path, /^warehouse\/raw\/passport-navigator\/documents\/[a-f0-9]{64}\.pdf$/);
    assert.equal(row.page_count, 1);
    assert.equal(row.pages_with_text, 1);
    assert.deepEqual(row.ocr_required_pages, []);
    assert.equal(row.capture_receipt.access_mode, "anonymous-direct-http");
    assert.equal(row.capture_receipt.request_url, row.official_url);
    assert.equal(row.capture_receipt.final_url, row.official_url);
    assert.equal(row.capture_receipt.status, 200);
    assert.equal(row.capture_receipt.bytes, PDF_A.length);
    assert.match(row.capture_receipt.sha256, /^[a-f0-9]{64}$/);
    assert.equal(row.capture_receipt.requested_at, "2026-11-05T12:00:02.000Z");
    assert.equal(row.capture_receipt.retrieved_at, "2026-11-05T12:00:03.000Z");
    assert.equal(row.capture_receipt.pdf_library_version, "pypdf 5.9.0");
    assert.equal(shard.subject.rfp_id, BASE_ROW.rfp_id);
    assert.equal(shard.subject.bpm_id, BASE_ROW.bpm_id);
    assert.equal(shard.subject.displayed_id, "037402");
    assert.equal(shard.subject.round_label, "1");
  } finally {
    cleanup(run);
  }
});

test("login HTML is an access_required failure and admits no document", async () => {
  const login = '<html><form action="/login"><input type="password"></form></html>';
  const run = await runObservation({ html: login });
  try {
    assert.deepEqual(run.result.failures.map((entry) => entry.type), ["access_required"]);
    assert.equal(run.result.manifest.row_count, 0);
  } finally {
    cleanup(run);
  }
});

test("redirect, off-host, oversized, and non-PDF responses are typed failures with no row", async (t) => {
  const cases = [
    {
      name: "redirect",
      expected: "redirect_rejected",
      documentResponse: response(PDF_A, { status: 302, finalUrl: "https://passport.cityofnewyork.us/login" }),
    },
    {
      name: "off-host",
      expected: "host_rejected",
      html: oneDocumentHtml({ url: "https://example.invalid/document.pdf?documentId=9001" }),
    },
    {
      name: "declared oversize",
      expected: "oversize_declared",
      documentResponse: response(PDF_A, { headers: { "content-length": MAX_DOCUMENT_BYTES + 1 } }),
    },
    {
      name: "streamed oversize",
      expected: "oversize_streamed",
      documentResponse: response(Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 1)),
    },
    {
      name: "signature",
      expected: "non_pdf_signature",
      documentResponse: response(Buffer.from("not a PDF")),
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const run = await runObservation(item);
      try {
        const shard = run.result.shards.get(BASE_ROW.rfp_id);
        assert.equal(shard.rows.length, 0);
        assert.deepEqual(run.result.failures.map((entry) => entry.type), [item.expected]);
      } finally {
        cleanup(run);
      }
    });
  }
});

test("bounded HTTP rejects declared and streamed oversize bodies before admission", async () => {
  const declared = await boundedHttpGet("https://public.example/document", {
    maxBytes: 4,
    fetchImpl: async () => new Response("x", { headers: { "content-length": "5" } }),
  });
  assert.equal(declared.failure.type, "oversize_declared");

  const streamed = await boundedHttpGet("https://public.example/document", {
    maxBytes: 4,
    fetchImpl: async () => new Response("12345"),
  });
  assert.equal(streamed.failure.type, "oversize_streamed");
});

function fetchFailed(code, message = "fetch failed") {
  return new TypeError(message, code ? { cause: Object.assign(new Error(code), { code }) } : undefined);
}

async function failingGet(error, failures = Infinity) {
  let attempts = 0;
  const result = await boundedHttpGet("https://public.example/document", {
    retryPauseMs: 0,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts <= failures) throw error;
      return new Response("%PDF");
    },
  });
  return { result, attempts };
}

test("bounded HTTP retries a dropped connection once and reports a second drop as a failure", async () => {
  for (const error of [fetchFailed("ECONNRESET"), fetchFailed(null), fetchFailed("UND_ERR_SOCKET", "terminated")]) {
    const recovered = await failingGet(error, 1);
    assert.equal(recovered.attempts, 2);
    assert.equal(recovered.result.ok, true);
    assert.equal(recovered.result.bytes.toString("utf8"), "%PDF");
  }

  const dropped = await failingGet(fetchFailed("ECONNRESET"));
  assert.equal(dropped.attempts, 2);
  assert.equal(dropped.result.ok, false);
  assert.deepEqual({ ...dropped.result.failure }, {
    type: "http_error",
    status: null,
    reason: "network_error",
    code: "ECONNRESET",
    request_url: "https://public.example/document",
  });
  const uncoded = await failingGet(fetchFailed(null));
  assert.equal(uncoded.result.failure.reason, "network_error");
  assert.equal(Object.hasOwn(uncoded.result.failure, "code"), false);
});

test("bounded HTTP does not retry a timeout or an unreachable name", async () => {
  for (const error of [
    fetchFailed("UND_ERR_HEADERS_TIMEOUT"),
    fetchFailed("UND_ERR_BODY_TIMEOUT", "terminated"),
    new DOMException("aborted", "AbortError"),
    new DOMException("timed out", "TimeoutError"),
  ]) {
    const { result, attempts } = await failingGet(error);
    assert.equal(attempts, 1, error.name);
    assert.equal(result.failure.type, "http_error");
    assert.equal(result.failure.reason, "timeout");
  }
  const unknownHost = await failingGet(fetchFailed("ENOTFOUND"));
  assert.equal(unknownHost.attempts, 1);
  assert.equal(unknownHost.result.failure.reason, "network_error");
  assert.equal(unknownHost.result.failure.code, "ENOTFOUND");
});

test("bounded HTTP rethrows an error that did not come from the network", async () => {
  await assert.rejects(failingGet(new RangeError("programming error")), RangeError);
  await assert.rejects(failingGet(new TypeError("x is not a function")), /not a function/);
});

test("an unknown rfp_id fails before any request and produces no shard", async () => {
  let requests = 0;
  const run = await runObservation({
    targets: ["99999"],
    httpGet: async () => { requests += 1; throw new Error("must not request"); },
  });
  try {
    assert.equal(requests, 0);
    assert.deepEqual(run.result.failures.map((entry) => entry.type), ["unknown_rfp_id"]);
    assert.equal(run.result.shards.size, 0);
  } finally {
    cleanup(run);
  }
});

test("two rounds sharing an EPIN remain separate rfp_id shards", async () => {
  const rows = [
    { ...BASE_ROW, rfp_id: "51001", bpm_id: "700", epin: "SHARED-EPIN" },
    { ...BASE_ROW, rfp_id: "51002", bpm_id: "700", epin: "SHARED-EPIN" },
  ];
  const projectRoot = mkdtempSync(path.join(tmpdir(), "navigator-rounds-"));
  const httpGet = async (url, request) => {
    if (request.kind === "navigator") {
      const round = url.endsWith("51001") ? "1" : "2";
      return response(Buffer.from(oneDocumentHtml({ displayedId: "000700", round })), { contentType: "text/html" });
    }
    return response(url.includes("9001") ? PDF_A : PDF_B);
  };
  try {
    const result = await observeNavigatorRfxDocuments({
      targetRfpIds: rows.map((row) => row.rfp_id),
      rfxRows: rows,
      httpGet,
      projectRoot,
      extractor: extractorWithPages(),
      extractorVersion: "page-extractor.v1",
      pdfLibraryVersion: "pypdf 5.9.0",
      ontologyVersion: "procurement-documents.v1",
      rulesVersion: "observation-only.v1",
    });
    assert.deepEqual([...result.shards.keys()], ["51001", "51002"]);
    assert.equal(result.shards.get("51001").subject.round_label, "1");
    assert.equal(result.shards.get("51002").subject.round_label, "2");
    assert.equal(result.shards.get("51001").subject.epin, result.shards.get("51002").subject.epin);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("identical bytes under two URLs store once and retain two observations without a second parse", async () => {
  const html = `<!doctype html><title>Public RFx (037402) - Lot : / Round : 1: PASSPort</title>
    <a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=9001">First URL</a>
    <a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=9002">Second URL</a>`;
  let extractionRuns = 0;
  const run = await runObservation({
    html,
    extractor: async () => {
      extractionRuns += 1;
      return extractorWithPages()(PDF_A);
    },
  });
  try {
    const rows = run.result.shards.get(BASE_ROW.rfp_id).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].sha256, rows[1].sha256);
    assert.equal(rows[0].raw_object_path, rows[1].raw_object_path);
    assert.notEqual(rows[0].official_url, rows[1].official_url);
    assert.equal(extractionRuns, 1);
    assert.equal(run.result.state.extractions.size, 1);
  } finally {
    cleanup(run);
  }
});

test("a parser or PDF-library change appends an extraction and retains the old result", async () => {
  const state = createNavigatorObservationState();
  const first = await runObservation({ state, extractorVersion: "page-extractor.v1", pdfLibraryVersion: "pypdf 5.9.0" });
  try {
    const second = await runObservation({
      state,
      extractorVersion: "page-extractor.v2",
      pdfLibraryVersion: "pypdf 6.0.0",
      extractor: extractorWithPages(undefined, "pypdf 6.0.0"),
    });
    try {
      const histories = second.result.shards.get(BASE_ROW.rfp_id).rows[0].extractions;
      assert.equal(histories.length, 2);
      assert.deepEqual(histories.map((entry) => entry.extraction_key.extractor), ["page-extractor.v1", "page-extractor.v2"]);
      assert.deepEqual(histories.map((entry) => entry.extraction_key.pdf_library), ["pypdf 5.9.0", "pypdf 6.0.0"]);
      assert.equal(state.extraction_runs, 2);
    } finally {
      cleanup(second);
    }
  } finally {
    cleanup(first);
  }
});

test("a text-less page stays ocr_required and does not invoke OCR or a model", async () => {
  const run = await runObservation({
    extractor: extractorWithPages([
      { page_number: 1, status: "extract_failed", reason: "empty_text_layer", text: "", ocr_required: true, ocr_attempted: false },
    ]),
  });
  try {
    const row = run.result.shards.get(BASE_ROW.rfp_id).rows[0];
    assert.equal(row.pages_with_text, 0);
    assert.deepEqual(row.ocr_required_pages, [1]);
    const extraction = [...run.result.state.extractions.values()][0];
    assert.equal(extraction.pages[0].ocr_attempted, false);
    assert.equal(extraction.pages[0].measured, false);
  } finally {
    cleanup(run);
  }
});

test("an HTML document returned with HTTP 200 is an html_response and admits no row", async () => {
  const html = Buffer.from("<!doctype html><html><body>Procurement document fallback</body></html>");
  const run = await runObservation({
    documentResponse: response(html, { contentType: "text/html" }),
  });
  try {
    const shard = run.result.shards.get(BASE_ROW.rfp_id);
    assert.equal(shard.rows.length, 0);
    assert.deepEqual(run.result.failures.map((entry) => entry.type), ["html_response"]);
    assert.equal(run.result.failures[0].status, 200);
  } finally {
    cleanup(run);
  }
});

function verifiedPriorRow(overrides = {}) {
  const sha = overrides.sha256 || "ab".repeat(32);
  return {
    document_id: "9001",
    label: "Solicitation document",
    official_url: "https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=9001",
    sha256: sha,
    acquired_at: "2026-11-01T00:00:00.000Z",
    standing: "solicitation",
    evidence_role: "solicitation_scope",
    standing_label: "advertised",
    facts: [{ id: "kept-fact" }],
    sections: [{ id: "scope-specifications", pdf_pages: [1, 1] }],
    events: [],
    extraction_key: {
      sha256: sha,
      extractor: "page-extractor.v1",
      pdf_library: "pypdf 5.9.0",
      ontology_version: "procurement-documents.v1",
      rules_version: "observation-only.v1",
    },
    raw_object_path: ["/Users", "example", "secret", "packet.pdf"].join("/"),
    ...overrides,
    extraction_key: {
      sha256: sha,
      extractor: "page-extractor.v1",
      pdf_library: "pypdf 5.9.0",
      ontology_version: "procurement-documents.v1",
      rules_version: "observation-only.v1",
      ...(overrides.extraction_key || {}),
    },
  };
}

function priorShardFor(row, subjectOverrides = {}) {
  return {
    subject: {
      rfp_id: "37728",
      bpm_id: "37402",
      epin: "84627B0012",
      round_label: "1",
      displayed_id: "037402",
      ...subjectOverrides,
    },
    rows: [row],
  };
}

const CARRY_NOTICE = {
  rfp_id: "37728",
  bpm_id: "37402",
  epin: "84627B0012",
  displayed_id: "037402",
  round_label: "1",
};

test("a carried reading keeps provenance only for the same verified document", () => {
  const sha = "cd".repeat(32);
  const row = verifiedPriorRow({ sha256: sha });
  const priorShard = priorShardFor(row);
  const carried = carryVerifiedSolicitationReading({
    priorShard,
    documentId: "9001",
    label: "Solicitation document",
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: [row.label],
  });
  assert.equal(carried.acquired_at, "2026-11-01T00:00:00.000Z");
  assert.equal(carried.raw_object_path, undefined);
  assert.equal(JSON.stringify(carried).includes(["/Users", "example"].join("/")), false);
  assert.equal(carried.facts[0].id, "kept-fact");

  assert.equal(carryVerifiedSolicitationReading({
    priorShard,
    documentId: "9001",
    label: row.label,
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: "ee".repeat(32),
    notice: CARRY_NOTICE,
    listedLabels: [row.label],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard: priorShardFor(verifiedPriorRow({ sha256: "not-a-hash" })),
    documentId: "9001",
    label: row.label,
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: [row.label],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard: priorShardFor(verifiedPriorRow({ sha256: sha, extraction_key: { sha256: "" } })),
    documentId: "9001",
    label: row.label,
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: [row.label],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard: priorShardFor(verifiedPriorRow({ sha256: sha, facts: [], sections: [], events: [] })),
    documentId: "9001",
    label: row.label,
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: [row.label],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard: priorShardFor(verifiedPriorRow({ sha256: sha, standing: "executed", standing_label: "executed" })),
    documentId: "9001",
    label: row.label,
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: [row.label],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard: priorShardFor(verifiedPriorRow({ sha256: sha, label: "Withdrawn solicitation" })),
    documentId: "9001",
    label: "Withdrawn solicitation",
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: ["Withdrawn solicitation"],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard,
    documentId: "9001",
    label: "Revised solicitation",
    officialUrl: row.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: ["Revised solicitation"],
  }), null);
  assert.equal(carryVerifiedSolicitationReading({
    priorShard,
    documentId: "9001",
    label: row.label,
    officialUrl: row.official_url,
    roundLabel: "2",
    sha256: sha,
    notice: { ...CARRY_NOTICE, round_label: "2" },
    listedLabels: [row.label],
  }), null);
  const addendum = verifiedPriorRow({
    sha256: sha,
    document_id: "9002",
    label: "Addendum 1 notice",
    official_url: "https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=9002",
    evidence_role: "amendment",
    standing_label: "amended",
  });
  assert.equal(carryVerifiedSolicitationReading({
    priorShard: priorShardFor(addendum),
    documentId: "9002",
    label: addendum.label,
    officialUrl: addendum.official_url,
    roundLabel: "1",
    sha256: sha,
    notice: CARRY_NOTICE,
    listedLabels: [addendum.label, "Addendum 2 notice"],
  }), null);
});

test("a timeout after the same bytes keeps the reading and a new sibling, and a redirect does not", async () => {
  const first = await runObservation({
    extractor: extractorWithPages([{
      page_number: 1,
      status: "ok",
      text: "SCOPE OF WORK The contractor shall replace the roof membrane at the Queens garage. The M/WBE goal for this project is 30%.",
      ocr_required: false,
      ocr_attempted: false,
    }]),
  });
  try {
    const prior = first.result.shards.get(BASE_ROW.rfp_id);
    const priorRow = prior.rows[0];
    const timeout = await runObservation({
      priorShards: new Map([[BASE_ROW.rfp_id, prior]]),
      extractor: async () => ({ status: "error", reason: "timeout" }),
    });
    try {
      const shard = timeout.result.shards.get(BASE_ROW.rfp_id);
      assert.equal(shard.rows.length, 1);
      assert.equal(shard.rows[0].acquired_at, priorRow.acquired_at);
      assert.equal(shard.rows[0].document_id, priorRow.document_id);
      assert.equal(timeout.result.retained.length, 1);
      assert.equal(timeout.result.state.extraction_runs, 0);
      assert.equal(timeout.result.failures.some((entry) => entry.type === "extract_failed"), true);
      assert.equal(JSON.stringify(shard.rows[0]).includes("/Users/"), false);
    } finally {
      cleanup(timeout);
    }

    const changed = await runObservation({
      priorShards: new Map([[BASE_ROW.rfp_id, prior]]),
      documentResponse: response(PDF_B),
      extractor: async () => ({ status: "error", reason: "timeout" }),
    });
    try {
      const shard = changed.result.shards.get(BASE_ROW.rfp_id);
      assert.equal(shard.rows.length, 0);
      assert.equal(shard.observation.verified_fetches, 1);
      assert.equal(changed.result.retained.length, 0);
    } finally {
      cleanup(changed);
    }

    const siblingHtml = `${oneDocumentHtml()}<a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=9002">New attachment.pdf</a>`;
    const sibling = await runObservation({
      html: siblingHtml,
      priorShards: new Map([[BASE_ROW.rfp_id, prior]]),
      extractor: async (bytes) => {
        if (Buffer.from(bytes).equals(PDF_A)) return { status: "error", reason: "timeout" };
        return { status: "ok", pdf_library: "pypdf 5.9.0", pages: [{ page_number: 1, text: "The M/WBE goal for this project is 10%.", ocr_required: false }] };
      },
      httpGet: async (_url, request) => (
        request.kind === "navigator"
          ? response(Buffer.from(siblingHtml), { contentType: "text/html" })
          : response(String(_url).includes("documentId=9002") ? PDF_B : PDF_A)
      ),
    });
    try {
      const rows = sibling.result.shards.get(BASE_ROW.rfp_id).rows;
      assert.deepEqual(rows.map((row) => row.document_id), [priorRow.document_id, "9002"]);
      assert.equal(rows[0].acquired_at, priorRow.acquired_at);
      assert.equal(sibling.result.retained.length, 1);
    } finally {
      cleanup(sibling);
    }

    const redirected = await runObservation({
      priorShards: new Map([[BASE_ROW.rfp_id, prior]]),
      documentResponse: response(PDF_A, { finalUrl: "https://webserver-mocs-prd.lfr.cloud/elsewhere", redirected: true }),
    });
    try {
      assert.equal(redirected.result.shards.get(BASE_ROW.rfp_id).rows.length, 0);
      assert.equal(redirected.result.retained.length, 0);
      assert.equal(redirected.result.failures[0].type, "redirect_rejected");
    } finally {
      cleanup(redirected);
    }

    const offHost = await runObservation({
      html: oneDocumentHtml({ url: "https://evil.example/download?documentId=9001" }),
      priorShards: new Map([[BASE_ROW.rfp_id, prior]]),
    });
    try {
      assert.equal(offHost.result.shards.get(BASE_ROW.rfp_id).rows.length, 0);
      assert.equal(offHost.result.retained.length, 0);
      assert.equal(offHost.result.failures[0].type, "host_rejected");
    } finally {
      cleanup(offHost);
    }
  } finally {
    cleanup(first);
  }
});

test("City Record keeps one verified attachment when its sibling times out on the same bytes", async () => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), "city-record-carry-"));
  const pdfA = Buffer.from("%PDF-1.7\ncity record a");
  const pdfB = Buffer.from("%PDF-1.7\ncity record b");
  const files = [
    { document_id: "111", name: "Scope.pdf", official_url: "https://a856-cityrecord.nyc.gov/Search/GetFile?documentId=111" },
    { document_id: "222", name: "Schedule.pdf", official_url: "https://a856-cityrecord.nyc.gov/Search/GetFile?documentId=222" },
  ];
  const target = { requestId: "20261200011", files, title: "Garage roof", agency: "DOE" };
  const pages = {
    111: "SCOPE OF WORK The contractor shall replace the roof membrane at the Queens garage. The M/WBE goal for this project is 30%.",
    222: "The M/WBE goal for this project is 12%.",
  };
  let tick = 0;
  const stamps = ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:01.000Z", "2026-12-01T00:00:02.000Z", "2026-12-01T00:00:03.000Z"];
  const observe = (extractor, priorShards = null) => observeCityRecordNoticeDocuments({
    targets: [target],
    projectRoot,
    priorShards,
    extractor,
    extractorVersion: "page-extractor.v1",
    pdfLibraryVersion: "pypdf 5.9.0",
    ontologyVersion: "procurement-documents.v1",
    rulesVersion: "observation-only.v1",
    now: () => stamps[Math.min(tick++, stamps.length - 1)],
    httpGet: async (url) => response(String(url).includes("documentId=222") ? pdfB : pdfA),
  });
  try {
    const first = await observe(async (bytes) => extractorWithPages([{
      page_number: 1,
      text: Buffer.from(bytes).equals(pdfB) ? pages[222] : pages[111],
      ocr_required: false,
    }])());
    const prior = first.shards.get("cr-20261200011");
    assert.equal(prior.rows.length, 2);
    const acquired = prior.rows[0].acquired_at;
    tick = 0;
    const second = await observe(async (bytes) => (
      Buffer.from(bytes).equals(pdfA)
        ? { status: "error", reason: "timeout" }
        : extractorWithPages([{ page_number: 1, text: pages[222], ocr_required: false }])()
    ), new Map([["cr-20261200011", prior]]));
    const shard = second.shards.get("cr-20261200011");
    assert.deepEqual(shard.rows.map((row) => row.document_id), ["111", "222"]);
    assert.equal(shard.rows[0].acquired_at, acquired);
    assert.equal(second.retained.length, 1);
    assert.equal(second.state.extraction_runs, 1);
    assert.equal(second.failures.some((entry) => entry.type === "extract_failed" && entry.reason === "timeout"), true);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("Navigator observation does not change the public RFx-dump document verdict", () => {
  assert.deepEqual(buildRfxPackageDocumentSurface(BASE_ROW), {
    status: "not_published",
    source: "city-record-getfile",
    urls: [],
    count: 0,
    reason: "public_rfx_data_has_no_document_urls",
    city_record_getfile: "https://a856-cityrecord.nyc.gov/Search/GetFile",
    request_id: null,
  });
});

function openRfxDetailHtml() {
  return `<!doctype html>
<html>
<head><title>85027Y0193-PV143INFR - Elaine Kaufman Cultural Center Special Inspection (039527) - Lot :  / Round : 1: PASSPort</title></head>
<body>
  <span id="body_x_tabc_rfp_ext_prxrfp_ext_x_lblBeginDate">12/11/2026 2:00:00 PM (Your Local Time)</span>
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpVendorContact" value="Ashton">
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpContactLstName" value="Summors">
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpEmail" value="summorsas@ddc.nyc.gov">
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpBeginDate" value="12/11/2026">
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpEndDate" value="12/18/2026">
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpQuestion" value="">
  <input id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpBidOpening" value="h:mm:ss tt (Your Local Time)">
  <textarea id="body_x_tabc_rfp_ext_prxrfp_ext_x_txtRfpProcess">&lt;p&gt;Greetings,&lt;/p&gt;&lt;p&gt;Special inspection services for PV143INFR.&lt;/p&gt;</textarea>
  <a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=260441787">PV143INFR - Special Inspections Memo</a>
  <a href="https://webserver-mocs-prd.lfr.cloud/c/public_document/download?documentId=260441795">RFI Response Form-PV143INFR</a>
  <a href="https://passport.cityofnewyork.us/page.aspx/en/bpm/other?documentId=999999">Ignored internal link</a>
</body>
</html>`;
}

test("parseNavigatorRfxDetailFields and parseNavigatorRfxHtml extract contact, description, dates, and public_viewable state", () => {
  const html = openRfxDetailHtml();
  const detail = parseNavigatorRfxDetailFields(html);
  assert.equal(detail.description, "Greetings, Special inspection services for PV143INFR.");
  assert.deepEqual(detail.contact, {
    name: "Ashton Summors",
    first_name: "Ashton",
    last_name: "Summors",
    email: "summorsas@ddc.nyc.gov",
  });
  assert.deepEqual(detail.dates, {
    release_label: "12/11/2026 2:00:00 PM (Your Local Time)",
    release: "12/11/2026",
    due: "12/18/2026",
    questions_due: null,
    bid_opening: null,
  });

  const parsed = parseNavigatorRfxHtml(html, {
    navigatorUrl: "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/39910",
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.access_state, "public_viewable");
  assert.equal(parsed.displayed_id, "039527");
  assert.equal(parsed.round_label, "1");
  assert.deepEqual(parsed.detail, detail);
  assert.equal(parsed.documents.length, 3);
});

test("observeOpenPassportRfxDetails observes unjoined open RFx rounds and filters allowed MOCS downloads", async () => {
  const result = await observeOpenPassportRfxDetails({
    rfxRows: [{ epin: "85027Y0193", rfp_id: "39910", bpm_id: "39527" }],
    now: () => "2026-12-18T12:00:00.000Z",
    httpGet: async () => response(Buffer.from(openRfxDetailHtml()), { contentType: "text/html" }),
  });
  assert.equal(result.schema, NAVIGATOR_RFX_OBSERVATION_SCHEMA);
  assert.equal(result.total_candidates, 1);
  assert.equal(result.observed_count, 1);
  assert.equal(result.access_required_count, 0);
  assert.equal(result.failed_count, 0);
  assert.equal(result.truncated_count, 0);
  const rec = result.records[0];
  assert.equal(rec.rfx_id, "rfx:85027Y0193:39910");
  assert.equal(rec.status, "observed");
  assert.equal(rec.access_state, "public_viewable");
  assert.equal(rec.document_state, "listed");
  assert.equal(rec.contact.email, "summorsas@ddc.nyc.gov");
  assert.equal(rec.description, "Greetings, Special inspection services for PV143INFR.");
  assert.deepEqual(
    rec.documents.map((doc) => doc.document_id),
    ["260441787", "260441795"],
  );
  assert.equal(rec.estimated_procurement_value, null);

  const valued = await observeOpenPassportRfxDetails({
    rfxRows: [{ epin: "85826X3891", rfp_id: "38283", bpm_id: "38283" }],
    now: () => "2026-12-18T12:00:00.000Z",
    httpGet: async () => response(Buffer.from(ESTIMATED_VALUE_HTML), { contentType: "text/html" }),
  });
  assert.equal(valued.records[0].estimated_procurement_value.amount_usd, 2000000);
  assert.equal(
    valued.records[0].estimated_procurement_value.source_ref,
    `https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/38283#${ESTIMATED_VALUE_CONTROL}`,
  );
});

test("observeOpenPassportRfxDetails classifies login redirects and password forms as access_required", async () => {
  const result = await observeOpenPassportRfxDetails({
    rfxRows: [
      { epin: "85027Y0101", rfp_id: "39101", bpm_id: "39001" },
      { epin: "85027Y0102", rfp_id: "39102", bpm_id: "39002" },
    ],
    now: () => "2026-12-18T12:00:00.000Z",
    httpGet: async (url) => {
      if (url.endsWith("/39101")) {
        return {
          ok: false,
          failure: {
            type: "redirect_rejected",
            request_url: url,
            final_url: "https://passport.cityofnewyork.us/page.aspx/en/usr/login",
            status: 302,
          },
        };
      }
      return response(Buffer.from('<!doctype html><form action="/page.aspx/en/usr/login"><input type="password"></form>'), {
        contentType: "text/html",
      });
    },
  });
  assert.equal(result.observed_count, 0);
  assert.equal(result.access_required_count, 2);
  assert.equal(result.failed_count, 0);
  for (const rec of result.records) {
    assert.equal(rec.status, "access_required");
    assert.equal(rec.access_state, "access_required");
    assert.equal(rec.document_state, "access_required");
    assert.deepEqual(rec.documents, []);
  }
});

test("observeOpenPassportRfxDetails fails closed on displayed_id_mismatch and enforces maxRounds bound", async () => {
  const result = await observeOpenPassportRfxDetails({
    rfxRows: [
      { epin: "85027Y0201", rfp_id: "39201", bpm_id: "99999" },
      { epin: "85027Y0202", rfp_id: "39202", bpm_id: "39527" },
    ],
    maxRounds: 1,
    now: () => "2026-12-18T12:00:00.000Z",
    httpGet: async () => response(Buffer.from(openRfxDetailHtml()), { contentType: "text/html" }),
  });
  assert.equal(result.total_candidates, 2);
  assert.equal(result.truncated_count, 1);
  assert.equal(result.observed_count, 0);
  assert.equal(result.failed_count, 1);
  assert.equal(result.failures[0].type, "displayed_id_mismatch");
  assert.equal(result.failures[0].rfx_id, "rfx:85027Y0201:39201");
});

test("the observer reads spreadsheets and Word files with its default extractor", async () => {
  const cases = [
    [textXlsx([{ name: "Prices", rows: [["Item", "42"]] }]), ["spreadsheet", "sheets", 1, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]],
    [textDocx(["Bids must be submitted via PASSPort."]), ["word", "document", 1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]],
  ];
  for (const [bytes, expected] of cases) {
    // Navigator sends no content type here; the row falls back to the one the bytes show.
    const documentResponse = { ...response(bytes), headers: headers() };
    const run = await runObservation({ documentResponse, useDefaultExtractor: true });
    try {
      const [row] = run.result.shards.get(BASE_ROW.rfp_id).rows;
      assert.deepEqual([row.file_kind, row.page_unit, row.page_count, row.content_type], expected);
      assert.equal(run.result.metrics.pages, 0);
      assert.equal(run.result.manifest.coverage.pages, 0);
    } finally {
      cleanup(run);
    }
  }
});

test("a spreadsheet row is carried when the same bytes fail to read again; changed bytes are not", async () => {
  const bytes = textXlsx([{ name: "Prices", rows: [["Item", "42"]] }]);
  const first = await runObservation({ documentResponse: response(bytes), useDefaultExtractor: true });
  const failing = async () => ({ status: "error", reason: "timeout" });
  const again = await runObservation({ documentResponse: response(bytes), extractor: failing, priorShards: first.result.shards });
  const changed = await runObservation({
    documentResponse: response(textXlsx([{ name: "Prices", rows: [["Item", "43"]] }])),
    extractor: failing,
    priorShards: first.result.shards,
  });
  try {
    assert.equal(again.result.retained.length, 1);
    const [row] = again.result.shards.get(BASE_ROW.rfp_id).rows;
    assert.deepEqual([row.file_kind, row.sheets.length], ["spreadsheet", 1]);
    assert.equal(changed.result.shards.get(BASE_ROW.rfp_id).rows.length, 0);
  } finally {
    for (const run of [first, again, changed]) cleanup(run);
  }
});

test("the extraction disk cache answers like the Map it replaces and commits only this run's reads", () => {
  const root = mkdtempSync(path.join(tmpdir(), "extraction-disk-cache-"));
  try {
    const dirs = {
      extractionDir: path.join(root, "extractions"),
      unfinishedDir: path.join(root, "extractions-unfinished"),
      spillDir: path.join(root, "spill"),
    };
    const sha = "c".repeat(64);
    const key = (rules) => ({ sha256: sha, extractor: "pdf 1", pdf_library: "pdf 1", ontology_version: "o1", rules_version: rules });
    const keyString = (k) => JSON.stringify([k.sha256, k.extractor, k.pdf_library, k.ontology_version, k.rules_version]);
    const read = (rules, extra = {}) => ({ extraction_key: key(rules), page_count: 1, ocr_required_pages: [], pages: [{ page_number: 1, text: rules }], ...extra });
    const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;
    // Two reads on disk at the start, one of them still waiting for OCR.
    const seed = createExtractionDiskCache({ ...dirs, serialize });
    seed.extractions.set(keyString(key("v1")), read("v1"));
    seed.extractions.set(keyString(key("v0")), read("v0", { ocr_pending_pages: [1] }));
    seed.commit();
    seed.dispose();
    assert.equal(readdirSync(dirs.extractionDir).length, 1);
    assert.deepEqual(readdirSync(dirs.unfinishedDir), [`${sha}.json`]);

    const cache = createExtractionDiskCache({ ...dirs, serialize });
    assert.equal(cache.extractions.get(keyString(key("v1"))).pages[0].text, "v1");
    assert.equal(cache.extractions.get(keyString(key("v0"))), undefined); // waiting for OCR: never reused
    assert.equal(cache.unfinished.get(sha).pages[0].text, "v0");
    assert.equal(cache.extractions.get(keyString(key("nope"))), undefined);

    cache.extractions.set(keyString(key("v2")), read("v2"));
    cache.extractions.set(keyString(key("v1")), read("v1", { pages: [{ page_number: 1, text: "v1 again" }] }));
    // Map order: the start read in its place (holding this run's value), then new keys.
    assert.deepEqual(cache.extractions.forSha(sha).map((item) => item.pages[0].text), ["v1 again", "v2"]);
    assert.deepEqual([...cache.extractions.values()].map((item) => item.pages[0].text), ["v1 again", "v2"]);
    assert.deepEqual(cache.extractions.forSha("d".repeat(64)), []);
    // Nothing reaches the cache before the commit.
    assert.equal(readdirSync(dirs.extractionDir).length, 1);
    assert.equal(JSON.parse(readFileSync(path.join(dirs.extractionDir, readdirSync(dirs.extractionDir)[0]), "utf8")).pages[0].text, "v1");

    cache.commit();
    assert.equal(readdirSync(dirs.extractionDir).length, 2);
    // Still this run's reads after the commit.
    assert.equal(cache.extractions.get(keyString(key("v2"))).pages[0].text, "v2");
    cache.dispose();
    assert.equal(existsSync(dirs.spillDir), false);

    // A run that ends before its commit leaves the cache as it found it.
    const abandoned = createExtractionDiskCache({ ...dirs, serialize });
    abandoned.extractions.set(keyString(key("v3")), read("v3"));
    abandoned.dispose();
    assert.equal(readdirSync(dirs.extractionDir).length, 2);
    const next = createExtractionDiskCache({ ...dirs, serialize });
    assert.equal(next.extractions.get(keyString(key("v3"))), undefined);
    assert.deepEqual(readdirSync(dirs.spillDir), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
