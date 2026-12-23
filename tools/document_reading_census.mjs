#!/usr/bin/env node
/** Count what a family of documents already on disk loses when read. Never fetches. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readDocument } from "../warehouse/lib/document_reader.mjs";
import { assertOcrBinariesAvailable } from "../warehouse/lib/selective_ocr.mjs";

export const DOCUMENT_READING_CENSUS_SCHEMA = "cityscroll.document_reading_census.v1";
const HEARTBEAT_EVERY = 25;
const LARGEST_FLAGGED_LIMIT = 10;
const USAGE = "Usage: document_reading_census.mjs --family <name> --dir <directory> "
  + "[--cache-dir <dir>] [--ocr] [--out <json>]";

/** A page the text layer did not cover, whether or not OCR has since read it. */
const isFlagged = (page) => page.method === "ocr" || page.ocr_required === true;

/** Pure arithmetic over readings, each carrying its relative `file`. */
export function summarizeReadings(readings) {
  const summary = {
    documents: readings.length,
    by_kind: {},
    by_status: {},
    pages: 0,
    sheets: 0,
    pages_text_layer: 0,
    pages_ocr: 0,
    pages_without_text: 0,
    documents_without_any_text: 0,
    documents_with_flagged_pages: 0,
    unsupported: [],
    failed: [],
    largest_flagged: [],
  };
  const flagged = [];
  for (const reading of readings) {
    const { file, sha256, kind, status, reason, page_count: pageCount, pages, counts } = reading;
    summary.by_kind[kind] = (summary.by_kind[kind] || 0) + 1;
    summary.by_status[status] = (summary.by_status[status] || 0) + 1;
    // A workbook's reading has one page per sheet; those are sheets, not pages.
    summary.pages += pageCount - counts.sheets;
    summary.sheets += counts.sheets;
    summary.pages_text_layer += counts.pages_text_layer;
    summary.pages_ocr += counts.pages_ocr;
    summary.pages_without_text += counts.pages_without_text;
    if (status === "unsupported") summary.unsupported.push({ file, kind, reason });
    else if (status === "failed") summary.failed.push({ file, reason });
    else if (!pages.some((page) => page.text)) summary.documents_without_any_text += 1;
    const flaggedPages = pages.filter(isFlagged).length;
    if (flaggedPages > 0) flagged.push({ file, sha256, flagged_pages: flaggedPages, page_count: pageCount });
  }
  summary.documents_with_flagged_pages = flagged.length;
  summary.largest_flagged = flagged
    .sort((a, b) => b.flagged_pages - a.flagged_pages || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, LARGEST_FLAGGED_LIMIT);
  return summary;
}

/** Relative paths of regular files, sorted; symlinks are never followed. */
function listFiles(root, skipDir, relative = "") {
  const files = [];
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (path.join(root, child) !== skipDir) files.push(...listFiles(root, skipDir, child));
    } else if (entry.isFile()) files.push(child);
  }
  return relative ? files : files.sort();
}

export async function censusDirectory({
  family,
  dir,
  cacheDir = null,
  ocr = false,
  now = () => new Date(),
  heartbeat = (line) => console.error(line),
  readImpl = readDocument,
}) {
  const root = path.resolve(dir);
  const files = listFiles(root, cacheDir ? path.resolve(cacheDir) : null);
  const readings = [];
  for (const file of files) {
    let reading;
    try {
      reading = await readImpl({
        bytes: readFileSync(path.join(root, file)),
        cacheDir,
        ocr: { mode: ocr ? "flagged" : "off" },
      });
    } catch (error) {
      reading = {
        sha256: null, kind: "unknown", status: "failed", reason: `read_error:${error.code || error.name}`,
        page_count: 0, pages: [], counts: { pages_text_layer: 0, pages_ocr: 0, pages_without_text: 0, sheets: 0 },
      };
    }
    // Keep only whether a page has text, and no cells, so a large family does not sit in memory.
    const pages = reading.pages.map(({ method, ocr_required, text }) => ({ method, ocr_required, text: text ? "+" : "" }));
    readings.push({ ...reading, pages, sheets: [], file });
    if (readings.length % HEARTBEAT_EVERY === 0) heartbeat(`census ${family}: ${readings.length}/${files.length} documents`);
  }
  return {
    schema: DOCUMENT_READING_CENSUS_SCHEMA,
    family,
    generated_at: now().toISOString(),
    ...summarizeReadings(readings),
  };
}

function parseArgs(argv) {
  const options = { family: null, dir: null, cacheDir: null, ocr: false, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--ocr") options.ocr = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--family" && value) options.family = argv[++index];
    else if (arg === "--dir" && value) options.dir = path.resolve(argv[++index]);
    else if (arg === "--cache-dir" && value) options.cacheDir = path.resolve(argv[++index]);
    else if (arg === "--out" && value) options.out = path.resolve(argv[++index]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.help && (!options.family || !options.dir)) throw new Error(USAGE);
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.ocr) assertOcrBinariesAvailable();
  const body = `${JSON.stringify(await censusDirectory(options), null, 2)}\n`;
  if (options.out) writeFileSync(options.out, body);
  else process.stdout.write(body);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
