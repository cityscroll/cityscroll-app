#!/usr/bin/env node
/*
 * Pinned replay for the two question pages.
 *
 * One command (`node tools/replay_lead_question_pages.mjs`) freezes the real
 * inputs by content hash and compares, offline:
 *
 *   before  The full text of every question as it was published at the base
 *           revision (site/leads/questions/all/index.html read from that
 *           revision).
 *   after   /leads/questions/ (the index that opens in place) and
 *           /leads/questions/all/ rendered now by the one renderer from the
 *           three data files.
 *
 * On /leads/questions/all/ each question card and each earlier checked entry
 * is one compared item: its HTML must be byte-identical to the base page. On
 * /leads/questions/ every question must keep its id and its place, every lead
 * line must carry the count, the out-of figure and the read date the base page
 * printed for that lead, and every earlier checked entry must be
 * byte-identical. Every lead figure printed on both rendered pages must equal
 * site/data/leads.json.
 *
 * --write stores the receipt; --check reruns and fails on a difference. The
 * run time is recorded but never compared.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  LEAD_QUESTIONS_ALL_PATH,
  LEAD_QUESTIONS_ALL_URL,
  LEAD_QUESTIONS_PATH,
  LEAD_QUESTIONS_URL,
  renderLeadQuestionsPage,
} from "../site/lead_questions_page.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RECEIPT_PATH = "test/fixtures/lead-question-pages-replay/replay-receipt.json";
export const RECEIPT_SCHEMA = "cityscroll.pinned_replay_receipt.v1";
export const COMMAND = "node tools/replay_lead_question_pages.mjs --check";
export const BASE_PAGE_PATH = "site/leads/questions/all/index.html";
export const INPUT_PATHS = Object.freeze([
  "site/data/lead_questions.json",
  "site/data/leads.json",
  "site/data/investigate_questions.json",
]);
const EXAMPLE_LIMIT = 8;

export const NOT_ESTABLISHED = Object.freeze([
  "What a deployed address answers: the replay renders offline under Node.js and makes no request, so the 200 answer of the published address is read back separately after deployment.",
  "Layout and behaviour in a browser: the replay compares HTML text, not a rendered page. Heights, control sizes, the record chips, links to a question id, print and the page without scripts are measured by the browser check test/functional/35_question_index.py.",
  "That the short sentences say the same thing as the long ones: the replay checks their figures and length, not their wording.",
  "Figures in the earlier checked entries: those come from site/data/investigate_questions.json, not the lead file, and are compared only as item HTML between the pages.",
  "Later data: the receipt is pinned to the input hashes it names; a refreshed lead file needs a new run.",
]);

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const describe = (filePath, text) => ({ path: filePath, sha256: sha256(text), bytes: Buffer.byteLength(text) });

/** The text between `open` and the next `close` after it, from `from` on; null when there is none. */
function between(text, open, close, from = 0) {
  const start = text.indexOf(open, from);
  if (start === -1) return null;
  const end = text.indexOf(close, start + open.length);
  if (end === -1) return null;
  return { value: text.slice(start + open.length, end), start, end: end + close.length };
}

/** Every stretch of `text` that starts with `open` and ends with the next `close`. */
function stretches(text, open, close) {
  const found = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(open, cursor);
    if (start === -1) break;
    const end = text.indexOf(close, start);
    if (end === -1) break;
    found.push(text.slice(start, end + close.length));
    cursor = end + close.length;
  }
  return found;
}

const attribute = (tag, name) => between(tag, ` ${name}="`, '"')?.value ?? null;

/** Every question card and earlier checked entry on a page, keyed by kind and id. */
function itemKey(article) {
  const tag = article.slice(0, article.indexOf(">") + 1);
  const question = attribute(tag, "data-suggested-question");
  if (question !== null) return `question:${question}`;
  const earlier = attribute(tag, "data-question");
  return earlier !== null ? `earlier:${earlier}` : null;
}

export function pageItems(html) {
  const pairs = stretches(html, "<article", "</article>").map((article) => [itemKey(article), article]).filter(([key]) => key !== null);
  const items = new Map(pairs);
  if (items.size !== pairs.length) throw new Error("An item appears twice on a page");
  return items;
}

/** The figure a tag prints: its machine value and the text a reader sees. */
function shownFigure(html, marker) {
  const value = between(html, `${marker}="`, '"');
  if (!value) return null;
  const text = between(html, ">", "<", value.end - 1);
  return { value: Number(value.value), text: text ? text.value : "" };
}

/** One comparison: a figure as printed against the published value. */
function checkFigure(item, lead, figure, shown, published, exactText) {
  const same = shown !== null && shown.value === published && (!exactText || shown.text === Number(published).toLocaleString("en-US"));
  return same ? null : { item, lead, figure, shown: shown ? shown.text : null, published: published ?? null };
}

