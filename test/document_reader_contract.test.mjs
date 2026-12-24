import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DOCUMENT_READER_CONTRACT,
  DOCUMENT_READING_SCHEMA,
  validateDocumentReading,
  validateReaderModule,
  validateReaderStatus,
} from "../warehouse/lib/document_reader_contract.mjs";
import { DOCUMENT_READING_SCHEMA as READER_SCHEMA } from "../warehouse/lib/document_reader.mjs";
import { conformanceReadDocument } from "./helpers/document_reader_stand_in.mjs";
import { readingFromPageTexts } from "./helpers/document_reader_stand_in.mjs";

const FIXTURES = path.join(import.meta.dirname, "fixtures/document-reader-conformance");
const PDF = Buffer.from("%PDF-1.4 mock");
const LAYER = "A page with a real text layer on it.";
const scanned = (page) => `Scanned page ${page} with enough readable text.`;

/** A stand-in reading of a PDF whose flagged pages have no text layer. */
function readPdf(flags, options = {}) {
  const mode = options.ocr?.mode ?? "flagged";
  const skipped = Boolean(options.ocr?.skipLowSignalLabels && options.label);
  let left = options.ocr?.maxNewPages ?? flags.length;
  const pending = [];
  const pages = flags.map((flagged, index) => {
    if (!flagged) return { text: LAYER, method: "text_layer", ocr_required: false, layout_text: `${LAYER}\n` };
    if (mode !== "flagged" || left <= 0) {
      if (mode === "flagged") pending.push(index + 1);
      return { text: "", method: "none", ocr_required: true, layout_text: "" };
    }
    left -= 1;
    return { text: scanned(index + 1), method: "ocr", ocr_required: true, ocr_attempted: true, text_layer_text: "", layout_text: "" };
  });
  return readingFromPageTexts({
    sha256: createHash("sha256").update(PDF).digest("hex"),
    bytes: PDF.length,
    pages,
    status: pending.length || skipped ? "partial" : (flags.length ? "ok" : "failed"),
    reason: !flags.length ? "extract_failed" : (skipped ? "label_skipped" : (pending.length ? "ocr_pending" : null)),
    ocrPending: pending,
    pagesOcrPending: pending.length,
    ocrLabelSkipped: skipped,
    textLayer: "library 1.0",
    ocr: "stand-in-ocr",
  });
}

const sheet = (rows, extra = {}) => ({
  index: 1, name: "A", hidden: false, row_count: rows.length, column_count: Math.max(0, ...rows.map((row) => row.length)), rows, truncated: false, ...extra,
});
const readBook = (...sheets) => {
  const normalized = sheets.map((item, index) => ({ ...item, index: index + 1 }));
  return readingFromPageTexts({
    sha256: "cd".repeat(32), bytes: 32, kind: "xlsx", textLayer: null,
    pages: normalized.map((item) => ({ text: item.rows.map((row) => row.join("\t")).join("\n"), method: "xlsx_cells", ocr_required: false })),
    sheets: normalized,
    status: normalized.some((item) => item.truncated) ? "partial" : "ok",
    reason: normalized.some((item) => item.truncated) ? "sheet_truncated" : null,
  });
};
const readWord = (text) => readingFromPageTexts({
  sha256: "ef".repeat(32), bytes: text.length, kind: "docx", pages: [text],
  status: text.endsWith("…") ? "partial" : "ok", reason: text.endsWith("…") ? "text_truncated" : null, textLayer: null,
});

test("the contract owns the reading schema and the entry point re-exports it", () => {
  assert.equal(DOCUMENT_READER_CONTRACT, "cityscroll.document_reader.v1");
  assert.equal(DOCUMENT_READING_SCHEMA, "cityscroll.document_reading.v1");
  assert.equal(READER_SCHEMA, DOCUMENT_READING_SCHEMA);
});

