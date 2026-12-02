import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

// meetings_card_facts reads the page's translation and escape globals, as it does in the browser.
globalThis.t = (key, vars = {}) => ({ citywide: "Citywide", community_district_short: `CD ${vars.n}`, venue_in_person: "In person" })[key] || key;
globalThis.escUiHtml = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const { hearingAreaHTML, hearingAreaText, meetingCardRepeats, sameWords } = await import("../site/meetings_card_facts.mjs");
const { normalizeHearingRow } = createRequire(import.meta.url)("../site/hearing_location.js");

const observed = JSON.parse(readFileSync(new URL("../site/data/meetings_domain_observations.json", import.meta.url), "utf8")).rows;
const normalized = observed.map((row) => normalizeHearingRow(row));

test("words compare as a reader hears them", () => {
  assert.equal(sameWords("Public Safety & Transportation", "public safety  transportation"), true);
  assert.equal(sameWords("", ""), false, "two empty values are not a repeat");
  assert.equal(sameWords("Parks", "Parks and Recreation"), false);
});

test("an address the venue line already names is not listed again as the affected area", () => {
  const record = {
    venue: { mode: "in-person", building: null, address: "253 Broadway, New York, NY, 10007" },
    affected_area: { scope: "local", boroughs: ["Manhattan"], addresses: [{ label: "253 Broadway, 2nd Floor, New York, NY, 10007" }, { label: "100 Gold Street" }] },
  };
  assert.equal(hearingAreaText(record), "Manhattan · 100 Gold Street");
  assert.doesNotMatch(hearingAreaHTML(record), /253 Broadway/);
  assert.match(hearingAreaHTML(record), /100 Gold Street/);
});

test("a board id in the affected area reads as a name, and still links to the board", () => {
  const record = { venue: null, affected_area: { scope: "local", boroughs: ["Manhattan"], community_boards: ["manhattan-cb-11"] } };
  assert.equal(hearingAreaText(record), "Manhattan · Manhattan CB11");
  assert.match(hearingAreaHTML(record), /<a class="community-board-reference" href="[^"]+">Manhattan CB11<\/a>/);
  assert.doesNotMatch(hearingAreaHTML(record), />manhattan-cb-11</);
});

test("across every observed meeting the affected area never repeats the venue address", () => {
  let checked = 0;
  for (const record of normalized) {
    const street = String(record.venue?.address || "").split(",")[0].trim().toLowerCase();
    if (street.length < 5) continue;
    checked += 1;
    for (const part of hearingAreaText(record).split(" · ")) {
      assert.ok(!part.toLowerCase().startsWith(street), `${record.request_id}: area repeats the venue "${street}"`);
    }
  }
  assert.ok(checked >= 20, `${checked} observed meetings state a venue`);
});

test("the agency tag is left out when it only repeats the heading", () => {
  const record = { venue: null };
  assert.equal(meetingCardRepeats(record, { title: "Public Safety & Transportation", agency: "Public Safety & Transportation" }).agencyRepeatsTitle, true);
  assert.equal(meetingCardRepeats(record, { title: "Full Board Meeting", agency: "Manhattan Community Board 11" }).agencyRepeatsTitle, false);
});

test("the venue line is left out when the attend guide already carries the address", () => {
  const record = { venue: { mode: "in-person", building: "Municipal Building", address: "1 Centre Street, New York, NY, 10007" } };
  const guide = '<dl><dt>Venue</dt><dd>Municipal Building · 1 Centre Street, New York, NY, 10007</dd></dl>';
  assert.equal(meetingCardRepeats(record, { title: "T", agency: "A", guideHTML: guide }).guideStatesVenue, true);
  assert.equal(meetingCardRepeats(record, { title: "T", agency: "A", guideHTML: "" }).guideStatesVenue, false);
  assert.equal(meetingCardRepeats({ venue: null }, { title: "T", agency: "A", guideHTML: guide }).guideStatesVenue, false, "no venue, nothing to leave out");
  const escaped = { venue: { address: "5 Ben & Jerry Way, New York, NY" } };
  assert.equal(meetingCardRepeats(escaped, { title: "T", agency: "A", guideHTML: "<dd>5 Ben &amp; Jerry Way, New York, NY</dd>" }).guideStatesVenue, true);
});

test("a keyword blob standing in for a description is not printed as a summary", () => {
  const blob = "Public Safety & Transportation via Video Conference, 7 East 116th Street Public Safety & Transportation Board meeting";
  const record = { venue: null, description: blob, search_text: blob.toUpperCase() };
  assert.equal(meetingCardRepeats(record, { title: "T", agency: "A" }).descriptionIsSearchText, true);
  assert.equal(meetingCardRepeats({ ...record, description: "The board will vote on the annual budget." }, { title: "T", agency: "A" }).descriptionIsSearchText, false);
  const observedBoard = normalized.filter((row) => row.source_system === "community_board" && row.search_text);
  for (const row of observedBoard) {
    const repeats = meetingCardRepeats(row, { title: row.title, agency: row.agency });
    assert.equal(repeats.descriptionIsSearchText, sameWords(row.description, row.search_text), row.meeting_id);
  }
});

test("the Meetings card consumes the repeat plan for the agency tag and the venue fact", () => {
  const source = readFileSync(new URL("../site/app/feed-actions.mjs", import.meta.url), "utf8");
  assert.match(source, /const repeats=meetingCardRepeats\(record,\{title,agency,guideHTML:cardAttendPack\}\)/);
  assert.match(source, /agency&&!repeats\.agencyRepeatsTitle/);
  assert.match(source, /venueText&&!repeats\.guideStatesVenue/);
  assert.match(source, /record\.description&&!repeats\.descriptionIsSearchText/);
  assert.ok(source.indexOf("const repeats=") < source.indexOf("const processLine="), "the plan is read before the tag line is written");
});
