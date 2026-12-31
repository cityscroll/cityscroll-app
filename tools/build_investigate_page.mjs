#!/usr/bin/env node
// Builds the two question pages from the same three data files with one
// renderer: /leads/questions/ and /leads/questions/all/ (the full text of
// every question on one page). --check fails when either committed page is
// not the exact render of the committed data.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { renderLeadQuestionsPage } from "./lib/investigate_page.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const questionsDoc = JSON.parse(readFileSync(join(ROOT, "site/data/lead_questions.json"), "utf8"));
const leadsDoc = JSON.parse(readFileSync(join(ROOT, "site/data/leads.json"), "utf8"));
const investigateDoc = JSON.parse(readFileSync(join(ROOT, "site/data/investigate_questions.json"), "utf8"));
const PAGES = [
  { output: "site/leads/questions/index.html", allOnOnePage: false },
  { output: "site/leads/questions/all/index.html", allOnOnePage: true },
];
const check = process.argv.includes("--check");

for (const page of PAGES) {
  const output = join(ROOT, page.output);
  const html = renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc, allOnOnePage: page.allOnOnePage });
  const current = existsSync(output) ? readFileSync(output, "utf8") : null;
  if (current === html) {
    console.log(`Lead questions page ok: ${page.output}`);
  } else if (check) {
    console.error(`${page.output} is stale; run node tools/build_investigate_page.mjs`);
    process.exitCode = 1;
  } else {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, html);
    console.log("wrote", page.output);
  }
}
