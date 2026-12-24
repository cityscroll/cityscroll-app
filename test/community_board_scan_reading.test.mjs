/**
 * Reading a community board's scanned letter with character recognition.
 *
 * Nothing here reaches a publisher or runs a PDF tool: the board's site, the
 * text layer, and the page recognition are all doubles. What is pinned is that
 * a scan is read and marked as a scan, that a document with a text layer reads
 * exactly as it did before, and that nothing illegible is published.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  HEARING_CONTEXT_PLAN,
  HEARING_DOCUMENT_MAX_OCR_PAGES,
  acquireBoard,
  acquireHearingContext,
  acquisitionContext,
} from "../tools/acquire_community_board_hearing_context.mjs";
import {
  LETTER_MAX_CHARACTERS,
  LETTER_MAX_PASSAGES,
  parseLetterPassages,
} from "../warehouse/lib/community_board_hearing_context.mjs";
import {
  HEARING_CONTEXT_STRINGS,
  communityBoardHearingContextForBoard,
  renderCommunityBoardHearingContextSection,
} from "../site/community_board_hearing_context.mjs";
import { buildArtifact, buildBoard } from "../tools/build_community_board_hearing_context.mjs";
import { readingFromPageTexts } from "./helpers/document_reader_stand_in.mjs";
import { hearingContextPublisher } from "./helpers/hearing_context_publisher.mjs";

const PLAN = HEARING_CONTEXT_PLAN.find((entry) => entry.previous_cycle);
const BEFORE = JSON.parse(readFileSync(new URL("./fixtures/hearing_context_before_reader.json", import.meta.url), "utf8"));

const PARAGRAPH_ONE = "The board asks the city to restore the funding for the library branch on Cortelyou Road in this budget.";
const PARAGRAPH_TWO = "We also ask that the Department of Parks and Recreation be given the staff it needs for our parks.";
const GARBAGE = "~~ |l1 =—= ;;: aa£ <<_ rnrn ]]|| 0O0 ~^ ii== |\\/| xqz fj3k ##@ ..,, vv^^ zzkw qqx";

async function withDir(run) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hearing-scan-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A stand-in reading whose pages are the texts the test supplied. */
function scanReader(ocrPages, calls = []) {
  return (options) => {
    calls.push(options);
    const pages = ocrPages.map((text) => (
      text ? { text, method: "ocr" } : { text: "", method: "none", ocr_required: true }
    ));
    // The external reader keeps recognized pages in the cache directory it was given.
    if (options.cacheDir) {
      const ocrDir = path.join(options.cacheDir, "ocr");
      mkdirSync(ocrDir, { recursive: true });
      writeFileSync(path.join(ocrDir, "pages.json"), `${JSON.stringify(pages)}\n`);
    }
    const empty = pages.some((page) => page.method === "none");
    return readingFromPageTexts({
      sha256: "ab".repeat(32),
      bytes: options.bytes?.length ?? 0,
      pages,
      status: empty ? "partial" : "ok",
      reason: empty ? "ocr_pending" : null,
      ocr: "stand-in-ocr",
      ocrPending: pages.flatMap((page, index) => (page.method === "none" ? [index + 1] : [])),
      pagesOcrPending: pages.filter((page) => page.method === "none").length,
      ocrPagesRun: pages.filter((page) => page.method === "ocr").length,
    });
  };
}

async function acquire(ocrPages, { publisher = hearingContextPublisher(), calls = [], ...context } = {}) {
  return acquireBoard(PLAN, acquisitionContext({
    ...publisher,
    directory: path.join(os.tmpdir(), "hearing-scan-no-retained-fixture"),
    ocrCacheDir: null,
    readScan: scanReader(ocrPages, calls),
    ...context,
  }));
}
const letterOf = (observation) => observation.previous_cycle.documents.find((entry) => entry.id === "comment-letter");

test("documents with a text layer read exactly as they did before the shared reader", async () => {
  const calls = [];
  const observation = await acquire([PARAGRAPH_ONE], { calls });
  const withoutLetter = (value) => {
    const copy = structuredClone(value);
    copy.previous_cycle.documents = copy.previous_cycle.documents.filter((entry) => entry.id !== "comment-letter");
    return JSON.stringify(copy, null, 2);
  };
  assert.equal(withoutLetter(observation), withoutLetter(BEFORE));
  assert.equal(calls.length, 1, "only the scan goes through character recognition");
});

