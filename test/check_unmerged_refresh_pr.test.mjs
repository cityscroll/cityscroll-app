import assert from "node:assert/strict";
import test from "node:test";

import {
  PAGES_FRESHNESS_GATE_HOURS,
  UNMERGED_REFRESH_HOLD_HOURS,
  unmergedRefreshFindings,
} from "../tools/check_unmerged_refresh_pr.mjs";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const hoursBefore = (hours) => new Date(NOW - hours * 3_600_000).toISOString();

test("an open dated refresh pull request is named after the hold and before the freshness gate", () => {
  assert.equal(UNMERGED_REFRESH_HOLD_HOURS, 24);
  assert.equal(PAGES_FRESHNESS_GATE_HOURS, 36);
  const findings = unmergedRefreshFindings([
    {
      number: 3397,
      headRefName: "data/warehouse-refresh-20261209",
      createdAt: hoursBefore(25),
      state: "OPEN",
    },
    {
      number: 12,
      headRefName: "data/first-class-refresh-20261208",
      createdAt: hoursBefore(30),
      state: "OPEN",
    },
    {
      number: 13,
      headRefName: "data/warehouse-refresh-20261209",
      createdAt: hoursBefore(2),
      state: "OPEN",
    },
    {
      number: 14,
      headRefName: "feature/other",
      createdAt: hoursBefore(48),
      state: "OPEN",
    },
    {
      number: 15,
      headRefName: "data/warehouse-refresh-20261201",
      createdAt: hoursBefore(40),
      state: "CLOSED",
    },
  ], NOW);
  assert.deepEqual(findings, [
    "refresh data pull request #12 (data/first-class-refresh-20261208) is still unmerged after 30h; production freshness fails at 36h.",
    "refresh data pull request #3397 (data/warehouse-refresh-20261209) is still unmerged after 25h; production freshness fails at 36h.",
  ]);
});

test("a fresh open refresh pull request produces no finding", () => {
  assert.deepEqual(unmergedRefreshFindings([
    {
      number: 1,
      headRefName: "data/warehouse-refresh-20261209",
      createdAt: hoursBefore(1),
      state: "OPEN",
    },
  ], NOW), []);
});
