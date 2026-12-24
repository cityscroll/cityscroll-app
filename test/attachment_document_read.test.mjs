import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { runWithDocumentReader } from "../warehouse/lib/document_reader.mjs";
import {
  attachmentTablesFromReading,
  attachmentTextFromReading,
  readAttachmentDocument,
  textLayerLinesFromReading,
} from "../warehouse/lib/attachment_document_read.mjs";
import * as fixtureOfficeReader from "./helpers/fixture_office_reader.mjs";
import {
  publicAttachmentTextFields,
  stampAttachmentText,
} from "../warehouse/lib/attachment_text.mjs";

import { runExtractor } from "../warehouse/scripts/attachment_tables.mjs";
import { stampAttachmentTables } from "../warehouse/lib/attachment_tables.mjs";

const fixtureDocx = new URL(
  "../warehouse/fixtures/attachment_binaries/37470-cannonsville.docx",
  import.meta.url,
);
const lookup = JSON.parse(readFileSync(new URL("../site/data/attachment_metadata_lookup.json", import.meta.url), "utf8"));

const page = (page_number, text, method, ocr_required = false) => ({
  page_number, text, method, ocr_required, ocr_attempted: method === "ocr",
});
const reading = (over = {}) => ({
  schema: "cityscroll.document_reading.v1",
  status: "ok",
  reason: null,
  kind: "pdf",
  pages: [],
  tables: [],
  ocr_applied_pages: [],
  ocr_pending_pages: [],
  reader: { text_layer: "pdftotext 1.0", ocr: null },
  ...over,
});

test("the retained DOCX reads through the document reader with identical text", async () => {
  const bytes = readFileSync(fixtureDocx);
  const res = await runWithDocumentReader(fixtureOfficeReader, () => readAttachmentDocument(bytes));
  assert.equal(res.status, "ok");
  const extract = attachmentTextFromReading(res, { kind: "docx" });
  assert.equal(extract.status, "ok");
  assert.equal(extract.method, "docx_xml");
  assert.match(extract.text, /187 MBF/);
  assert.match(extract.text, /Cannonsville watershed basin/);
  assert.equal(extract.text_source, undefined);
  const tables = attachmentTablesFromReading(res, { kind: "docx" });
  assert.equal(tables.status, "ok");
  assert.equal(tables.method, "docx_tbl");
  assert.equal(tables.tables.length, 2);
  assert.deepEqual(tables.tables[0].headers.slice(0, 2), ["Species", "Sawtimber (MBF)"]);
  assert.equal(tables.tables[0].rows[0][0], "Red Oak");
  assert.equal(tables.tables[1].headers[0], "Stand");
  // Digest of the complete table payload emitted by the original City Record fixture run.
  const stamped = stampAttachmentTables({ title: "Cannonsville.docx" }, tables);
  assert.equal(createHash("sha256").update(JSON.stringify(stamped.extracted_tables)).digest("hex"),
    "049013e37213104d4602d6b192ef10924f6201872a9b528eae8aaf371d823455");
});

test("the new read path reproduces the published cannonsville row byte-for-byte", async () => {
  const published = lookup.notices["20240515016"][0];
  assert.equal(published.document_id, "37470");
  const bytes = readFileSync(fixtureDocx);
  const res = await runWithDocumentReader(fixtureOfficeReader, () => readAttachmentDocument(bytes));
  const stamped = stampAttachmentText(
    {
      request_id: "20240515016",
      document_id: "37470",
      title: published.title,
      url: published.url,
      content_type: published.content_type,
      bytes: published.bytes,
      source: "portal",
    },
    { ...attachmentTextFromReading(res, { kind: "docx" }), extracted_at: published.text_extracted_at },
  );
  for (const field of ["text_status", "text_reason", "text_method", "text_chars", "text_preview", "extracted_text", "text_extracted_at"]) {
    assert.deepEqual(stamped[field], published[field], field);
  }
  assert.equal("text_source" in stamped, false, "text-layer rows gain no scan fields");
  assert.equal("ocr_text" in stamped, false);
});