/** The count and the out-of figure of one listed lead. */
function leadRowChecks(key, row, leadsDoc) {
  const slug = attribute(row, "data-lead-ref");
  const published = leadsDoc.leads[slug];
  return [
    checkFigure(key, slug, "count", shownFigure(row, "data-lead-count"), published?.count, true),
    checkFigure(key, slug, "out_of", shownFigure(row, "data-lead-out-of"), published?.out_of, true),
  ];
}

/** Every figure in one sentence of what was already read together. */
function readRowChecks(key, row, leadsDoc) {
  const slug = attribute(row, "data-read-lead");
  const figures = leadsDoc.leads[slug]?.figures || {};
  return stretches(row, "<b data-read-figure=", "</b>").map((figure) => {
    const name = attribute(figure, "data-read-figure");
    return checkFigure(key, slug, name, shownFigure(figure, "data-read-value"), figures[name]?.value, false);
  });
}

function leadFigureDifferences(key, card, leadsDoc) {
  const checks = [
    ...stretches(card, "<li data-lead-ref=", "</li>").flatMap((row) => leadRowChecks(key, row, leadsDoc)),
    ...stretches(card, "<li data-read-lead=", "</li>").flatMap((row) => readRowChecks(key, row, leadsDoc)),
  ];
  return { compared: checks.length, differences: checks.filter(Boolean) };
}

/** Compare every lead figure printed on a page with the lead file. */
export function compareFigures(html, leadsDoc) {
  const differences = [];
  let compared = 0;
  for (const [key, card] of pageItems(html)) {
    if (!key.startsWith("question:")) continue;
    const result = leadFigureDifferences(key, card, leadsDoc);
    compared += result.compared;
    differences.push(...result.differences);
  }
  return { compared, differences };
}

function compareItems(reference, candidate) {
  const differences = [];
  const keys = new Set([...reference.keys(), ...candidate.keys()]);
  for (const key of keys) {
    if (reference.get(key) !== candidate.get(key)) {
      differences.push({ item: key, in_reference: reference.has(key), in_candidate: candidate.has(key) });
    }
  }
  const sameOrder = [...reference.keys()].join("\n") === [...candidate.keys()].join("\n");
  return { compared: keys.size, differences, same_order: sameOrder };
}

function lineDifferences(reference, candidate) {
  const before = reference.split("\n");
  const after = candidate.split("\n");
  if (before.length !== after.length) return { count: null, line_count: [before.length, after.length], examples: [] };
  const changed = [];
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] !== after[index]) changed.push({ line: index + 1, before: before[index].slice(0, 240), after: after[index].slice(0, 240) });
  }
  return { count: changed.length, line_count: [before.length, after.length], examples: changed.slice(0, EXAMPLE_LIMIT) };
}

/** Every row of the index, keyed by question id, in page order. */
export function indexRows(html) {
  const pairs = stretches(html, '<li class="question-row"', "</details></li>").map((row) => [attribute(row.slice(0, row.indexOf(">") + 1), "data-question-row"), row]);
  const rows = new Map(pairs);
  if (rows.size !== pairs.length) throw new Error("A question appears twice on the index");
  return rows;
}

const leadLines = (html) => stretches(html, "<li data-lead-ref=", "</li>");
const readDay = (line) => between(line, '<time datetime="', '"')?.value ?? null;

/** Every figure one index row prints, against the lead file. */
function indexLineChecks(key, line, leadsDoc) {
  const slug = attribute(line, "data-lead-ref");
  const figures = leadsDoc.leads[slug]?.figures || {};
  const named = stretches(line, "<span data-read-figure=", "</span>").map((figure) => {
    const name = attribute(figure, "data-read-figure");
    return checkFigure(key, slug, name, shownFigure(figure, "data-read-value"), figures[name]?.value, false);
  });
  return [...leadRowChecks(key, line, leadsDoc), ...named];
}

function indexRowChecks(key, row, leadsDoc) {
  const checks = leadLines(row).flatMap((line) => indexLineChecks(key, line, leadsDoc));
  const headline = between(row, "<b data-headline-lead=", "</b>");
  if (headline) {
    const tag = `<b data-headline-lead=${headline.value}`;
    const slug = attribute(tag.replace("<b", "<b "), "data-headline-lead");
    const published = leadsDoc.leads[slug];
    const unit = published?.figures?.out_of?.unit || published?.figures?.count?.unit;
    const expected = published ? `${published.count.toLocaleString("en-US")} of ${published.out_of.toLocaleString("en-US")} ${unit}` : null;
    const text = tag.slice(tag.indexOf(">") + 1);
    const same = published && published.count !== published.out_of && text === expected
      && Number(attribute(tag, "data-headline-count")) === published.count && Number(attribute(tag, "data-headline-out-of")) === published.out_of;
    checks.push(same ? null : { item: key, lead: slug, figure: "headline", shown: text, published: expected });
  }
  return checks;
}

