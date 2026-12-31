#!/usr/bin/env node
/*
 * Pinned replay for the third-record row of the question pages.
 *
 * One command (`node tools/replay_question_third_record.mjs`) freezes the real
 * inputs by content hash and compares, offline:
 *
 *   before  /leads/questions/ and /leads/questions/all/ as published at the
 *           base revision (the committed pages read from that revision).
 *   after   The same two pages rendered now from the three data files. No
 *           published question names a third record, so both must come out
 *           byte for byte as before: no group heading, no extra line.
 *
 * It then renders the same renderer once more with a small synthetic fixture
 * (test/fixtures/question-third-record/fixture.json: made-up leads laid over
 * three published questions) and records that each such question is one more
 * row in the group "Three records read together", never a new card.
 *
 * --write stores the receipt; --check reruns and fails on a difference;
 * --render-fixture <dir> writes the fixture pages for the browser check. The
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
  LEAD_QUESTIONS_PATH,
  THREE_RECORDS_HEADING,
  TWO_RECORDS_HEADING,
  renderLeadQuestionsPage,
} from "../site/lead_questions_page.mjs";
import { compareFigures, compareIndexFigures, indexRows, pageItems } from "./replay_lead_question_pages.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURE_PATH = "test/fixtures/question-third-record/fixture.json";
export const FIXTURE_SCHEMA = "cityscroll.question_third_record_fixture.v1";
export const RECEIPT_PATH = "test/fixtures/question-third-record/replay-receipt.json";
export const RECEIPT_SCHEMA = "cityscroll.pinned_replay_receipt.v1";
export const COMMAND = "node tools/replay_question_third_record.mjs --check";
export const INPUT_PATHS = Object.freeze([
  "site/data/lead_questions.json",
  "site/data/leads.json",
  "site/data/investigate_questions.json",
]);
export const BASE_PAGES = Object.freeze({
  [LEAD_QUESTIONS_PATH]: "site/leads/questions/index.html",
  [LEAD_QUESTIONS_ALL_PATH]: "site/leads/questions/all/index.html",
});
const EXAMPLE_LIMIT = 8;

export const NOT_ESTABLISHED = Object.freeze([
  "What a deployed address answers: the replay renders offline under Node.js and makes no request, so the published address is read back separately after deployment.",
  "How a real third record reads: no published question names one yet. The three-record rows here come from a synthetic fixture whose leads and figures are made up.",
  "Layout and behaviour in a browser: the replay compares HTML text. Row heights, where the first three-record row starts, the record chips, print and the page without scripts are measured by the browser check test/functional/35_question_index.py, on the published page and on the fixture page.",
  "Later data: the receipt is pinned to the input hashes it names; a refreshed lead file or question file needs a new run.",
]);

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const describe = (filePath, text) => ({ path: filePath, sha256: sha256(text), bytes: Buffer.byteLength(text) });
const occurrences = (text, piece) => text.split(piece).length - 1;

/** Lay the fixture over the published files: its made-up leads, and a third record on the questions it places. */
export function applyFixture(questionsDoc, leadsDoc, fixture) {
  if (fixture?.schema !== FIXTURE_SCHEMA) throw new Error("Unknown third-record fixture");
  const questions = questionsDoc.questions.map((entry) => ({ ...entry }));
  for (const { position, third_record: third } of fixture.overlay) {
    if (!questions[position]) throw new Error(`The fixture places a third record on question ${position}, which is not there`);
    questions[position].third_record = third;
  }
  return {
    questionsDoc: { ...questionsDoc, questions },
    leadsDoc: { ...leadsDoc, leads: { ...leadsDoc.leads, ...fixture.leads } },
  };
}

/** The pages as rendered with the fixture laid over the given files. */
export function renderFixturePages({ questionsDoc, leadsDoc, investigateDoc, fixture }) {
  const laid = applyFixture(questionsDoc, leadsDoc, fixture);
  return {
    leadsDoc: laid.leadsDoc,
    questionsDoc: laid.questionsDoc,
    index: renderLeadQuestionsPage({ ...laid, investigateDoc }),
    all: renderLeadQuestionsPage({ ...laid, investigateDoc, allOnOnePage: true }),
  };
}

