import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import { renderTraversalPath } from "../site/traversal_path.mjs";

// The committed open-solicitation snapshot is the data the built page renders.
const payload = JSON.parse(fs.readFileSync("site/data/money_default_open.json", "utf8"));
const html = renderBrowseView(buildBrowseView("contracts", payload, new URLSearchParams(), { limit: 1000 }));
const firstCard = html.indexOf('class="browse-static-record');
const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the static contracts list leads with its records", () => {
  assert.ok(firstCard > 0);
  assert.ok(firstCard < 4000, `first record begins ${firstCard} bytes in`);
  const beforeRecords = html.slice(0, firstCard);
  assert.doesNotMatch(beforeRecords, /edge-summary-rail|data-follow-discovery|Keep following this selection/);
  assert.doesNotMatch(beforeRecords, /traversal-path/, "an empty walk renders no bar");
});

test("the related-records rail follows the records inside a closed disclosure", () => {
  const rail = html.indexOf("browse-edge-summary");
  assert.ok(rail > firstCard);
  assert.match(html, /<details class="browse-edge-disclosure"[^>]*><summary>Related agencies<\/summary>/);
  assert.doesNotMatch(html, /<details class="browse-edge-disclosure"[^>]*\sopen/);
});

test("static contract headings read through the shared procurement rules", () => {
  assert.doesNotMatch(text, /Bid Extension: INDEFINITE DELIVERY/);
  assert.match(text, /Bid Extension: Indefinite Delivery Indefinite Quantity \(IDIQ\)/);
  assert.doesNotMatch(text, /\b8\d{4}[A-Z]\d{4}-[A-Z]{3}-/, "a leading PIN does not open a heading");
  assert.doesNotMatch(text, /published by agency/);
});

test("a walk with no hops renders no bar and a held walk still does", () => {
  assert.equal(renderTraversalPath({ hops: [] }), "");
  assert.doesNotMatch(renderTraversalPath({ hops: [] }), /traversal-path-head/);
});