test("a scan is read by character recognition and records how", async () => {
  const calls = [];
  const letter = letterOf(await acquire([PARAGRAPH_ONE, `${PARAGRAPH_TWO}\n`, ""], { calls }));
  assert.equal(letter.extraction.state, "extracted");
  assert.equal(letter.extraction.method, "ocr");
  assert.equal(letter.extraction.ocr_attempted, true);
  assert.equal(letter.extraction.quality_state, "high");
  assert.equal(letter.extraction.pages, 3);
  assert.equal(letter.extraction.pages_read_by_ocr, 2);
  assert.equal(letter.extraction.pages_without_text, 1);
  assert.equal(letter.letter.pages_without_text, 1);
  assert.ok(letter.extraction.characters >= PARAGRAPH_ONE.length + PARAGRAPH_TWO.length);
  assert.deepEqual(calls[0].ocr, { mode: "flagged", maxNewPages: HEARING_DOCUMENT_MAX_OCR_PAGES, skipLowSignalLabels: false });
});

test("a scan that yields too little stays unread, with the measured result", async () => {
  for (const pages of [["", ""], [GARBAGE], [null]]) {
    const letter = letterOf(await acquire(pages));
    assert.equal(letter.extraction.state, "not_extracted");
    assert.equal(letter.extraction.ocr_attempted, true);
    assert.ok(letter.extraction.reasons.length >= 1);
    assert.equal("letter" in letter, false, "nothing is quoted from a letter that was not read");
  }
});

test("a letter none of whose paragraphs is legible is not described as read", async () => {
  // Enough ordinary words to pass as a document, in lines too short to quote.
  const letter = letterOf(await acquire(["The city\n\nof the board\n\nto the park\n\nand the staff"]));
  assert.equal(letter.extraction.state, "not_extracted");
  assert.match(letter.extraction.reasons.join(" "), /no legible paragraph/);
});

test("a read letter carries its paragraphs with their pages, and counts what it leaves out", async () => {
  const letter = letterOf(await acquire([`${PARAGRAPH_ONE.replace(" for ", "\nfor ")}\n\n${GARBAGE}`, PARAGRAPH_TWO]));
  assert.deepEqual(letter.letter.passages, [
    { page_number: 1, method: "ocr", text: PARAGRAPH_ONE },
    { page_number: 2, method: "ocr", text: PARAGRAPH_TWO },
  ]);
  assert.equal(letter.letter.passages_illegible, 1);
  assert.equal(letter.letter.passages_beyond_cap, 0);
});

test("a letter with a text layer is read from it, without character recognition", async () => {
  const calls = [];
  const publisher = hearingContextPublisher({ text: { "comment-letter": `${PARAGRAPH_ONE}\n\f${PARAGRAPH_TWO}\n\f` } });
  const letter = letterOf(await acquire([], { publisher, calls }));
  assert.equal(calls.length, 0);
  assert.equal(letter.extraction.ocr_attempted, false);
  assert.deepEqual(letter.letter.passages.map((entry) => [entry.page_number, entry.method]), [[1, "text_layer"], [2, "text_layer"]]);
});

test("a structured document read from a scan is not parsed into facts", async () => {
  const publisher = hearingContextPublisher({ text: { "ratified-minutes": "\f" } });
  const observation = await acquire(["It was RESOLVED (25-0-1) to send a Letter of Comment to the city and the board."], { publisher });
  const minutes = observation.previous_cycle.documents.find((entry) => entry.id === "ratified-minutes");
  assert.equal(minutes.extraction.method, "ocr");
  assert.equal(observation.previous_cycle.ratified_resolution, null, "a tally is never taken from character recognition");
});

test("a PDF address that answers with a web page stops the run", async () => {
  const page = new Response("<html>Checking your browser</html>", { status: 200, headers: { "content-type": "text/html" } });
  const publisher = hearingContextPublisher({ replace: { "comment-letter": page } });
  await assert.rejects(acquire([PARAGRAPH_ONE], { publisher }), /not a PDF/);
});

