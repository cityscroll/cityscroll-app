#!/usr/bin/env node
/** Print how one local file reads: kind, per-page method or sheet sizes, and what is missing. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readDocument, sheetSummaries } from "../warehouse/lib/document_reader.mjs";
import { assertOcrBinariesAvailable } from "../warehouse/lib/selective_ocr.mjs";

const USAGE = "Usage: read_document.mjs <file> [--cache-dir <dir>] [--ocr] [--ocr-max-pages N] "
  + "[--label <text>] [--text] [--pdf-text-mode layout|poppler_reading_order|pypdf_reading_order]\n"
  + "--text adds page text and workbook cells.\n--label also applies the low-signal label skip list to OCR.";

const EXIT_CODES = Object.freeze({ ok: 0, partial: 0, unsupported: 2, failed: 1 });

function parseArgs(argv) {
  const options = {
    file: null, cacheDir: null, ocr: false, ocrMaxPages: undefined, label: null, text: false, pdfTextMode: "layout",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--ocr") options.ocr = true;
    else if (arg === "--text") options.text = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--cache-dir" && value) options.cacheDir = path.resolve(argv[++index]);
    else if (arg === "--label" && value) options.label = argv[++index];
    else if (arg === "--pdf-text-mode" && value) options.pdfTextMode = argv[++index];
    else if (arg === "--ocr-max-pages" && value) {
      options.ocrMaxPages = Number(argv[++index]);
      if (!Number.isInteger(options.ocrMaxPages) || options.ocrMaxPages < 0) {
        throw new Error("--ocr-max-pages must be a non-negative integer");
      }
    } else if (!arg.startsWith("--") && !options.file) options.file = path.resolve(arg);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.help && !options.file) throw new Error(USAGE);
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (options.ocr) assertOcrBinariesAvailable();
  const reading = await readDocument({
    bytes: readFileSync(options.file),
    fileName: path.basename(options.file),
    label: options.label,
    cacheDir: options.cacheDir,
    pdfTextMode: options.pdfTextMode,
    ocr: {
      mode: options.ocr ? "flagged" : "off",
      maxNewPages: options.ocrMaxPages,
      skipLowSignalLabels: options.label !== null,
    },
  });
  const shown = options.text ? reading : {
    ...reading,
    pages: reading.pages.map(({ text, text_layer_text: _textLayer, ...page }) => page),
    sheets: sheetSummaries(reading),
  };
  console.log(JSON.stringify(shown, null, 2));
  return EXIT_CODES[reading.status];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
