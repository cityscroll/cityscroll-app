#!/usr/bin/env node
// Writes the public oversight pages from the committed oversight indicators.
// The finding pages go into one data file, which the Pages edge serves at each
// page's own address, so a new finding adds no deployed file. The pages
// themselves are in site/oversight_pages.mjs.
//
//   node tools/build_oversight_page.mjs --write   rebuild every page
//   node tools/build_oversight_page.mjs --check   fail when a committed page is stale

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { oversightOutputs } from "../site/oversight_pages.mjs";

export { LLMS_TEXT_PATH, OVERSIGHT_FINDING_PAGES_PATH, OVERSIGHT_PAGE_PATH, oversightOutputs } from "../site/oversight_pages.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OVERSIGHT_PAGE_SOURCE = "site/data/procurement_oversight_indicators.json";

function readDocument() {
  return JSON.parse(readFileSync(resolve(ROOT, OVERSIGHT_PAGE_SOURCE), "utf8"));
}

function committedText(path) {
  try {
    return readFileSync(resolve(ROOT, path), "utf8");
  } catch {
    return null;
  }
}

function main(argv) {
  const mode = argv[2];
  if (mode !== "--write" && mode !== "--check") {
    console.error("usage: node tools/build_oversight_page.mjs --write | --check");
    return 2;
  }
  const outputs = oversightOutputs(readDocument());
  if (mode === "--write") {
    for (const [path, content] of outputs) {
      mkdirSync(dirname(resolve(ROOT, path)), { recursive: true });
      writeFileSync(resolve(ROOT, path), content);
    }
    console.log(`written: ${outputs.size} oversight files`);
    return 0;
  }
  const stale = [...outputs].filter(([path, content]) => committedText(path) !== content).map(([path]) => path);
  if (stale.length) {
    console.error(`stale: ${stale.join(", ")}. Run node tools/build_oversight_page.mjs --write`);
    return 1;
  }
  console.log(`${outputs.size} oversight files are current`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv));
}
