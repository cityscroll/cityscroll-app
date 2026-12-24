import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { attachmentTextFromReading } from "../warehouse/lib/attachment_document_read.mjs";
import {
  bindCorpusHandoff,
  canonicalJson,
  collectRetainedReading,
  createCorpusSpool,
  offerObservation,
  publicHandoffReport,
  receiptsVerified,
  reconcileCorpusHandoff,
  resetCorpusHandoff,
  sha256Hex,
  summarizeSpool,
} from "../warehouse/lib/document_corpus_handoff.mjs";

const CASES = JSON.parse(readFileSync(new URL("./fixtures/document-reader-conformance/cases.json", import.meta.url), "utf8"));
const PARKS = JSON.parse(readFileSync(
  new URL("./fixtures/procurement_documents_publication/procurement_documents/rfx-37728.json", import.meta.url),
  "utf8",
));

const RECEIPTS = {
  census: {
    schema: "cityscroll.document_corpus_source_census.v1",
    status: "verified",
    input_digest: "a".repeat(64),
    revision: "fixture",
  },
  reader: {
    schema: "cityscroll.document_reader_compatibility.v1",
    status: "verified",
    conformance_digest: "b".repeat(64),
    reader: { name: "fixture", version: "1" },
  },
};

function caseById(id) {
  return CASES.cases.find((entry) => entry.id === id);
}

function readingFromCase(entry) {
  const document = CASES.documents[entry.document];
  const pages = entry.expect.pages.map((page) => {
    const method = page.methods[0];
    const text = page.empty ? "" : (page.words || []).join(" ");
    return {
      page_number: page.page_number,
      method,
      text,
      layout_text: method === "text_layer" ? text : "",
      ocr_required: page.ocr_required === true,
      ocr_attempted: method === "ocr",
    };
  });
  return {
    kind: "pdf",
    status: entry.expect.status,
    reason: null,
    sha256: document.sha256,
    bytes: document.bytes,
    pages,
    reader: { name: "conformance-fixture", version: "1" },
    pdf_text_mode: "layout",
  };
}

test("retained Parks book is one reading with two appearances and unresolved scan pages", () => {
  const started = performance.now();
  const book = PARKS.rows.find((row) => row.page_count === 237);
  assert.equal(book.sha256.length, 64);
  assert.deepEqual(book.ocr_required_pages, [65, 66]);
  const spool = createCorpusSpool();
  let downloads = 0;
  const links = [
    {
      source_record: book.document_id,
      url: book.official_url,
      vintage: book.acquired_at,
      access: book.access_mode,
      family: "passport_bid",
    },
    {
      source_record: PARKS.subject.epin,
      url: PARKS.subject.navigator_url,
      vintage: PARKS.subject.observed_at,
      access: "anonymous-direct-http",
      family: "passport_bid",
    },
  ];
  const first = collectRetainedReading({
    spool,
    book: { ...book, reader: { name: "retained-sample", version: "1" } },
    links,
    download: () => { downloads += 1; },
  });
  const second = collectRetainedReading({
    spool,
    book: { ...book, reader: { name: "retained-sample", version: "1" } },
    links,
    download: () => { downloads += 1; },
  });
  assert.equal(first.downloads, 1);
  assert.equal(second.downloads, 0);
  assert.equal(downloads, 1);
  const summary = summarizeSpool(spool);
  assert.equal(summary.readings, 1);
  assert.equal(summary.appearances, 2);
  assert.equal(summary.page_references, 237);
  assert.deepEqual(summary.unresolved_pages, [65, 66]);
  const reading = [...spool.readings.values()][0];
  assert.equal(reading.envelope.units.find((unit) => unit.number === 65).ocr_text, "");
  assert.equal(reading.envelope.units.find((unit) => unit.number === 1).native_text, "page 1");
  const inputDigest = sha256Hex(canonicalJson({
    book: book.sha256,
    pages: book.page_count,
    unresolved: book.ocr_required_pages,
  }));
  const receipt = {
    input_digest: inputDigest,
    counts: summary,
    elapsed_ms: performance.now() - started,
    peak_rss_kib: Math.round(process.memoryUsage().rss / 1024),
    differences: [],
  };
  assert.match(receipt.input_digest, /^[a-f0-9]{64}$/);
  assert.equal(receipt.differences.length, 0);
  assert.ok(receipt.elapsed_ms >= 0);
});

test("conformance cases keep native and OCR text on their own pages", () => {
  const off = readingFromCase(caseById("mixed-pdf-with-ocr-off"));
  const on = readingFromCase(caseById("mixed-pdf-with-ocr-on"));
  const spool = createCorpusSpool();
  offerObservation(spool, off, { source_record: "mixed-off", url: "https://example.test/mixed", family: "conformance", mode: "layout" });
  offerObservation(spool, on, { source_record: "mixed-on", url: "https://example.test/mixed", family: "conformance", mode: "flagged" });
  const readings = [...spool.readings.values()];
  assert.equal(readings.length, 2);
  const offUnits = readings.find((item) => item.envelope.mode === "layout").envelope.units;
  const onUnits = readings.find((item) => item.envelope.mode === "flagged").envelope.units;
  assert.match(offUnits[0].native_text, /ALPHA/);
  assert.equal(offUnits[1].method, "none");
  assert.equal(offUnits[1].ocr_text, "");
  assert.doesNotMatch(JSON.stringify(offUnits), /TIGER/);
  assert.match(onUnits[0].native_text, /ALPHA/);
  assert.equal(onUnits[1].method, "ocr");
  assert.match(onUnits[1].ocr_text, /TIGER/);
  assert.equal(onUnits[0].ocr_text, "");
});

