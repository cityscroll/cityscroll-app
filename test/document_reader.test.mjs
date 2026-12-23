import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DOCUMENT_READING_SCHEMA, readDocument } from "../warehouse/lib/document_reader.mjs";

const PDF = Buffer.from("%PDF-1.4 mock");
const SHA = createHash("sha256").update(PDF).digest("hex");
const LAYER_TEXT = "A page with a real text layer on it.";
const OCR_TEXT = (page) => `Scanned solicitation page ${page} with enough readable text.`;

/** Minimal ZIP with empty entries: local headers, central directory, end record. */
function zipWith(...names) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Extractor double: `flags[i]` true means page i+1 has no text layer. */
function extractor(flags, counter = { calls: 0 }) {
  return () => {
    counter.calls += 1;
    return {
      status: "ok",
      reason: null,
      pdf_library: "pdftotext 1.0",
      pages: flags.map((flagged, index) => ({
        page_number: index + 1,
        text: flagged ? "" : LAYER_TEXT,
        ocr_required: flagged,
      })),
    };
  };
}

async function withDir(run) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "document-reader-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function read(flags, options = {}) {
  return readDocument({
    bytes: PDF,
    extractPdfImpl: extractor(flags),
    pdfLibraryVersion: "pdftotext 1.0",
    ocrPageImpl: ({ pageNumber }) => OCR_TEXT(pageNumber),
    ...options,
  });
}

const forbidden = () => { throw new Error("should not run"); };

test("a given sha256 that does not match the bytes throws", async () => {
  await assert.rejects(read([false], { sha256: "0".repeat(64) }), /sha256/);
});

test("a text-layer PDF reads as ok with a frozen result", async () => {
  const res = await read([false, true], { sha256: SHA });
  assert.equal(res.schema, DOCUMENT_READING_SCHEMA);
  assert.equal(res.sha256, SHA);
  assert.equal(res.bytes, PDF.length);
  assert.equal(res.kind, "pdf");
  assert.equal(res.status, "ok");
  assert.equal(res.page_count, 2);
  assert.deepEqual(res.pages.map((p) => [p.method, p.ocr_required]), [["text_layer", false], ["none", true]]);
  assert.deepEqual(res.counts, {
    pages_text_layer: 1, pages_ocr: 0, pages_without_text: 1, pages_ocr_pending: 0, pages_ocr_failed: 0,
  });
  assert.deepEqual(res.reader, { text_layer: "pdftotext 1.0", ocr: null });
  assert.equal(res.cache.text_layer, "off");
  assert.ok(Object.isFrozen(res) && Object.isFrozen(res.pages[0]) && Object.isFrozen(res.counts));
});

test("unsupported kinds say why and are never an empty ok", async () => {
  const cases = [
    [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), "doc", "legacy_doc"],
    [zipWith("[Content_Types].xml", "xl/workbook.xml"), "xlsx", "spreadsheet"],
    [zipWith("readme.txt"), "unknown", "unknown_signature"],
    [Buffer.from("plain words"), "unknown", "unknown_signature"],
    [Buffer.alloc(0), "unknown", "unknown_signature"],
  ];
  for (const [bytes, kind, reason] of cases) {
    const res = await readDocument({ bytes, fileName: "a.pdf", extractPdfImpl: forbidden, extractDocxImpl: forbidden });
    assert.deepEqual([res.kind, res.status, res.reason, res.pages.length], [kind, "unsupported", reason, 0]);
  }
});

