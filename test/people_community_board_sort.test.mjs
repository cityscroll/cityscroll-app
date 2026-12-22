import test from "node:test";
import assert from "node:assert/strict";

import {
  compareCommunityBoardLabels,
  loadPeoplePage,
  orderCommunityBoardsNaturally,
  parsePeopleQuery,
} from "../site/people_capability_page.mjs";

const LABELS = [
  "Bronx Community Board 1",
  "Bronx Community Board 10",
  "Bronx Community Board 11",
  "Bronx Community Board 12",
  "Bronx Community Board 2",
];

function boardRow(label, index) {
  return {
    id: `community-board:fixture-${index}`,
    kind: "community-board",
    label,
    relation_state: "published",
    href: `/community-boards/fixture-${index}/`,
  };
}

test("community board labels compare in natural numeric order", () => {
  const sorted = [...LABELS].sort(compareCommunityBoardLabels);
  assert.deepEqual(sorted, [
    "Bronx Community Board 1",
    "Bronx Community Board 2",
    "Bronx Community Board 10",
    "Bronx Community Board 11",
    "Bronx Community Board 12",
  ]);
});

test("community board rows keep non-board positions and sort boards numerically", () => {
  const rows = [
    boardRow("Bronx Community Board 10", 10),
    { id: "agency:parks", kind: "agency", label: "Parks", relation_state: "published" },
    boardRow("Bronx Community Board 2", 2),
    boardRow("Bronx Community Board 1", 1),
  ];
  const ordered = orderCommunityBoardsNaturally(rows);
  assert.equal(ordered[1].id, "agency:parks");
  assert.deepEqual(
    ordered.filter((row) => row.kind === "community-board").map((row) => row.label),
    ["Bronx Community Board 1", "Bronx Community Board 2", "Bronx Community Board 10"],
  );
});

test("people page lists community boards as 1, 2, 10 rather than 1, 10, 2", async () => {
  const model = {
    schema: "cityscroll.people_organizations_read_model.v1",
    generated_at: "2026-12-21",
    rows: LABELS.map(boardRow),
  };
  const loaded = await loadPeoplePage(parsePeopleQuery("kind=community-board"), {
    readAsset: async () => ({ ok: true, status: 200, json: async () => model }),
  });
  assert.deepEqual(
    loaded.result.results.map((row) => row.label),
    [
      "Bronx Community Board 1",
      "Bronx Community Board 2",
      "Bronx Community Board 10",
      "Bronx Community Board 11",
      "Bronx Community Board 12",
    ],
  );
});
