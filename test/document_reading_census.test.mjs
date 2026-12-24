import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runWithDocumentReader } from "../warehouse/lib/document_reader.mjs";
import { censusDirectory, summarizeReadings } from "../tools/document_reading_census.mjs";
import * as fixtureOfficeReader from "./helpers/fixture_office_reader.mjs";

const page = (method, ocr_required = false, text = method === "none" ? "" : "words") => (
  { method, ocr_required, text }
);
const reading = (file, kind, status, pages, extra = {}) => ({
  file,
  sha256: file,
  kind,
  status,
  reason: null,
  page_count: pages.length,
  pages,
  counts: {
    pages_text_layer: pages.filter((p) => p.method === "text_layer" || p.method === "docx_xml").length,
    pages_ocr: pages.filter((p) => p.method === "ocr").length,
    pages_without_text: pages.filter((p) => p.method === "none").length,
    sheets: pages.filter((p) => p.method === "xlsx_cells").length,
  },
  ...extra,
});

test("summarizeReadings adds up a mixed set", () => {
  const summary = summarizeReadings([
    reading("a.pdf", "pdf", "ok", [page("text_layer"), page("none", true)]),
    reading("b.pdf", "pdf", "partial", [page("ocr"), page("none", true), page("none", true)]),
    reading("c.docx", "docx", "ok", [page("docx_xml")]),
    reading("d.doc", "doc", "unsupported", [], { reason: "legacy_office_file" }),
    reading("e.pdf", "pdf", "failed", [], { reason: "pdf_lib_unavailable" }),
    reading("f.pdf", "pdf", "ok", [page("none", true)]),
    reading("g.xlsx", "xlsx", "ok", [page("xlsx_cells"), page("xlsx_cells", false, "")]),
  ]);
  assert.deepEqual(summary, {
    documents: 7,
    by_kind: { doc: 1, docx: 1, pdf: 4, xlsx: 1 },
    by_status: { failed: 1, ok: 4, partial: 1, unsupported: 1 },
    pages: 7,
    sheets: 2,
    pages_text_layer: 2,
    pages_ocr: 1,
    pages_without_text: 4,
    documents_without_any_text: 1,
    documents_with_flagged_pages: 3,
    unsupported: [{ file: "d.doc", kind: "doc", reason: "legacy_office_file" }],
    failed: [{ file: "e.pdf", reason: "pdf_lib_unavailable" }],
    largest_flagged: [
      { file: "b.pdf", sha256: "b.pdf", flagged_pages: 3, page_count: 3 },
      { file: "a.pdf", sha256: "a.pdf", flagged_pages: 1, page_count: 2 },
      { file: "f.pdf", sha256: "f.pdf", flagged_pages: 1, page_count: 1 },
    ],
  });
});

test("largest_flagged keeps ten", () => {
  const many = Array.from({ length: 12 }, (_, i) => reading(`${i}.pdf`, "pdf", "ok", [page("none", true)]));
  assert.equal(summarizeReadings(many).largest_flagged.length, 10);
});

test("the census walks regular files in order, skips symlinks, reports relative paths", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "document-census-"));
  try {
    const dir = path.join(root, "family");
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    writeFileSync(path.join(dir, "sub", "z.bin"), "nothing");
    writeFileSync(path.join(dir, "a.bin"), "nothing else");
    writeFileSync(path.join(root, "outside.bin"), "outside");
    symlinkSync(path.join(root, "outside.bin"), path.join(dir, "link.bin"));
    symlinkSync(root, path.join(dir, "loop"));
    const beats = [];
    const report = await runWithDocumentReader(fixtureOfficeReader, () => censusDirectory({
      family: "sample",
      dir,
      now: () => new Date("2026-01-01T00:00:00Z"),
      heartbeat: (line) => beats.push(line),
    }));
    assert.equal(report.schema, "cityscroll.document_reading_census.v1");
    assert.equal(report.family, "sample");
    assert.equal(report.generated_at, "2026-01-01T00:00:00.000Z");
    assert.equal(report.documents, 2);
    assert.deepEqual(report.unsupported.map((row) => row.file), ["a.bin", "sub/z.bin"]);
    assert.deepEqual(beats, []);
    for (let i = 0; i < 24; i += 1) writeFileSync(path.join(dir, `n${i}.bin`), "x");
    await runWithDocumentReader(fixtureOfficeReader, () => censusDirectory({
      family: "sample",
      dir,
      heartbeat: (line) => beats.push(line),
    }));
    assert.equal(beats.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