function lineDifferences(reference, candidate) {
  const before = reference.split("\n");
  const after = candidate.split("\n");
  const changed = [];
  for (let index = 0; index < Math.max(before.length, after.length); index += 1) {
    if (before[index] !== after[index]) changed.push({ line: index + 1, before: (before[index] ?? "").slice(0, 240), after: (after[index] ?? "").slice(0, 240) });
  }
  return { count: changed.length, line_count: [before.length, after.length], examples: changed.slice(0, EXAMPLE_LIMIT) };
}

function itemDifferences(reference, candidate) {
  const keys = new Set([...reference.keys(), ...candidate.keys()]);
  const differences = [...keys].filter((key) => reference.get(key) !== candidate.get(key))
    .map((key) => ({ item: key, in_before: reference.has(key), in_after: candidate.has(key) }));
  return { compared: keys.size, differences: differences.slice(0, EXAMPLE_LIMIT), difference_count: differences.length };
}

const groupList = (html, group) => {
  const open = `<ul class="question-list" data-question-group="${group}">`;
  const start = html.indexOf(open);
  if (start === -1) return null;
  return html.slice(start, html.indexOf("\n</ul>", start));
};

/** Whether an opened row ends with its third record: the mark, the count, what it is out of, the read date and only the first usual explanation. */
function thirdRecordIsLastLine(entry, row, lead) {
  const lines = row.split("<li data-lead-ref=").slice(1);
  const last = lines[lines.length - 1] || "";
  const [first, ...others] = lead.ordinary_explanations;
  return lines.length === entry.leads.length + 1
    && last.startsWith(`"${entry.third_record.lead}" data-third-record="${entry.third_record.record_kind}"`)
    && last.includes(`>Third record: ${entry.third_record.record_kind}</span>`)
    && last.includes(`data-lead-count="${lead.count}"`) && last.includes(`data-lead-out-of="${lead.out_of}"`)
    && last.includes(`<time datetime="${lead.what_was_read[0].read_on}">`)
    && last.includes(`Usual explanation: ${first}<`)
    && !others.some((text) => last.includes(text));
}