test("a document the reader could not open stops the run instead of reading as empty", async () => {
  const readScan = () => readingFromPageTexts({
    status: "failed",
    reason: "no_pdf_library",
    sha256: "ab".repeat(32),
    bytes: 0,
  });
  await assert.rejects(acquire([], { readScan }), /comment-letter.*no_pdf_library/);
});

test("missing character recognition tools stop the run before any request, and leave the reading alone", async () => {
  await withDir(async (dir) => {
    const publisher = hearingContextPublisher();
    const receiptPath = path.join(dir, "receipt.json");
    await assert.rejects(acquireHearingContext(acquisitionContext({
      ...publisher,
      directory: path.join(dir, "fixtures"),
      receiptPath,
      assertOcrTools: () => { throw new Error("OCR requires tesseract"); },
    })), /OCR requires tesseract/);
    assert.deepEqual(publisher.requests, []);
    assert.equal(existsSync(path.join(dir, "fixtures")), false);
    assert.match(JSON.parse(readFileSync(receiptPath, "utf8")).error, /tesseract/);
  });
});

test("a run keeps the readings it holds for meetings outside the plan", async () => {
  await withDir(async (dir) => {
    const kept = { meeting_key: "m3", board_id: "brooklyn-cb-14", fixture: "m3.json", sha256: "0".repeat(64) };
    const dropped = { ...kept, meeting_key: "m1", fixture: "brooklyn-cb-14.json" };
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ boards: [dropped, kept] }));
    const { manifest, receipt } = await acquireHearingContext(acquisitionContext({
      ...hearingContextPublisher(),
      directory: dir,
      receiptPath: path.join(dir, "receipt.json"),
      ocrCacheDir: path.join(dir, "cache"),
      assertOcrTools: () => {},
      readScan: scanReader([PARAGRAPH_ONE]),
    }));
    assert.deepEqual(manifest.boards.map((entry) => entry.meeting_key), ["m1", "m2", "m3"]);
    assert.deepEqual(manifest.boards.at(-1), kept);
    assert.notEqual(manifest.boards[0].sha256, dropped.sha256);
    assert.deepEqual(receipt.boards, ["m1", "m2"], "the receipt names only what this run acquired");
    assert.ok(existsSync(path.join(dir, "cache", "ocr")), "recognized pages are cached outside the fixture");
  });
});

const ocrPages = (...texts) => texts.map((text, index) => ({ page_number: index + 1, method: "ocr", text }));
const textsOf = (letter) => letter.passages.map((entry) => entry.text);

test("paragraphs are separated where the recognized lines run short, and keep their heading", () => {
  // Recognized text has no blank line between paragraphs: only the short last
  // line of each shows where it ends.
  const letter = parseLetterPassages(ocrPages([
    "DPR:",
    "This district is one of the most park-poor communities in the city, and the need for the maintenance",
    "of its parks is an important investment. The board supports the increase in the budget of the",
    "department this year.",
    "As a community with many old trees, we advocate for more tree pruning contracts in this budget and",
    "for the emergency response.",
    "DEP:",
    "Five chronic flooding locations have been brought to the attention of the department by the board over",
    "the last decade.",
  ].join("\n")));
  assert.deepEqual(textsOf(letter), [
    "DPR: This district is one of the most park-poor communities in the city, and the need for the maintenance of its parks is an important investment. The board supports the increase in the budget of the department this year.",
    "As a community with many old trees, we advocate for more tree pruning contracts in this budget and for the emergency response.",
    "DEP: Five chronic flooding locations have been brought to the attention of the department by the board over the last decade.",
  ]);
});

test("letterhead, addresses, contact lines and signatures are not paragraphs", () => {
  const letter = parseLetterPassages(ocrPages([
    "Example Community Board 99", "100 Example Street, Brooklyn, New York 11200", "March 25, 2026",
    "Department of City Planning Office of Management and Budget", "New York, NY 10271 New York, NY 10007",
    "Dear Directors,", PARAGRAPH_ONE, "Sincerely,", "A. Person", "District Manager", "",
    "PHONE: example exchange * FAX: example exchange * E-MAIL: info@example.org * WEB: www.example.org",
  ].join("\n")));
  assert.deepEqual(textsOf(letter), [PARAGRAPH_ONE]);
  assert.equal(letter.passages_illegible, 0);
});

