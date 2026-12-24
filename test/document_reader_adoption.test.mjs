import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  checkInventory,
  checkSettled,
  readBaseRegister,
  scanTrackedSources,
} from "../tools/document_reader_adoption.mjs";

const root = resolve(import.meta.dirname, "..");
const register = JSON.parse(readFileSync(join(root, "architecture/document-reader-adoption.json"), "utf8"));

test("the adoption register matches every tracked direct reader", () => {
  assert.deepEqual(checkInventory(register, scanTrackedSources(root)), []);
});

test("nothing is left to move and the register only shrinks", () => {
  assert.deepEqual(checkSettled(register, readBaseRegister(root)), []);
});

test("the report groups reads and migration counts by family", () => {
  const output = execFileSync(process.execPath, ["tools/document_reader_adoption.mjs", "--report"], {
    cwd: root, encoding: "utf8",
  });
  assert.match(output, /^MTA plan holders: \d+ \(\d+ stays\)$/m);
  assert.ok(output.includes(`Total: ${register.entries.length} entries, none to move`));
});

test("tracked source scanning identifies read operations and assigns them to their routines", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "document-reader-adoption-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", fixture, ...args]);
  git("init", "-q");
  const write = (file, body) => {
    const path = join(fixture, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  };
  const command = 'export const read = (bytes) => spawnSync("pdftotext", ["-", "-"], { input: bytes });';
  for (const file of [
    "test/example.mjs", "worker/test/foo.mjs", "warehouse/fixtures/demo.py", "docs/sample.mjs",
    "tools/example.test.mjs", "warehouse/lib/document_reader.mjs", "tools/test_reader.mjs",
  ]) write(file, command);
  write("read.mjs", `
    import { spawnSync as run } from "node:child_process";
    import { extractPdfTextFromBytes as fallback } from "./adapter.mjs";
    import * as XLSX from "xlsx";
    import { PDFParse } from "pdf-parse";
    const raster = "/usr/bin/pdftoppm";
    const script = path.join(root, "warehouse/lib/attachment_text_extract.py");
    export const thumbnail = (bytes) => run(raster, ["-", "page"], { input: bytes });
    function recover(bytes) {
      function decode() { return run("python3", [script], { input: bytes }); }
      return decode() || fallback(bytes);
    }
    function fromZip(archive) { return archive.file("word/document.xml").async("text"); }
    function localPdf(bytes) {
      const pdf = new TextDecoder("latin1").decode(bytes);
      if (!pdf.startsWith("%PDF")) return "";
      return [...pdf.matchAll(/\\(([^)]*)\\)\\s*Tj/g)];
    }
    export function version() { return run("pdftotext", ["-v"]); }
    export function help() { return "Spawn pdftotext, or use extractPdfTextFromBytes(bytes)"; }
    // run("pdfinfo", [file]);
    export function writeWorkbook() { archive.write("xl/workbook.xml", xml); }
    export const list = () => run("pdfinfo", [file]);
    export const parsePdf = (data) => new PDFParse({ data });
    export function recognize() { return run("tesseract", [png, "stdout"]); }
    export function readSheet(bytes) { return XLSX.read(bytes); }
    export function unpack() { return run("unzip", ["-p", "input.docx", "word/document.xml"]); }
    export function downloadOnly() { return readFile("archive.docx"); }
  `);
  write("read.py", `
import fitz as pdf
import subprocess
from pypdf import PdfReader as Reader
import pdfplumber
from xlsx_cells import worksheet_rows

def read_pdf(path):
    """PdfReader(path) in prose is not a second read."""
    return Reader(path)

def read_layout(path):
    return pdfplumber.open(path)

def read_rendered(path):
    return pdf.open(path)

def render(path):
    return subprocess.run(["pdftoppm", path, "page"])

def word(archive):
    return archive.read("word/document.xml")

def cells(archive, index):
    return archive.read(f"xl/worksheets/sheet{index}.xml")

def council_rows(path):
    return worksheet_rows(path)
  `);
  write("read.sh", '#!/bin/sh\ncommand -v pdfinfo\npdfinfo -v\ntesseract "$page" stdout\nunzip -p "$sheet" xl/workbook.xml\n');
  write("read.html", '<script>function read(bytes) { return extractPdfTextFromBytes(bytes); }</script>');
  write("skip.mjs", command);
  git("add", ".");
  git("update-index", "--skip-worktree", "skip.mjs");
  rmSync(join(fixture, "skip.mjs"));
  write("untracked.mjs", command);
  write("read.mjs", readFileSync(join(fixture, "read.mjs"), "utf8") + "\n" + command);

  assert.deepEqual(scanTrackedSources(fixture).map(({ path, symbol, operations }) => [path, symbol, operations]), [
    ["read.html", "read", { extractPdfTextFromBytes: 1 }],
    ["read.mjs", "fromZip", { "word-xml": 1 }],
    ["read.mjs", "list", { pdfinfo: 1 }],
    ["read.mjs", "localPdf", { "pdf-text-operators": 1 }],
    ["read.mjs", "parsePdf", { "pdf-parse.PDFParse": 1 }],
    ["read.mjs", "read", { pdftotext: 1 }],
    ["read.mjs", "readSheet", { "xlsx.read": 1 }],
    ["read.mjs", "recognize", { tesseract: 1 }],
    ["read.mjs", "recover", { "attachment_text_extract.py": 1, extractPdfTextFromBytes: 1 }],
    ["read.mjs", "thumbnail", { pdftoppm: 1 }],
    ["read.mjs", "unpack", { "word-xml": 1 }],
    ["read.py", "cells", { "xlsx-xml": 1 }],
    ["read.py", "council_rows", { "xlsx_cells.worksheet_rows": 1 }],
    ["read.py", "read_layout", { "pdfplumber.open": 1 }],
    ["read.py", "read_pdf", { PdfReader: 1 }],
    ["read.py", "read_rendered", { "fitz.open": 1 }],
    ["read.py", "render", { pdftoppm: 1 }],
    ["read.py", "word", { "word-xml": 1 }],
    ["read.sh", "<module>", { tesseract: 1, "xlsx-xml": 1 }],
    ["skip.mjs", "read", { pdftotext: 1 }],
  ]);
});

