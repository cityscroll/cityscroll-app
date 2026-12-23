/**
 * Land-filing PDFs are read through the shared document reader.
 * A text-layer file keeps the same page count and pdftotext -layout bytes.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readDocument } from "../warehouse/lib/document_reader.mjs";
import {
  LAND_FILING_MAX_OCR_PAGES,
  measureLandFilingPdf,
  textLayerLayoutBytes,
} from "../tools/build_land_filing_evidence_census.mjs";

const hasPdftotext = spawnSync("pdftotext", ["-v"]).status === 0;
const fixture = path.join(import.meta.dirname, "fixtures/document-reader-conformance/text-two-pages.pdf");

test("a text-layer land filing keeps the pdftotext layout bytes and page count", { skip: hasPdftotext ? false : "pdftotext is not installed" }, async () => {
  const bytes = readFileSync(fixture);
  const direct = execFileSync("pdftotext", ["-layout", fixture, "-"]);
  const info = execFileSync("pdfinfo", [fixture], { encoding: "utf8" });
  const pdfInfoPages = Number(info.match(/^Pages:\s+(\d+)/m)[1]);
  const cacheDir = mkdtempSync(path.join(tmpdir(), "land-filing-read-"));
  try {
    const measured = await measureLandFilingPdf(bytes, {
      cacheDir,
      budget: { remaining: LAND_FILING_MAX_OCR_PAGES },
      readImpl: readDocument,
    });
    assert.equal(measured.pages, pdfInfoPages);
    assert.equal(measured.extracted_text_bytes, direct.byteLength);
    assert.equal(measured.method, "text_layer");
    assert.deepEqual(measured.pages_read_by_ocr, []);
    assert.equal(textLayerLayoutBytes(await readDocument({ bytes, cacheDir })), direct.byteLength);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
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