test("the letter ends at its closing line, and what is attached after it is counted, not quoted", () => {
  const attached = "This is an earlier letter of the board to the city, attached to show what was asked for in the past.";
  const letter = parseLetterPassages(ocrPages(PARAGRAPH_ONE, `${PARAGRAPH_TWO}\nSincerely,\nA. Person`, "", attached));
  assert.deepEqual(textsOf(letter), [PARAGRAPH_ONE, PARAGRAPH_TWO]);
  assert.equal(letter.pages_after_letter, 2);
  assert.equal(letter.pages_without_text, 0, "a blank page among the attachments is not a gap in the letter");
  // Without a closing line nothing says where the letter stops, so nothing is claimed.
  const open = parseLetterPassages(ocrPages(PARAGRAPH_ONE, attached));
  assert.deepEqual(textsOf(open), [PARAGRAPH_ONE, attached]);
  assert.equal(open.pages_after_letter, 0);
});

test("a paragraph is quoted as it was recognized, and dropped when too many words are not words", () => {
  const misread = "Pursuant to the Charter, | am writing on behalf of the board and must walk more than a 4 mile to the park.";
  const broken = "The bqard asxs thc cjty to rcstqre thz fvndjng fqr thc lbrxry brxnch on thc rqad in thjs bvdgzt and to thx dstrct.";
  const letter = parseLetterPassages(ocrPages(`${misread}\n\n${broken}`));
  assert.deepEqual(textsOf(letter), [misread], "a misreading is neither corrected nor hidden");
  assert.equal(letter.passages_illegible, 1);
});

test("a letter past either cap is cut at a paragraph and says how much is left", () => {
  const many = parseLetterPassages(ocrPages(Array(LETTER_MAX_PASSAGES + 3).fill(PARAGRAPH_ONE).join("\n\n")));
  assert.equal(many.passages.length, LETTER_MAX_PASSAGES);
  assert.equal(many.passages_beyond_cap, 3);
  const long = Array(20).fill(PARAGRAPH_ONE).join(" ");
  const heavy = parseLetterPassages(ocrPages(Array(20).fill(long).join("\n\n")));
  assert.ok(textsOf(heavy).join("").length <= LETTER_MAX_CHARACTERS);
  assert.equal(heavy.passages.length + heavy.passages_beyond_cap, 20);
  assert.equal(heavy.passages.at(-1).text, long, "no paragraph is cut short");
});

const ARTIFACT = JSON.parse(readFileSync(new URL("../site/data/community_board_hearing_context.json", import.meta.url), "utf8"));
const EN = HEARING_CONTEXT_STRINGS.en;
const READ_SCAN = {
  extraction: {
    state: "extracted", characters: 900, quality_state: "high", reasons: [], ocr_attempted: true,
    method: "ocr", pages: 5, pages_read_by_ocr: 4, pages_without_text: 1, pages_ocr_pending: 0,
  },
  letter: {
    passages: [
      { page_number: 1, method: "ocr", text: `${PARAGRAPH_ONE} <b>&` },
      { page_number: 2, method: "ocr", text: PARAGRAPH_TWO },
    ],
    passages_illegible: 3, passages_beyond_cap: 4, pages_without_text: 1, pages_after_letter: 2,
  },
};
const UNREAD_SCAN = {
  extraction: { state: "not_extracted", characters: 0, quality_state: "low", reasons: ["extracted text is empty"], ocr_attempted: true, method: "text_layer" },
};

/** The published artifact with its comment letter in a given state. */
function pageWith(letterState, lang = "en") {
  const artifact = structuredClone(ARTIFACT);
  const board = artifact.boards.find((entry) => entry.previous_cycle);
  const documents = board.previous_cycle.documents;
  const index = documents.findIndex((entry) => entry.kind === "comment_letter");
  const { extraction: _extraction, letter: _letter, ...document } = documents[index];
  documents[index] = { ...document, ...letterState };
  return renderCommunityBoardHearingContextSection(communityBoardHearingContextForBoard(artifact, board.board_id), { lang });
}
const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const includes = (html, text) => html.includes(escapeHtml(text));