/** What the fixture page shows about its three-record rows. */
function describeFixture({ index, all, leadsDoc, questionsDoc }, fixture, fixtureText, publishedQuestions) {
  const rows = indexRows(index);
  const withThird = questionsDoc.questions.filter((entry) => entry.third_record);
  const three = groupList(index, 3);
  const two = groupList(index, 2);
  const inThree = three ? [...indexRows(three).keys()] : [];
  const inTwo = two ? [...indexRows(two).keys()] : [];
  const closedLines = withThird.filter((entry) => {
    const row = rows.get(entry.id) || "";
    const head = row.slice(0, row.indexOf("<details"));
    return head.includes(`<span class="question-row-third" data-third-lead="${entry.third_record.lead}"><b>+ ${entry.third_record.record_kind}:</b> `);
  }).length;
  const openedLast = withThird.filter((entry) => thirdRecordIsLastLine(entry, rows.get(entry.id) || "", leadsDoc.leads[entry.third_record.lead])).length;
  const cards = pageItems(all);
  const onLongPage = withThird.filter((entry) => (cards.get(`question:${entry.id}`) || "").includes(`>Third record: ${entry.third_record.record_kind}</span>`)).length;
  const fixtureFiguresOnIndex = compareIndexFigures(index, leadsDoc);
  const fixtureFiguresOnAll = compareFigures(all, leadsDoc);
  const facts = {
    fixture: describe(FIXTURE_PATH, fixtureText),
    third_records_laid_over: withThird.length,
    rows: rows.size,
    cards_on_long_page: [...cards.keys()].filter((key) => key.startsWith("question:")).length,
    three_record_heading_count: occurrences(index, `>${THREE_RECORDS_HEADING} <span class="question-group-count">${withThird.length}</span></h2>`),
    two_record_heading_count: occurrences(index, `>${TWO_RECORDS_HEADING} <span class="question-group-count">${publishedQuestions - withThird.length}</span></h2>`),
    three_record_group_above_two: three !== null && two !== null && index.indexOf(three) < index.indexOf(two),
    rows_in_three_record_group: inThree.length,
    rows_in_two_record_group: inTwo.length,
    three_record_rows_with_closed_line: closedLines,
    three_record_rows_with_third_record_last_when_opened: openedLast,
    third_record_shown_on_long_page: onLongPage,
    rows_open_as_loaded: [...rows.values()].filter((row) => row.includes("<details open>")).length,
    first_row_open: [...rows.values()][0]?.includes("<details open>") ?? false,
    figures_against_lead_file: { compared: fixtureFiguresOnIndex.compared + fixtureFiguresOnAll.compared, differences: [...fixtureFiguresOnIndex.differences, ...fixtureFiguresOnAll.differences] },
  };
  const failures = [];
  const expect = (condition, message) => { if (!condition) failures.push(`fixture: ${message}`); };
  expect(withThird.length === fixture.overlay.length && withThird.length > 0, "not every third record was laid over a question");
  expect(facts.rows === publishedQuestions && facts.cards_on_long_page === publishedQuestions, "a third record added or removed a row or a card");
  expect(facts.three_record_heading_count === 1 && facts.two_record_heading_count === 1 && facts.three_record_group_above_two, "the two group headings are not each shown once, three above two");
  expect(inThree.join("\n") === withThird.map((entry) => entry.id).join("\n"), "the three-record group does not hold exactly the questions with a third record");
  expect(facts.rows_in_two_record_group === publishedQuestions - withThird.length, "the two-record group does not hold the rest");
  expect(closedLines === withThird.length, "a three-record row lacks its closed line");
  expect(openedLast === withThird.length, "an opened three-record row does not end with its third record, count, out-of figure, read date and first usual explanation");
  expect(onLongPage === withThird.length, "the long page lacks a third record");
  expect(facts.first_row_open && facts.rows_open_as_loaded === 1, "exactly the first row must be open as loaded");
  expect(facts.figures_against_lead_file.differences.length === 0, "a figure differs from the lead file");
  expect(occurrences(index, "records read together") === 2, "a group other than three and two records read together is printed");
  return { facts, failures };
}

/** Run both sides over the given texts. `basePages` holds the two published pages at the base revision. */
export function replayThirdRecord({ questionsText, leadsText, investigateText, basePages, fixtureText }) {
  const fixture = JSON.parse(fixtureText);
  const questionsDoc = JSON.parse(questionsText);
  const leadsDoc = JSON.parse(leadsText);
  const investigateDoc = JSON.parse(investigateText);
  const rendered = {
    [LEAD_QUESTIONS_PATH]: renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc }),
    [LEAD_QUESTIONS_ALL_PATH]: renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc, allOnOnePage: true }),
  };
  const failures = [];
  const pages = {};
  let itemsCompared = 0;
  for (const address of Object.keys(BASE_PAGES)) {
    const before = basePages[address];
    const after = rendered[address];
    const items = address === LEAD_QUESTIONS_PATH
      ? itemDifferences(new Map([...indexRows(before), ...pageItems(before)]), new Map([...indexRows(after), ...pageItems(after)]))
      : itemDifferences(pageItems(before), pageItems(after));
    itemsCompared += items.compared;
    pages[address] = {
      before: { sha256: sha256(before), bytes: Buffer.byteLength(before) },
      after: { sha256: sha256(after), bytes: Buffer.byteLength(after) },
      byte_identical: before === after,
      items,
      lines: lineDifferences(before, after),
      group_headings: occurrences(after, "records read together"),
      third_record_marks: occurrences(after, "data-third-record=") + occurrences(after, "data-third-lead="),
    };
    if (!pages[address].byte_identical) failures.push(`${address}: the page differs from the published page`);
    if (pages[address].group_headings || pages[address].third_record_marks) failures.push(`${address}: a group heading or a third record is shown with none published`);
  }
  const thirdRecordsPublished = questionsDoc.questions.filter((entry) => entry.third_record !== undefined).length;
  if (thirdRecordsPublished) failures.push("a published question names a third record: this replay is for the step before the first one");
  const fixtureSide = describeFixture(renderFixturePages({ questionsDoc, leadsDoc, investigateDoc, fixture }), fixture, fixtureText, questionsDoc.questions.length);
  failures.push(...fixtureSide.failures);
  return {
    items_compared: itemsCompared,
    questions: questionsDoc.questions.length,
    third_records_published: thirdRecordsPublished,
    pages,
    with_synthetic_fixture: fixtureSide.facts,
    failures,
    verdict: failures.length ? "fail" : "pass",
  };
}

