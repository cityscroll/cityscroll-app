#!/usr/bin/env node
/**
 * Run a document reader against synthetic documents and say where it departs
 * from the contract. The expectations are data, in cases.json beside the
 * documents: words per page, not layout, so any parser can meet them.
 *
 * To run it from another repository, copy this file, the contract module and
 * the fixtures directory, keeping their paths relative to each other.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { validateDocumentReading, validateReaderModule, validateReaderStatus } from "../warehouse/lib/document_reader_contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "../test/fixtures/document-reader-conformance");
const BUILT_IN_READER = path.join(HERE, "../warehouse/lib/document_reader.mjs");
const READER_PROVIDER = path.join(HERE, "../warehouse/lib/document_reader_provider.mjs");
const READER_VARIABLE = "CITYSCROLL_DOCUMENT_READER";
const USAGE = "Usage: document_reader_conformance.mjs [--reader <module path>] [--require-ocr] [--json]";
const OCR_TOOLS = { pdftoppm: "-v", tesseract: "--version" };
const TOOL_DIRECTORIES = ["", "/opt/homebrew/bin/", "/usr/local/bin/", "/usr/bin/"];

const runs = (bin, versionFlag) => spawnSync(bin, [versionFlag], { stdio: "ignore", timeout: 30_000 }).status === 0;

/** The OCR tools that cannot be run here. */
export function findMissingOcrTools({ canRun = runs } = {}) {
  return Object.keys(OCR_TOOLS).filter((tool) => !TOOL_DIRECTORIES.some((directory) => canRun(`${directory}${tool}`, OCR_TOOLS[tool])));
}

const show = (value) => JSON.stringify(value) ?? String(value);
const unless = (valid, problem) => (valid ? [] : [problem]);
const wordsOf = (text) => String(text ?? "").split(/[^\p{L}\p{N}]+/u);
const differs = (name, actual, expected) => unless(isDeepStrictEqual(actual, expected), `${name} is ${show(actual)}, expected ${show(expected)}`);

function wordProblems(where, text, { words = [], absent = [] }) {
  const found = wordsOf(text);
  const lacking = words.filter((word) => !found.includes(word));
  const extra = absent.filter((word) => found.includes(word));
  return [
    ...unless(!lacking.length, `${where} lacks ${lacking.join(", ")}`),
    ...unless(!extra.length, `${where} has ${extra.join(", ")}, which is on another page`),
  ];
}

function pageProblems(pages, expected) {
  const at = `page ${expected.page_number}`;
  const page = pages.find((item) => item?.page_number === expected.page_number);
  if (!page) return [`${at} is missing`];
  return [
    ...unless(expected.methods.includes(page.method), `${at} method is ${page.method}, expected ${expected.methods.join(" or ")}`),
    ...wordProblems(`${at} text`, page.text, expected),
    ...wordProblems(`${at} layout_text`, page.layout_text, { words: expected.layout_words }),
    ...unless(!expected.empty || page.text === "", `${at} has text, expected none`),
    ...unless(!("ocr_required" in expected) || page.ocr_required === expected.ocr_required, `${at} ocr_required is ${page.ocr_required}, expected ${expected.ocr_required}`),
  ];
}

function sheetProblems(sheet, expected, index) {
  const { name, hidden, rows } = sheet ?? {};
  return differs(`sheet ${index + 1}`, { name, hidden, rows }, expected);
}

const EXACT_FIELDS = ["kind", "status", "page_count", "ocr_applied_pages", "ocr_pending_pages"];

function expectationProblems(reading, expect) {
  const pages = Array.isArray(reading?.pages) ? reading.pages : [];
  return [
    ...EXACT_FIELDS.filter((name) => name in expect).flatMap((name) => (
      typeof expect[name] === "string"
        ? unless(reading?.[name] === expect[name], `${name} is ${reading?.[name]}, expected ${expect[name]}`)
        : differs(name, reading?.[name], expect[name]))),
    ...unless(expect.reason !== null || reading?.reason === null, `reason is ${show(reading?.reason)}, expected null`),
    ...unless(expect.reason !== "stated" || Boolean(reading?.reason), "reason is empty, expected the reader to say why"),
    ...(expect.pages ?? []).flatMap((page) => pageProblems(pages, page)),
    ...(expect.sheets ?? []).flatMap((sheet, index) => sheetProblems(reading?.sheets?.[index], sheet, index)),
  ];
}

