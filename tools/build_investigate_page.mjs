#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { renderLeadQuestionsPage } from "./lib/investigate_page.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUTPUT = join(ROOT, "site/leads/questions/index.html");
const questionsDoc = JSON.parse(readFileSync(join(ROOT, "site/data/lead_questions.json"), "utf8"));
const leadsDoc = JSON.parse(readFileSync(join(ROOT, "site/data/leads.json"), "utf8"));
const investigateDoc = JSON.parse(readFileSync(join(ROOT, "site/data/investigate_questions.json"), "utf8"));
const html = renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc });
const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8") : null;

if (current === html) {
  console.log("Lead questions page ok");
} else if (process.argv.includes("--check")) {
  console.error("Lead questions page is stale; run node tools/build_investigate_page.mjs");
  process.exitCode = 1;
} else {
  mkdirSync(dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, html);
  console.log("wrote", OUTPUT);
}