test("a scan-only PDF is read from the scan and marked, never merged silently", () => {
  const res = reading({
    status: "ok",
    pages: [page(1, "", "ocr", true), page(2, "", "ocr", true)],
    ocr_applied_pages: [1, 2],
  });
  res.pages[0].text = "NOTICE OF ADOPTION of a rule about waste zones.";
  res.pages[1].text = "Section two of the scanned rule.";
  const extract = attachmentTextFromReading(res, { kind: "pdf" });
  assert.equal(extract.status, "read_from_scan");
  assert.equal(extract.text_source, "ocr");
  assert.deepEqual(extract.ocr_pages, [1, 2]);
  assert.match(extract.ocr_text, /NOTICE OF ADOPTION/);
  assert.equal(extract.text, "");

  const stamped = stampAttachmentText({ request_id: "1", document_id: "2" }, extract);
  assert.equal(stamped.text_status, "read_from_scan");
  assert.equal(stamped.text_source, "ocr");
  assert.equal(stamped.extracted_text, null);
  assert.match(stamped.ocr_text, /NOTICE OF ADOPTION/);
  assert.deepEqual(stamped.ocr_pages, [1, 2]);

  const publicFields = publicAttachmentTextFields(stamped);
  assert.equal(publicFields.text_status, "read_from_scan");
  assert.equal(publicFields.text_source, "ocr");
  assert.match(publicFields.ocr_text, /waste zones/);
  assert.deepEqual(publicFields.ocr_pages, [1, 2]);
  assert.equal(publicFields.extracted_text, undefined, "OCR text never poses as text-layer text");
});

test("a mixed reading keeps text-layer text primary and names the OCR pages", () => {
  const res = reading({
    pages: [page(1, "Layer text page one.", "text_layer"), page(2, "Scan-only page text.", "ocr", true)],
    ocr_applied_pages: [2],
  });
  const extract = attachmentTextFromReading(res, { kind: "pdf" });
  assert.equal(extract.status, "ok");
  assert.equal(extract.method, "pdf_text");
  assert.equal(extract.text, "Layer text page one.");
  assert.equal(extract.text_source, "text_layer");
  assert.equal(extract.ocr_text, "Scan-only page text.");
  assert.deepEqual(extract.ocr_pages, [2]);
  const stamped = stampAttachmentText({ request_id: "1", document_id: "2" }, extract);
  assert.equal(stamped.text_status, "ok");
  assert.equal(stamped.extracted_text, "Layer text page one.");
  assert.equal(stamped.text_source, "text_layer");
  assert.equal(stamped.ocr_text, "Scan-only page text.");
});

test("unreadable and unsupported documents keep the family's existing reasons", () => {
  const cases = [
    [reading({ kind: "docx", status: "failed", reason: "docx_empty_text" }), "docx", "extract_failed", "docx_empty_text", "ok", "no_tables"],
    [reading({ kind: "docx", status: "failed", reason: "docx_unpacked_size_exceeded" }), "docx", "extract_failed", "docx_unpacked_size_exceeded", "extract_failed", "docx_unpacked_size_exceeded"],
    [reading({ kind: "unknown", status: "unsupported", reason: "unknown_signature" }), "docx", "extract_failed", "docx_not_zip", "extract_failed", "docx_not_zip"],
    [reading({ kind: "unknown", status: "unsupported", reason: "unknown_signature" }), "pdf", "extract_failed", "pdf_error:unknown_signature", "extract_failed", "pdf_error:unknown_signature"],
    [reading({ kind: "unknown", status: "unsupported", reason: "unknown_signature" }), "unknown_high_value", "skipped", "not_text_class", "skipped", "not_text_class"],
    [reading({ kind: "doc", status: "unsupported", reason: "legacy_office_file" }), "doc", "skipped", "legacy_doc_unsupported", "skipped", "legacy_doc_unsupported"],
    [reading({ kind: "pdf", status: "failed", reason: "pdf_lib_unavailable" }), "pdf", "skipped", "pdf_lib_unavailable", "skipped", "pdf_lib_unavailable"],
    [reading({ kind: "pdf", pages: [page(1, "", "none", true)] }), "pdf", "extract_failed", "pdf_empty_text", "ok", "pdf_empty_text_or_image_only"],
    [reading({ kind: "pdf", status: "partial", reason: "ocr_pages_given_up", pages: [page(1, "", "none", true)] }), "pdf", "extract_failed", "ocr_pages_given_up", "ok", "pdf_empty_text_or_image_only"],
  ];
  for (const [res, kind, status, reason, tablesStatus, tablesReason] of cases) {
    const extract = attachmentTextFromReading(res, { kind });
    assert.deepEqual([extract.status, extract.reason], [status, reason], `${kind}:${reason}`);
    const tables = attachmentTablesFromReading(res, { kind, extractPdfTables: () => ({ status: "ok", reason: null, tables: [], method: "pdf_text_layer_rows" }) });
    assert.deepEqual([tables.status, tables.reason], [tablesStatus, tablesReason], `tables ${kind}:${reason}`);
  }
});