function survivesJson(reading) {
  try {
    return isDeepStrictEqual(JSON.parse(JSON.stringify(reading)), reading);
  } catch {
    return false;
  }
}

/** Compare a second read of the same file with the first. */
function repeatProblems(first, second, cached) {
  // A cached read answers for the same pages; an uncached one agrees in every field but `cache`.
  const compared = (reading) => (cached
    ? { status: reading?.status, pages: reading?.pages, sheets: reading?.sheets }
    : { ...reading, cache: null });
  return unless(isDeepStrictEqual(compared(first), compared(second)), "the second read differs from the first");
}

async function caseProblems({ readDocument, item, bytes, document, cacheDir }) {
  // Each read gets its own copy of the bytes, so a reader that changes them cannot hide it.
  const read = (change = {}) => readDocument({
    bytes: Buffer.from(bytes), sha256: document.sha256, fileName: item.document, mediaType: null, label: null, cacheDir,
    ocr: { mode: "off" }, ...item.request, ...change,
  });
  const { expect } = item;
  if (expect.throws) {
    return read().then(() => ["expected the reader to throw"], () => []);
  }
  try {
    const reading = await read();
    const problems = [
      ...expectationProblems(reading, expect),
      ...validateDocumentReading(reading, { bytes }),
      ...unless(survivesJson(reading), "the reading does not survive JSON unchanged"),
    ];
    if (item.read_twice) problems.push(...repeatProblems(reading, await read(), item.read_twice === "with_cache"));
    if (expect.same_pages_as_without_ocr) {
      const plain = await read({ ocr: { mode: "off" } });
      const changed = expect.same_pages_as_without_ocr.filter((page) => !isDeepStrictEqual(reading.pages?.[page - 1], plain.pages?.[page - 1]));
      problems.push(...unless(!changed.length, `OCR changed page ${changed.join(", ")}, which has a text layer`));
    }
    return problems;
  } catch (error) {
    return [`the reader threw: ${error?.message ?? error}`];
  }
}

const isIntact = (bytes, document) => createHash("sha256").update(bytes).digest("hex") === document.sha256;

/** The cases and their documents; throws when a document is not the one the cases describe. */
function loadCases(fixturesDir) {
  const { documents, cases } = JSON.parse(readFileSync(path.join(fixturesDir, "cases.json"), "utf8"));
  const files = new Map(Object.keys(documents).map((name) => [name, readFileSync(path.join(fixturesDir, name))]));
  const damaged = [...files.keys()].filter((name) => !isIntact(files.get(name), documents[name]));
  if (damaged.length) throw new Error(`these fixtures are not the documents cases.json describes: ${damaged.join(", ")}`);
  return { documents, cases, files };
}

async function runCase({ readDocument, item, bytes, document }) {
  const cacheDir = item.read_twice === "with_cache" ? mkdtempSync(path.join(os.tmpdir(), "reader-conformance-")) : null;
  try {
    return await caseProblems({ readDocument, item, bytes, document, cacheDir });
  } finally {
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  }
}

/**
 * Run every case against one reader. An OCR case whose tools are missing is
 * skipped, or failed when `requireOcr` is set; it never passes. A reader with an
 * OCR engine of its own can pass `missingOcrTools: () => []`.
 */