test("the page shows a scanned letter's paragraphs, each marked as read from a scan", () => {
  const html = pageWith(READ_SCAN);
  assert.ok(includes(html, EN.cbhc_document_read_scan));
  for (const passage of READ_SCAN.letter.passages) {
    assert.ok(includes(html, passage.text), "the paragraph is shown whole and escaped");
    assert.ok(
      html.includes(`<!-- no-disclaimer-slop: ignore — official letter quoted as read -->\n<blockquote class="board-hearing-letter-text"><p><span lang="en" dir="ltr">${escapeHtml(passage.text)}</span></p></blockquote>`),
      "the quotation is marked so the language gate reviews CityScroll's frame, not the letter",
    );
    assert.ok(includes(html, EN.cbhc_letter_page_scan.replace("{page}", String(passage.page_number))));
  }
  for (const [key, count] of [["illegible", 3], ["beyond_cap", 4], ["pages_unread", 1], ["after", 2]]) {
    assert.ok(includes(html, EN[`cbhc_letter_${key}`].replace("{count}", String(count))), key);
  }
  assert.ok(includes(html, EN.cbhc_vote_boundary_read));
  for (const denial of [EN.cbhc_document_unread_zero, EN.cbhc_vote_boundary]) {
    assert.ok(!includes(html, denial), "a page that shows the letter does not say it was not read");
  }
});

test("the counts of what was left out appear only when something was", () => {
  const letter = { passages: READ_SCAN.letter.passages, passages_illegible: 0, passages_beyond_cap: 0, pages_without_text: 0, pages_after_letter: 0 };
  const html = pageWith({ ...READ_SCAN, letter });
  for (const key of ["illegible", "beyond_cap", "pages_unread", "after"]) {
    assert.ok(!includes(html, EN[`cbhc_letter_${key}`].split("{")[0]), key);
  }
});

test("a letter read from its text layer is not called a scan", () => {
  const passages = READ_SCAN.letter.passages.map((entry) => ({ ...entry, method: "text_layer" }));
  const html = pageWith({ extraction: { ...READ_SCAN.extraction, method: undefined }, letter: { ...READ_SCAN.letter, passages } });
  assert.ok(!includes(html, EN.cbhc_document_read_scan));
  assert.ok(!includes(html, EN.cbhc_letter_page_scan.replace("{page}", "1")));
  assert.ok(includes(html, EN.cbhc_letter_page.replace("{page}", "1")));
  assert.ok(includes(html, EN.cbhc_vote_boundary_read));
});

test("a scan that could not be read keeps the page's denial, and shows nothing from it", () => {
  // Paragraphs on an unread document are a contradiction, and the page believes the measurement.
  for (const state of [UNREAD_SCAN, { ...UNREAD_SCAN, letter: READ_SCAN.letter }]) {
    const html = pageWith(state);
    assert.ok(includes(html, EN.cbhc_document_unread_zero));
    assert.ok(includes(html, EN.cbhc_vote_boundary));
    assert.ok(!includes(html, PARAGRAPH_TWO));
    assert.ok(!includes(html, EN.cbhc_vote_boundary_read));
  }
});

test("every language says how the scan was read and keeps the letter's own words in English", () => {
  for (const [lang, strings] of Object.entries(HEARING_CONTEXT_STRINGS)) {
    const html = pageWith(READ_SCAN, lang);
    for (const key of ["cbhc_document_read_scan", "cbhc_letter_open", "cbhc_letter_scope", "cbhc_vote_boundary_read"]) {
      assert.ok(includes(html, strings[key]), `${lang}.${key}`);
      if (lang !== "en") assert.notEqual(strings[key], EN[key], `${lang}.${key} is translated`);
    }
    assert.ok(html.includes(`<span lang="en" dir="ltr">${PARAGRAPH_TWO}</span>`));
  }
});