test("every outcome the built-in reader can report is a valid reading", async () => {
  const readings = {
    "text and OCR": readPdf([false, true]),
    "OCR off": readPdf([false, true], { ocr: { mode: "off" } }),
    "page budget spent": readPdf([true, true], { ocr: { mode: "flagged", maxNewPages: 1 } }),
    "failed page": readPdf([true, false, true], { ocr: { mode: "off" } }),
    "blank scan": readPdf([true], { ocr: { mode: "off" } }),
    "short OCR text": readPdf([true]),
    "skipped by label": readPdf([true], { ocr: { mode: "off" } }),
    "failed PDF": readPdf([]),
    word: readWord("Body text."),
    "cut Word file": await readWord(`${"a".repeat(50_000)}…`),
    workbook: await readBook(sheet([["a", "b"], [], ["", "1"]]), { ...sheet([]), index: 2 }),
    "cut workbook": await readBook(sheet([["a"]], { truncated: true })),
    unsupported: readingFromPageTexts({ sha256: "a".repeat(64), bytes: 11, kind: "unknown", status: "unsupported", reason: "unknown_signature", pages: [] }),
    legacy: readingFromPageTexts({ sha256: "b".repeat(64), bytes: 4, kind: "doc", status: "unsupported", reason: "legacy_office_file", pages: [] }),
  };
  for (const [name, reading] of Object.entries(readings)) {
    assert.deepEqual(validateDocumentReading(reading), [], name);
    assert.deepEqual(validateDocumentReading(JSON.parse(JSON.stringify(reading))), [], `${name} after JSON`);
  }
});

test("a page OCR gave up is valid as partial, given up and not pending", () => {
  const reading = readingFromPageTexts({
    sha256: "ab".repeat(32), bytes: 8, status: "partial", reason: "ocr_given_up",
    pages: [
      { text: "", method: "none", ocr_required: true, layout_text: "" },
      { text: LAYER, method: "text_layer", ocr_required: false, layout_text: LAYER },
    ],
    ocrGivenUp: [1], pagesOcrFailed: 1, textLayer: "library 1.0", ocr: null,
  });
  assert.deepEqual(validateDocumentReading(reading), []);
  assert.deepEqual([reading.counts.pages_ocr_failed, reading.ocr_pending_pages, reading.ocr_given_up_pages], [1, [], [1]]);
});

test("stand-in readings of the conformance fixtures are valid against their bytes", async () => {
  const names = ["text-two-pages.pdf", "scanned-page.pdf", "mixed-text-and-scan.pdf", "truncated.pdf", "document.docx", "workbook.xlsx", "plain-text.txt", "legacy-office.doc"];
  for (const name of names) {
    const bytes = readFileSync(path.join(FIXTURES, name));
    assert.deepEqual(validateDocumentReading(await conformanceReadDocument({ bytes, sha256: null, ocr: { mode: "off" } }), { bytes }), [], name);
  }
});