/** Compare every lead figure printed on the index with the lead file. */
export function compareIndexFigures(html, leadsDoc) {
  const checks = [...indexRows(html)].flatMap(([id, row]) => indexRowChecks(`question:${id}`, row, leadsDoc));
  return { compared: checks.length, differences: checks.filter(Boolean) };
}

/** What a card or a row says about each of its leads: the lead, its count, what it is out of and the read date. */
const leadFact = (line) => [attribute(line, "data-lead-ref"), shownFigure(line, "data-lead-count")?.text, shownFigure(line, "data-lead-out-of")?.text, readDay(line)].join(" | ");
const leadFacts = (html) => leadLines(html).map(leadFact);

/**
 * The index against the base page: the same questions in the same order, and
 * for each lead of each question the count, the out-of figure and the read
 * date the base page printed; the earlier checked entries byte for byte.
 */
function compareIndexToBase(baseItems, html) {
  const rows = indexRows(html);
  const folded = pageItems(html);
  const differences = [];
  let leadLinesCompared = 0;
  const baseQuestions = [...baseItems.keys()].filter((key) => key.startsWith("question:"));
  for (const key of baseQuestions) {
    const row = rows.get(key.slice("question:".length));
    if (!row) {
      differences.push({ item: key, missing: true });
      continue;
    }
    const before = leadFacts(baseItems.get(key));
    const after = leadFacts(row);
    leadLinesCompared += before.length;
    if (before.join("\n") !== after.join("\n")) differences.push({ item: key, before, after });
  }
  for (const [key, entry] of baseItems) {
    if (!key.startsWith("question:") && folded.get(key) !== entry) differences.push({ item: key, in_candidate: folded.has(key) });
  }
  const order = (keys) => keys.join("\n");
  return {
    compared: baseItems.size,
    lead_lines_compared: leadLinesCompared,
    differences,
    same_order: order(baseQuestions) === order([...rows.keys()].map((id) => `question:${id}`))
      && order([...baseItems.keys()].filter((key) => !key.startsWith("question:"))) === order([...folded.keys()]),
  };
}

const anchorsMissing = (html, ids) => ids.filter((id) => !html.includes(` id="${id}"`));
const closedDetails = (html) => stretches(html, "<details", ">").filter((tag) => !tag.includes(" open")).length;

/** Run both sides over the given input texts. `basePage` is the published page at the base revision. */
export function replayQuestionPages({ questionsText, leadsText, investigateText, basePage }) {
  const questionsDoc = JSON.parse(questionsText);
  const leadsDoc = JSON.parse(leadsText);
  const investigateDoc = JSON.parse(investigateText);
  const index = renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc });
  const all = renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc, allOnOnePage: true });
  const baseItems = pageItems(basePage);
  const ids = questionsDoc.questions.map((entry) => entry.id);
  const rows = indexRows(index);
  const pages = {
    [LEAD_QUESTIONS_PATH]: {
      sha256: sha256(index),
      bytes: Buffer.byteLength(index),
      canonical_to_itself: index.includes(`<link rel="canonical" href="${LEAD_QUESTIONS_URL}">`),
      question_anchors_missing: anchorsMissing(index, ids),
      rows: rows.size,
      rows_open_as_loaded: [...rows.values()].filter((row) => row.includes("<details open>")).length,
      first_row_open: [...rows.values()][0]?.includes("<details open>") ?? false,
      headlines_shown: [...rows.values()].filter((row) => row.includes("<b data-headline-lead=")).length,
      rows_against_base_page: compareIndexToBase(baseItems, index),
      figures_against_lead_file: compareIndexFigures(index, leadsDoc),
    },
    [LEAD_QUESTIONS_ALL_PATH]: {
      sha256: sha256(all),
      bytes: Buffer.byteLength(all),
      canonical_to_itself: all.includes(`<link rel="canonical" href="${LEAD_QUESTIONS_ALL_URL}">`),
      question_anchors_missing: anchorsMissing(all, ids),
      closed_questions: closedDetails(all),
      items_against_base_page: compareItems(baseItems, pageItems(all)),
      figures_against_lead_file: compareFigures(all, leadsDoc),
      lines_differing_from_base_page: lineDifferences(basePage, all),
    },
  };
  const linkToAll = stretches(index, `<a href="${LEAD_QUESTIONS_ALL_PATH}"`, "</a>").filter((link) => link.endsWith(">All on one page</a>")).length;
  const failures = [];
  for (const [address, page] of Object.entries(pages)) {
    if (!page.canonical_to_itself) failures.push(`${address}: not canonical to itself`);
    if (page.question_anchors_missing.length) failures.push(`${address}: question anchors missing`);
    if (page.figures_against_lead_file.differences.length) failures.push(`${address}: a figure differs from the lead file`);
    if (page.figures_against_lead_file.compared === 0) failures.push(`${address}: no figure was compared`);
  }
  const indexPage = pages[LEAD_QUESTIONS_PATH];
  const allPage = pages[LEAD_QUESTIONS_ALL_PATH];
  if (indexPage.rows !== ids.length) failures.push(`${LEAD_QUESTIONS_PATH}: ${indexPage.rows} rows for ${ids.length} questions`);
  if (!indexPage.first_row_open || indexPage.rows_open_as_loaded !== 1) failures.push(`${LEAD_QUESTIONS_PATH}: exactly the first row must be open as loaded`);
  if (indexPage.rows_against_base_page.differences.length || !indexPage.rows_against_base_page.same_order) failures.push(`${LEAD_QUESTIONS_PATH}: rows differ from the base page`);
  if (allPage.closed_questions) failures.push(`${LEAD_QUESTIONS_ALL_PATH}: a question is closed`);
  if (allPage.items_against_base_page.differences.length || !allPage.items_against_base_page.same_order) failures.push(`${LEAD_QUESTIONS_ALL_PATH}: items differ from the base page`);
  if (linkToAll !== 1) failures.push(`${LEAD_QUESTIONS_PATH}: expected one 'All on one page' link, found ${linkToAll}`);
  return {
    items_compared: baseItems.size,
    questions: ids.length,
    earlier_entries: baseItems.size - ids.length,
    link_to_all_on_question_page: linkToAll,
    pages,
    failures,
    verdict: failures.length ? "fail" : "pass",
  };
}