test("boundaries keep truncation, hidden cells, backpressure and uncorroborated dates", () => {
  const long = "A".repeat(50_010);
  const reading = {
    kind: "pdf",
    status: "ok",
    sha256: "c".repeat(64),
    pages: [{ page_number: 1, method: "text_layer", text: long, layout_text: long, ocr_required: false, ocr_attempted: false }],
    reader: { name: "fixture", version: "1" },
  };
  const capped = attachmentTextFromReading(reading, { kind: "pdf" });
  assert.ok(capped.text.endsWith("…"));
  assert.ok(capped.text.length < long.length);
  const spool = createCorpusSpool({ limit: 1 });
  const offered = offerObservation(spool, reading, { source_record: "notice-1", family: "city_record_bid", mode: "layout" });
  assert.equal(offered.recorded, true);
  assert.equal([...spool.readings.values()][0].envelope.units[0].native_text, long);

  const hidden = {
    kind: "xlsx",
    status: "ok",
    sha256: "d".repeat(64),
    pages: [],
    sheets: [{ name: "Secret", hidden: true, rows: [[{ value: "hidden-cell", hidden: true }]] }],
    reader: { name: "fixture", version: "1" },
  };
  const sheets = createCorpusSpool();
  offerObservation(sheets, hidden, { source_record: "sheet", family: "land_filing", mode: "cells" });
  assert.equal([...sheets.readings.values()][0].envelope.units[0].native_text, "");
  assert.ok([...sheets.readings.values()][0].envelope.coverage_loss.some((item) => item.reason === "hidden_cells_withheld"));
  offerObservation(spool, hidden, { source_record: "sheet", family: "land_filing", mode: "cells" });
  assert.equal(spool.readings.size, 1);
  assert.equal(spool.refused, 1);
  const notice = { status: "ok", handoff: null };
  notice.handoff = offerObservation(spool, hidden, { source_record: "sheet", family: "land_filing", mode: "cells" });
  assert.equal(notice.status, "ok");
  assert.equal(notice.handoff.reason, "spool_backpressure");
  assert.doesNotMatch(JSON.stringify(publicHandoffReport(summarizeSpool(spool))), /hidden-cell|notice-1|example\.test/);

  const floating = createCorpusSpool();
  const scan = {
    kind: "pdf",
    status: "ok",
    sha256: "e".repeat(64),
    pages: [
      { method: "ocr", text: "Meeting on January 2, 2026", ocr_attempted: true },
      { page_number: 1, method: "text_layer", text: "native", layout_text: "native", ocr_required: false, ocr_attempted: false },
    ],
    reader: { name: "fixture", version: "1" },
  };
  const result = offerObservation(floating, scan, { source_record: "scan", family: "board_minutes", mode: "flagged" });
  assert.ok(result.coverage_loss.some((item) => item.reason === "floating_ocr"));
  const envelope = [...floating.readings.values()][0].envelope;
  assert.equal(envelope.units.length, 1);
  assert.equal(envelope.units[0].number, 1);
  assert.equal("dates" in envelope, false);
  assert.doesNotMatch(envelope.units[0].native_text, /January/);
  const report = publicHandoffReport({ ...summarizeSpool(floating), active: true, coverage_loss: envelope.coverage_loss });
  assert.deepEqual(report.reasons, ["floating_ocr"]);
  assert.equal(JSON.stringify(report).includes("/"), false);
  assert.equal(JSON.stringify(report).includes("@"), false);
});

test("unverified receipts keep the prior spool and verified receipts allow recording", () => {
  const prior = createCorpusSpool();
  offerObservation(prior, {
    kind: "pdf",
    status: "ok",
    sha256: "f".repeat(64),
    pages: [{ page_number: 1, method: "text_layer", text: "kept", layout_text: "kept", ocr_required: false, ocr_attempted: false }],
    reader: { name: "fixture", version: "1" },
  }, { source_record: "prior", family: "passport_bid", mode: "layout" });
  const failed = reconcileCorpusHandoff({ receipts: { census: { status: "missing" } }, prior });
  assert.equal(failed.active, false);
  assert.equal(failed.retained_prior, true);
  assert.equal(failed.coverage_loss[0].reason, "receipts_unverified");
  assert.equal(receiptsVerified(RECEIPTS), true);
  const ready = reconcileCorpusHandoff({ receipts: RECEIPTS, prior });
  assert.equal(ready.active, true);
  assert.equal(ready.retained_prior, false);
  const bound = bindCorpusHandoff({ spool: prior, receipts: RECEIPTS, active: true });
  assert.equal(bound.active, true);
  resetCorpusHandoff();
});

test("input digest of the conformance fixture is stable", () => {
  const bytes = readFileSync(new URL("./fixtures/document-reader-conformance/cases.json", import.meta.url));
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest, sha256Hex(bytes));
});