test("each malformed field is named in a problem", async () => {
  const base = {
    pdf: await readPdf([false, true]),
    pending: await readPdf([true, true], { ocr: { mode: "flagged", maxNewPages: 1 } }),
    skipped: await readPdf([true], { label: "Photos", ocr: { mode: "flagged", skipLowSignalLabels: true } }),
    failed: await readPdf([]),
    word: await readWord("Body text."),
    book: await readBook(sheet([["a", "b"], ["c"]])),
    unsupported: readingFromPageTexts({ sha256: "a".repeat(64), bytes: 11, kind: "unknown", status: "unsupported", reason: "unknown_signature", pages: [] }),
  };
  const cases = [
    ["pdf", (r) => { r.schema = "other.v1"; }, /^schema /],
    ["pdf", (r) => { r.sha256 = r.sha256.toUpperCase(); }, /^sha256 /],
    ["pdf", (r) => { r.sha256 = null; }, /^sha256 /],
    ["pdf", (r) => { r.bytes = "13"; }, /^bytes /],
    ["pdf", (r) => { r.kind = "html"; }, /^kind /],
    ["pdf", (r) => { r.status = "done"; }, /^status /],
    ["pdf", (r) => { r.kind = "unknown"; }, /^status .*unsupported/],
    ["pdf", (r) => { r.reason = 4; }, /^reason /],
    ["pdf", (r) => { r.reason = "odd"; }, /^reason /],
    ["pdf", (r) => { delete r.reason; }, /^reason /],
    ["failed", (r) => { r.reason = null; }, /^reason /],
    ["unsupported", (r) => { r.reason = ""; }, /^reason /],
    ["pdf", (r) => { r.page_count = 1; }, /^page_count /],
    ["pdf", (r) => { r.pages = null; }, /^pages /],
    ["pdf", (r) => { r.pages = []; r.page_count = 0; }, /^pages /],
    ["pdf", (r) => { r.pages[1] = null; }, /^pages\[1\] /],
    ["pdf", (r) => { r.pages[1].page_number = 3; }, /^pages\[1\]\.page_number /],
    ["pdf", (r) => { r.pages[0].text = null; }, /^pages\[0\]\.text /],
    ["pdf", (r) => { r.pages[0].text = ""; }, /^pages\[0\]\.text /],
    ["pdf", (r) => { r.pages[0].method = "guess"; }, /^pages\[0\]\.method /],
    ["pdf", (r) => { r.pages[0].method = "docx_xml"; }, /^pages\[0\]\.method /],
    ["pdf", (r) => { r.pages[0].method = "none"; }, /^pages\[0\]\.method /],
    ["pdf", (r) => { r.pages[0].ocr_required = "no"; }, /^pages\[0\]\.ocr_required /],
    ["pdf", (r) => { r.pages[0].ocr_required = true; }, /^pages\[0\]\.ocr_required /],
    ["pdf", (r) => { delete r.pages[0].ocr_attempted; }, /^pages\[0\]\.ocr_attempted /],
    ["pdf", (r) => { r.pages[1].ocr_attempted = false; }, /^pages\[1\]\.ocr_attempted /],
    ["pdf", (r) => { delete r.pages[0].layout_text; }, /^pages\[0\]\.layout_text /],
    ["pdf", (r) => { delete r.pages[1].text_layer_text; }, /^pages\[1\]\.text_layer_text /],
    ["pdf", (r) => { r.ocr_applied_pages = []; }, /^ocr_applied_pages /],
    ["pdf", (r) => { r.ocr_applied_pages = [1, 2]; }, /^ocr_applied_pages /],
    ["pdf", (r) => { r.ocr_applied_pages = "2"; }, /^ocr_applied_pages /],
    ["pending", (r) => { r.ocr_pending_pages = [9]; }, /^ocr_pending_pages /],
    ["pending", (r) => { r.ocr_pending_pages = [1]; }, /^ocr_pending_pages /],
    ["pending", (r) => { r.ocr_given_up_pages = [2]; }, /^ocr_given_up_pages /],
    ["pending", (r) => { r.status = "ok"; r.reason = null; }, /^status .*partial/],
    ["pending", (r) => { r.reason = null; }, /^reason /],
    ["pending", (r) => { r.counts.pages_ocr_pending = 0; }, /^counts\.pages_ocr_pending /],
    ["pending", (r) => { r.counts.pages_ocr_failed = 2; }, /^counts\.pages_ocr_/],
    ["skipped", (r) => { r.ocr_label_skipped = "yes"; }, /^ocr_label_skipped /],
    ["skipped", (r) => { r.reason = null; }, /^reason /],
    ["pdf", (r) => { r.ocr_label_skipped = true; r.reason = "label"; }, /^ocr_label_skipped /],
    ["pdf", (r) => { r.counts = null; }, /^counts /],
    ["pdf", (r) => { r.counts.pages_text_layer = 2; }, /^counts\.pages_text_layer /],
    ["pdf", (r) => { r.counts.pages_ocr = 0; }, /^counts\.pages_ocr /],
    ["pdf", (r) => { r.counts.pages_without_text = 1; }, /^counts\.pages_without_text /],
    ["pdf", (r) => { r.counts.sheets = 1; }, /^counts\.sheets /],
    ["pdf", (r) => { r.reader = "x"; }, /^reader /],
    ["pdf", (r) => { r.reader.text_layer = 7; }, /^reader\.text_layer /],
    ["pdf", (r) => { delete r.reader.ocr; }, /^reader\.ocr /],
    ["pdf", (r) => { r.layout_ends_with_form_feed = null; }, /^layout_ends_with_form_feed /],
    ["pdf", (r) => { r.cache = undefined; }, /^cache /],
    ["pdf", (r) => { r.cache.text_layer = "warm"; }, /^cache\.text_layer /],
    ["pdf", (r) => { r.cache.ocr_pages_run = -1; }, /^cache\.ocr_pages_run /],
    ["pdf", (r) => { r.sheets = null; }, /^sheets /],
    ["pdf", (r) => { r.sheets = [sheet([["a"]])]; r.counts.sheets = 1; }, /^sheets /],
    ["word", (r) => { r.pages[0].ocr_required = true; }, /^pages\[0\]\.ocr_required /],
    ["book", (r) => { r.sheets = []; r.counts.sheets = 0; }, /^sheets /],
    ["book", (r) => { r.sheets[0] = 1; }, /^sheets\[0\] /],
    ["book", (r) => { r.sheets[0].index = 2; }, /^sheets\[0\]\.index /],
    ["book", (r) => { r.sheets[0].name = null; }, /^sheets\[0\]\.name /],
    ["book", (r) => { r.sheets[0].hidden = 0; }, /^sheets\[0\]\.hidden /],
    ["book", (r) => { r.sheets[0].row_count = 3; }, /^sheets\[0\]\.row_count /],
    ["book", (r) => { r.sheets[0].column_count = 1; }, /^sheets\[0\]\.column_count /],
    ["book", (r) => { r.sheets[0].rows = {}; }, /^sheets\[0\]\.rows /],
    ["book", (r) => { r.sheets[0].rows[1] = [5]; }, /^sheets\[0\]\.rows /],
    ["book", (r) => { r.sheets[0].truncated = true; }, /^status .*partial/],
    ["book", (r) => { r.sheets[0].truncated = "no"; }, /^sheets\[0\]\.truncated /],
    ["book", (r) => { r.pages[0].text = "a b"; }, /^pages\[0\]\.text /],
    ["failed", (r) => { r.pages = [{ page_number: 1, text: "x", method: "text_layer", ocr_required: false }]; r.page_count = 1; }, /^pages /],
  ];
  for (const [name, damage, expected] of cases) {
    const reading = structuredClone(base[name]);
    damage(reading);
    const problems = validateDocumentReading(reading);
    assert.ok(problems.some((problem) => expected.test(problem)), `${name} ${damage}: ${JSON.stringify(problems)}`);
  }
  for (const value of [null, undefined, "text", [], {}]) assert.notEqual(validateDocumentReading(value).length, 0);
});