test("DOCX reads as one page, is cached, and truncation is partial", async () => {
  await withDir(async (cacheDir) => {
    const bytes = zipWith("word/document.xml");
    let calls = 0;
    const extractDocxImpl = () => { calls += 1; return { status: "ok", reason: null, text: "Body text." }; };
    const first = await readDocument({ bytes, cacheDir, extractDocxImpl });
    const second = await readDocument({ bytes, cacheDir, extractDocxImpl });
    assert.equal(calls, 1);
    assert.deepEqual([first.kind, first.status, first.page_count], ["docx", "ok", 1]);
    assert.deepEqual(first.pages[0], { page_number: 1, text: "Body text.", method: "docx_xml", ocr_required: false });
    assert.equal(first.counts.pages_text_layer, 1);
    assert.equal(first.reader.text_layer, "docx_xml");
    assert.deepEqual([first.cache.text_layer, second.cache.text_layer], ["miss", "hit"]);

    const cut = await readDocument({ bytes, extractDocxImpl: () => ({ status: "ok", text: `${"a".repeat(50_000)}…` }) });
    assert.deepEqual([cut.status, cut.reason], ["partial", "text_truncated"]);
    const bad = await readDocument({ bytes, extractDocxImpl: () => ({ status: "extract_failed", reason: "docx_empty_text", text: "" }) });
    assert.deepEqual([bad.status, bad.reason, bad.pages.length], ["failed", "docx_empty_text", 0]);
  });
});

test("the second read takes the text layer from cache; a new library version does not", async () => {
  await withDir(async (cacheDir) => {
    const counter = { calls: 0 };
    const options = { cacheDir, extractPdfImpl: extractor([false], counter) };
    const first = await read([false], options);
    const second = await read([false], options);
    assert.equal(counter.calls, 1);
    assert.deepEqual([first.cache.text_layer, second.cache.text_layer], ["miss", "hit"]);
    const upgraded = await read([false], { ...options, pdfLibraryVersion: "pdftotext 2.0" });
    assert.equal(counter.calls, 2);
    assert.equal(upgraded.cache.text_layer, "miss");
  });
});

test("a failed or skipped extraction is failed and not cached", async () => {
  for (const [status, reason] of [["extract_failed", "pdf_open_error:X"], ["skipped", "pdf_lib_unavailable"]]) {
    await withDir(async (cacheDir) => {
      let calls = 0;
      const extractPdfImpl = () => { calls += 1; return { status, reason, pages: [] }; };
      const first = await read([], { cacheDir, extractPdfImpl });
      await read([], { cacheDir, extractPdfImpl });
      assert.deepEqual([first.status, first.reason, first.page_count], ["failed", reason, 0]);
      assert.equal(calls, 2);
      assert.deepEqual(readdirSync(cacheDir), []);
    });
  }
});

test("an ok extraction with no pages is failed", async () => {
  const res = await read([]);
  assert.deepEqual([res.status, res.reason], ["failed", "pdf_no_pages"]);
});

test("a text-only read does not stop a later OCR read", async () => {
  await withDir(async (cacheDir) => {
    const counter = { calls: 0 };
    const options = { cacheDir, extractPdfImpl: extractor([false, true], counter) };
    const off = await read([], { ...options, ocrPageImpl: forbidden });
    assert.equal(off.counts.pages_without_text, 1);
    const flagged = await read([], { ...options, ocr: { mode: "flagged" } });
    assert.equal(counter.calls, 1);
    assert.equal(flagged.cache.text_layer, "hit");
    assert.equal(flagged.cache.ocr_pages_run, 1);
    assert.deepEqual([flagged.pages[1].method, flagged.pages[1].ocr_required], ["ocr", false]);
    assert.match(flagged.pages[1].text, /page 2/);
    assert.equal(flagged.reader.ocr, "selective_ocr.v2");
    // And the OCR read does not leak into a later text-only read.
    const again = await read([], options);
    assert.equal(again.pages[1].method, "none");
  });
});

test("an OCR page budget leaves the document partial and the next call finishes it", async () => {
  await withDir(async (cacheDir) => {
    const seen = [];
    const options = {
      cacheDir,
      ocr: { mode: "flagged", maxNewPages: 2 },
      ocrPageImpl: ({ pageNumber }) => { seen.push(pageNumber); return OCR_TEXT(pageNumber); },
    };
    const first = await read([true, true, true], options);
    assert.equal(first.status, "partial");
    assert.equal(first.counts.pages_ocr_pending, 1);
    assert.deepEqual([first.pages[2].method, first.pages[2].ocr_required], ["none", true]);
    const second = await read([true, true, true], options);
    assert.equal(second.status, "ok");
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual([second.cache.ocr_pages_reused, second.cache.ocr_pages_run], [2, 1]);
    assert.equal(second.counts.pages_ocr, 3);
  });
});

