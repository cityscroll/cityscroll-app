/**
 * The budget requests a community board made, and the answers city agencies
 * published for them, read from a board and from an agency.
 *
 * The retained register already held both sides of this: one row per request
 * per budget publication, so the same request reappears in the next publication
 * of the same fiscal cycle carrying the answer as it stood that day. What it
 * had no reader for was the two questions residents actually arrive with —
 * "what did my board ask for, and what came back?" and "what have the districts
 * asked this agency for?" — which are the same records approached from opposite
 * ends and must never disagree.
 *
 * Population figures are never written down here. Every count is recomputed
 * from the committed register by a second, deliberately independent pass, so a
 * later publication that legitimately moves the numbers reports its own figures
 * instead of failing against a stale fixture. What is pinned is the reasoning
 * and the named records:
 *
 *   - the full tracking code inside one fiscal cycle is the identity, so a
 *     capital request and an expense request that share digits stay apart
 *   - only the publications a reader is served take part; the publisher's
 *     forward-dated release reaches no reader and no comparison
 *   - an answer that reads differently and an answer whose publisher wrapper
 *     moved are two findings, and the second is not a civic outcome
 *   - an answer whose later publication prints no position is a third finding:
 *     nothing was printed to compare, so it is never counted as a changed answer
 *   - a priority number is scoped to one agency and one budget type, and is
 *     never presented as a place in a citywide queue
 *   - the board list and the agency list are the same population, request for
 *     request, and each links into the other at the scope the reader is in
 *   - three separate states on both surfaces: retained requests, a
 *     register-qualified absence, and a register that could not be read
 *   - two affordances with two meanings: ordinary anchors that need no
 *     scripting, and a native button that inspects one record in place, with
 *     focus, Tab containment, Escape and focus return
 *
 *   node --test test/community_board_request_responses.test.mjs
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import {
  agencyBudgetRequestsForAgency,
  budgetRequestGroupSlug,
  communityBoardBudgetRequestsForBoard,
  renderAgencyBudgetRequestsSection,
  renderCommunityBoardBudgetRequestsSection,
  AGENCY_BUDGET_REQUESTS_ANCHOR,
  BUDGET_REQUEST_AGENCY_ROWS_PER_BOARD,
  BUDGET_REQUEST_ATTRIBUTE,
  BUDGET_REQUEST_LABELS_ATTRIBUTE,
  BUDGET_REQUEST_STATES,
  BUDGET_REQUEST_STRINGS,
  BUDGET_REQUEST_VISIBLE_BOARDS,
  BUDGET_REQUEST_VISIBLE_GROUPS,
  COMMUNITY_BOARD_BUDGET_REQUESTS_ANCHOR,
} from "../site/community_board_budget_requests.mjs";
import {
  bindCommunityBoardBudgetRequests,
  parseBudgetRequestLabels,
  readBudgetRequestRow,
  BUDGET_REQUEST_BOOT_DIALOG_ID,
  BUDGET_REQUEST_BOOT_READY_ATTRIBUTE,
  BUDGET_REQUEST_BOOT_TITLE_ID,
} from "../site/community_board_budget_requests_boot.mjs";
import { budgetRequestsSection } from "../site/agency_constellation_sections/budget_requests.mjs";
import { click, keydown, mountDocument } from "./helpers/preview_dom.mjs";

const require = createRequire(import.meta.url);
globalThis.window = globalThis.window || {};
require("../site/i18n.js");
const SHIPPING_LANGS = globalThis.window.SHIPPING_LANGS;

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const BOUNDED_FIXTURE = read("test/fixtures/community_board_budget_requests/dense-long-title.json");
const NAVIGATION_FIXTURE = read("test/fixtures/community_board_budget_requests/navigation-behaviors.json");
const PRESERVATION_FIXTURE = read("test/fixtures/community_board_budget_requests/navigation-preservation.json");

const navigationCase = (id) => {
  const proof = NAVIGATION_FIXTURE.cases.find((entry) => entry.id === id);
  assert.ok(proof, `navigation fixture is missing ${id}`);
  return proof;
};

const REGISTER = read("site/data/community_board_budget_register.json");
const DOCUMENT_DIR = new URL("../site/data/community_board_budget_register/", import.meta.url);
const DOCUMENTS = readdirSync(DOCUMENT_DIR)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => JSON.parse(readFileSync(new URL(name, DOCUMENT_DIR), "utf8")));
const BOARD_LOOKUP = read("site/data/community_board_constellation_lookup.json");
const BOARD_NAMES = Object.fromEntries(
  Object.entries(BOARD_LOOKUP.by_id || {}).map(([id, row]) => [id, row?.display_name || id]),
);
const CSS = readFileSync(new URL("../site/civic-documents.css", import.meta.url), "utf8");

// The named source-backed cases, addressed by the publisher's own identifiers,
// so a failure says which record moved rather than which number did.
const BROOKLYN_CB14 = "brooklyn-cb-14";
const BROOKLYN_CB15 = "brooklyn-cb-15";
// The Cortelyou Road library expansion: a capital request answered by referring
// the board to its elected officials, in both publications a reader is served.
const CORTELYOU_EXPANSION = "214202702C";
// The bus-stop sidewalk, curb and bus-pad request whose answer was rewritten
// between the two publications to report one location's resurfacing.
const BUS_STOP_MAINTENANCE = "214202710C";
// Two Newkirk Plaza requests, addressed to two different bodies, answered
// differently. They must never merge.
const NEWKIRK_PLAZA_DOT = "214202725E";
const NEWKIRK_PLAZA_TRANSIT = "214202735E";
// The Summer Youth Employment request whose text changed only because the
// publisher's wrapper sentence moved.
const WRAPPER_ONLY = "214202727E";
// Shore Boulevard Promenade: supported by the agency, without capital funding.
const SHORE_BOULEVARD = "215202712C";
// The Bronx CB3 internet access request. The earlier publication prints the
// agency's position; the later one prints the publisher's wrapper sentence and
// no position after it.
const BRONX_CB3 = "bronx-cb-03";
const POSITION_NOT_PRINTED = "103202720C";

const NAMED_AGENCIES = ["environmental-protection", "transportation", "parks-and-recreation"];

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const textOf = (html) => html
  .replace(/<[^>]*>/g, " ")
  .replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => ENTITIES[match])
  .replace(/\s+/g, " ")
  .trim();

/**
 * The register, recomputed without the module under test.
 *
 * Walk the committed board documents, keep only the versions a reader is
 * served, key each request on the publisher's full tracking code inside its
 * board, and record the agency the last served version names. Nothing here
 * imports the reading it is checking.
 */
function independentRegister() {
  const servable = new Set(REGISTER.publication_selection.servable);
  const byBoard = new Map();
  for (const document of DOCUMENTS) {
    const rows = new Map();
    for (const request of document.requests || []) {
      const versions = (request.versions || []).filter((version) => servable.has(version.publication));
      if (!versions.length) continue;
      const last = versions[versions.length - 1];
      rows.set(request.tracking_code, {
        board_id: request.board_id,
        fiscal_year: request.fiscal_year,
        request_class: request.request_class,
        agency_id: last.responsible_agency.binding === "bound" ? last.responsible_agency.agency_id : null,
        source_label: last.responsible_agency.source_label,
        rank: last.rank?.value ?? null,
        responses: versions.map((version) => version.response),
        publications: versions.map((version) => version.publication),
      });
    }
    byBoard.set(document.board_id, rows);
  }
  return byBoard;
}

const INDEPENDENT = independentRegister();

/**
 * What happened to one answer between two publications, classified without the
 * module under test: the same text, only the publisher's wrapper moved, the
 * later publication prints no position, or two printed positions that differ.
 */
