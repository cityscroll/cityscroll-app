// Concession offers have no notice label of their own. The title rule and the
// published file are checked against a frozen City Record title pull.
//
//   node --test test/concession_signals.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  concessionTitleVerdict,
  openConcessionOffers,
} from "../tools/lib/concession_signals.mjs";

const CAPTURE = "2026-12-22";
const FORT_GREENE = "20261123019";
const ACS_VENDING = "20261211023";

const fixture = JSON.parse(await readFile(
  new URL("./fixtures/concession_titles_2023_2026.json", import.meta.url),
  "utf8",
));

test("every frozen title carries the rule's verdict", () => {
  assert.equal(fixture.schema, "cityscroll.concession_title_fixture.v1");
  assert.ok(fixture.rows.length >= 70);
  for (const row of fixture.rows) {
    const verdict = concessionTitleVerdict(row);
    assert.equal(verdict.names_concession, row.verdict.names_concession, row.request_id);
    assert.equal(verdict.food, row.verdict.food, row.request_id);
    assert.equal(verdict.solicitation, row.verdict.solicitation, row.request_id);
  }
});

test("the two concessions open on 2026-12-22 are selected", () => {
  const open = openConcessionOffers(fixture.rows, CAPTURE);
  const ids = open.map((row) => row.request_id);
  assert.ok(ids.includes(FORT_GREENE));
  assert.ok(ids.includes(ACS_VENDING));
  const fort = open.find((row) => row.request_id === FORT_GREENE);
  const acs = open.find((row) => row.request_id === ACS_VENDING);
  assert.equal(fort.due_date, "2027-01-15");
  assert.equal(acs.due_date, "2027-01-26");
  assert.equal(fort.food, true);
  assert.equal(acs.food, true);
});

test("reading notes record the word-rule miss and the non-solicitation matches", () => {
  assert.ok(fixture.review.misses.some((row) => row.request_id === FORT_GREENE));
  assert.ok(fixture.review.false_matches.some((row) => row.notice_type === "Award"));
  assert.ok(fixture.review.false_matches.some((row) => row.notice_type === "Vendor List"));
});

test("published file has schema, source dates, and a data_sources entry", async () => {
  const published = JSON.parse(await readFile(
    new URL("../site/data/concession_signals.json", import.meta.url),
    "utf8",
  ));
  const sources = JSON.parse(await readFile(
    new URL("../site/data/data_sources.json", import.meta.url),
    "utf8",
  ));
  assert.equal(published.schema, "cityscroll.concession_signals.v1");
  assert.equal(published.capture_date, CAPTURE);
  assert.ok(published.source_dates.city_record);
  assert.ok(published.source_dates.parks_concessions);
  assert.ok(published.open_offers.some((row) => row.request_id === FORT_GREENE));
  assert.ok(published.open_offers.some((row) => row.request_id === ACS_VENDING));
  assert.ok(published.permits_ending_within_12_months.count > 0);
  const entry = (sources.sources || []).find((row) => row.id === "concession-signals");
  assert.ok(entry);
  assert.equal(entry.path, "/data/concession_signals.json");
});