test("a failed OCR page is retried on the next call", async () => {
  await withDir(async (cacheDir) => {
    const first = await read([true, true], {
      cacheDir,
      ocr: { mode: "flagged" },
      ocrPageImpl: ({ pageNumber }) => {
        if (pageNumber === 2) throw new Error("timeout");
        return OCR_TEXT(pageNumber);
      },
    });
    assert.deepEqual([first.status, first.counts.pages_ocr_failed], ["partial", 1]);
    const second = await read([true, true], { cacheDir, ocr: { mode: "flagged" } });
    assert.deepEqual([second.status, second.cache.ocr_pages_run, second.cache.ocr_pages_reused], ["ok", 1, 1]);
  });
});

test("finished OCR pages are on disk before the next page starts", async () => {
  await withDir(async (cacheDir) => {
    await read([true, true], {
      cacheDir,
      ocr: { mode: "flagged" },
      ocrPageImpl: ({ pageNumber }) => {
        if (pageNumber === 2) {
          const saved = JSON.parse(readFileSync(path.join(cacheDir, "ocr", `${SHA}.ocr.json`), "utf8"));
          assert.deepEqual(Object.keys(saved.pages), ["1"]);
        }
        return OCR_TEXT(pageNumber);
      },
    });
    assert.deepEqual(readdirSync(path.join(cacheDir, "ocr")), [`${SHA}.ocr.json`]);
  });
});

test("a blank page read by OCR stays without text and is not pending", async () => {
  const res = await read([true], { ocr: { mode: "flagged" }, ocrPageImpl: () => "" });
  assert.deepEqual([res.status, res.pages[0].method, res.pages[0].ocr_required], ["ok", "none", true]);
  assert.equal(res.counts.pages_ocr_pending, 0);
});

test("labels are skipped only when asked", async () => {
  const label = "Asbestos drawings";
  const read1 = await read([true], { label, ocr: { mode: "flagged" } });
  assert.equal(read1.pages[0].method, "ocr");
  const skipped = await read([true], { label, ocr: { mode: "flagged", skipLowSignalLabels: true }, ocrPageImpl: forbidden });
  assert.deepEqual([skipped.status, skipped.reason, skipped.pages[0].method], ["ok", "ocr_skipped_low_signal_label", "none"]);
});

test("without cacheDir nothing is left on disk", async () => {
  await withDir(async (dir) => {
    const before = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
      const res = await read([true], { ocr: { mode: "flagged" } });
      assert.equal(res.pages[0].method, "ocr");
      assert.equal(res.cache.text_layer, "off");
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    assert.deepEqual(readdirSync(dir), []);
  });
});

test("corrupt or mismatched cache files are misses", async () => {
  await withDir(async (cacheDir) => {
    const options = { cacheDir, ocr: { mode: "flagged" } };
    await read([true], options);
    const layerDir = path.join(cacheDir, "text-layer");
    const layerFile = path.join(layerDir, readdirSync(layerDir)[0]);
    const ocrFile = path.join(cacheDir, "ocr", `${SHA}.ocr.json`);
    const layer = JSON.parse(readFileSync(layerFile, "utf8"));
    const ocr = JSON.parse(readFileSync(ocrFile, "utf8"));
    for (const [layerBody, ocrBody] of [
      ["{not json", "{not json"],
      [JSON.stringify({ ...layer, sha256: "f".repeat(64) }), JSON.stringify({ ...ocr, sha256: "f".repeat(64) })],
      [JSON.stringify({ ...layer, schema: "other.v0" }), JSON.stringify({ ...ocr, schema: "other.v0" })],
    ]) {
      writeFileSync(layerFile, layerBody);
      writeFileSync(ocrFile, ocrBody);
      const res = await read([true], options);
      assert.deepEqual([res.cache.text_layer, res.cache.ocr_pages_run, res.cache.ocr_pages_reused], ["miss", 1, 0]);
    }
  });
});
