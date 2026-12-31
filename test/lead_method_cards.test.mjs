// Method cards ('How stories like these were found') on /leads/ and /leads/method/.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { projectLeadDetail } from "../capabilities/leads.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import {
  LEAD_METHOD_DATA_PATH,
  LEAD_METHOD_PATH,
  LEAD_METHOD_SCHEMA,
  renderLeadMethodPage,
  renderMethodCardsSection,
  resolveMethodCards,
} from "../site/lead_method_page.mjs";
import { leadsRoute, renderLeadsFrontPage } from "../site/leads_page.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const committedLeadsText = read("site/data/leads.json");
const committedLeads = JSON.parse(committedLeadsText);
const committedCardsText = read("site/data/lead_method_cards.json");
const committedCards = JSON.parse(committedCardsText);

test("every method card has a well-formed https link and figures matching site/data/leads.json", () => {
  const resolved = resolveMethodCards(committedLeads, committedCards);
  assert.ok(resolved.length >= 3);
  for (const card of resolved) {
    const parsed = new URL(card.article_url);
    assert.equal(parsed.protocol, "https:");
    assert.ok(parsed.hostname.includes("."));
    const live = projectLeadDetail(committedLeads, card.lead_slug);
    assert.equal(card.count, live.count);
    assert.equal(card.out_of, live.out_of);
    assert.ok(card.records_compared.length >= 2);
    assert.ok(card.what_records_could_not_show.length > 20);
  }
});

test("a method card with an unknown lead slug or non-https link fails validation", () => {
  assert.throws(
    () => resolveMethodCards(committedLeads, {
      schema: LEAD_METHOD_SCHEMA,
      cards: [{ ...committedCards.cards[0], lead_slug: "not-a-real-lead" }],
    }),
    /unknown lead slug/,
  );
  assert.throws(
    () => resolveMethodCards(committedLeads, {
      schema: LEAD_METHOD_SCHEMA,
      cards: [{ ...committedCards.cards[0], article_url: "http://example.com/story" }],
    }),
    /non-HTTPS article_url/,
  );
});

test("/leads/ front page and /leads/method/ render all cards with live figures and accessible landmarks", async () => {
  const sectionHtml = renderMethodCardsSection(committedLeads, committedCards);
  assert.match(sectionHtml, /id="method-cards"/);
  assert.match(sectionHtml, /How stories like these were found/);
  assert.match(sectionHtml, /href="\/leads\/method\/"/);

  const frontHtml = renderLeadsFrontPage(committedLeads);
  assert.match(frontHtml, /data-leads-method-cards/);
  assert.doesNotMatch(frontHtml.replace(/<script>[\s\S]*?<\/script>/, ""), /\bundefined\b|\bnull\b|NaN/);

  const fullHtml = renderLeadMethodPage(committedLeads, committedCards);
  assert.match(fullHtml, /<main id="main" tabindex="-1" data-lead-method-page/);
  assert.match(fullHtml, /<h1[^>]*>How stories like these were found<\/h1>/);
  assert.match(fullHtml, /The same test today:/);
  for (const card of committedCards.cards) {
    const live = projectLeadDetail(committedLeads, card.lead_slug);
    assert.match(fullHtml, new RegExp(`data-method-card="${card.id}" data-method-lead="${card.lead_slug}" data-method-count="${live.count}" data-method-out-of="${live.out_of}"`));
  }

  // Edge routing & 301 slash redirect.
  assert.deepEqual(leadsRoute("/leads/method/"), { kind: "method", slash: true });
  assert.equal(edgeRequestKind("https://cityscroll.org/leads/method/"), "leads");
  const env = {
    ASSETS: {
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (p === "/data/leads.json") return new Response(committedLeadsText, { status: 200 });
        if (p === LEAD_METHOD_DATA_PATH) return new Response(committedCardsText, { status: 200 });
        return new Response("not found", { status: 404 });
      },
    },
  };
  const noSlash = await edge.fetch(new Request("https://cityscroll.org/leads/method"), env, {});
  assert.deepEqual([noSlash.status, noSlash.headers.get("location")], [301, `https://cityscroll.org${LEAD_METHOD_PATH}`]);
  const ok = await edge.fetch(new Request("https://cityscroll.org/leads/method/"), env, {});
  assert.equal(ok.status, 200);
  const body = await ok.text();
  assert.match(body, /data-lead-method-page/);
});