test("PDF tables recover rows from reader text-layer lines only", () => {
  const res = reading({
    pages: [
      page(1, "Species  Sawtimber (MBF)\nRed Oak  91.6\nSugar Maple  40.1\n\nplain prose line", "text_layer"),
      { ...page(2, "ignored scan text", "ocr", true), text_layer_text: "" },
    ],
    ocr_applied_pages: [2],
  });
  const lines = textLayerLinesFromReading(res);
  assert.deepEqual(lines, ["Species  Sawtimber (MBF)", "Red Oak  91.6", "Sugar Maple  40.1", "plain prose line"]);
  const tables = attachmentTablesFromReading(res, { kind: "pdf", extractPdfTables: runExtractor });
  assert.equal(tables.status, "ok");
  assert.equal(tables.method, "pdf_text_layer_rows");
  assert.equal(tables.tables.length, 1);
  assert.deepEqual(tables.tables[0].headers, ["Species", "Sawtimber (MBF)"]);
  assert.deepEqual(tables.tables[0].rows[0], ["Red Oak", "91.6"]);
});

test("a PDF with no text-layer lines reports the honest no-text reason", () => {
  const res = reading({ pages: [page(1, "", "ocr", true)], ocr_applied_pages: [1] });
  res.pages[0].text = "scan text is not a text layer";
  res.pages[0].text_layer_text = "";
  const tables = attachmentTablesFromReading(res, { kind: "pdf", extractPdfTables: runExtractor });
  assert.equal(tables.status, "ok");
  assert.equal(tables.reason, "pdf_empty_text_or_image_only");
  assert.deepEqual(tables.tables, []);
});

test("T1 keeps the original PDF method and document-wide text cleanup", () => {
  const res = reading({
    pages: [
      { ...page(1, "First line", "text_layer"), layout_text: "  First   line  \n" },
      { ...page(2, "Second page", "none", true), layout_text: "  Second  page" },
    ],
  });
  assert.deepEqual(attachmentTextFromReading(res, { kind: "pdf" }), {
    status: "ok", reason: null, method: "pdf_text", text: "First line\n\n Second page",
  });
});

test("the shared OCR budget counts failed attempts against the run cap", async () => {
  const { createAttachmentOcrBudget } = await import("../warehouse/lib/attachment_document_read.mjs");
  const budget = createAttachmentOcrBudget({ perRun: 3, perDocument: 3 });
  budget.note({ cache: { ocr_pages_run: 1 }, counts: { pages_ocr_failed: 2 } });
  assert.equal(budget.ocrOptions().maxNewPages, 0);
});

test("a scan that OCR could not read names the empty OCR outcome", () => {
  const res = reading({ pages: [{ ...page(1, "", "none", true), ocr_attempted: true }] });
  assert.deepEqual(attachmentTextFromReading(res, { kind: "pdf" }), {
    status: "extract_failed", reason: "ocr_no_usable_text", text: "",
  });
});
