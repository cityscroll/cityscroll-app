import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

import { findMissingOcrTools, runDocumentReaderConformance } from "../tools/document_reader_conformance.mjs";
import { builtInReaderStatus, readDocument } from "../warehouse/lib/document_reader.mjs";
import { detectPdfLibraryVersionViaPython, pdfPageExtractorPython } from "../warehouse/lib/seqra_document_extraction.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const FIXTURES = path.join(import.meta.dirname, "fixtures/document-reader-conformance");
const TOOL = "tools/document_reader_conformance.mjs";
const { cases } = JSON.parse(readFileSync(path.join(FIXTURES, "cases.json"), "utf8"));
const OCR_CASES = cases.filter((item) => item.needs_ocr).map((item) => item.id);
const noPdfLibrary = detectPdfLibraryVersionViaPython() === "unavailable" ? "no PDF text library is installed" : false;

const dir = mkdtempSync(path.join(os.tmpdir(), "document-reader-conformance-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const readings = new Map();
/**
 * The built-in reader with a fixed OCR answer, so these cases need no OCR
 * engine. Reads without a cache directory are kept, because every stub below
 * runs the whole kit over the same documents.
 */
function withFixedOcr(request) {
  const read = () => readDocument({ ...request, ocrPageImpl: () => "PICTURE TITLE\nTIGER LETTER\nTOTAL REPLIES" });
  if (request.cacheDir) return read();
  const key = JSON.stringify(request);
  if (!readings.has(key)) readings.set(key, read());
  return readings.get(key);
}
const readerStatus = async () => builtInReaderStatus();
const runKit = (reader, options = {}) => runDocumentReaderConformance({
  readDocument: reader, readerStatus, fixturesDir: FIXTURES, missingOcrTools: () => [], ...options,
});
/** A reader that changes what the built-in reader returns. */
const altered = (change) => async (request) => {
  const reading = structuredClone(await withFixedOcr(request));
  return change(reading, request) ?? reading;
};
const problemsOf = (result, id) => result.failed.find((item) => item.case === id)?.problems.join("\n") ?? "";

test("the fixtures are small and regenerate to the same bytes", () => {
  const out = path.join(dir, "generated");
  const result = spawnSync(pdfPageExtractorPython(), [path.join(ROOT, "tools/make_document_reader_conformance_fixtures.py"), out], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const names = readdirSync(FIXTURES).filter((name) => name !== "cases.json").sort();
  assert.deepEqual(readdirSync(out).sort(), names);
  for (const name of names) {
    assert.ok(readFileSync(path.join(FIXTURES, name)).equals(readFileSync(path.join(out, name))), name);
    assert.ok(statSync(path.join(FIXTURES, name)).size < 60_000, name);
  }
});

test("the built-in reader passes every case, and an OCR case without its tools is skipped", { skip: noPdfLibrary }, async () => {
  const missing = findMissingOcrTools();
  const result = await runDocumentReaderConformance({ readDocument, readerStatus, fixturesDir: FIXTURES });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.skipped.map((item) => item.case), missing.length ? OCR_CASES : []);
  assert.equal(result.passed.length + result.skipped.length, cases.length + 1);
  assert.ok(result.passed.includes("reader-status"));
});

test("missing OCR tools skip the OCR cases with the reason, or fail them when OCR is required", { skip: noPdfLibrary }, async () => {
  const missingOcrTools = () => ["tesseract"];
  const result = await runKit(withFixedOcr, { missingOcrTools });
  assert.deepEqual(result.skipped.map((item) => item.case), OCR_CASES);
  assert.match(result.skipped[0].reason, /tesseract/);
  assert.ok(OCR_CASES.every((id) => !result.passed.includes(id)));
  const required = await runKit(withFixedOcr, { missingOcrTools, requireOcr: true });
  assert.deepEqual(required.failed.map((item) => item.case), OCR_CASES);
  assert.match(required.failed[0].problems[0], /tesseract/);
});

test("a tool that cannot be run is reported missing", () => {
  assert.deepEqual(findMissingOcrTools({ canRun: (bin) => !bin.endsWith("pdftoppm") }), ["pdftoppm"]);
});

test("the kit fails broken readers and says what is wrong", { skip: noPdfLibrary }, async (t) => {
  assert.deepEqual((await runKit(withFixedOcr)).failed, []);
  const stubs = [
    ["drops a page it could not read", altered((reading) => {
      reading.pages = reading.pages.filter((page) => page.method !== "none").map((page, index) => ({ ...page, page_number: index + 1 }));
      reading.page_count = reading.pages.length;
      reading.counts.pages_without_text = 0;
    }), "mixed-pdf-with-ocr-off", /page_count is 1, expected 2/],
    ["reports OCR text as a text layer", altered((reading) => {
      if (!reading.counts.pages_ocr) return;
      for (const page of reading.pages) {
        if (page.method === "ocr") Object.assign(page, { method: "text_layer", ocr_required: false });
      }
      reading.counts.pages_text_layer += reading.counts.pages_ocr;
      reading.counts.pages_ocr = 0;
      reading.ocr_applied_pages = [];
    }), "scan-with-ocr-on", /page 1 method is text_layer, expected ocr/],
    ["throws on an unsupported file", altered((reading) => {
      if (reading.status === "unsupported") throw new Error("cannot open");
    }), "unsupported-file", /threw.*cannot open/],
    ["returns a wrong hash", altered((reading) => { reading.sha256 = "0".repeat(64); }), "text-pdf", /sha256/],
    ["ignores the caller's hash", ({ sha256, ...request }) => withFixedOcr(request), "wrong-sha256", /expected the reader to throw/],
    ["swaps two pages' text", altered((reading) => {
      if (reading.page_count === 2) [reading.pages[0].text, reading.pages[1].text] = [reading.pages[1].text, reading.pages[0].text];
    }), "text-pdf", /page 1 text lacks ONE/],
    ["trusts the file name", async (request) => {
      if (request.fileName.endsWith(".docx") && request.bytes.subarray(0, 4).toString() === "%PDF") throw new Error("not a ZIP");
      return withFixedOcr(request);
    }, "pdf-named-as-word", /not a ZIP/],
    ["loses text on a cached read", altered((reading) => {
      if (reading.cache.text_layer === "hit" && reading.kind === "docx") reading.pages[0].text = "Something else";
    }), "word-second-read-from-cache", /second read/],
    ["ignores the OCR page limit", (request) => withFixedOcr({
      ...request, ocr: request.ocr && { ...request.ocr, maxNewPages: undefined },
    }), "scan-with-no-ocr-pages-left", /status is ok, expected partial/],
    ["returns something JSON cannot carry", altered((reading) => { reading.read_at = new Date(0); }), "text-pdf", /JSON/],
    ["changes a workbook cell", altered((reading) => {
      if (reading.kind !== "xlsx") return;
      reading.sheets[0].rows[1][1] = "43";
      reading.pages[0].text = reading.sheets[0].rows.map((row) => row.join("\t")).join("\n");
    }), "workbook", /sheet 1 .*42/],
  ];
  for (const [name, reader, id, expected] of stubs) {
    await t.test(name, async () => {
      const result = await runKit(reader);
      assert.match(problemsOf(result, id), expected, JSON.stringify(result.failed));
      assert.ok(!result.passed.includes(id));
    });
  }
});

test("a damaged fixture stops the run and is not blamed on the reader", async () => {
  const copy = path.join(dir, "damaged");
  cpSync(FIXTURES, copy, { recursive: true });
  writeFileSync(path.join(copy, "plain-text.txt"), "changed");
  await assert.rejects(runKit(withFixedOcr, { fixturesDir: copy }), /plain-text\.txt/);
});

const cli = (tool, args, env = {}) => spawnSync(process.execPath, [tool, ...args], {
  encoding: "utf8", cwd: dir, env: { ...process.env, CITYSCROLL_DOCUMENT_READER: "", ...env },
});

test("the command runs copied elsewhere with only the contract module and the fixtures", () => {
  const copy = path.join(dir, "elsewhere");
  for (const file of [TOOL, "warehouse/lib/document_reader_contract.mjs"]) {
    mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    cpSync(path.join(ROOT, file), path.join(copy, file));
  }
  cpSync(FIXTURES, path.join(copy, "test/fixtures/document-reader-conformance"), { recursive: true });
  const contract = pathToFileURL(path.join(copy, "warehouse/lib/document_reader_contract.mjs")).href;
  const reader = path.join(dir, "refuses.mjs");
  writeFileSync(reader, `export { DOCUMENT_READER_CONTRACT } from ${JSON.stringify(contract)};
    export const readerIdentity = { name: "refuses", version: "0" };
    export async function readerStatus() { return { text_layer: "refuses 0", ocr: null }; }
    export async function readDocument() { throw new Error("reads nothing"); }`);
  const tool = path.join(copy, TOOL);
  for (const result of [cli(tool, ["--reader", "refuses.mjs", "--json"]), cli(tool, ["--json"], { CITYSCROLL_DOCUMENT_READER: reader })]) {
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.reader, { name: "refuses", version: "0" });
    assert.deepEqual(report.passed, ["wrong-sha256"]);
    assert.match(report.failed[0].problems[0], /reads nothing/);
  }
  const alone = cli(tool, []);
  assert.notEqual(alone.status, 0);
  assert.match(alone.stderr, /--reader/);
});

test("the command reads with the built-in reader by default, and refuses a bad reader or argument", { skip: noPdfLibrary }, () => {
  const tool = path.join(ROOT, TOOL);
  const result = cli(tool, []);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /built-in/);
  assert.match(result.stdout, /0 failed/);
  const strict = cli(tool, ["--require-ocr"]);
  assert.equal(strict.status, findMissingOcrTools().length ? 1 : 0, strict.stdout);
  writeFileSync(path.join(dir, "empty.mjs"), "export {};");
  assert.match(cli(tool, ["--reader", "empty.mjs"]).stderr, /DOCUMENT_READER_CONTRACT/);
  assert.match(cli(tool, [], { CITYSCROLL_DOCUMENT_READER: "empty.mjs" }).stderr, /absolute path/);
  assert.match(cli(tool, ["--nope"]).stderr, /Usage/);
});

test("a reader whose status is missing, malformed, throwing or names another engine fails the status case", { skip: noPdfLibrary }, async () => {
  for (const [status, expected] of [
    [undefined, /no readerStatus function/],
    [async () => ({ text_layer: "", ocr: null }), /text_layer must be a non-empty string/],
    [async () => { throw new Error("no tools"); }, /threw: no tools/],
    [async () => ({ text_layer: "some other library 9", ocr: null }), /some other library 9.*text-layer reading names/],
  ]) {
    const result = await runKit(withFixedOcr, { readerStatus: status });
    assert.deepEqual(result.failed.map((item) => item.case), ["reader-status"]);
    assert.match(problemsOf(result, "reader-status"), expected);
  }
});
