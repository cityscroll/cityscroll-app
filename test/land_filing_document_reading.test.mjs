/**
 * Land-filing PDFs are read through the shared document reader.
 * A text-layer file keeps the same page count and pdftotext -layout bytes.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { readingFromPageTexts } from "./helpers/document_reader_stand_in.mjs";
import {
  LAND_FILING_MAX_OCR_PAGES,
  measureLandFilingPdf,
  textLayerLayoutBytes,
} from "../tools/build_land_filing_evidence_census.mjs";

test("a text-layer land filing keeps the reader's layout bytes and page count", async () => {
  const bytes = Buffer.from("%PDF-1.4 text layer\n");
  const reading = readingFromPageTexts({
    sha256: "ab".repeat(32),
    bytes: bytes.length,
    pages: ["ALPHA", "BRAVO"],
    layoutEndsWithFormFeed: true,
  });
  const measured = await measureLandFilingPdf(bytes, {
    budget: { remaining: LAND_FILING_MAX_OCR_PAGES },
    readImpl: async () => reading,
  });
  assert.equal(measured.pages, 2);
  assert.equal(measured.extracted_text_bytes, textLayerLayoutBytes(reading));
  assert.equal(measured.extracted_text_bytes, Buffer.byteLength("ALPHA\fBRAVO\f", "utf8"));
  assert.equal(measured.method, "text_layer");
  assert.deepEqual(measured.pages_read_by_ocr, []);
});

test("OCR text is marked and does not replace the text-layer byte count", async () => {
  const bytes = Buffer.from("%PDF-1.4\n");
  const reading = {
    kind: "pdf",
    status: "partial",
    page_count: 2,
    layout_ends_with_form_feed: true,
    pages: [
      { page_number: 1, text: "kept", layout_text: "kept", method: "text_layer", ocr_required: false },
      { page_number: 2, text: "scan words", layout_text: "", method: "ocr", ocr_required: false },
    ],
    ocr_applied_pages: [2],
    ocr_pending_pages: [],
    counts: { pages_without_text: 0 },
    cache: { ocr_pages_run: 1 },
  };
  const budget = { remaining: 3 };
  const measured = await measureLandFilingPdf(bytes, {
    budget,
    readImpl: async () => reading,
  });
  assert.equal(measured.extracted_text_bytes, Buffer.byteLength("kept\f\f", "utf8"));
  assert.equal(measured.method, "ocr");
  assert.deepEqual(measured.pages_read_by_ocr, [2]);
  assert.equal(measured.pages, 2);
  assert.equal(budget.remaining, 2);
});

test("a document the reader cannot open stays unread", async () => {
  const measured = await measureLandFilingPdf(Buffer.from("%PDF-1.4\n"), {
    budget: { remaining: 5 },
    readImpl: async () => ({ kind: "pdf", status: "failed", reason: "extract_failed", pages: [], page_count: 0, ocr_applied_pages: [], ocr_pending_pages: [], counts: { pages_without_text: 0 }, cache: { ocr_pages_run: 0 } }),
  });
  assert.equal(measured.pages, null);
  assert.equal(measured.extracted_text_bytes, null);
  assert.equal(measured.method, "not_read");
  assert.equal(measured.reason, "extract_failed");
});
