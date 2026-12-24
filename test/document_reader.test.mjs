import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DOCUMENT_READING_SCHEMA, readDocument, readingToExtraction } from "../warehouse/lib/document_reader.mjs";
import { SELECTIVE_OCR_SCHEMA } from "../warehouse/lib/selective_ocr.mjs";
import { pdfPageExtractorPython } from "../warehouse/lib/seqra_document_extraction.mjs";
import { textDocx, textXlsx, xlsxParts, zipFiles } from "./helpers/office_files.mjs";

const PDF = Buffer.from("%PDF-1.4 mock");
const SHA = createHash("sha256").update(PDF).digest("hex");
const LAYER_TEXT = "A page with a real text layer on it.";
const OCR_TEXT = (page) => `Scanned solicitation page ${page} with enough readable text.`;

const zipWith = (...names) => zipFiles(Object.fromEntries(names.map((name) => [name, ""])));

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
    pages_text_layer: 1, pages_ocr: 0, pages_without_text: 1, pages_ocr_pending: 0, pages_ocr_failed: 0, sheets: 0,
  });
  assert.deepEqual(res.sheets, []);
  assert.deepEqual(res.reader, { text_layer: "pdftotext 1.0", ocr: null });
  assert.equal(res.cache.text_layer, "off");
  assert.ok(Object.isFrozen(res) && Object.isFrozen(res.pages[0]) && Object.isFrozen(res.counts));
});

