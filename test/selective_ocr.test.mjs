import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SELECTIVE_OCR_SCHEMA,
  assertOcrBinariesAvailable,
  mergeOcrPagesIntoExtraction,
  runSelectiveOcrOnPdf,
  selectOcrCandidatePages,
} from "../warehouse/lib/selective_ocr.mjs";

test("selectOcrCandidatePages skips drawings, photos, sign-in sheets, and generic guides", () => {
  for (const label of [
    "Asbestos Abatement Drawings H101 - H159",
    "Addendum 8 ADDL PHOTOS",
    "NR-107 Site Visit Sign-In Sheet",
    "GI-CONS Pre-Bid Attendance List",
    "RFX - Responding to RFx in PASSPort for Vendors",
    "How to Find and Respond to the RFx in PASSPort",
    "Round Addendum Job Aid updated",
    "ACM LBP Survey Report 85624B0007",
    "OB-144A Pre-Bid Presentation Slides",
  ]) {
    const res = selectOcrCandidatePages({ label, ocrRequiredPages: [1, 2, 3] });
    assert.equal(res.eligible, false, `expected ${label} to be skipped`);
    assert.deepEqual(res.pages, []);
  }
});

test("selectOcrCandidatePages selects every flagged page of an eligible document", () => {
  const res = selectOcrCandidatePages({
    label: "85625B0011 - Addendum 1",
    ocrRequiredPages: [15, 2, 5, 2, 9, 11, 14, 1, 3, 4, 6, 7, 8, 10],
  });
  assert.equal(res.eligible, true);
  assert.equal(res.reason, "not_low_signal_label");
  assert.deepEqual(res.pages, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 14, 15]);
});

test("selectOcrCandidatePages is default-allow for labels that do not match the skip list", () => {
  for (const label of [
    "GI-CONS-9 Spec Book",
    "Q5.6 - EO39_Rider",
    "CEC-25-321-GI-CONS-9_Stipulations Sheet",
    "85625B0009 Standard Construction Contract",
  ]) {
    const res = selectOcrCandidatePages({ label, ocrRequiredPages: [1] });
    assert.equal(res.eligible, true, `expected ${label} to be eligible`);
  }
});

test("mergeOcrPagesIntoExtraction updates page text, ocr_attempted, and counts", () => {
  const extraction = {
    page_count: 2,
    pages_with_text: 1,
    ocr_required_pages: [2],
    pages: [
      { page_number: 1, text: "Cover page with sufficient text content.", text_length: 40, ocr_required: false, ocr_attempted: false },
      { page_number: 2, text: "", text_length: 0, ocr_required: true, ocr_attempted: false },
    ],
  };
  const { extraction: merged, ocrPagesApplied } = mergeOcrPagesIntoExtraction(extraction, {
    2: "Bid Bond: 10% of the total bid price is required under Schedule A.",
  });
  assert.equal(ocrPagesApplied, 1);
  assert.equal(merged.pages_with_text, 2);
  assert.deepEqual(merged.ocr_required_pages, []);
  assert.equal(merged.pages[1].ocr_attempted, true);
  assert.equal(merged.pages[1].ocr_required, false);
  assert.match(merged.pages[1].text, /Bid Bond: 10%/);
});

