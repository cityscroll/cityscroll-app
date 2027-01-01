import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DAILY_LEAD_CASE_SLUGS, projectLeadDetail, validateLeadsDocument } from "../capabilities/leads.mjs";
import edge from "../site/pages_edge.mjs";

const text = readFileSync(new URL("../site/data/leads.json", import.meta.url), "utf8");
const document = JSON.parse(text);

const VERBATIM = [
  "That an open Housing Maintenance Code violation on a linked tax lot is the legal fault of the procurement vendor, the managing agent or the holding entity.",
  "That grouping corporate owners by a canonical stem merges their legal identity. Every raw spelling printed by the registration is kept verbatim.",
];

test("the four site-contract leads publish scoped counts and the boundary sentences", () => {
  assert.equal(validateLeadsDocument(document), document);
  const hazard = document.leads["contracted-housing-hazard-violations"];
  const aep = document.leads["contracted-site-in-aep"];
  const holding = document.leads["holding-entity-violation-concentration"];
  const jump = document.leads["pending-contract-value-jump"];
  assert.equal(hazard.count, 6);
  assert.equal(hazard.out_of, 13);
  assert.equal(aep.count, 2);
  assert.equal(holding.count, 4);
  assert.equal(holding.parts[1].value, 1);
  assert.equal(jump.count, 968);
  assert.equal(jump.out_of, 210648);
  assert.match(jump.ordinary_explanations[1], /pending row/);
  for (const lead of [hazard, aep, holding]) {
    for (const sentence of VERBATIM) assert.ok(projectLeadDetail(document, lead.slug).does_not_show.includes(sentence), lead.slug);
    assert.match(projectLeadDetail(document, lead.slug).ordinary_explanations.join(" "), /Checked and Clean/);
  }
  assert.match(projectLeadDetail(document, hazard.slug).ordinary_explanations.join(" "), /none of those labels matched/);
  assert.match(projectLeadDetail(document, jump.slug).does_not_show[0], /how soon after registration/);
});

test("hazard, enforcement, holding and value-jump leads, plus the two promoted leads, keep a daily case list", () => {
  for (const slug of [
    "contracted-housing-hazard-violations",
    "contracted-site-in-aep",
    "holding-entity-violation-concentration",
    "pending-contract-value-jump",
    "leased-with-hazard-violations",
    "paid-while-ordered-vacated",
  ]) {
    assert.ok(DAILY_LEAD_CASE_SLUGS.includes(slug), slug);
  }
});

test("a daily lead says the list is daily when no case file is published", async () => {
  const env = {
    ASSETS: { fetch: async () => new Response(text, { headers: { "content-type": "application/json" } }) },
    DATA_PLANE_FETCH: async () => new Response("not found", { status: 404 }),
  };
  const response = await edge.fetch(new Request("https://cityscroll.org/leads/leased-with-hazard-violations"), env, {});
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /data-lead-cases-daily="1"/);
  assert.match(html, /daily list for this lead is not in the published case files yet/);
  assert.doesNotMatch(html, /\b(violated|failed|suspicious)\b/i);
});