test("a reading of other bytes is rejected when the bytes are given", async () => {
  const reading = await readPdf([false]);
  assert.deepEqual(validateDocumentReading(reading, { bytes: PDF }), []);
  const problems = validateDocumentReading(reading, { bytes: Buffer.from("%PDF-1.4 other") });
  assert.match(problems.join("\n"), /^sha256 .*\nbytes /);
});

test("what another implementation may vary is only checked for type", async () => {
  const reading = structuredClone(await readPdf([false, true]));
  reading.reader = { text_layer: "another library 9", ocr: "another engine" };
  reading.cache = { text_layer: "hit", ocr_pages_reused: 40, ocr_pages_run: 0, files_discarded: 2 };
  reading.pages[0].confidence = 0.9;
  assert.deepEqual(validateDocumentReading(reading), []);
});

test("a reader module needs the contract string, an identity, readDocument and readerStatus", () => {
  const good = { DOCUMENT_READER_CONTRACT, readerIdentity: { name: "stub", version: "1" }, readDocument() {}, readerStatus() {} };
  assert.deepEqual(validateReaderModule(good), []);
  for (const [change, expected] of [
    [{ DOCUMENT_READER_CONTRACT: "cityscroll.document_reader.v2" }, /DOCUMENT_READER_CONTRACT .*v1.*v2/],
    [{ DOCUMENT_READER_CONTRACT: undefined }, /DOCUMENT_READER_CONTRACT/],
    [{ readerIdentity: undefined }, /readerIdentity/],
    [{ readerIdentity: { name: "", version: "1" } }, /readerIdentity\.name/],
    [{ readerIdentity: { name: "stub", version: 1 } }, /readerIdentity\.version/],
    [{ readDocument: null }, /readDocument/],
    [{ readerStatus: undefined }, /readerStatus must be a function/],
  ]) {
    const problems = validateReaderModule({ ...good, ...change });
    assert.equal(problems.length, 1);
    assert.match(problems[0], expected);
  }
  assert.notEqual(validateReaderModule(null).length, 0);
});

test("a reader status names a text-layer engine and an OCR engine or null", () => {
  assert.deepEqual(validateReaderStatus({ text_layer: "library 1.2", ocr: null }), []);
  assert.deepEqual(validateReaderStatus({ text_layer: "unavailable", ocr: "engine 5" }), []);
  for (const [status, expected] of [
    [null, /must return/],
    [{ text_layer: "", ocr: null }, /text_layer/],
    [{ text_layer: "library 1.2" }, /ocr/],
    [{ text_layer: "library 1.2", ocr: "" }, /ocr/],
  ]) {
    const problems = validateReaderStatus(status);
    assert.equal(problems.length, 1);
    assert.match(problems[0], expected);
  }
});
