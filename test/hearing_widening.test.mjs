import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import {
  parseCommunityBoardQuery,
  rankCommunityBoardRows,
} from "../site/community_board_search.mjs";

const require = createRequire(import.meta.url);
const { chooseHearingScope } = require("../site/hearing_location.js");
const i18nSource = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");
const TODAY = "2026-07-29";

function hearing(id, date, title = "Public hearing") {
  return {
    request_id: id,
    event_date: `${date}T10:00:00.000`,
    agency: "Industrial Development Agency",
    title,
    decides: title,
    description: title,
    affects: [],
    affected_area: { scope: "unlocated", boroughs: [], neighborhoods: [], addresses: [] },
  };
}



test("an exact board with no future rows keeps its past matches secondary", () => {
  const records = [
    {
      ...hearing("brooklyn-past", "2026-07-20", "Brooklyn Community Board 3"),
      board_id: "brooklyn-cb-03",
      affected_area: { scope: "local", boroughs: ["Brooklyn"], community_boards: ["brooklyn-cb-03"] },
    },
    {
      ...hearing("queens-upcoming", "2026-08-20", "Queens Community Board 3"),
      board_id: "queens-cb-03",
      affected_area: { scope: "local", boroughs: ["Queens"], community_boards: ["queens-cb-03"] },
    },
  ];
  const result = chooseHearingScope(records, {
    when: "upcoming",
    communityBoard: "community-board:brooklyn-cb-03",
  }, TODAY);

  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.pastRows.map((row) => row.request_id), ["brooklyn-past"]);
});

test("true empty states lead with a recovery action instead of the absence", () => {
  assert.match(i18nSource, /no_hearings_after_widening: "Try a broader search\./);
  assert.match(i18nSource, /no_hearings_window: "Try the next 30 days or Citywide \/ unlocated\./);
});

test("removing automatic widening restores the exact empty search", () => {
  const records = [hearing("ida-month", "2026-08-10", "IDA public hearing")];
  const result = chooseHearingScope(records, { when: "week", keyword: "IDA" }, TODAY, false);
  assert.equal(result.scope, "week");
  assert.equal(result.widened, false);
  assert.deepEqual(result.rows, []);
});

test("all-date map drills retain undated members from the stamped corpus", () => {
  const records = [
    hearing("dated", "2026-08-20", "Queens"),
    { ...hearing("undated", null, "Queens"), event_date: null },
  ];
  const result = chooseHearingScope(records, { when: "all" }, TODAY);
  assert.equal(result.scope, "all");
  assert.deepEqual(result.rows.map((row) => row.request_id), ["dated", "undated"]);
});