test("runSelectiveOcrOnPdf caches OCR output by SHA-256 across repeated runs", () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "selective-ocr-cache-"));
  try {
    let calls = 0;
    const extraction = {
      page_count: 1,
      pages_with_text: 0,
      ocr_required_pages: [1],
      pages: [{ page_number: 1, text: "", text_length: 0, ocr_required: true, ocr_attempted: false }],
    };
    const first = runSelectiveOcrOnPdf({
      pdfBytes: Buffer.from("%PDF-1.4 mock"),
      sha256: "a".repeat(64),
      label: "Addendum No. 1 Notice",
      extraction,
      cacheDir,
      ocrPageImpl: () => {
        calls += 1;
        return "Notice to Bidders: The bid opening is postponed to December 18, 2026 at 2:00 PM.";
      },
    });
    assert.equal(calls, 1);
    assert.equal(first.ocrPagesExecuted, 1);
    assert.equal(first.cacheHit, false);
    assert.equal(first.extraction.pages_with_text, 1);

    const second = runSelectiveOcrOnPdf({
      pdfBytes: Buffer.from("%PDF-1.4 mock"),
      sha256: "a".repeat(64),
      label: "Addendum No. 1 Notice",
      extraction,
      cacheDir,
      ocrPageImpl: () => {
        calls += 1;
        return "should not run";
      },
    });
    assert.equal(calls, 1);
    assert.equal(second.ocrPagesExecuted, 0);
    assert.equal(second.cacheHit, true);
    assert.match(second.extraction.pages[0].text, /postponed to December 18, 2026/);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

function scannedExtraction(pageCount) {
  // Same shape as the Python page extractor: flags live on the pages only.
  return {
    status: "ok",
    pages: Array.from({ length: pageCount }, (_, index) => ({
      page_number: index + 1,
      text: "",
      ocr_required: true,
      ocr_attempted: false,
    })),
  };
}

const OCR_TEXT = (page) => `Scanned solicitation page ${page} with enough readable text.`;

function withCacheDir(run) {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "selective-ocr-cache-"));
  try {
    run(cacheDir);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

function runOcr(cacheDir, pageCount, options = {}) {
  return runSelectiveOcrOnPdf({
    pdfBytes: Buffer.from("%PDF-1.4 mock"),
    sha256: "b".repeat(64),
    label: "Bid Booklet",
    extraction: scannedExtraction(pageCount),
    cacheDir,
    ocrPageImpl: ({ pageNumber }) => OCR_TEXT(pageNumber),
    ...options,
  });
}

test("runSelectiveOcrOnPdf reads page flags from extractor output without a top-level list", () => {
  withCacheDir((cacheDir) => {
    const res = runOcr(cacheDir, 2);
    assert.equal(res.ocrPagesExecuted, 2);
    assert.deepEqual(res.extraction.ocr_required_pages, []);
    assert.deepEqual(res.extraction.ocr_pending_pages, []);
  });
});

test("a page whose OCR throws is not cached and is retried on the next call", () => {
  withCacheDir((cacheDir) => {
    const first = runOcr(cacheDir, 2, {
      ocrPageImpl: ({ pageNumber }) => {
        if (pageNumber === 2) throw new Error("timeout");
        return OCR_TEXT(pageNumber);
      },
    });
    assert.deepEqual(first.ocrPagesFailed, [2]);
    assert.deepEqual(first.extraction.ocr_pending_pages, [2]);
    const cached = JSON.parse(readFileSync(path.join(cacheDir, `${"b".repeat(64)}.ocr.json`), "utf8"));
    assert.deepEqual(Object.keys(cached.pages), ["1"]);

    const second = runOcr(cacheDir, 2);
    assert.equal(second.ocrPagesExecuted, 1);
    assert.deepEqual(second.ocrPagesFailed, []);
    assert.deepEqual(second.extraction.ocr_pending_pages, []);
    assert.match(second.extraction.pages[1].text, /page 2/);
  });
});

test("an empty OCR result is cached", () => {
  withCacheDir((cacheDir) => {
    runOcr(cacheDir, 1, { ocrPageImpl: () => "" });
    const second = runOcr(cacheDir, 1, { ocrPageImpl: () => { throw new Error("should not run"); } });
    assert.equal(second.cacheHit, true);
    assert.deepEqual(second.ocrPagesFailed, []);
  });
});

test("a v1-schema OCR cache file is ignored", () => {
  withCacheDir((cacheDir) => {
    assert.equal(SELECTIVE_OCR_SCHEMA, "cityscroll.selective_ocr_cache.v2");
    writeFileSync(
      path.join(cacheDir, `${"b".repeat(64)}.ocr.json`),
      JSON.stringify({ schema: "cityscroll.selective_ocr_cache.v1", pages: { 1: "" } }),
    );
    const res = runOcr(cacheDir, 1);
    assert.equal(res.ocrPagesExecuted, 1);
    assert.match(res.extraction.pages[0].text, /page 1/);
  });
});

test("maxNewPages defers pages so repeated runs make progress", () => {
  withCacheDir((cacheDir) => {
    const first = runOcr(cacheDir, 5, { maxNewPages: 2 });
    assert.equal(first.ocrPagesExecuted, 2);
    assert.deepEqual(first.ocrPagesDeferred, [3, 4, 5]);
    assert.deepEqual(first.extraction.ocr_pending_pages, [3, 4, 5]);

    const second = runOcr(cacheDir, 5, { maxNewPages: 2 });
    assert.equal(second.ocrPagesExecuted, 2);
    assert.deepEqual(second.extraction.ocr_applied_pages, [1, 2, 3, 4]);
    assert.deepEqual(second.extraction.ocr_pending_pages, [5]);

    const third = runOcr(cacheDir, 5, { maxNewPages: 2 });
    assert.equal(third.ocrPagesExecuted, 1);
    assert.deepEqual(third.extraction.ocr_pending_pages, []);
    assert.deepEqual(third.extraction.ocr_required_pages, []);
  });
});

test("shouldContinue false defers new pages and still merges cached pages", () => {
  withCacheDir((cacheDir) => {
    runOcr(cacheDir, 3, { maxNewPages: 1 });
    const res = runOcr(cacheDir, 3, {
      shouldContinue: () => false,
      ocrPageImpl: () => { throw new Error("should not run"); },
    });
    assert.equal(res.ocrPagesExecuted, 0);
    assert.deepEqual(res.ocrPagesFailed, []);
    assert.deepEqual(res.ocrPagesDeferred, [2, 3]);
    assert.deepEqual(res.extraction.ocr_applied_pages, [1]);
    assert.match(res.extraction.pages[0].text, /page 1/);
  });
});

test("assertOcrBinariesAvailable names the missing tool", () => {
  const execImpl = (bin) => {
    if (bin.endsWith("tesseract-missing")) throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    return "version 1";
  };
  assert.throws(
    () => assertOcrBinariesAvailable({ pdftoppmBin: "pdftoppm", tesseractBin: "tesseract-missing", execImpl }),
    /tesseract/,
  );
  assert.throws(
    () => assertOcrBinariesAvailable({ pdftoppmBin: "tesseract-missing", tesseractBin: "tesseract", execImpl }),
    /pdftoppm/,
  );
  assertOcrBinariesAvailable({ pdftoppmBin: "pdftoppm", tesseractBin: "tesseract", execImpl });
});
