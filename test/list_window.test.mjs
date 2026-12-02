import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildMeetingsExplorerEntries } from "../site/meetings_explorer.mjs";
import { LIST_WINDOW_STEP, bindShowMore, createListWindow, showMoreMarkup, windowLists } from "../site/list_window.mjs";

const rows = JSON.parse(readFileSync(new URL("../site/data/meetings_domain_observations.json", import.meta.url), "utf8")).rows;
const entries = buildMeetingsExplorerEntries(rows, { now: "2026-12-02" });

test("the first window writes one page and states how many are held back", () => {
  assert.ok(entries.length > LIST_WINDOW_STEP * 2, "the published meetings are longer than two pages");
  const win = windowLists({ upcoming: entries, past: [] }, LIST_WINDOW_STEP);
  assert.equal(win.rendered, LIST_WINDOW_STEP);
  assert.equal(win.upcoming.length, LIST_WINDOW_STEP);
  assert.equal(win.total, entries.length);
  assert.equal(win.remaining, entries.length - LIST_WINDOW_STEP);
  assert.deepEqual(win.upcoming.map((entry) => entry.primary.request_id), entries.slice(0, LIST_WINDOW_STEP).map((entry) => entry.primary.request_id));
});

test("one budget is spent on upcoming rows first, then past rows", () => {
  const win = windowLists({ upcoming: entries.slice(0, 10), past: entries.slice(10, 60) }, 25);
  assert.equal(win.upcoming.length, 10);
  assert.equal(win.past.length, 15);
  assert.equal(win.remaining, 35);
  const small = windowLists({ upcoming: entries.slice(0, 40), past: entries.slice(40, 60) }, 25);
  assert.equal(small.past.length, 0, "past rows wait until the upcoming rows are shown");
});

test("a list shorter than the window is whole and holds nothing back", () => {
  const win = windowLists({ upcoming: entries.slice(0, 7) }, 25);
  assert.equal(win.rendered, 7);
  assert.equal(win.remaining, 0);
  assert.equal(showMoreMarkup(win, 25, { t: () => "x" }), "");
});

test("a ranked list is cut group by group and never writes an empty group", () => {
  const groups = [
    { bodyId: "a", label: "A", rows: entries.slice(0, 20) },
    { bodyId: "b", label: "B", rows: entries.slice(20, 40) },
    { bodyId: "c", label: "C", rows: entries.slice(40, 60) },
  ];
  const heldBefore = groups.map((group) => group.rows.length);
  const ranking = { rows: entries.slice(0, 60), groups };
  const win = windowLists({ upcoming: ranking.rows, upcomingRanking: ranking }, 25);
  assert.deepEqual(win.upcomingRanking.groups.map((group) => [group.bodyId, group.rows.length]), [["a", 20], ["b", 5]]);
  assert.equal(win.upcomingRanking.groups.reduce((sum, group) => sum + group.rows.length, 0), win.upcoming.length);
  assert.deepEqual(groups.map((group) => group.rows.length), heldBefore, "the full ranking is not mutated");
});

test("the window grows by a page on request and restarts when the filters change", () => {
  const list = createListWindow();
  assert.equal(list.resolve("all"), 25);
  assert.equal(list.more(), 50);
  assert.equal(list.resolve("all"), 50, "the same filters keep the revealed rows");
  assert.equal(list.resolve("agency=parks"), 25, "new filters start at the first page");
  const smaller = createListWindow(25, 16);
  assert.equal(smaller.resolve("a"), 16, "a first page can be smaller than a step");
  assert.equal(smaller.more(), 41);
  assert.equal(smaller.resolve("b"), 16);
});

test("the show-more label counts what is left and names the next page", () => {
  const win = windowLists({ upcoming: entries }, 25);
  const labels = [];
  const html = showMoreMarkup(win, 25, {
    t: (key, vars) => { labels.push([key, vars]); return `Show ${vars.n} more (${vars.remaining} remaining)`; },
    format: (value) => String(value),
    escape: (value) => String(value),
    kind: "meetings",
  });
  assert.match(html, /<button type="button" class="act" data-list-show-more="meetings">Show 25 more \(\d+ remaining\)<\/button>/);
  assert.deepEqual(labels[0], ["list_show_more", { n: "25", remaining: String(entries.length - 25) }]);
  const last = windowLists({ upcoming: entries }, entries.length - 10);
  assert.match(showMoreMarkup(last, 25, { t: (key, vars) => `Show ${vars.n} more` , kind: "meetings" }), /Show 10 more/);
});

test("the show-more click grows the window, repaints, and focuses the first new card", async () => {
  const focused = [];
  const cards = [{ querySelector: () => ({ focus: () => focused.push("old") }) }, { querySelector: () => ({ focus: () => focused.push("first-new") }) }];
  const handlers = [];
  const root = {
    querySelector: (selector) => (selector === '[data-list-show-more="meetings"]' ? { addEventListener: (_type, handler) => handlers.push(handler) } : null),
    querySelectorAll: () => cards,
  };
  const list = createListWindow();
  let repaints = 0;
  bindShowMore(root, { rendered: 1 }, list, () => { repaints += 1; }, "article", "meetings");
  await handlers[0]();
  assert.equal(list.shown, 50);
  assert.equal(repaints, 1);
  assert.deepEqual(focused, ["first-new"]);
  assert.equal(bindShowMore({ querySelector: () => null }, { rendered: 0 }, list, () => {}, "article", "meetings"), undefined);
});

test("the Meetings renderer windows only its markup and reads every match for counts and export", () => {
  const source = readFileSync(new URL("../site/app/feed-actions.mjs", import.meta.url), "utf8");
  assert.match(source, /import \{ bindShowMore, createListWindow, showMoreMarkup, windowLists \} from "\.\.\/list_window\.mjs"/);
  const windowed = source.indexOf("const win=windowLists(");
  assert.ok(windowed > 0);
  const counted = source.indexOf("setMeetingsResultCount(uniqueRows.length)");
  const exported = source.indexOf("setExportBandVisibility(visibleEntries.length");
  assert.ok(counted > 0 && counted < windowed, "the result count is taken before the window");
  assert.ok(exported > 0 && exported < windowed, "export reads the whole result");
  assert.match(source, /const meetingsWindow=createListWindow\(25,16\)/);
  assert.match(source, /renderEntryCollection\(win\.upcoming,win\.upcomingRanking\)/);
  assert.doesNotMatch(source, /renderEntryCollection\(entries,boardRanking\)/);
});
