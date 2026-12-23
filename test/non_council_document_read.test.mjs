import assert from "node:assert/strict";
import test from "node:test";

import {
  OCR_PAGES_PER_DOCUMENT,
  OCR_PAGES_PER_RUN,
  createOcrPageBudget,
  documentFromReading,
  figuresHeldFromOcr,
  readOutcomeDocument,
} from "../warehouse/lib/non_council_document_read.mjs";
import { joinNonCouncilOutcomes, materializeOutcomeLookup } from "../warehouse/lib/non_council_outcomes.mjs";

const item = {
  document_id: "doc-1",
  body_id: "queens-cb-08",
  meeting_date: "2026-06-10",
  title: "June 10, 2026 minutes",
  document_url: "https://example.com/minutes.docx",
};

function reading(pages, extra = {}) {
  return {
    status: "ok",
    reason: null,
    kind: "pdf",
    sha256: "abc",
    bytes: 4,
    pages,
    ocr_applied_pages: pages.filter((page) => page.method === "ocr").map((page) => page.page_number),
    reader: { text_layer: "pdftotext" },
    cache: { ocr_pages_run: extra.ocr_pages_run || 0 },
    ...extra,
  };
}

test("a text-layer reading keeps its text and does not absorb OCR pages", () => {
  const layer = "Motion approved 21-0-0.";
  const row = documentFromReading(item, Buffer.from("pdf"), reading([
    { page_number: 1, method: "text_layer", text: layer },
    { page_number: 2, method: "ocr", text: "Resolution C240001ZMM approved 9-0-0 on June 11, 2026." },
  ]));
  assert.equal(row.extracted_text, layer);
  assert.equal(row.text_status, "ok");
  assert.equal(row.text_source, "text_layer");
  assert.equal(row.text_method, "pdftotext");
  assert.deepEqual(row.ocr_pages, [2]);
  assert.ok(row.ocr_values_held_back.some((figure) => figure.kind === "tally" && figure.value.includes("9-0-0")));
  assert.ok(row.ocr_values_held_back.some((figure) => figure.kind === "resolution_number"));
  assert.equal(row.scan_outcome, null);
});

test("a scan with no text layer is read and marked, and its tally does not join", () => {
  const row = documentFromReading(item, Buffer.from("scan"), reading([
    { page_number: 1, method: "none", text: "" },
    { page_number: 2, method: "ocr", text: "C240001ZMM. Motion approved 34-2-1." },
  ]));
  assert.equal(row.text_status, "read_from_scan");
  assert.equal(row.text_source, "ocr");
  assert.equal(row.text_method, "ocr");
  assert.equal(row.extracted_text, null);
  assert.match(row.ocr_text, /34-2-1/);
  assert.equal(row.scan_outcome.action, "approved");
  assert.deepEqual(row.scan_outcome.tally, { yes: 34, no: 2, abstain: 1 });

  const notice = {
    request_id: "n1",
    body_id: "queens-cb-08",
    borough: "Queens",
    event_date: "2026-06-10",
    matter_tokens: ["C240001ZMM"],
  };
  assert.equal(joinNonCouncilOutcomes([notice], [row]).length, 0);
  const lookup = materializeOutcomeLookup([notice], [row], { generatedAt: "2026-08-05T12:00:00.000Z" });
  assert.equal(lookup.coverage.notices_matched, 0);
  assert.equal(lookup.coverage.ocr_values_held_back, 1);
  const shown = lookup.notices.n1;
  assert.equal(shown.provenance.text_source, "ocr");
  assert.equal(shown.provenance.text_status, "read_from_scan");
  assert.equal(shown.outcome.tally.yes, 34);
  assert.equal(shown.counts_toward_total, false);
});

test("a document the reader cannot read stays not read, with the reader's reason", () => {
  const row = documentFromReading(item, Buffer.from("doc"), {
    status: "unsupported",
    reason: "legacy_office_file",
    kind: "doc",
    pages: [],
    ocr_applied_pages: [],
    reader: {},
    cache: {},
  });
  assert.equal(row.text_status, "skipped");
  assert.equal(row.text_reason, "legacy_office_file");
  assert.equal(row.extracted_text, null);
  assert.equal(row.ocr_text, null);
});

test("the reader is called with the byte signature path and the named page caps", async () => {
  assert.equal(OCR_PAGES_PER_DOCUMENT, 12);
  assert.equal(OCR_PAGES_PER_RUN, 40);
  const budget = createOcrPageBudget({ perDocument: 2, perRun: 3 });
  const seen = [];
  const bytes = Buffer.from("%PDF-fake");
  await readOutcomeDocument(bytes, {
    budget,
    cacheDir: "/tmp/non-council-reader-cache",
    readImpl: async (request) => {
      seen.push(request);
      return reading([{ page_number: 1, method: "ocr", text: "scan" }], { ocr_pages_run: 2 });
    },
  });
  assert.equal(seen[0].bytes, bytes);
  assert.equal(seen[0].cacheDir, "/tmp/non-council-reader-cache");
  assert.equal(seen[0].ocr.mode, "flagged");
  assert.equal(seen[0].ocr.maxNewPages, 2);
  assert.equal(budget.pagesUsed(), 2);
  assert.equal(budget.ocrOptions().maxNewPages, 1);
});

test("a tally that also appears in the text layer is not held back", () => {
  assert.deepEqual(figuresHeldFromOcr("approved 21-0-0", "approved 21-0-0"), []);
});
