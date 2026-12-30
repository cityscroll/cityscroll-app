import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const siteRoot = new URL("../site/", import.meta.url);
const publicPages = [
  "index.html",
  "data.html",
  "stats.html",
  "api.html",
];
const fixtureOnlyOutputs = [
  "action_registry.json",
  "coverage_ledger.json",
  "delivery_events.json",
  "forecast_bundle.json",
  "money_ledger.json",
  "ocds-gap-table.json",
  "process_spine.json",
  "review_queue.json",
  "routing_ontology.json",
  "unresolved-joins.json",
];

test("fixture-only Wave 4 surfaces stay out of the public site", () => {
  for (const page of publicPages) {
    const html = readFileSync(new URL(page, siteRoot), "utf8");
    assert.doesNotMatch(html, /contract\.html|Reference preview|bounded fixtures/i, page);
    assert.doesNotMatch(
      html,
      /data\/(?:action_registry|alarm_ledger|coverage_ledger|delivery_events|forecast_bundle|money_ledger|ocds-gap-table|process_spine|review_queue|routing_ontology|unresolved-joins)\.json/,
      page,
    );
  }
  assert.equal(existsSync(new URL("contract.html", siteRoot)), false);
  assert.equal(existsSync(new URL("contract.js", siteRoot)), false);
  assert.equal(existsSync(new URL("data/alarm_ledger.json", siteRoot)), false);
  for (const output of fixtureOnlyOutputs) {
    assert.equal(existsSync(new URL(`data/${output}`, siteRoot)), false, output);
    assert.equal(existsSync(new URL(`test/fixtures/wave4/generated/${output}`, root)), true, output);
  }
});

test("the shipped strings omit the retired missing-join apologies", () => {
  const strings = readFileSync(new URL("i18n.js", siteRoot), "utf8");
  assert.doesNotMatch(strings, /lifecycle_unmatched_registered_html|external_award_none_note_html/);
  assert.doesNotMatch(strings, /Not yet shown here — registered contracts live in \{source\}|Not yet shown here — matching awards live in \{source\}/);
});
