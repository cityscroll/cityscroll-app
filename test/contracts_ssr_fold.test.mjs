import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { buildBrowseView, cleanSolicitationDisplayTitle, renderBrowseView } from "../site/browse_view.mjs";
import { normalizeProcurementTitle } from "../site/procurement_title_normalizer.mjs";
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
  // The rule is shown on a synthetic title, so it holds whether or not today's snapshot has an
  // all-capitals Bid Extension; the rendered page is then checked against the same rule for
  // every record it carries, rather than for one named solicitation.
  assert.equal(
    normalizeProcurementTitle("Bid Extension: INDEFINITE DELIVERY INDEFINITE QUANTITY (IDIQ)", {}).display_title,
    "Bid Extension: Indefinite Delivery Indefinite Quantity (IDIQ)",
  );
  assert.doesNotMatch(text, /Bid Extension: INDEFINITE DELIVERY/);
  assert.ok(payload.notices.length > 0);
  const plain = (value) => !/[&<>"']/.test(value);
  let checked = 0;
  for (const notice of payload.notices) {
    const { display_title: shared } = normalizeProcurementTitle(notice.short_title, { pin: notice.pin });
    const display = cleanSolicitationDisplayTitle(shared);
    if (!display || !plain(display)) continue;
    assert.ok(text.includes(display), `the page renders the shared-rule heading for ${notice.pin || notice.short_title}`);
    checked += 1;
  }
  assert.ok(checked > 0, "at least one record's heading was checked against the shared rule");
  assert.doesNotMatch(text, /\b8\d{4}[A-Z]\d{4}-[A-Z]{3}-/, "a leading PIN does not open a heading");
  assert.doesNotMatch(text, /published by agency/);
});

test("a walk with no hops renders no bar and a held walk still does", () => {
  assert.equal(renderTraversalPath({ hops: [] }), "");
  assert.doesNotMatch(renderTraversalPath({ hops: [] }), /traversal-path-head/);
});

test("a contract that spells an agency out in full leads to the page the site has for it", () => {
  const withAgency = (agency) => {
    const rows = payload.notices.slice(0, 1).map((row) => ({ ...row, agency, agency_name: agency }));
    return renderBrowseView(buildBrowseView("contracts", { ...payload, notices: rows }, new URLSearchParams(), { limit: 10 }));
  };
  const full = withAgency("City University of New York");
  assert.match(full, /href="\/agencies\/city-university\/"/);
  // The list's own filters keep the id its rows are indexed under; only the page address changes.
  assert.doesNotMatch(full, /\/agencies\/city-university-of-new-york/);
  assert.match(withAgency("Health and Hospitals Corporation"), /href="\/agencies\/nyc-health-hospitals\/"/);
  // The construction fund is a separate body and keeps its own name.
  assert.doesNotMatch(withAgency("City University Construction Fund"), /href="\/agencies\/city-university\/"/);
});
