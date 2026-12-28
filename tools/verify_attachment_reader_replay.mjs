#!/usr/bin/env node
/** Replay the previous attachment extractors and the shared reader on frozen inputs. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertAttachmentOcrReady, attachmentTablesFromReading, attachmentTextFromReading, readAttachmentDocument } from "../warehouse/lib/attachment_document_read.mjs";
import { runExtractor } from "../test/helpers/attachment_tables_runner.mjs";
import { pdfPageExtractorPython } from "../warehouse/lib/seqra_document_extraction.mjs";

const root = resolve(import.meta.dirname, "..");
const incumbent = "a227fd238638ee47b879ea2e5590729f99da7170";
const inputs = [
  ["warehouse/fixtures/attachment_binaries/37470-cannonsville.docx", "4e39ebd56dac97fc1e6487636a7579b7383c945c8deecf88358f2296a3b3ef90", "docx"],
  ["test/fixtures/document-reader-conformance/text-two-pages.pdf", "f165e990ddb36150e0e16ef50a6a7e5182e225846c298fa8a6ed13efb8ff01aa", "pdf"],
  ["test/fixtures/document-reader-conformance/mixed-text-and-scan.pdf", "f0a27911b2fef9f02beb59c520268dc779657c19d5230f724938eee73f61fb0d", "pdf"],
  ["test/fixtures/document-reader-conformance/scanned-page.pdf", "cd43f9cfcc525f473f768d3b1c249c0d5ac9ed65880fcb0eb608802d6a257a7b", "pdf"],
];

await assertAttachmentOcrReady();
const started = performance.now();
const stage = mkdtempSync(join(tmpdir(), "attachment-reader-replay-"));
try {
  for (const tier of ["text", "tables"]) {
    const file = `attachment_${tier}_extract.py`;
    const source = execFileSync("git", ["show", `${incumbent}:warehouse/lib/${file}`], {
      cwd: root,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    writeFileSync(join(stage, file), source);
  }
  const readBefore = (tier, kind, bytes) => JSON.parse(execFileSync(
    pdfPageExtractorPython(),
    [join(stage, `attachment_${tier}_extract.py`), "--kind", kind],
    { input: bytes },
  ));
  const outcomes = [];
  let preserved = 0;
  for (const [file, hash, kind] of inputs) {
    const bytes = readFileSync(join(root, file));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, file);
    const beforeText = readBefore("text", kind, bytes);
    const beforeTables = readBefore("tables", kind, bytes);
    assert.notEqual(beforeText.reason, "pdf_lib_unavailable", "The incumbent PDF replay requires pypdf.");
    const reading = await readAttachmentDocument(bytes, { ocr: { mode: "flagged" }, cacheDir: stage });
    const afterText = attachmentTextFromReading(reading, { kind });
    const afterTables = attachmentTablesFromReading(reading, { kind, extractPdfTables: runExtractor });
    if (beforeText.status === "ok") {
      const retained = Object.fromEntries(Object.keys(beforeText).map((field) => [field, afterText[field]]));
      assert.equal(JSON.stringify(retained), JSON.stringify(beforeText), file);
      preserved += 1;
    }
    assert.deepEqual(afterTables, beforeTables, file);
    if (beforeText.status !== "ok") {
      assert.equal(afterText.status, "read_from_scan", file);
      assert.deepEqual(afterText.ocr_pages, [1], file);
    }
    outcomes.push({
      file,
      bytes: bytes.length,
      sha256: hash,
      corpus: kind === "docx" ? "retained City Record publication" : "synthetic PDF",
      pages: reading.page_count,
      text_before: beforeText.status,
      text_before_reason: beforeText.reason,
      text_after: afterText.status,
      ocr_pages: reading.ocr_applied_pages,
      tables: afterTables.tables.length,
    });
  }
  console.log(JSON.stringify({
    schema: "cityscroll.attachment_reader_replay.v1",
    pilot_method: "pinned-replay",
    command: "node tools/verify_attachment_reader_replay.mjs",
    incumbent,
    outcomes,
    already_read_text_payloads_compared: preserved,
    table_payloads_compared: outcomes.length,
    differences_in_preserved_payloads: 0,
    elapsed_ms: Math.round(performance.now() - started),
    verdict: "pass",
    coverage: "One retained publisher file and three synthetic PDFs. Publisher availability and live scan prevalence were outside the replay.",
  }, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