test("the builder publishes a read letter and says what a recognized document is worth", () => {
  const observation = JSON.parse(readFileSync(new URL("../warehouse/fixtures/community-board-hearing-context/brooklyn-cb-14.json", import.meta.url), "utf8"));
  const letter = observation.previous_cycle.documents.find((entry) => entry.kind === "comment_letter");
  Object.assign(letter, READ_SCAN);
  const board = buildBoard(observation, {
    registerDocument: { requests: [{ tracking_code: observation.previous_cycle.worked_example_tracking_code }] },
    meetingIndex: { institution_edges: [{
      edge_type: "hosts_meeting", from: `community-board:${observation.board_id}`, target_id: `meeting:${observation.hearing.source_url}`,
    }] },
  });
  const published = board.previous_cycle.documents.find((entry) => entry.kind === "comment_letter");
  assert.deepEqual(published.letter, READ_SCAN.letter);
  assert.equal(board.hearing.observed_at, observation.hearing.receipt.observed_at);
  assert.deepEqual(published.extraction, READ_SCAN.extraction);
  assert.ok(board.previous_cycle.documents.filter((entry) => entry.kind !== "comment_letter").every((entry) => !("letter" in entry)));

  const rule = buildArtifact().negative_rule;
  assert.match(rule, /without usable extracted text has not been read/);
  assert.match(rule, /read from a scan is marked so, and its words may be misread/);
});

test("a hearing that has passed keeps the reading made before it, and its page is not read again", async () => {
  await withDir(async (dir) => {
    const run = (now) => {
      const publisher = hearingContextPublisher();
      return acquireHearingContext(acquisitionContext({
        ...publisher,
        now: () => new Date(now),
        directory: dir,
        receiptPath: path.join(dir, "receipt.json"),
        ocrCacheDir: null,
        assertOcrTools: () => {},
        readScan: scanReader([PARAGRAPH_ONE]),
      })).then((result) => ({ ...result, requests: publisher.requests }));
    };
    const fixture = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    const eve = PLAN.hearing.meeting_date;
    const before = await run(`${eve}T12:00:00.000Z`);
    const first = fixture("brooklyn-cb-14.json");
    const agendaOnly = readFileSync(path.join(dir, "m2.json"), "utf8");
    assert.ok(before.requests.includes(PLAN.hearing.source_url));

    // Late that evening in New York it is already the next day in UTC. The hearing is still today's.
    const evening = await run("2026-09-15T03:00:00.000Z");
    assert.ok(evening.requests.includes(PLAN.hearing.source_url));

    const after = await run("2026-12-22T12:00:00.000Z");
    const later = fixture("brooklyn-cb-14.json");
    assert.ok(!after.requests.includes(PLAN.hearing.source_url));
    assert.equal(later.hearing.receipt.observed_at, "2026-09-15T03:00:00.000Z");
    assert.deepEqual(later.hearing.segments, first.hearing.segments);
    assert.equal(later.observed_at, "2026-12-22T12:00:00.000Z", "its documents were read again");
    assert.equal(readFileSync(path.join(dir, "m2.json"), "utf8"), agendaOnly, "a passed agenda-only meeting has nothing left to read");
    assert.deepEqual(after.receipt.boards, ["m1"]);
    assert.deepEqual(after.manifest.boards.map((entry) => entry.meeting_key), ["m1", "m2"]);
  });
});

test("the source line covers every day the reading was made on", () => {
  const line = (observedAt) => {
    const artifact = structuredClone(ARTIFACT);
    artifact.observed_at = "2026-12-22T12:00:00.000Z";
    const board = artifact.boards.find((entry) => entry.previous_cycle);
    board.hearing.observed_at = observedAt;
    const html = renderCommunityBoardHearingContextSection(communityBoardHearingContextForBoard(artifact, board.board_id), { lang: "en" });
    return html.match(/board-hearing-source-line">(.*?)<\/p>/)[1].replace(/<[^>]+>/g, "");
  };
  assert.match(line("2026-09-07T18:12:14.250Z"), /Read September 7\s*–\s*December 22, 2026\./);
  assert.match(line("2026-12-22T09:00:00.000Z"), /Read December 22, 2026\./);
  assert.match(line(undefined), /Read December 22, 2026\./);
});