function independentAnswerState(earlier, later) {
  const plain = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const stripped = (value) => plain(value)
    .replace(/^omb supports the agency.s position as follows:\s*/, "")
    .replace(/\b(?:executive|adopted)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const printsPosition = (value) => {
    const rest = stripped(value);
    return rest !== "" && !/^omb supports the agency.s position[.:]?$/.test(rest);
  };
  if (plain(earlier) === plain(later)) return "same";
  if (stripped(earlier) === stripped(later)) return "wrapper_only";
  if (!printsPosition(later)) return "position_not_printed";
  if (!printsPosition(earlier)) return "earlier_position_not_printed";
  return "changed";
}

/** The states of every compared answer on one board, counted independently. */
function independentAnswerStates(boardId) {
  const counts = { same: 0, wrapper_only: 0, position_not_printed: 0, earlier_position_not_printed: 0, changed: 0 };
  for (const row of INDEPENDENT.get(boardId).values()) {
    for (let index = 1; index < row.responses.length; index += 1) {
      counts[independentAnswerState(row.responses[index - 1], row.responses[index])] += 1;
    }
  }
  return counts;
}

function boardView(bodyId, { register = REGISTER, document: doc } = {}) {
  const source = doc !== undefined ? doc : DOCUMENTS.find((row) => row.board_id === bodyId);
  return communityBoardBudgetRequestsForBoard(register, source, bodyId);
}

function boardSection(bodyId, options = {}) {
  return renderCommunityBoardBudgetRequestsSection(boardView(bodyId), options);
}

function agencyView(agencyId, { register = REGISTER, documents = DOCUMENTS } = {}) {
  return agencyBudgetRequestsForAgency(register, documents, agencyId, { boardNames: BOARD_NAMES });
}

function agencySection(agencyId, options = {}) {
  return renderAgencyBudgetRequestsSection(agencyView(agencyId), options);
}

function requestOf(bodyId, code) {
  const view = boardView(bodyId);
  const found = view.groups.flatMap((group) => group.requests).find((row) => row.tracking_code === code);
  assert.ok(found, `${bodyId} carries no request ${code}`);
  return found;
}

function groupOf(bodyId, code) {
  const view = boardView(bodyId);
  const found = view.groups.find((group) => group.requests.some((row) => row.tracking_code === code));
  assert.ok(found, `${bodyId} groups no request ${code}`);
  return found;
}

/* ---------- the population, recomputed ---------- */

test("the board reading reproduces the retained register, board for board", () => {
  let boards = 0;
  for (const [boardId, rows] of INDEPENDENT) {
    const view = boardView(boardId);
    assert.equal(view.state, rows.size ? BUDGET_REQUEST_STATES.AVAILABLE : BUDGET_REQUEST_STATES.NONE_RECORDED);
    assert.equal(view.request_count, rows.size, `${boardId} request count`);
    const seen = view.groups.flatMap((group) => group.requests);
    assert.equal(seen.length, rows.size, `${boardId} renders every retained request once`);
    for (const request of seen) {
      const expected = rows.get(request.tracking_code);
      assert.ok(expected, `${boardId} invented ${request.tracking_code}`);
      assert.equal(request.agency.agency_id, expected.agency_id);
      assert.equal(request.agency.source_label, expected.source_label);
      assert.equal(request.fiscal_year, expected.fiscal_year);
      assert.equal(request.rank?.value ?? null, expected.rank);
      assert.deepEqual(request.answers.map((answer) => answer.response), expected.responses);
    }
    boards += 1;
  }
  assert.equal(boards, DOCUMENTS.length);
  assert.ok(boards >= 59, "every community district's document takes part");
});

test("CB15 opens as a bounded FY2027 agency summary", () => {
  const view = boardView(BROOKLYN_CB15);
  assert.equal(view.request_count, 54);
  assert.equal(view.agency_count, 12);
  assert.deepEqual(view.fiscal_years, [2027]);
  assert.equal(view.groups.filter((group) => !group.collapsed).length, 0);

  const rendered = boardSection(BROOKLYN_CB15);
  assert.equal((rendered.match(/data-budget-request-group-collapsed="1"/g) || []).length, 12);
  for (const group of view.groups) {
    assert.match(rendered, new RegExp(`data-request-count="${group.request_count}"`));
    assert.match(rendered, new RegExp(`href="#${group.anchor}"`));
  }
  assert.equal((rendered.match(/board-budget-request-group-open"/g) || []).length, 12);
  assert.equal((rendered.match(/board-budget-request-group-close"/g) || []).length, 12);
  assert.ok(CSS.includes(":has(.board-budget-request:target)"));
});

test("the dense long-title fixture keeps exact source text behind the same bounded address", () => {
  const source = DOCUMENTS.find((row) => row.board_id === BROOKLYN_CB15);
  const document = structuredClone(source);
  const target = document.requests.find((row) => row.tracking_code === BOUNDED_FIXTURE.source_request);
  assert.ok(target, "the fixture's source request remains in CB15");
  for (const version of target.versions) {
    if (version.servable === true) version.request = BOUNDED_FIXTURE.long_title;
  }
  const view = boardView(BROOKLYN_CB15, { document });
  assert.equal(view.request_count, BOUNDED_FIXTURE.request_count);
  assert.equal(view.agency_count, BOUNDED_FIXTURE.agency_count);
  assert.equal(view.groups.filter((group) => !group.collapsed).length, 0);
  const rendered = renderCommunityBoardBudgetRequestsSection(view);
  assert.ok(textOf(rendered).includes(BOUNDED_FIXTURE.long_title));
  assert.ok(rendered.includes(`id="budget-request-${BOUNDED_FIXTURE.source_request.toLowerCase()}"`));
});

test("only the publications a reader is served reach a reader, or a comparison", () => {
  // The publisher's forward-dated release is retained for diagnosis. Serving it
  // would answer a resident with an answer nobody has been given yet.
  const diagnostic = new Set(REGISTER.publication_selection.diagnostic_only);
  assert.ok(diagnostic.size >= 1, "the register retains at least one publication a reader is not served");
  const servable = REGISTER.publication_selection.servable;
  for (const boardId of [BROOKLYN_CB14, BROOKLYN_CB15]) {
    for (const request of boardView(boardId).groups.flatMap((group) => group.requests)) {
      assert.deepEqual(request.answers.map((answer) => answer.publication), servable);
      for (const answer of request.answers) assert.ok(!diagnostic.has(answer.publication));
    }
  }
  const rendered = boardSection(BROOKLYN_CB14);
  for (const publication of diagnostic) assert.ok(!rendered.includes(publication), `${publication} reached a reader`);
});

test("identity is the publisher's full tracking code, so a shared number never merges two requests", () => {
  const view = boardView(BROOKLYN_CB14);
  const codes = view.groups.flatMap((group) => group.requests).map((row) => row.tracking_code);
  assert.equal(new Set(codes).size, codes.length, "a tracking code is carried once");
  // The suffix carries the budget class. Two requests whose digits match and
  // whose suffix does not are two requests, and the reading must not fold them.
  const byDigits = new Map();
  for (const code of codes) {
    const digits = code.slice(0, 9);
    byDigits.set(digits, [...(byDigits.get(digits) || []), code]);
  }
  const shared = [...byDigits.values()].filter((group) => group.length > 1);
  for (const group of shared) assert.equal(new Set(group).size, group.length);
});

test("the agency reading reproduces the same population from the other end", () => {
  for (const agencyId of NAMED_AGENCIES) {
    let expected = 0;
    const expectedBoards = new Set();
    for (const [boardId, rows] of INDEPENDENT) {
      for (const row of rows.values()) {
        if (row.agency_id !== agencyId) continue;
        expected += 1;
        expectedBoards.add(boardId);
      }
    }
    const view = agencyView(agencyId);
    assert.equal(view.state, BUDGET_REQUEST_STATES.AVAILABLE);
    assert.equal(view.request_count, expected, `${agencyId} request count`);
    assert.equal(view.board_count, expectedBoards.size, `${agencyId} board count`);
    assert.equal(
      view.boards.reduce((total, board) => total + board.request_count, 0),
      expected,
      `${agencyId} per-board counts sum to its stated population`,
    );
    // The two surfaces are the same records, not two similar lists.
    for (const board of view.boards) {
      const fromBoard = boardView(board.board_id).groups
        .filter((group) => group.agency.agency_id === agencyId)
        .flatMap((group) => group.requests)
        .map((row) => row.tracking_code)
        .sort();
      assert.deepEqual(board.requests.map((row) => row.tracking_code).sort(), fromBoard);
    }
  }
});

/* ---------- the named records ---------- */

test("the Cortelyou library expansion keeps its answer, its scoped priority and its fiscal year", () => {
  const request = requestOf(BROOKLYN_CB14, CORTELYOU_EXPANSION);
  assert.equal(request.fiscal_year, 2027);
  assert.equal(request.request_class, "capital");
  assert.equal(request.rank.value, "02");
  assert.equal(request.rank.scope, "agency_and_request_class");
  assert.equal(request.rank.district_wide, false);
  assert.equal(request.answers.length, 2);
  for (const answer of request.answers) {
    assert.match(answer.response, /brought to the attention of your Elected Officials/);
  }
  // Both served publications carry the same answer. The reading says that in as
  // many words rather than leaving a reader to compare two paragraphs, and it
  // never reports a change the register did not measure.
  assert.equal(request.changed_answer, false);
  assert.equal(request.answers[1].changed, false);
  assert.equal(request.answers[1].wrapper_only, false);
  const rendered = textOf(boardSection(BROOKLYN_CB14));
  assert.ok(rendered.includes("This answer reads the same as the one published May 12, 2026."));
  assert.ok(rendered.includes("Priority 02 among this board's capital requests to this agency"));
  assert.ok(rendered.includes("Fiscal year 2027"));
});

test("a rewritten answer is shown beside the one before it, with the difference named", () => {
  const request = requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE);
  assert.equal(request.changed_answer, true);
  const [first, second] = request.answers;
  assert.equal(first.changed, null, "the first published answer has nothing before it to differ from");
  assert.equal(second.changed, true);
  assert.equal(second.wrapper_only, false);
  assert.match(first.response, /Sidewalks are the responsibility of the adjacent property owner/);
  assert.match(second.response, /resurfaced in Summer 2025/);
  const rendered = boardSection(BROOKLYN_CB14);
  const text = textOf(rendered);
  assert.ok(text.includes("Published May 12, 2026"));
  assert.ok(text.includes("Published June 30, 2026"));
  assert.ok(text.includes("This answer reads differently from the one published May 12, 2026."));
});

test("a reported piece of work is not the request, and the board's own words stay whole", () => {
  // The later answer reports one location's resurfacing. The request is the
  // broader sidewalk, curb and bus-pad ask across the district's bus stops, and
  // the row keeps both without letting the answer rewrite the question.
  const request = requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE);
  assert.match(request.explanation, /sidewalks, curbs, street and bus pads are maintained at all bus stops/);
  assert.match(request.explanation, /Church Avenue and East 18th street/);
  const rendered = textOf(boardSection(BROOKLYN_CB14));
  assert.ok(rendered.includes("sidewalks, curbs, street and bus pads are maintained at all bus stops"));
  assert.ok(rendered.includes("resurfaced in Summer 2025"));
  // Nothing turns either into a status for the request as a whole.
  for (const invented of ["Completed", "Fulfilled", "Delivered", "Resolved", "Closed"]) {
    assert.ok(!rendered.includes(`${invented}:`), `${invented} is asserted as a request status`);
  }
});

test("the two Newkirk Plaza requests stay two requests with two bodies and two answers", () => {
  const dot = requestOf(BROOKLYN_CB14, NEWKIRK_PLAZA_DOT);
  const transit = requestOf(BROOKLYN_CB14, NEWKIRK_PLAZA_TRANSIT);
  assert.notEqual(dot.agency.agency_id, transit.agency.agency_id);
  assert.notEqual(groupOf(BROOKLYN_CB14, NEWKIRK_PLAZA_DOT).slug, groupOf(BROOKLYN_CB14, NEWKIRK_PLAZA_TRANSIT).slug);
  assert.notEqual(dot.latest_answer.response, transit.latest_answer.response);
  assert.match(dot.latest_answer.response, /does not support but can address the need alternatively/i);
  assert.match(transit.latest_answer.response, /does not support and cannot accommodate/i);
  const rendered = boardSection(BROOKLYN_CB14);
  assert.ok(rendered.includes(`id="${dot.anchor}"`));
  assert.ok(rendered.includes(`id="${transit.anchor}"`));
  assert.notEqual(dot.anchor, transit.anchor);
});

test("a supported request without funding is neither a rejection nor a completion", () => {
  const request = requestOf(BROOKLYN_CB15, SHORE_BOULEVARD);
  assert.match(request.latest_answer.response, /Agency supports but cannot accommodate/);
  assert.match(request.latest_answer.response, /do not have capital funding available/);
  const rendered = textOf(boardSection(BROOKLYN_CB15));
  assert.ok(rendered.includes("Agency supports but cannot accommodate"));
  assert.ok(rendered.includes("do not have capital funding available"));
  // The published sentence is the whole finding. Nothing beside it relabels a
  // supported-but-unfunded answer as either a refusal or a delivery.
  assert.ok(!/\bRejected\b/.test(rendered));
  assert.ok(!/\brequest (was )?completed\b/i.test(rendered.replace(/already been completed/gi, "")));
});

/* ---------- what a change is, and is not ---------- */

test("a moved publisher wrapper is reported as a moved wrapper, never as a new answer", () => {
  const request = requestOf(BROOKLYN_CB14, WRAPPER_ONLY);
  const later = request.answers[1];
  assert.equal(later.wrapper_only, true);
  assert.equal(later.changed, false);
  assert.equal(request.changed_answer, false, "a wrapper change is not a changed answer");
  assert.match(request.answers[0].response, /^This request has already been completed/);
  assert.match(later.response, /^OMB supports the agency's position as follows/);
  const text = textOf(boardSection(BROOKLYN_CB14));
  assert.ok(text.includes(
    "Between May 12, 2026 and this publication only the publisher's wrapper sentence changed. "
    + "The answer itself reads the same.",
  ));
});

test("an answer whose later publication prints no position is not a changed answer", () => {
  const request = requestOf(BRONX_CB3, POSITION_NOT_PRINTED);
  const [first, later] = request.answers;
  // The published text is kept whole on both sides, exactly as it was printed.
  assert.match(first.response, /^OMB supports the agency's position as follows: Agency does not support/);
  assert.equal(later.response, "OMB supports the agency’s position.");
  assert.equal(later.position_not_printed, true);
  assert.equal(later.changed, false, "a position that was not printed is not a changed answer");
  assert.equal(later.wrapper_only, false, "the earlier position is gone, so the answer does not read the same");
  assert.equal(first.position_not_printed, null, "the first published answer has nothing before it");
  assert.equal(request.changed_answer, false);
  assert.equal(request.position_not_printed_answer, true);

  const rendered = boardSection(BRONX_CB3);
  const row = rendered.match(/<li class="node-record board-budget-request" id="budget-request-103202720c"[\s\S]*?<\/ol>/);
  assert.ok(row, "the request row is rendered");
  assert.match(row[0], /data-changed-answer="0"/);
  assert.match(row[0], /data-publication="20260630" data-answer-state="position_not_printed"/);
  const text = textOf(row[0]);
  assert.ok(text.includes("OMB supports the agency’s position."));
  assert.ok(text.includes(
    "This publication does not print the agency's position. "
    + "That is not a change from the answer published May 12, 2026.",
  ));
  assert.ok(!text.includes("This answer reads differently"));

  // The agency's own page carries the same note on the one answer it shows.
  const compact = agencySection(request.agency.agency_id);
  const compactRow = compact.match(/<li class="node-record board-budget-request" id="budget-request-103202720c"[\s\S]*?<\/ol>/);
  if (compactRow) {
    assert.match(compactRow[0], /data-answer-state="position_not_printed"/);
    assert.ok(textOf(compactRow[0]).includes("This publication does not print the agency's position."));
  }
});

test("every compared answer is in exactly one of three reported states, on every board", () => {
  const totals = { changed: 0, wrapper_only: 0, position_not_printed: 0 };
  for (const document of DOCUMENTS) {
    const view = boardView(document.board_id);
    const expected = independentAnswerStates(document.board_id);
    const seen = { changed: 0, wrapper_only: 0, position_not_printed: 0 };
    for (const request of view.groups.flatMap((group) => group.requests)) {
      for (const answer of request.answers) {
        const flags = [answer.changed, answer.wrapper_only, answer.position_not_printed];
        if (answer.previous_publication_date === null) {
          assert.deepEqual(flags, [null, null, null]);
          continue;
        }
        assert.ok(flags.filter((flag) => flag === true).length <= 1, `${request.tracking_code} reports two states at once`);
        if (answer.changed) seen.changed += 1;
        if (answer.wrapper_only) seen.wrapper_only += 1;
        if (answer.position_not_printed) seen.position_not_printed += 1;
      }
    }
    assert.equal(seen.changed, expected.changed, `${document.board_id} changed answers`);
    assert.equal(seen.wrapper_only, expected.wrapper_only, `${document.board_id} moved wrappers`);
    assert.equal(seen.position_not_printed, expected.position_not_printed, `${document.board_id} unprinted positions`);
    // No retained answer prints a position where the earlier publication
    // printed none. If one appears, it must not be folded into a reported state.
    assert.equal(expected.earlier_position_not_printed, 0, `${document.board_id} earlier unprinted positions`);
    assert.equal(view.changed_answer_count, expected.changed);
    assert.equal(view.position_not_printed_answer_count, expected.position_not_printed);
    for (const key of Object.keys(totals)) totals[key] += seen[key];
  }
  // The three states are a partition of the answers whose text differs at all,
  // and the unprinted positions are a part of what used to be called changed.
  assert.equal(
    totals.changed + totals.wrapper_only + totals.position_not_printed,
    REGISTER.counts.responses_differing_in_source_text,
  );
  assert.equal(
    totals.changed + totals.position_not_printed,
    REGISTER.counts.responses_differing_after_boilerplate_removed,
  );
  assert.ok(totals.position_not_printed > 0, "the retained publications hold unprinted positions");
  assert.ok(totals.changed > 0);
});

test("the section header counts unprinted positions apart from changed answers", () => {
  const view = boardView(BRONX_CB3);
  const expected = independentAnswerStates(BRONX_CB3);
  assert.ok(expected.position_not_printed > 1, "the named board holds several");
  const rendered = boardSection(BRONX_CB3);
  assert.match(rendered, new RegExp(`data-position-not-printed-count="${expected.position_not_printed}"`));
  assert.match(rendered, new RegExp(`data-changed-answer-count="${expected.changed}"`));
  assert.ok(textOf(rendered).includes(
    `${expected.position_not_printed} requests carry a later answer that does not print the agency's position. `
    + "Those are not counted as changed answers.",
  ));
  // A board with none says nothing about them.
  const without = DOCUMENTS.map((document) => document.board_id)
    .find((boardId) => independentAnswerStates(boardId).position_not_printed === 0);
  assert.ok(without, "some board holds none");
  assert.equal(boardView(without).position_not_printed_answer_count, 0);
  assert.ok(!boardSection(without).includes("data-position-not-printed-count"));
  assert.ok(!textOf(boardSection(without)).includes("does not print the agency's position"));
  // The count is the same population from the agency's side.
  const agency = agencyView(requestOf(BRONX_CB3, POSITION_NOT_PRINTED).agency.agency_id);
  assert.equal(
    agency.position_not_printed_answer_count,
    agency.boards.reduce((total, board) => total + board.position_not_printed_answer_count, 0),
  );
  assert.ok(agency.position_not_printed_answer_count >= expected.position_not_printed);
  assert.match(agencySection(agency.agency_id), /data-position-not-printed-count="\d+"/);
});

test("a register that states the unprinted position itself is read the same way", () => {
  // The materialized register carries the state on each comparison. A register
  // materialized before it did is read from the two published texts, and the
  // two readings never disagree.
  const document = DOCUMENTS.find((row) => row.board_id === BRONX_CB3);
  const stated = {
    ...document,
    requests: document.requests.map((request) => ({
      ...request,
      response_comparisons: request.response_comparisons.map((comparison) => {
        const served = request.versions.filter((version) => version.servable);
        const before = served.find((version) => version.publication === comparison.from_publication);
        const after = served.find((version) => version.publication === comparison.to_publication);
        const state = independentAnswerState(before.response, after.response);
        return {
          ...comparison,
          earlier_position_not_printed: state === "earlier_position_not_printed",
          later_position_not_printed: state === "position_not_printed",
        };
      }),
    })),
  };
  const derived = boardView(BRONX_CB3, { document });
  const read = boardView(BRONX_CB3, { document: stated });
  assert.deepEqual(JSON.parse(JSON.stringify(read)), JSON.parse(JSON.stringify(derived)));

  // And the stated flag is what decides, when it is there.
  const flipped = {
    ...stated,
    requests: stated.requests.map((request) => (request.tracking_code === POSITION_NOT_PRINTED
      ? { ...request, response_comparisons: request.response_comparisons.map((row) => ({ ...row, later_position_not_printed: false })) }
      : request)),
  };
  const later = boardView(BRONX_CB3, { document: flipped }).groups
    .flatMap((group) => group.requests)
    .find((row) => row.tracking_code === POSITION_NOT_PRINTED).answers[1];
  assert.equal(later.position_not_printed, false);
  assert.equal(later.changed, true);
});

test("a position printed where the earlier publication printed none is given no borrowed sentence", () => {
  // No retained publication holds this case. It is built here so the reading
  // is settled before the publisher produces one: with nothing printed before
  // it, the later answer is not called changed, and not called the same.
  const document = DOCUMENTS.find((row) => row.board_id === BRONX_CB3);
  const reversed = {
    ...document,
    requests: document.requests.map((request) => {
      if (request.tracking_code !== POSITION_NOT_PRINTED) return request;
      const [first, later, ...rest] = request.versions;
      return { ...request, versions: [{ ...first, response: later.response }, { ...later, response: first.response }, ...rest] };
    }),
  };
  const view = boardView(BRONX_CB3, { document: reversed });
  const request = view.groups.flatMap((group) => group.requests).find((row) => row.tracking_code === POSITION_NOT_PRINTED);
  const later = request.answers[1];
  assert.equal(later.earlier_position_not_printed, true);
  assert.equal(later.changed, false);
  assert.equal(later.position_not_printed, false);
  assert.equal(later.wrapper_only, false);
  assert.equal(request.changed_answer, false);
  const rendered = renderCommunityBoardBudgetRequestsSection(view);
  const row = rendered.match(/<li class="node-record board-budget-request" id="budget-request-103202720c"[\s\S]*?<\/ol>/);
  assert.match(row[0], /data-publication="20260630" data-answer-state="earlier_position_not_printed"/);
  assert.ok(!row[0].includes("board-budget-request-answer-note"));
});

test("the changed-answer count is the register's own measure, on both surfaces", () => {
  const view = boardView(BROOKLYN_CB14);
  const expected = independentAnswerStates(BROOKLYN_CB14).changed;
  assert.ok(expected > 1, "the named board holds several changed answers");
  assert.equal(view.changed_answer_count, expected);
  const rendered = textOf(boardSection(BROOKLYN_CB14));
  assert.ok(rendered.includes(`${expected} requests carry an answer that reads differently in the later publication.`));
  const agency = agencyView("transportation");
  assert.equal(
    agency.changed_answer_count,
    agency.boards.reduce((total, board) => total + board.changed_answer_count, 0),
  );
});

test("nothing on either surface scores how an agency answered", () => {
  // The boundary is about this site's own copy. A published answer may quote
  // any figure the agency likes, and rewriting one to satisfy a rule here would
  // be the misreport; what must not exist is a total this site computed.
  for (const strings of Object.values(BUDGET_REQUEST_STRINGS)) {
    for (const [key, value] of Object.entries(strings)) {
      for (const pattern of [/\d+\s*%/, /\bfulfil?l?ment\b/i, /\bsuccess rate\b/i, /\bapproval rate\b/i]) {
        assert.equal(pattern.exec(value), null, `${key} scores an agency: ${pattern}`);
      }
    }
  }
  const view = agencyView("parks-and-recreation");
  // The only aggregates either surface publishes are the register's own counts:
  // how many requests, how many boards, how many answers read differently, and
  // how many later answers print no position.
  assert.deepEqual(
    Object.keys(view).filter((key) => key.endsWith("_count")).sort(),
    ["board_count", "changed_answer_count", "position_not_printed_answer_count", "request_count"],
  );
  const rendered = agencySection("parks-and-recreation");
  assert.equal(/data-[a-z-]*(rate|score|percent)/.exec(rendered), null);
  // And the page says so in as many words, so the absence is a stated boundary
  // rather than something a reader has to notice.
  assert.ok(textOf(rendered).includes("none of it scores how the agency answered"));
});

test("a request the board gave no location for keeps the absence, and none is a coordinate", () => {
  const request = requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE);
  assert.equal(request.location, null);
  const located = requestOf(BROOKLYN_CB14, CORTELYOU_EXPANSION);
  assert.equal(located.location, "1305 CORTELYOU ROAD, Brooklyn, NY, USA");
  const text = textOf(boardSection(BROOKLYN_CB14));
  assert.ok(text.includes("The board gave no location for this request."));
  assert.ok(text.includes("Location the board gave: 1305 CORTELYOU ROAD, Brooklyn, NY, USA"));
  // A street the board typed is not a mapped point, and nothing here publishes
  // one: no coordinate pair reaches either surface.
  for (const rendered of [boardSection(BROOKLYN_CB14), agencySection("transportation")]) {
    assert.equal(/-7[34]\.\d{4,}/.exec(rendered), null, "a longitude reached the page");
    assert.equal(/\blatitude\b/i.exec(rendered), null, "a latitude reached the page");
  }
});

test("no adapter diagnostic reaches a resident-facing surface", () => {
  const surfaces = [boardSection(BROOKLYN_CB14), agencySection("transportation")];
  for (const rendered of surfaces) {
    for (const term of [
      "shared_agency_alias_register", "reviewed_exact_publisher_alias", "no_existing_institution",
      "cityscroll.community_board", "cityscroll.agency_budget", "agency_and_request_class",
      "publisher_boro", "diagnostic_only", "retained_fixture", "board_binding",
    ]) {
      assert.ok(!rendered.includes(term), `${term} reached a reader`);
    }
  }
});

/* ---------- scope, continuity and the two surfaces ---------- */

test("the agency scope is an address, so it survives leaving the page and coming back", () => {
  const view = boardView(BROOKLYN_CB14);
  assert.ok(view.groups.length > BUDGET_REQUEST_VISIBLE_GROUPS, "this board exercises the disclosure");
  const rendered = boardSection(BROOKLYN_CB14);
  for (const group of view.groups) {
    assert.equal(group.anchor, `${COMMUNITY_BOARD_BUDGET_REQUESTS_ANCHOR}-${group.slug}`);
    assert.ok(rendered.includes(`id="${group.anchor}"`), `${group.slug} has no address`);
    assert.ok(rendered.includes(`href="#${group.anchor}"`), `${group.slug} cannot be chosen`);
  }
  // Everything past the opening set is closed by the document's own stylesheet
  // and opened by the page's fragment. No script takes part, so the browser's
  // own Back restores the chosen agency and the reader's place with it.
  const collapsed = view.groups.filter((group) => group.collapsed);
  assert.equal(collapsed.length, view.groups.length - BUDGET_REQUEST_VISIBLE_GROUPS);
  assert.ok(CSS.includes(".board-budget-request-group[data-budget-request-group-collapsed] > .board-budget-request-list"));
  assert.ok(CSS.includes(".board-budget-request-group[data-budget-request-group-collapsed]:target > .board-budget-request-list {\n  display: grid;\n}"));
});

test("every request is addressable on its own, so a reader can return to one", () => {
  const rendered = boardSection(BROOKLYN_CB14);
  const view = boardView(BROOKLYN_CB14);
  for (const request of view.groups.flatMap((group) => group.requests)) {
    assert.equal(request.anchor, `budget-request-${request.tracking_code.toLowerCase()}`);
    assert.ok(rendered.includes(`id="${request.anchor}"`));
  }
});

test("each surface links into the other at the scope the reader is already in", () => {
  const boardRendered = boardSection(BROOKLYN_CB14);
  assert.ok(boardRendered.includes(`href="/agencies/transportation/#${AGENCY_BUDGET_REQUESTS_ANCHOR}-${BROOKLYN_CB14}"`));
  assert.ok(boardRendered.includes('href="/agencies/transportation/"'), "the group opens the agency itself");
  const agencyRendered = agencySection("transportation");
  assert.ok(agencyRendered.includes(
    `href="/community-boards/${BROOKLYN_CB14}/#${COMMUNITY_BOARD_BUDGET_REQUESTS_ANCHOR}-transportation"`,
  ));
  assert.ok(agencyRendered.includes(`id="${AGENCY_BUDGET_REQUESTS_ANCHOR}-${BROOKLYN_CB14}"`));
});

test("the preservation fixture proves inspect and full-record Back keep scope", () => {
  const expected = PRESERVATION_FIXTURE;
  const request = requestOf(expected.board_id, expected.request_code);
  const group = groupOf(expected.board_id, expected.request_code);
  assert.equal(request.agency.agency_id, expected.agency_id);
  assert.equal(request.fiscal_year, expected.fiscal_year);
  assert.equal(group.anchor, expected.group_anchor);
  assert.equal(group.collapsed, true);

  const rendered = boardSection(expected.board_id);
  const row = rendered.match(new RegExp(`<li[^>]+id="${request.anchor}"[^>]*>`))?.[0];
  assert.ok(row, "the inspected request has a stable row anchor");
  assert.match(row, new RegExp(`data-fiscal-year="${expected.fiscal_year}"`));
  assert.match(row, new RegExp(`data-agency-id="${expected.agency_id}"`));
  assert.ok(rendered.includes(`id="${expected.group_anchor}"`));
  assert.ok(rendered.includes(`href="#${expected.group_anchor}"`));

  const { doc, container } = mountDocument(rendered);
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  const control = container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${expected.request_code}"]`);
  click(control);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  assert.ok(dialog.textContent.includes(`Fiscal year ${expected.fiscal_year}`));
  assert.ok(dialog.textContent.includes(request.agency.source_label));
  const close = dialog.querySelector("[data-budget-request-close]");
  click(close);
  assert.equal(doc.activeElement, control, "dismiss returns focus without changing the rendered scope");
  assert.ok(container.querySelector(`[data-budget-request-group="${expected.agency_id}"][data-budget-request-group-collapsed]`));

  const agencyRendered = agencySection(expected.agency_id);
  assert.ok(rendered.includes(`href="${expected.agency_href}"`));
  assert.ok(agencyRendered.includes(`href="/community-boards/${expected.board_id}/#${COMMUNITY_BOARD_BUDGET_REQUESTS_ANCHOR}-${expected.agency_id}"`));
  assert.ok(rendered.includes(`href="${expected.return_href}"`), "the collapsed group has a browser-history return anchor");
  controller.destroy();
});

test("an agency the register names but this site has no page for keeps its published spelling", () => {
  const group = boardView(BROOKLYN_CB14).groups.find((row) => row.agency.binding === "unbound");
  assert.ok(group, "this board exercises the unbound case");
  assert.equal(group.agency.href, null);
  assert.equal(budgetRequestGroupSlug(group.agency), group.slug);
  assert.match(group.slug, /^named-/, "an unbound label can never collide with a route identity");
  const text = textOf(boardSection(BROOKLYN_CB14));
  assert.ok(text.includes(group.agency.source_label));
  assert.ok(text.includes("This site carries no page for this agency, so its name stays as the city published it."));
});

test("the agency page states the whole population and hands off for the rest", () => {
  const view = agencyView("parks-and-recreation");
  const rendered = agencySection("parks-and-recreation");
  assert.ok(rendered.includes(`data-request-count="${view.request_count}"`));
  assert.ok(textOf(rendered).includes(
    `${view.request_count} community board budget requests for fiscal year 2027 name this agency`,
  ));
  // Every board that asked is listed and reachable, in its own priority order.
  for (const board of view.boards) {
    assert.ok(rendered.includes(`id="${board.anchor}"`), `${board.board_id} is not listed`);
    assert.ok(board.board_scope_href, `${board.board_id} has no destination`);
  }
  // The rows themselves are bounded: a board past the opening set is navigation,
  // and one inside it shows the head of its list and says where the rest are.
  const opened = view.boards.filter((board) => !board.collapsed);
  assert.equal(opened.length, Math.min(view.boards.length, BUDGET_REQUEST_VISIBLE_BOARDS));
  const rows = (rendered.match(/class="node-record board-budget-request"/g) || []).length;
  assert.equal(
    rows,
    opened.reduce((total, board) => total + Math.min(board.request_count, BUDGET_REQUEST_AGENCY_ROWS_PER_BOARD), 0),
  );
  assert.ok(textOf(rendered).includes("are listed on the board's own page"));
});

test("the agency page states unchanged answers once and keeps its rows free of repeated boilerplate", () => {
  const view = agencyView("parks-and-recreation");
  const rendered = agencySection("parks-and-recreation");
  const text = textOf(rendered);
  const rows = (rendered.match(/class="node-record board-budget-request"/g) || []).length;
  assert.ok(rows > 1, "the fixture agency lists several rows");
  // A reading that holds for the whole register is said once, in the header.
  if (view.changed_answer_count === 0) {
    assert.equal(
      (text.match(/No request here carries an answer that reads differently/g) || []).length,
      1,
    );
  }
  assert.equal(/This answer reads the same/.exec(text), null);
  assert.equal(/gave no location/.exec(text), null);
  assert.equal(/Answers published for this request/.exec(text), null);
  // The agency's own page does not echo its own name on every row.
  assert.equal(rendered.includes("board-budget-request-answered-by"), false);
  // The long boundary sentences sit behind one disclosure, not in the page flow.
  const about = rendered.match(/<details class="agency-budget-requests-about"[^>]*>([\s\S]*?)<\/details>/);
  assert.ok(about, "the register notes sit inside one disclosure");
  assert.match(about[1], /<summary>About this register<\/summary>/);
  assert.ok(textOf(about[1]).includes("A request is what the board asked for."));
  assert.doesNotMatch(textOf(rendered.replace(about[0], "")), /A request is what the board asked for\./);
});

test("a request row separates its tracking code from the inspect control", () => {
  for (const rendered of [boardSection(BROOKLYN_CB14), agencySection("transportation")]) {
    const codes = rendered.match(/board-budget-request-code"[^>]*>[^<]*<\/span>\s*<button/g) || [];
    assert.ok(codes.length > 0);
    // Whitespace, not margin alone: the rendered text reads "code Inspect".
    assert.equal(codes.filter((match) => !/<\/span>\s+<button/.test(match)).length, 0);
  }
});

/* ---------- states ---------- */

test("a board the register holds nothing for says that about the register", () => {
  const view = boardView(BROOKLYN_CB14, { document: { board_id: BROOKLYN_CB14, requests: [] } });
  assert.equal(view.state, BUDGET_REQUEST_STATES.NONE_RECORDED);
  assert.equal(view.request_count, 0);
  const text = textOf(renderCommunityBoardBudgetRequestsSection(view));
  assert.ok(text.includes("The city's budget register holds no request from this board"));
  assert.ok(text.includes("it is not a record that this board asked for nothing"));
  assert.ok(text.includes("A request is what the board asked for."));
});

test("a register that could not be read is a stated failure, never an empty list", () => {
  const proof = navigationCase("failed-detail-recovery");
  const failed = boardView(BROOKLYN_CB14, { document: { error: "register unreadable" } });
  assert.equal(failed.state, BUDGET_REQUEST_STATES.UNAVAILABLE);
  const text = textOf(renderCommunityBoardBudgetRequestsSection(failed));
  assert.ok(text.includes("That is a failure to read the register, not a board with no requests."));
  assert.ok(text.includes("Reload this page to try again"));
  assert.ok(proof.assertion.includes("retry path"));

  const agencyFailed = agencyBudgetRequestsForAgency({ error: "unreadable" }, [], "transportation", {});
  assert.equal(agencyFailed.state, BUDGET_REQUEST_STATES.UNAVAILABLE);
  const agencyText = textOf(renderAgencyBudgetRequestsSection(agencyFailed));
  assert.ok(agencyText.includes("not an agency no board asked anything of"));
  // The two failures read differently from the two absences, which is the whole
  // point of keeping them apart.
  assert.notEqual(text, agencyText);
  const agencyEmpty = agencyView("this-agency-does-not-exist");
  assert.equal(agencyEmpty.state, BUDGET_REQUEST_STATES.NONE_RECORDED);
  assert.ok(textOf(renderAgencyBudgetRequestsSection(agencyEmpty)).includes(
    "records no community board request naming this agency",
  ));
});

test("the register's own provenance reaches the reader, on both surfaces", () => {
  for (const rendered of [boardSection(BROOKLYN_CB14), agencySection("transportation")]) {
    const text = textOf(rendered);
    assert.ok(text.includes("New York City Office of Management and Budget"));
    assert.ok(text.includes("Register of Community Board Budget Requests"));
    assert.ok(text.includes(`Read ${new Intl.DateTimeFormat("en-US", {
      month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
    }).format(new Date(`${REGISTER.publication_selection.as_of}T00:00:00Z`))}`));
    assert.ok(rendered.includes(`href="${REGISTER.source.source_url}"`));
  }
});

/* ---------- affordances ---------- */

test("inspection is a native button beside the links, never inside one", () => {
  const rendered = boardSection(BROOKLYN_CB14);
  const buttons = rendered.match(/<button class="board-budget-request-inspect"[^>]*>/g) || [];
  assert.equal(buttons.length, boardView(BROOKLYN_CB14).request_count);
  for (const button of buttons) {
    assert.ok(button.includes('type="button"'));
    assert.match(button, /aria-label="Inspect request \d{9}(?:C|E|CS) and the answers published for it"/);
  }
  // No control is nested inside an anchor, where a click would mean two things.
  assert.equal(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<button/.exec(rendered), null);
  // The stylesheet is what keeps the control out of a scripting-free page.
  assert.ok(CSS.includes(".board-budget-request-inspect {\n  display: none;\n}"));
  assert.ok(CSS.includes("[data-budget-requests-ready] .board-budget-request-inspect {"));
});

test("a document with no scripting at all still carries every fact", () => {
  const rendered = boardSection(BROOKLYN_CB14);
  const withoutScripts = rendered.replace(/<script[\s\S]*?<\/script>/g, "");
  assert.equal(withoutScripts, rendered, "the section ships no script of its own");
  const text = textOf(rendered);
  const request = requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE);
  for (const fact of [
    request.title,
    request.tracking_code,
    request.explanation,
    request.answers[0].response,
    request.answers[1].response,
  ]) {
    assert.ok(text.includes(fact), `a scripting-free reader loses: ${fact.slice(0, 48)}`);
  }
});

test("binding reveals the inspect control, and only then", () => {
  const { doc, container } = mountDocument(boardSection(BROOKLYN_CB14));
  const section = container.querySelector("[data-community-board-budget-requests]");
  assert.equal(section.hasAttribute(BUDGET_REQUEST_BOOT_READY_ATTRIBUTE), false);
  const controller = bindCommunityBoardBudgetRequests(section);
  assert.ok(controller);
  assert.equal(section.hasAttribute(BUDGET_REQUEST_BOOT_READY_ATTRIBUTE), true);
  controller.destroy();
  assert.equal(section.hasAttribute(BUDGET_REQUEST_BOOT_READY_ATTRIBUTE), false);
  assert.ok(doc);
});

test("binding one section twice installs nothing twice", () => {
  const { container } = mountDocument(boardSection(BROOKLYN_CB15));
  const section = container.querySelector("[data-community-board-budget-requests]");
  assert.ok(bindCommunityBoardBudgetRequests(section));
  assert.equal(bindCommunityBoardBudgetRequests(section), null);
});

test("labels this version does not recognise leave the controls hidden", () => {
  assert.equal(parseBudgetRequestLabels(""), null);
  assert.equal(parseBudgetRequestLabels("{"), null);
  assert.equal(parseBudgetRequestLabels(JSON.stringify({ v: 99, close: "Close" })), null);
  const rendered = boardSection(BROOKLYN_CB14)
    .replace(new RegExp(`${BUDGET_REQUEST_LABELS_ATTRIBUTE}="[^"]*"`), `${BUDGET_REQUEST_LABELS_ATTRIBUTE}="{}"`);
  const { container } = mountDocument(rendered);
  const section = container.querySelector("[data-community-board-budget-requests]");
  assert.equal(bindCommunityBoardBudgetRequests(section), null);
  assert.equal(section.hasAttribute(BUDGET_REQUEST_BOOT_READY_ATTRIBUTE), false);
});

test("inspecting one record shows the same record the row already shows", () => {
  const { doc, container } = mountDocument(boardSection(BROOKLYN_CB14));
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  const control = container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${BUS_STOP_MAINTENANCE}"]`);
  assert.ok(control, "the named request offers no control");
  const row = control.closest("li.board-budget-request");
  const record = readBudgetRequestRow(row);
  const request = requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE);
  assert.equal(record.title, request.title);
  assert.equal(record.explanation, request.explanation);
  assert.deepEqual(record.answers.map((answer) => answer.text), request.answers.map((answer) => answer.response));

  click(control);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  assert.ok(dialog.open || dialog.hasAttribute("open"));
  const painted = dialog.textContent;
  assert.equal(dialog.querySelector(`#${BUDGET_REQUEST_BOOT_TITLE_ID}`).textContent, request.title);
  assert.ok(painted.includes(request.answers[0].response));
  assert.ok(painted.includes(request.answers[1].response));
  assert.ok(painted.includes("A request is what the board asked for."));
  assert.ok(painted.includes("This answer reads differently from the one published May 12, 2026."));
  assert.equal(dialog.getAttribute("aria-labelledby"), BUDGET_REQUEST_BOOT_TITLE_ID);
  controller.destroy();
});

test("dismissing returns focus to the control it was opened from", () => {
  const proof = navigationCase("native-inspect-dismiss-focus-return");
  const { doc, container } = mountDocument(boardSection(BROOKLYN_CB14));
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  const control = container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${CORTELYOU_EXPANSION}"]`);
  click(control);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  const close = dialog.querySelector("[data-budget-request-close]");
  assert.equal(doc.activeElement, close, "focus moves into the record that opened");
  click(close);
  assert.equal(doc.activeElement, control);
  assert.ok(proof.assertion.includes("returns focus"));
  controller.destroy();
});

test("Escape dismisses the record on the non-modal fallback path", () => {
  const { doc, container } = mountDocument(boardSection(BROOKLYN_CB14));
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  // A browser without showModal gets the same dismissal contract, announced
  // rather than inherited.
  dialog.showModal = undefined;
  const control = container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${CORTELYOU_EXPANSION}"]`);
  click(control);
  assert.equal(dialog.open, true);
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  keydown(dialog, "Escape");
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, control);
  controller.destroy();
});

test("Tab stays inside the record on the non-modal fallback path", () => {
  const { doc, container } = mountDocument(boardSection(BROOKLYN_CB14));
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  dialog.showModal = undefined;
  click(container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${BUS_STOP_MAINTENANCE}"]`));
  const focusable = dialog.querySelectorAll("a[href], button:not([disabled])");
  assert.ok(focusable.length >= 2, "the record offers a way out as well as a way to close it");
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  last.focus();
  keydown(dialog, "Tab");
  assert.equal(doc.activeElement, first);
  keydown(dialog, "Tab", { shiftKey: true });
  assert.equal(doc.activeElement, last);
  controller.destroy();
});

test("print keeps the complete request reading path", () => {
  const proof = navigationCase("print-complete-reading-path");
  assert.match(CSS, /@media print[\s\S]*\.board-budget-request-group-open,[\s\S]*display: none !important;/);
  assert.match(CSS, /@media print[\s\S]*\.board-budget-request-group\[data-budget-request-group-collapsed\] > \.board-budget-request-list[\s\S]*display: grid !important;/);
  assert.ok(proof.artifact.includes("print keeps the complete request reading path"));
});

test("keyboard inspection and translated source text", () => {
  const proof = navigationCase("keyboard-and-translation-coverage");
  const translated = boardSection(BROOKLYN_CB14, { lang: "es" });
  const { doc, container } = mountDocument(translated);
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  const control = container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${BUS_STOP_MAINTENANCE}"]`);
  click(control);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  dialog.showModal = undefined;
  const focusable = dialog.querySelectorAll("a[href], button:not([disabled])");
  focusable[focusable.length - 1].focus();
  keydown(dialog, "Tab");
  assert.equal(doc.activeElement, focusable[0]);
  keydown(dialog, "Escape");
  assert.equal(doc.activeElement, control);
  assert.ok(section.textContent.includes(requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE).answers[0].response));
  assert.ok(translated.includes('lang="es"'));
  assert.ok(proof.assertion.includes("publisher's source text"));
  controller.destroy();
});

test("inspecting a second record replaces the first rather than stacking", () => {
  const { doc, container } = mountDocument(boardSection(BROOKLYN_CB14));
  const section = container.querySelector("[data-community-board-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  click(container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${CORTELYOU_EXPANSION}"]`));
  click(container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}="${BUS_STOP_MAINTENANCE}"]`));
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  const titles = dialog.querySelectorAll(".budget-request-dialog-title");
  assert.equal(titles.length, 1);
  assert.equal(titles[0].textContent, requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE).title);
  controller.destroy();
});

test("the agency surface offers the same inspection over the same records", () => {
  const { doc, container } = mountDocument(agencySection("transportation"));
  const section = container.querySelector("[data-agency-budget-requests]");
  const controller = bindCommunityBoardBudgetRequests(section);
  assert.ok(controller, "the agency section binds the same behaviour");
  const control = container.querySelector(`[${BUDGET_REQUEST_ATTRIBUTE}]`);
  click(control);
  const dialog = doc.getElementById(BUDGET_REQUEST_BOOT_DIALOG_ID);
  assert.ok(dialog.textContent.includes("A request is what the board asked for."));
  controller.destroy();
});

/* ---------- language ---------- */

test("both surfaces ship in every shipping language, with the source text preserved", () => {
  assert.deepEqual(Object.keys(BUDGET_REQUEST_STRINGS).sort(), ["en", ...SHIPPING_LANGS].sort());
  const keys = Object.keys(BUDGET_REQUEST_STRINGS.en);
  const request = requestOf(BROOKLYN_CB14, BUS_STOP_MAINTENANCE);
  for (const lang of Object.keys(BUDGET_REQUEST_STRINGS)) {
    assert.deepEqual(Object.keys(BUDGET_REQUEST_STRINGS[lang]).sort(), keys.slice().sort(), `${lang} key set`);
    for (const rendered of [boardSection(BROOKLYN_CB14, { lang }), agencySection("transportation", { lang })]) {
      const text = textOf(rendered);
      assert.ok(text.includes(BUDGET_REQUEST_STRINGS[lang].cbbr_boundary), `${lang} boundary`);
      // The publisher's own words are not translated, and they keep their own
      // language and direction inside a translated page.
      assert.ok(text.includes(request.agency.source_label), `${lang} drops the published agency name`);
      assert.ok(!/\{\w+\}/.test(text), `${lang} leaves an unresolved placeholder`);
    }
    const board = boardSection(BROOKLYN_CB14, { lang });
    assert.ok(board.includes(`<span lang="en" dir="ltr">${request.answers[0].response}`));
    if (lang !== "en") {
      assert.ok(board.includes(`lang="${lang}"`), `${lang} section is not marked`);
      assert.ok(board.includes(`dir="${["ar", "ur"].includes(lang) ? "rtl" : "ltr"}"`));
    }
  }
});

test("the translated absence and failure states keep their own meaning", () => {
  for (const lang of Object.keys(BUDGET_REQUEST_STRINGS)) {
    const empty = textOf(renderCommunityBoardBudgetRequestsSection(
      boardView(BROOKLYN_CB14, { document: { board_id: BROOKLYN_CB14, requests: [] } }),
      { lang },
    ));
    const failed = textOf(renderCommunityBoardBudgetRequestsSection(
      boardView(BROOKLYN_CB14, { document: { error: "unreadable" } }),
      { lang },
    ));
    assert.ok(empty.includes(BUDGET_REQUEST_STRINGS[lang].cbbr_empty), `${lang} absence`);
    assert.ok(failed.includes(BUDGET_REQUEST_STRINGS[lang].cbbr_unavailable), `${lang} failure`);
    assert.notEqual(empty, failed, `${lang} says the same thing for both`);
  }
});

/* ---------- the documents ---------- */

test("the board document carries the section, and everything it already had", async () => {
  const { buildCommunityBoardConstellationMaterialization } = await import(
    "../tools/build_community_board_constellation_documents.mjs"
  );
  const { documents } = buildCommunityBoardConstellationMaterialization();
  const entry = documents.find(([path]) => path.includes(`community-boards/${BROOKLYN_CB14}/`));
  assert.ok(entry, "the board has no document");
  const html = entry[1];
  assert.ok(html.includes(`id="${COMMUNITY_BOARD_BUDGET_REQUESTS_ANCHOR}"`));
  assert.ok(html.includes("Budget requests this district made to city agencies"));
  assert.ok(html.includes("community_board_budget_requests_boot.mjs"));
  // Nothing the page already carried is displaced by the new section.
  for (const kept of [
    "Positions this board recorded on land use projects",
    "civic-object-payload",
    "Connected civic objects",
  ]) {
    assert.ok(html.includes(kept), `the document lost: ${kept}`);
  }
  // The embedded object payload keeps the counts and the provenance and drops
  // the rows, so a page that already renders them does not carry them twice.
  const payload = JSON.parse(html.match(
    /<script id="civic-object-payload" type="application\/json">([\s\S]*?)<\/script>/,
  )[1].replace(/<\\\/script/gi, "</script"));
  assert.equal(payload.budget_requests.request_count, boardView(BROOKLYN_CB14).request_count);
  assert.equal(payload.budget_requests.groups, undefined);
  assert.equal(payload.budget_requests.agencies.length, boardView(BROOKLYN_CB14).agency_count);
});

test("the agency section is written into the document, not fetched after it", () => {
  // A resident who arrives from their own board reads the answer with scripting
  // off, the way they can on the board page.
  assert.equal(budgetRequestsSection.static, true);
  assert.equal(budgetRequestsSection.render({ view: {}, displayView: {} }), "");
  const rendered = budgetRequestsSection.render({ view: { budget_requests: agencyView("transportation") }, displayView: {} });
  assert.ok(rendered.includes(`id="${AGENCY_BUDGET_REQUESTS_ANCHOR}"`));
});

/* ---------- the teaching ---------- */

test("the guide teaches the reading with these records, not with an invented one", () => {
  // The article is wrapped prose, so it is compared with its line breaks
  // collapsed: a sentence the guide quotes must match the surface's own copy
  // regardless of where the paragraph happens to wrap.
  const article = readFileSync(
    new URL("../site/guide/_articles/read-a-budget-request-and-the-answer.md", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  for (const code of [BUS_STOP_MAINTENANCE, WRAPPER_ONLY, POSITION_NOT_PRINTED, NEWKIRK_PLAZA_DOT, NEWKIRK_PLAZA_TRANSIT]) {
    assert.ok(article.includes(code), `the guide never reaches ${code}`);
  }
  // Every quoted label is a string the surface actually renders.
  const rendered = textOf(boardSection(BROOKLYN_CB14));
  for (const quoted of [
    "Budget requests this district made to city agencies",
    "Choose an agency",
    "Priority 03 among this board's capital requests to this agency",
    "This answer reads differently from the one published May 12, 2026.",
  ]) {
    assert.ok(article.includes(quoted), `the guide does not teach: ${quoted}`);
    assert.ok(rendered.includes(quoted), `the guide quotes copy the page does not render: ${quoted}`);
  }
  // The third state is taught with the record that shows it: the later answer
  // quoted as it was published, and the note the page puts under it.
  const unprinted = requestOf(BRONX_CB3, POSITION_NOT_PRINTED);
  const unprintedRendered = textOf(boardSection(BRONX_CB3));
  for (const quoted of [
    unprinted.answers[1].response,
    "This publication does not print the agency's position. "
    + "That is not a change from the answer published May 12, 2026.",
  ]) {
    assert.ok(article.includes(quoted), `the guide does not teach: ${quoted}`);
    assert.ok(unprintedRendered.includes(quoted), `the guide quotes copy the page does not render: ${quoted}`);
  }
  assert.ok(article.includes(REGISTER.source.source_url), "the guide does not name where the records come from");
  // The three boundaries the reading exists to hold open are all taught.
  assert.ok(/not funding, not a commitment, and not delivery/.test(article));
  assert.ok(/There is no score/.test(article));
  assert.ok(/not a citywide rank/.test(article));
});

test("every language of the guide words the unprinted position the way the page does", () => {
  const published = requestOf(BRONX_CB3, POSITION_NOT_PRINTED).answers[1].response;
  for (const lang of ["en", ...SHIPPING_LANGS]) {
    const page = textOf(readFileSync(
      new URL(
        `../site/guide/${lang === "en" ? "" : `${lang}/`}how-to/read-a-budget-request-and-the-answer/index.html`,
        import.meta.url,
      ),
      "utf8",
    ));
    assert.ok(page.includes(POSITION_NOT_PRINTED), `${lang} guide never reaches ${POSITION_NOT_PRINTED}`);
    assert.ok(page.includes(published), `${lang} guide does not quote the answer as it was published`);
    // The note is the page's own sentence around a date each language writes
    // its own way, so it is compared on both sides of the date.
    for (const part of BUDGET_REQUEST_STRINGS[lang].cbbr_answer_position_not_printed.split("{date}")) {
      assert.ok(page.includes(part.trim()), `${lang} guide words the note differently from the page: ${part.trim()}`);
    }
  }
});
