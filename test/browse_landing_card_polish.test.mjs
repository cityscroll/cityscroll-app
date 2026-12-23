import assert from "node:assert/strict";
import test from "node:test";

import { BROWSE_GROUPS, buildBrowseLanding, renderBrowseLanding } from "../site/browse_view.mjs";

const PAYLOADS = {
  contracts: { open_as_of: "2026-12-22", notices: [{ request_id: "c" }] },
  staffing: { generated_at: "2026-12-22T00:00:00Z", notices: [{ request_id: "s" }] },
  zoning: { generated_at: "2026-12-16T00:00:00Z", projects: [{ project_id: "z" }] },
  property: { generated_at: "2026-12-10T00:00:00Z", property_rows: [{ request_id: "p" }] },
  rules: { retrieved_at: "2026-12-22T00:00:00Z", rows: [{ request_id: "r" }] },
  meetings: { retrieved_at: "2026-12-10T00:00:00Z", rows: [{ request_id: "m" }] },
};

test("browse landing keeps six cards and pins every CTA row to the bottom of its card", () => {
  const landing = buildBrowseLanding(PAYLOADS, {
    today: "2026-12-22",
    groupMetrics: { "people-organizations": { count: 4, countLabel: "people" }, exams: { count: 2, countLabel: "civil-service exams" } },
  });
  assert.equal(landing.cards.length, BROWSE_GROUPS.length);
  const html = renderBrowseLanding(landing, { today: "2026-12-22" });
  const cards = [...html.matchAll(/<article class="browse-source-card"[\s\S]*?<\/article>/g)].map((match) => match[0]);
  assert.equal(cards.length, 6);
  for (const card of cards) {
    assert.match(card, /display:flex;flex-direction:column/);
    assert.match(card, /class="browse-source-foot" style="margin-top:auto"/);
    assert.match(card, /class="browse-source-actions"/);
    const foot = card.indexOf("browse-source-foot");
    const actions = card.indexOf("browse-source-actions");
    assert.ok(foot > 0 && actions > foot, "the action row sits in the bottom-aligned footer");
  }
  assert.match(html, /<h3>People \+ organizations<\/h3>/);
});

test("browse landing drops source chips that only repeat the card", () => {
  const html = renderBrowseLanding(buildBrowseLanding(PAYLOADS, {
    today: "2026-12-22",
    groupMetrics: { "people-organizations": { count: 4, countLabel: "people" }, exams: { count: 2, countLabel: "civil-service exams" } },
  }), { today: "2026-12-22" });
  assert.doesNotMatch(html, />agency records</);
  assert.doesNotMatch(html, />property records</);
  assert.doesNotMatch(html, />Agency rules</);
  assert.match(html, />Community Board rosters</);
  assert.match(html, />Land-use applications</);
  assert.match(html, />agency mandates</);
  assert.equal((html.match(/data-browse-source-trail/g) || []).length, 6);
});

test("collections more than three days behind the reference day get an amber date badge", () => {
  const html = renderBrowseLanding(buildBrowseLanding(PAYLOADS, { today: "2026-12-22" }), { today: "2026-12-22" });
  assert.match(html, /datetime="2026-12-22"[^>]*>Dec 22</);
  assert.doesNotMatch(html, /datetime="2026-12-22"[^>]*data-browse-stale/);
  assert.match(html, /data-browse-stale="true"[^>]*style="[^"]*background:#f6e2b3[^"]*"[^>]*>Dec 16</);
  assert.match(html, /data-browse-stale="true"[^>]*>Dec 10</);
  const fresh = html.match(/<time class="browse-card-date" datetime="2026-12-22"/g) || [];
  assert.ok(fresh.length >= 1);
});
