/**
 * Population gate for community-board rosters and recorded land positions.
 *
 * Counts are read from the committed materializations. A board whose page is
 * missing or whose fetch fails TLS is unavailable, and a shared display name
 * never becomes one person across boards.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { communityBoardPersonId } from "../site/community_board_people.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

const PEOPLE = read("site/data/community_board_people.json");
const POSITIONS = read("site/data/community_board_land_positions.json");

const BOARD_COUNT = 59;

test("community board people cover at least 20 of 59 boards from publisher pages", () => {
  const boards = PEOPLE.boards || {};
  const measured = Object.entries(boards).filter(([, board]) => (
    board?.coverage_state === "measured"
    && Array.isArray(board.relationships)
    && board.relationships.length > 0
  ));
  assert.equal(PEOPLE.coverage?.boards_in_directory, BOARD_COUNT);
  assert.ok(measured.length >= 20, `measured boards ${measured.length} < 20`);
  assert.equal(PEOPLE.coverage.boards_with_people, measured.length);
});

test("a missing page or a failed fetch stays unavailable and is not guessed", () => {
  const boards = Object.values(PEOPLE.boards || {});
  const failed = boards.filter((board) => (
    board.unavailable_reason === "page_missing"
    || board.unavailable_reason === "tls_failure"
    || board.unavailable_reason === "fetch_failed"
  ));
  assert.ok(failed.some((board) => board.unavailable_reason === "page_missing"), "expected a board whose members page is missing");
  for (const board of failed) {
    assert.equal(board.coverage_state, "unavailable");
    assert.equal(board.relationships?.length || 0, 0);
  }
  for (const board of boards.filter((row) => row.coverage_state === "measured")) {
    for (const row of board.relationships || []) {
      const name = String(row.person_name || "");
      assert.ok(name.length > 0 && name.length <= 80, name);
      assert.ok(name.split(/\s+/).length <= 6, name);
      assert.doesNotMatch(name, /document\.|walk-in|view our|table of contents/i);
    }
  }
});

test("the same display name does not link a person across boards", () => {
  const byName = new Map();
  for (const [boardId, board] of Object.entries(PEOPLE.boards || {})) {
    for (const row of board.relationships || []) {
      const name = String(row.person_name || "").toLowerCase();
      if (!name) continue;
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push({ boardId, id: row.publisher_person_id });
    }
  }
  const shared = [...byName.values()].filter((rows) => new Set(rows.map((row) => row.boardId)).size > 1);
  for (const rows of shared) {
    const identities = rows.map((row) => communityBoardPersonId(row.boardId, row.id));
    assert.equal(new Set(identities).size, identities.length);
    assert.ok(identities.every((id) => id && !id.startsWith("official:")));
  }
  for (const [boardId, board] of Object.entries(PEOPLE.boards || {})) {
    for (const row of board.relationships || []) {
      const identity = communityBoardPersonId(boardId, row.publisher_person_id);
      assert.equal(identity, `community-board-person:${boardId}:${row.publisher_person_id}`);
      assert.doesNotMatch(identity, /^official:/);
    }
  }
});

test("recorded land positions cover at least 30 boards", () => {
  assert.ok(
    POSITIONS.counts.boards_with_positions >= 30,
    `boards_with_positions ${POSITIONS.counts.boards_with_positions} < 30`,
  );
  assert.equal(POSITIONS.counts.boards_with_positions, Object.keys(POSITIONS.boards || {}).length);
  assert.ok((POSITIONS.counts.projects_schema_drift || 0) >= 0);
  assert.ok((POSITIONS.counts.projects_unavailable || 0) >= 0);
});