const entry = {
  path: "tools/example.mjs",
  symbol: "capture",
  family: "other",
  reads: ["pdf"],
  drops: { scan: "Empty", oversized: "Refused", word: "Refused" },
  status: "to_move",
  order: 6,
  operations: { pdftotext: 1 },
};

test("a missing, stale or expanded entry fails with the affected routine", () => {
  assert.match(checkInventory({ entries: [] }, [entry]).join("\n"), /unregistered.*tools\/example\.mjs#capture/i);
  assert.match(checkInventory({ entries: [entry] }, []).join("\n"), /stale.*tools\/example\.mjs#capture/i);
  assert.match(checkInventory({ entries: [entry] }, [
    { ...entry, operations: { pdftotext: 2 } },
  ]).join("\n"), /changed.*tools\/example\.mjs#capture/i);
});

test("a settled register rejects a move still pending, a dropped browser adapter, and growth", () => {
  const adapters = [
    { ...entry, path: "site/community_board_source_adapters.mjs", symbol: "extractPdfTextFromBytes", status: "stays", reason: "process-free" },
    { ...entry, path: "site/community_board_source_adapters.mjs", symbol: "harvestPdfCalendarRecords", status: "stays", reason: "process-free" },
  ];
  const settled = { entries: adapters };
  const added = { ...entry, symbol: "newReader", status: "stays", reason: "because" };
  assert.deepEqual(checkSettled(settled), []);
  assert.match(checkSettled({ entries: [...adapters, entry] }).join("\n"), /to_move/);
  assert.match(checkSettled({ ceiling: 0, entries: adapters }).join("\n"), /ceiling/);
  assert.match(checkSettled({ entries: adapters.slice(0, 1) }).join("\n"), /browser adapter/);
  assert.match(checkSettled({ entries: [...adapters, added] }, settled).join("\n"), /grew/);
});
