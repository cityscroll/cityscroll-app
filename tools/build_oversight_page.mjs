#!/usr/bin/env node
// Writes the public oversight data, legacy index fallback, and /llms.txt from
// the committed oversight indicators and lead file.
//
//   node tools/build_oversight_page.mjs --write   rebuild every file
//   node tools/build_oversight_page.mjs --check   fail when a committed file is stale

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OVERSIGHT_PAGE_PATH, oversightOutputs as oversightPageOutputs } from "../site/oversight_pages.mjs";
import {
  CONTRACT_CLOCK_CLIENT,
  CONTRACT_CLOCK_ENDPOINT,
  PROPOSED_RETROACTIVE_CLIENT,
  PROPOSED_RETROACTIVE_ENDPOINT,
} from "../site/retroactive_live_panels.mjs";

export { LLMS_TEXT_PATH, OVERSIGHT_FINDING_PAGES_PATH, OVERSIGHT_PAGE_PATH } from "../site/oversight_pages.mjs";
export { CONTRACT_CLOCK_CLIENT, PROPOSED_RETROACTIVE_CLIENT };

const RETROACTIVE_LINK = `<p><a href="/browse/contracts/?retroactive=true">See the contracts registered after the start date</a></p></li>`;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OVERSIGHT_PAGE_SOURCE = "site/data/procurement_oversight_indicators.json";
export const LEADS_PAGE_SOURCE = "site/data/leads.json";

export function injectContractClock(html) {
  const withoutSection = html.replace(/\n<section class="oversight-measure" id="contract-stage-clock"[\s\S]*?<\/section>\n/, "\n");
  const stripped = withoutSection.replace(/\n\(function \(\) \{\n {2}var root = document\.getElementById\("contract-stage-clock"\);[\s\S]*?\n\}\)\(\);\n/, "\n");
  html = stripped.replace('<p><a href="#contract-stage-clock">Pending registration and the stage clock</a></p>', "");
  const marker = 'href="#proposed-contracts-already-started">Proposed contracts already started</a></p></li>';
  if (!html.includes(marker)) return html;
  const linked = html.replace(
    marker,
    `${marker.slice(0, -5)}<p><a href="#contract-stage-clock">Pending registration and the stage clock</a></p></li>`,
  );
  const section = `
<section class="oversight-measure" id="contract-stage-clock" data-endpoint="${CONTRACT_CLOCK_ENDPOINT}" aria-labelledby="contract-stage-clock-title">
<h2 id="contract-stage-clock-title">Pending registration and the stage clock</h2>
<p>Checkbook pending contracts whose printed start date is already past, counted apart for standard contracts, discretionary awards, and master-agreement pool controls, plus the observed time at each measured stage beside the Comptroller's published benchmark.</p>
<p data-contract-clock-status="1">The contract clock is not available right now.</p>
<div data-contract-clock-live="1" hidden></div>
</section>`;
  const withSection = linked.replace("</section>\n<script>", `</section>\n${section}\n<script>`);
  if (!withSection.includes('getElementById("contract-stage-clock")')) {
    return withSection.replace("</script>", `\n${CONTRACT_CLOCK_CLIENT}\n</script>`);
  }
  return withSection;
}

export function injectProposedRetroactive(html) {
  if (!html.includes(RETROACTIVE_LINK) || html.includes('id="proposed-contracts-already-started"')) return html;
  const linked = html.replace(
    RETROACTIVE_LINK,
    `<p><a href="/browse/contracts/?retroactive=true">See the contracts registered after the start date</a></p><p><a href="#proposed-contracts-already-started">Proposed contracts already started</a></p></li>`,
  );
  const section = `
<section class="oversight-measure" id="proposed-contracts-already-started" data-endpoint="${PROPOSED_RETROACTIVE_ENDPOINT}" aria-labelledby="proposed-contracts-already-started-title">
<h2 id="proposed-contracts-already-started-title">Proposed contracts already started</h2>
<p>Contracts proposed in the City Record whose start date has already passed, while written comments are still open. Standard procurements are listed apart from Council and borough discretionary line-item appropriations.</p>
<p data-proposed-retroactive-status="1">The current list is not available right now.</p>
<div data-proposed-retroactive-live="1" hidden></div>
</section>
<script>${PROPOSED_RETROACTIVE_CLIENT}</script>`;
  return linked.replace("</ol>", `</ol>${section}`);
}

function readLeadsDocument() {
  return JSON.parse(readFileSync(resolve(ROOT, LEADS_PAGE_SOURCE), "utf8"));
}

export function oversightOutputs(document, options = {}) {
  const leads = options.leads === undefined ? readLeadsDocument() : options.leads;
  const outputs = oversightPageOutputs(document, { ...options, leads });
  const page = outputs.get(OVERSIGHT_PAGE_PATH);
  if (typeof page === "string") outputs.set(OVERSIGHT_PAGE_PATH, injectContractClock(injectProposedRetroactive(page)));
  return outputs;
}

export function serializeProcurementOversightDocument(document) {
  // Only the agency table's rows and the source dates differ from two-space
  // JSON. Scope the rewrite to those entry-level objects, leaving all other
  // arrays alone.
  const pretty = JSON.stringify(document, null, 2);
  const text = pretty.replace(/^ {6}"agency_rows": \{\n[\s\S]*?^ {6}\}/gm, (table) =>
    table.replace(/(^ {8}"rows": )(\[\n[\s\S]*?^ {8}\])/m, (_, key, rows) =>
      `${key}[\n${JSON.parse(rows).map((row) => `          ${JSON.stringify(row)}`).join(",\n")}\n        ]`))
    .replace(/^( {6}"source_reads": )(\{\n[\s\S]*?^ {6}\})/gm, (_, key, reads) => `${key}${JSON.stringify(JSON.parse(reads))}`);
  return `${text}\n`;
}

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
