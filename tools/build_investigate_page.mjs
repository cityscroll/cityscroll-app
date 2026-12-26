#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { renderInvestigatePage } from "./lib/investigate_page.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUTPUT = join(ROOT, "site/investigate/index.html");
const html = renderInvestigatePage(JSON.parse(readFileSync(join(ROOT, "site/data/investigate_questions.json"), "utf8")));
const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8") : null;

if (current === html) {
  console.log("Investigate page ok");
} else if (process.argv.includes("--check")) {
  console.error("Investigate page is stale; run node tools/build_investigate_page.mjs");
  process.exitCode = 1;
} else {
  writeFileSync(OUTPUT, html);
  console.log("wrote", OUTPUT);
}