function readAt(revision, filePath) {
  return execFileSync("git", ["show", `${revision}:${filePath}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

export function buildReceipt({ baseRevision, root = ROOT, read = readAt } = {}) {
  const started = performance.now();
  const texts = INPUT_PATHS.map((filePath) => readFileSync(path.join(root, filePath), "utf8"));
  const basePage = read(baseRevision, BASE_PAGE_PATH);
  const result = replayQuestionPages({ questionsText: texts[0], leadsText: texts[1], investigateText: texts[2], basePage });
  return {
    schema: RECEIPT_SCHEMA,
    subject: "The question page as a short index that opens in place, with the full text of every question kept unchanged at /leads/questions/all/",
    base_revision: baseRevision,
    command: COMMAND,
    sides: {
      before: `${BASE_PAGE_PATH} as published at base_revision, frozen by the sha256 and size under inputs.base_page`,
      after: `${LEAD_QUESTIONS_PATH} and ${LEAD_QUESTIONS_ALL_PATH} rendered from the data files frozen under inputs.data`,
    },
    inputs: {
      base_page: describe(BASE_PAGE_PATH, basePage),
      data: INPUT_PATHS.map((filePath, position) => describe(filePath, texts[position])),
    },
    ...result,
    not_established: NOT_ESTABLISHED,
    run_time_ms: Math.round(performance.now() - started),
  };
}

const comparable = ({ run_time_ms: _runTime, ...rest }) => JSON.stringify(rest);

function main(argv) {
  const receiptFile = path.join(ROOT, RECEIPT_PATH);
  const stored = existsSync(receiptFile) ? JSON.parse(readFileSync(receiptFile, "utf8")) : null;
  const revisionFlag = argv.indexOf("--base-revision");
  const baseRevision = revisionFlag !== -1 ? argv[revisionFlag + 1] : stored?.base_revision;
  if (!baseRevision) throw new Error("Name the base revision with --base-revision <commit>");
  const receipt = buildReceipt({ baseRevision });
  if (argv.includes("--write")) {
    mkdirSync(path.dirname(receiptFile), { recursive: true });
    writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
    console.log("wrote", RECEIPT_PATH);
  } else if (argv.includes("--check") && (!stored || comparable(stored) !== comparable(receipt))) {
    console.error(`${RECEIPT_PATH} does not match this run; rerun with --write and review the difference`);
    process.exitCode = 1;
  }
  console.log(`${receipt.verdict}: ${receipt.items_compared} items compared on each of two pages against the base page, ${receipt.pages[LEAD_QUESTIONS_PATH].rows_against_base_page.lead_lines_compared} lead lines on the index, in ${receipt.run_time_ms} ms`);
  for (const failure of receipt.failures) console.error(failure);
  if (receipt.verdict !== "pass") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