test("unsupported kinds say why and are never an empty ok", async () => {
  const cases = [
    [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), "doc", "legacy_office_file"],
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

test("a DOCX reading carries the tables the tier recovered, cached with the text", async () => {
  await withDir(async (cacheDir) => {
    const bytes = zipWith("word/document.xml");
    const tables = [{ index: 0, caption: null, headers: ["Species", "MBF"], rows: [["Red Oak", "91.6"]], n_rows: 1, n_cols: 2, method: "docx_tbl" }];
    let calls = 0;
    const extractDocxImpl = () => { calls += 1; return { status: "ok", reason: null, text: "Body text.", tables }; };
    const first = await readDocument({ bytes, cacheDir, extractDocxImpl });
    const second = await readDocument({ bytes, cacheDir, extractDocxImpl });
    assert.equal(calls, 1);
    assert.deepEqual(first.tables, tables);
    assert.deepEqual(second.tables, tables);
    const bare = await readDocument({ bytes, extractDocxImpl: () => ({ status: "ok", text: "Body text." }) });
    assert.deepEqual(bare.tables, []);
  });
});

test("the DOCX tier recovers native tables from the retained City Record attachment", async () => {
  const fixture = path.join(import.meta.dirname, "../warehouse/fixtures/attachment_binaries/37470-cannonsville.docx");
  const res = await readDocument({ bytes: readFileSync(fixture) });
  assert.equal(res.status, "ok");
  assert.equal(res.kind, "docx");
  assert.match(res.pages[0].text, /187 MBF/);
  assert.equal(res.tables.length, 2);
  assert.deepEqual(res.tables[0].headers.slice(0, 2), ["Species", "Sawtimber (MBF)"]);
  assert.equal(res.tables[0].rows[0][0], "Red Oak");
  assert.equal(res.tables[1].headers[0], "Stand");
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

const sheet = (index, name, rows, extra = {}) => ({
  index,
  name,
  hidden: false,
  row_count: rows.length,
  column_count: Math.max(0, ...rows.map((row) => row.length)),
  rows,
  truncated: false,
  ...extra,
});
const xlsxResult = (...sheets) => () => ({ status: "ok", reason: null, sheets });
const XLSX = zipWith("xl/workbook.xml");

test("a workbook reads as one page of cells per sheet, hidden sheets included", async () => {
  const res = await readDocument({
    bytes: XLSX,
    extractXlsxImpl: xlsxResult(
      sheet(1, "Bid Schedule", [["Item", "Unit price"], ["Concrete", "12.50"]]),
      sheet(2, "Rates", [["", "7"]], { hidden: true }),
    ),
  });
  assert.deepEqual([res.kind, res.status, res.reason, res.page_count], ["xlsx", "ok", null, 2]);
  assert.deepEqual(res.pages, [
    { page_number: 1, text: "Item\tUnit price\nConcrete\t12.50", method: "xlsx_cells", ocr_required: false },
    { page_number: 2, text: "\t7", method: "xlsx_cells", ocr_required: false },
  ]);
  assert.deepEqual(res.sheets.map(({ index, name, hidden, row_count, column_count }) => [index, name, hidden, row_count, column_count]), [
    [1, "Bid Schedule", false, 2, 2], [2, "Rates", true, 1, 2],
  ]);
  assert.equal(res.counts.sheets, 2);
  // Sheets are not pages, so they are not added to any page count.
  assert.deepEqual([res.counts.pages_text_layer, res.counts.pages_without_text], [0, 0]);
  assert.ok(Object.isFrozen(res.sheets[0].rows[0]));
});

test("a cut sheet is partial, and a workbook that yields nothing is failed", async () => {
  const cut = await readDocument({ bytes: XLSX, extractXlsxImpl: xlsxResult(sheet(1, "A", [["1"]], { truncated: true })) });
  assert.deepEqual([cut.status, cut.reason], ["partial", "sheet_truncated"]);
  for (const reason of ["workbook_has_no_cells", "unpacked_size_exceeded"]) {
    const res = await readDocument({ bytes: XLSX, extractXlsxImpl: () => ({ status: "extract_failed", reason, sheets: [] }) });
    assert.deepEqual([res.status, res.reason, res.pages.length, res.counts.sheets], ["failed", reason, 0, 0]);
  }
});

test("workbook cells are cached by file hash; a corrupt or foreign entry is a miss; a failure is not kept", async () => {
  await withDir(async (cacheDir) => {
    let calls = 0;
    const extractXlsxImpl = () => { calls += 1; return xlsxResult(sheet(1, "A", [["1"]]))(); };
    const go = () => readDocument({ bytes: XLSX, cacheDir, extractXlsxImpl });
    const first = await go();
    const second = await go();
    assert.deepEqual([first.cache.text_layer, second.cache.text_layer, calls], ["miss", "hit", 1]);
    assert.deepEqual(second.sheets, first.sheets);
    const file = path.join(cacheDir, "xlsx", `${first.sha256}.json`);
    assert.deepEqual(readdirSync(path.dirname(file)), [path.basename(file)]);
    const entry = JSON.parse(readFileSync(file, "utf8"));
    for (const [body, discarded] of [["{", 1], [JSON.stringify({ ...entry, sha256: "f".repeat(64) }), 0], [JSON.stringify({ ...entry, tier: "docx" }), 0], [JSON.stringify({ ...entry, extractor: "xlsx_cells.py.v0" }), 0]]) {
      writeFileSync(file, body);
      const again = await go();
      assert.deepEqual([again.cache.text_layer, again.cache.files_discarded], ["miss", discarded]);
    }
    assert.equal(calls, 5);
  });
  await withDir(async (cacheDir) => {
    await readDocument({ bytes: XLSX, cacheDir, extractXlsxImpl: () => ({ status: "extract_failed", reason: "x", sheets: [] }) });
    assert.deepEqual(readdirSync(cacheDir), []);
  });
});

const XLSX_SCRIPT = path.join(import.meta.dirname, "../warehouse/lib/xlsx_cells.py");

test("a real workbook reads end to end: strings, formula results, positions, hidden sheet", async () => {
  const bytes = zipFiles(xlsxParts([
    {
      name: "Bid Schedule",
      data: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Unit &amp; price</t></is></c></row>'
        + '<row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3"><v>0012.50</v></c><c r="C3"><f>B3*2</f><v>25</v></c>'
        + '<c r="D3" t="str"><f>A3</f><v>text</v></c><c r="F3" s="4"/></row><row r="9" s="1"><c r="A9"/></row>',
    },
    { name: "Internal", state: "hidden", data: '<row r="1"><c r="A1"><v>1E-3</v></c></row>' },
    { name: "Blank", data: "" },
  ], { sharedStrings: ["<t>Item</t>", "<r><t>Con</t></r><r><t>crete</t></r><rPh><t>x</t></rPh>"] }));
  const res = await readDocument({ bytes });
  assert.deepEqual([res.kind, res.status, res.reason], ["xlsx", "ok", null]);
  assert.deepEqual(res.sheets, [
    sheet(1, "Bid Schedule", [["Item", "", "Unit & price"], [], ["Concrete", "0012.50", "25", "text"]]),
    sheet(2, "Internal", [["1E-3"]], { hidden: true }),
    sheet(3, "Blank", []),
  ]);
  assert.equal(res.pages[2].text, "");
});

test("a workbook preserves pure leading-zero style masks on numeric cells", async () => {
  const parts = {
    ...xlsxParts([
      {
        name: "Funding",
        data: '<row r="1"><c r="A1" s="1" t="n"><v>12345678</v></c><c r="B1" s="0" t="n"><v>12345678</v></c></row>',
      },
    ]),
    "xl/styles.xml": '<?xml version="1.0" encoding="UTF-8"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<numFmts count="1"><numFmt numFmtId="164" formatCode="000000000"/></numFmts>'
      + '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs>'
      + "</styleSheet>",
  };
  const res = await readDocument({ bytes: zipFiles(parts) });
  assert.deepEqual([res.kind, res.status, res.reason], ["xlsx", "ok", null]);
  assert.deepEqual(res.sheets[0].rows, [["012345678", "12345678"]]);
});

test("the workbook script refuses empty, oversized, entity-declaring and damaged files with a reason", async () => {
  const one = [{ name: "A", data: '<row r="1"><c r="A1"><v>1</v></c></row>' }];
  const parts = xlsxParts(one);
  const cases = [
    [zipFiles(xlsxParts([{ name: "A", data: '<row r="1"><c r="A1" s="1"/></row>' }])), /^workbook_has_no_cells$/],
    [zipFiles(parts, { declaredSizes: { "xl/worksheets/sheet1.xml": 300 * 1024 * 1024 } }), /^unpacked_size_exceeded$/],
    [zipFiles({ ...parts, "xl/worksheets/sheet1.xml": `<!DOCTYPE w [<!ENTITY e SYSTEM "file:///etc/hosts">]>${parts["xl/worksheets/sheet1.xml"].replace("<v>1</v>", "<v>&e;</v>")}` }), /^document_type_declaration$/],
    [zipFiles(xlsxParts([{ name: "A", data: '<row r="1"><c r="A1" t="s"><v>7</v></c></row>' }])), /^workbook_unreadable:/],
    [zipFiles(xlsxParts([{ name: "A", data: '<row r="1"><c r="ZZZZZ1"><v>7</v></c></row>' }])), /^workbook_unreadable:/],
  ];
  for (const [bytes, reason] of cases) {
    const res = await readDocument({ bytes });
    assert.equal(res.status, "failed");
    assert.match(res.reason, reason);
  }
});

test("each workbook limit marks the sheet it cut, and blank rows past a limit cut nothing", () => {
  const run = (sheets, ...args) => JSON.parse(execFileSync(pdfPageExtractorPython(), [XLSX_SCRIPT, ...args], { input: zipFiles(xlsxParts(sheets)) }));
  const cell = (ref) => `<c r="${ref}"><v>1</v></c>`;
  const three = { name: "A", data: `<row r="1">${cell("A1")}${cell("B1")}${cell("C1")}</row><row r="2">${cell("A2")}</row><row r="3">${cell("A3")}</row>` };
  const shape = (result) => result.sheets.map((item) => [item.row_count, item.column_count, item.truncated]);
  assert.deepEqual(shape(run([three])), [[3, 3, false]]);
  assert.deepEqual(shape(run([three], "--max-rows", "2")), [[2, 3, true]]);
  assert.deepEqual(shape(run([three], "--max-cells-per-row", "2")), [[3, 2, true]]);
  assert.deepEqual(shape(run([three, three], "--max-cells", "8")), [[3, 3, false], [0, 0, true]]);
  const padded = { name: "A", data: `<row r="1">${cell("A1")}<c r="F1" s="1"/></row><row r="900"><c r="A900" s="1"/></row>` };
  assert.deepEqual(shape(run([padded], "--max-rows", "2", "--max-cells-per-row", "2")), [[1, 1, false]]);
  assert.equal(run([three], "--max-unpacked-bytes", "10").reason, "unpacked_size_exceeded");
});

test("a Word file that unpacks too large is refused before it is parsed", async () => {
  const name = "word/document.xml";
  const good = await readDocument({ bytes: textDocx(["Body text."]) });
  assert.deepEqual([good.status, good.pages[0].text], ["ok", "Body text."]);
  const bytes = zipFiles({ [name]: "<x/>" }, { declaredSizes: { [name]: 300 * 1024 * 1024 } });
  const res = await readDocument({ bytes });
  assert.deepEqual([res.status, res.reason], ["failed", "docx_unpacked_size_exceeded"]);
});

test("the read command prints sheet summaries, and the cells only with --text", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "bid.xlsx");
    writeFileSync(file, textXlsx([{ name: "Prices", rows: [["Item", "42"]] }]));
    const run = (...args) => {
      const res = spawnSync(process.execPath, [path.join(import.meta.dirname, "../tools/read_document.mjs"), file, ...args], { encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };
    assert.deepEqual(run().sheets, [{ index: 1, name: "Prices", hidden: false, row_count: 1, column_count: 2, truncated: false }]);
    assert.equal(run().pages[0].text, undefined);
    assert.deepEqual(run("--text").sheets[0].rows, [["Item", "42"]]);
  });
});

test("an OCR cache written before the reader existed is reused, failures included", async () => {
  await withDir(async (cacheDir) => {
    mkdirSync(path.join(cacheDir, "ocr"));
    writeFileSync(path.join(cacheDir, "ocr", `${SHA}.ocr.json`), `${JSON.stringify({
      schema: SELECTIVE_OCR_SCHEMA, sha256: SHA, pages: { 1: OCR_TEXT(1) }, failed_attempts: { 2: 3 },
    }, null, 2)}\n`);
    const res = await read([true, true], { cacheDir, ocr: { mode: "flagged" }, ocrPageImpl: forbidden });
    assert.deepEqual([res.cache.ocr_pages_run, res.cache.ocr_pages_reused], [0, 1]);
    assert.deepEqual(res.pages.map((p) => p.method), ["ocr", "none"]);
    assert.deepEqual([res.ocr_applied_pages, res.ocr_pending_pages, res.ocr_given_up_pages], [[1], [], [2]]);
    // A page nobody will try again is still an unread page.
    assert.deepEqual([res.status, res.reason], ["partial", "ocr_pages_given_up"]);
  });
});

test("OCR keeps what the text layer had and says which pages it changed", async () => {
  const pages = [
    { page_number: 1, text: LAYER_TEXT, ocr_required: false },
    { page_number: 2, text: "Attachment A", ocr_required: true },
    { page_number: 3, text: "", ocr_required: true },
    { page_number: 4, text: "", ocr_required: true },
  ];
  const res = await read([], {
    ocr: { mode: "flagged" },
    extractPdfImpl: () => ({ status: "ok", pdf_library: "pdftotext 1.0", pages }),
    ocrPageImpl: ({ pageNumber }) => {
      if (pageNumber === 4) throw new Error("timeout");
      return pageNumber === 3 ? "" : OCR_TEXT(2);
    },
  });
  assert.deepEqual(readingToExtraction(res), {
    status: "ok",
    reason: null,
    method: "pdf_text_layer_per_page",
    pdf_library: "pdftotext 1.0",
    pages: [
      { page_number: 1, text: LAYER_TEXT, ocr_required: false, ocr_attempted: false },
      { page_number: 2, text: `Attachment A\n${OCR_TEXT(2)}`, ocr_required: false, ocr_attempted: true, text_layer_text: "Attachment A", text_length: `Attachment A\n${OCR_TEXT(2)}`.length },
      { page_number: 3, text: "", ocr_required: true, ocr_attempted: true },
      { page_number: 4, text: "", ocr_required: true, ocr_attempted: false },
    ],
    ocr_applied_pages: [2],
    ocr_pending_pages: [4],
    ocr_label_skipped: false,
  });
  assert.equal(res.cache.ocr_pages_reused, 0);
});

test("a reading becomes the extraction its kind calls for", async () => {
  const skipped = await read([true], { label: "Site Photos", ocr: { mode: "flagged", skipLowSignalLabels: true }, ocrPageImpl: forbidden });
  assert.equal(readingToExtraction(skipped).ocr_label_skipped, true);
  const bad = readingToExtraction(await readDocument({ bytes: Buffer.from("plain words") }));
  assert.deepEqual(bad, { status: "extract_failed", reason: "unknown_signature", pages: [] });
  const word = readingToExtraction(await readDocument({ bytes: zipWith("word/document.xml"), extractDocxImpl: () => ({ status: "ok", text: `${"a".repeat(50_000)}…` }) }));
  assert.deepEqual([word.method, word.text_truncated, "pdf_library" in word], ["docx_xml", true, false]);
  const book = readingToExtraction(await readDocument({ bytes: XLSX, extractXlsxImpl: xlsxResult(sheet(1, "A", [["1"]], { truncated: true })) }));
  assert.equal(book.status, "ok");
  assert.deepEqual(book.sheets, [{ index: 1, name: "A", hidden: false, row_count: 1, column_count: 1, truncated: true }]);
});

test("a text layer read by another library version is not kept under this one", async () => {
  await withDir(async (cacheDir) => {
    const res = await read([false], { cacheDir, pdfLibraryVersion: "pdftotext 0.9" });
    assert.equal(res.reader.text_layer, "pdftotext 1.0");
    assert.deepEqual(readdirSync(cacheDir), []);
  });
});

test("a PDF reading can retain the publisher text order of the original Poppler extraction", async (t) => {
  if (spawnSync("pdftotext", ["-v"]).error?.code === "ENOENT") return t.skip("Poppler unavailable");
  const fixture = path.join(import.meta.dirname, "fixtures/document-reader-conformance/text-two-pages.pdf");
  const expected = execFileSync("pdftotext", [fixture, "-"], { encoding: "utf8" });
  await withDir(async (cacheDir) => {
    const bytes = readFileSync(fixture);
    const layout = await readDocument({ bytes, cacheDir });
    const content = await readDocument({ bytes, cacheDir, pdfTextMode: "poppler_reading_order" });
    const raw = content.pages.map((page) => page.layout_text).join("\f") + (content.layout_ends_with_form_feed ? "\f" : "");
    assert.equal(raw, expected);
    assert.equal(layout.cache.text_layer, "miss");
    assert.equal(content.cache.text_layer, "miss");
    assert.equal((await readDocument({ bytes, cacheDir, pdfTextMode: "poppler_reading_order" })).cache.text_layer, "hit");
  });
});