export async function runDocumentReaderConformance({
  readDocument, readerStatus, fixturesDir = FIXTURES, requireOcr = false, missingOcrTools = findMissingOcrTools,
}) {
  const { documents, cases, files } = loadCases(fixturesDir);
  const missing = missingOcrTools();
  const reason = `needs ${missing.join(" and ")}, which cannot be run here`;
  const report = { passed: [], failed: [], skipped: [] };
  const status = await statusProblems({ readDocument, readerStatus, files, documents });
  if (status.length) report.failed.push({ case: STATUS_CASE, problems: status });
  else report.passed.push(STATUS_CASE);
  for (const item of cases) {
    if (item.needs_ocr && missing.length) {
      if (requireOcr) report.failed.push({ case: item.id, problems: [reason] });
      else report.skipped.push({ case: item.id, reason });
      continue;
    }
    const problems = await runCase({ readDocument, item, bytes: files.get(item.document), document: documents[item.document] });
    if (problems.length) report.failed.push({ case: item.id, problems });
    else report.passed.push(item.id);
  }
  return report;
}

function parseArgs(argv) {
  const options = { reader: null, requireOcr: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--require-ocr") options.requireOcr = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--reader" && argv[index + 1]) options.reader = path.resolve(argv[++index]);
    else throw new Error(`unknown argument: ${arg}\n${USAGE}`);
  }
  return options;
}

const STATUS_CASE = "reader-status";
const STATUS_DOCUMENT = "text-two-pages.pdf";

/** `readerStatus()` meets the contract and names the engine a text-layer reading carries. */
async function statusProblems({ readDocument, readerStatus, files, documents }) {
  if (typeof readerStatus !== "function") return ["no readerStatus function was given"];
  try {
    const status = await readerStatus();
    const problems = validateReaderStatus(status);
    if (problems.length) return problems;
    const reading = await readDocument({
      bytes: Buffer.from(files.get(STATUS_DOCUMENT)), sha256: documents[STATUS_DOCUMENT].sha256, fileName: STATUS_DOCUMENT,
      mediaType: null, label: null, cacheDir: null, ocr: { mode: "off" },
    });
    const named = reading?.reader?.text_layer;
    return named === status.text_layer
      ? []
      : [`readerStatus().text_layer is ${JSON.stringify(status.text_layer)}, but a text-layer reading names ${JSON.stringify(named)}`];
  } catch (error) {
    return [`the reader threw: ${error?.message ?? error}`];
  }
}

/** The reader named by --reader, else the configured one, else the built-in one. */
async function chooseReader(named) {
  const configured = process.env[READER_VARIABLE];
  if (!named && configured && !path.isAbsolute(configured)) throw new Error(`${READER_VARIABLE} must be an absolute path, not ${configured}`);
  const file = named || configured;
  if (file) {
    const mod = await import(pathToFileURL(file).href);
    const problems = validateReaderModule(mod);
    if (problems.length) throw new Error(`${file} is not a document reader: ${problems.join("; ")}`);
    return { identity: mod.readerIdentity, readDocument: mod.readDocument, readerStatus: mod.readerStatus };
  }
  if (!existsSync(BUILT_IN_READER)) throw new Error(`there is no built-in reader here; name one with --reader\n${USAGE}`);
  const { readDocument, builtInReaderStatus } = await import(pathToFileURL(BUILT_IN_READER).href);
  const { BUILT_IN_READER_IDENTITY: identity } = await import(pathToFileURL(READER_PROVIDER).href);
  return { identity, readDocument, readerStatus: async () => builtInReaderStatus() };
}

function printReport(identity, { passed, failed, skipped }) {
  console.log(`reader: ${identity.name} ${identity.version}`);
  for (const id of passed) console.log(`passed  ${id}`);
  for (const item of skipped) console.log(`skipped ${item.case}: ${item.reason}`);
  for (const item of failed) console.log(`failed  ${item.case}\n  ${item.problems.join("\n  ")}`);
  console.log(`${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const { identity, readDocument, readerStatus } = await chooseReader(options.reader);
  const report = await runDocumentReaderConformance({ readDocument, readerStatus, requireOcr: options.requireOcr });
  if (options.json) console.log(JSON.stringify({ reader: identity, ...report }, null, 2));
  else printReport(identity, report);
  return report.failed.length ? 1 : 0;
}

// Real paths, so that a copy reached through a symbolic link still runs instead of exiting 0 unread.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