function readAt(revision, filePath) {
  return execFileSync("git", ["show", `${revision}:${filePath}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

export const readFixtureText = (root = ROOT) => readFileSync(path.join(root, FIXTURE_PATH), "utf8");

export function buildReceipt({ baseRevision, root = ROOT, read = readAt } = {}) {
  const started = performance.now();
  const texts = INPUT_PATHS.map((filePath) => readFileSync(path.join(root, filePath), "utf8"));
  const basePages = Object.fromEntries(Object.entries(BASE_PAGES).map(([address, filePath]) => [address, read(baseRevision, filePath)]));
  const result = replayThirdRecord({ questionsText: texts[0], leadsText: texts[1], investigateText: texts[2], basePages, fixtureText: readFixtureText(root) });
  return {
    schema: RECEIPT_SCHEMA,
    subject: "A third record shown as one more row inside its question: the published question pages unchanged while no question names one, and the row itself on a synthetic fixture",
    base_revision: baseRevision,
    command: COMMAND,
    sides: {
      before: "The two question pages as published at base_revision, frozen by the sha256 and size under inputs.base_pages",
      after: `${LEAD_QUESTIONS_PATH} and ${LEAD_QUESTIONS_ALL_PATH} rendered from the data files frozen under inputs.data`,
    },
    inputs: {
      base_pages: Object.values(BASE_PAGES).map((filePath) => describe(filePath, read(baseRevision, filePath))),
      data: INPUT_PATHS.map((filePath, position) => describe(filePath, texts[position])),
    },
    ...result,
    not_established: NOT_ESTABLISHED,
    run_time_ms: Math.round(performance.now() - started),
  };
}

const comparable = ({ run_time_ms: _runTime, ...rest }) => JSON.stringify(rest);

function renderFixtureTo(directory) {
  const [questionsDoc, leadsDoc, investigateDoc] = INPUT_PATHS.map((filePath) => JSON.parse(readFileSync(path.join(ROOT, filePath), "utf8")));
  const pages = renderFixturePages({ questionsDoc, leadsDoc, investigateDoc, fixture: JSON.parse(readFixtureText()) });
  const files = {
    "leads/questions/index.html": pages.index,
    "leads/questions/all/index.html": pages.all,
    "data/leads.json": `${JSON.stringify(pages.leadsDoc)}\n`,
  };
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(directory, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  console.log(`wrote ${Object.keys(files).length} fixture files`);
}

function main(argv) {
  const renderFlag = argv.indexOf("--render-fixture");
  if (renderFlag !== -1) {
    if (!argv[renderFlag + 1]) throw new Error("Name a directory after --render-fixture");
    renderFixtureTo(path.resolve(argv[renderFlag + 1]));
    return;
  }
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
  const differing = Object.values(receipt.pages).filter((page) => !page.byte_identical).length;
  console.log(`${receipt.verdict}: ${receipt.items_compared} items compared on two pages against the published pages, ${differing} pages differ; ${receipt.with_synthetic_fixture.rows_in_three_record_group} three-record rows on the fixture page, in ${receipt.run_time_ms} ms`);
  for (const failure of receipt.failures) console.error(failure);
  if (receipt.verdict !== "pass") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
