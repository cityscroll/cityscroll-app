import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { DATED_PAGE_CACHE_CONTROL, LEAD_HISTORY_SCHEMA } from "../capabilities/lead_history.mjs";
import { LEAD_CASE_GROUP_SCHEMA, projectLeadDetail } from "../capabilities/leads.mjs";
import { renderLeadCardSvg, renderLeadDetailPage } from "../site/lead_page.mjs";
import edge from "../site/pages_edge.mjs";
import { VIDEO_CARD_HEIGHT, VIDEO_CARD_MIN_FONT_PX, VIDEO_CARD_WIDTH } from "../site/video_card.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const leadsDoc = JSON.parse(readFileSync(new URL("../site/data/leads.json", import.meta.url), "utf8"));

function makeTwoDayEnv() {
  const day1 = structuredClone(leadsDoc);
  day1.generated_at = "2026-12-28";
  day1.leads["comment-under-7-days"].count = 119;
  day1.leads["comment-under-7-days"].out_of = 2390;
  day1.leads["comment-under-7-days"].figures.count.value = 119;
  day1.leads["comment-under-7-days"].figures.out_of.value = 2390;
  day1.leads["comment-under-7-days"].parts[0].value -= 8;
  day1.leads["comment-under-7-days"].parts[day1.leads["comment-under-7-days"].parts.length - 1].value -= 4;

  const day2 = structuredClone(leadsDoc);
  day2.generated_at = "2026-12-30";

  const day1Text = `${JSON.stringify(day1)}\n`;
  const day2Text = `${JSON.stringify(day2)}\n`;
  const day1Hash = sha256(day1Text);
  const day2Hash = sha256(day2Text);

  const caseId = "crol-20261204022";
  const bucket = sha256(caseId).slice(0, 2);
  const caseSnap = (day, days) => `${JSON.stringify({
    schema: LEAD_CASE_GROUP_SCHEMA,
    cases: {
      [caseId]: {
        schema: "cityscroll.lead_case.v1",
        id: caseId,
        lead: "comment-under-7-days",
        mismatch_kind: "Dates out of order",
        statement: "Printed on {printed_on} with {days} days to comment.",
        label: "candidate",
        sides: [{
          source: "City Record Online",
          record_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261204022",
          read_on: day,
          fields: [
            { name: "printed_on", label: "Printed on", value: "2026-12-16" },
            { name: "days", label: "Days", value: days },
          ],
        }],
        differs: ["printed_on"],
        timeline: [{ date: "2026-12-16", event: "Printed", source: "City Record Online" }],
        ordinary_explanation: "A date printed in error.",
        would_settle_it: "Check Checkbook NYC.",
        sources: [{ source: "City Record Online", publisher: "DCAS", url: "https://a856-cityrecord.nyc.gov/", read_on: day }],
      },
    },
  })}\n`;

  const case1Text = caseSnap("2026-12-28", 0);
  const case2Text = caseSnap("2026-12-30", 13);
  const case1Hash = sha256(case1Text);
  const case2Hash = sha256(case2Text);

  const history = {
    schema: LEAD_HISTORY_SCHEMA,
    objects: "objects/<sha256>",
    days: [
      { day: "2026-12-28", build_commit: "a".repeat(40), lead_file: day1Hash, index: sha256("i1"), pages: {}, case_groups: { [bucket]: case1Hash } },
      { day: "2026-12-30", build_commit: "b".repeat(40), lead_file: day2Hash, index: sha256("i2"), pages: {}, case_groups: { [bucket]: case2Hash } },
    ],
  };

  const objects = {
    "/data/leads/history.json": `${JSON.stringify(history)}\n`,
    [`/data/objects/${day1Hash}`]: day1Text,
    [`/data/objects/${day2Hash}`]: day2Text,
    [`/data/objects/${case1Hash}`]: case1Text,
    [`/data/objects/${case2Hash}`]: case2Text,
  };

  const env = {
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(typeof req === "string" ? req : req.url).pathname;
        if (pathname === "/data/leads.json") {
          return new Response(day2Text, { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("Not found", { status: 404 });
      },
    },
    DATA_PLANE_FETCH: async (url) => {
      const pathname = new URL(url).pathname;
      if (Object.hasOwn(objects, pathname)) {
        return new Response(objects[pathname], { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("Not found", { status: 404 });
    },
  };
  return { env, caseId };
}

test("every published lead card is 1920x1080 SVG carrying the exact page title, figures, Read on date, dated URL, and CityScroll", () => {
  const slugs = Object.keys(leadsDoc.leads);
  assert.ok(slugs.length >= 30);
  for (const slug of slugs) {
    const detail = projectLeadDetail(leadsDoc, slug);
    const svg = renderLeadCardSvg(leadsDoc, slug);
    assert.ok(svg, slug);
    assert.match(svg, new RegExp(`width="${VIDEO_CARD_WIDTH}" height="${VIDEO_CARD_HEIGHT}" viewBox="0 0 ${VIDEO_CARD_WIDTH} ${VIDEO_CARD_HEIGHT}"`), slug);
    const textContent = svg
      .replace(/<style>[\s\S]*?<\/style>/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();

    assert.ok(textContent.includes("CityScroll"), `${slug}: missing CityScroll`);
    assert.ok(textContent.includes(detail.title), `${slug}: title mismatch in card`);
    assert.ok(textContent.includes(`${detail.count.toLocaleString("en-US")} out of ${detail.out_of.toLocaleString("en-US")}`), `${slug}: count/out_of mismatch`);
    assert.match(textContent, /Read on [A-Z][a-z]{2} \d{1,2}, \d{4}/, `${slug}: missing Read on date`);
    assert.match(textContent, new RegExp(`https://cityscroll\\.org/leads/${slug}@\\d{4}-\\d{2}-\\d{2}`), `${slug}: missing dated address`);

    const titleLines = [...svg.matchAll(/class="card-title" font-size="(\d+)"/g)];
    assert.ok(titleLines.length >= 1 && titleLines.length <= 3, `${slug}: title wrapped to ${titleLines.length} lines (> 3)`);
    for (const match of titleLines) {
      assert.ok(Number(match[1]) >= VIDEO_CARD_MIN_FONT_PX, `${slug}: title font size < ${VIDEO_CARD_MIN_FONT_PX}`);
    }
    for (const sizeMatch of svg.matchAll(/(\d+)px/g)) {
      assert.ok(Number(sizeMatch[1]) >= VIDEO_CARD_MIN_FONT_PX, `${slug}: style font size ${sizeMatch[1]}px < 36px`);
    }

    // Page social tags point to the card SVG.
    const pageHtml = renderLeadDetailPage(leadsDoc, slug);
    assert.ok(pageHtml.includes(`<meta property="og:image" content="https://cityscroll.org/leads/${slug}/card.svg">`), `${slug}: missing og:image`);
    assert.ok(pageHtml.includes(`<meta name="twitter:image" content="https://cityscroll.org/leads/${slug}/card.svg">`), `${slug}: missing twitter:image`);
    assert.ok(pageHtml.includes(`href="/leads/${slug}/card.svg"`), `${slug}: missing SVG download link`);
    assert.ok(pageHtml.includes(`data-card-svg-href="/leads/${slug}/card.svg"`), `${slug}: missing PNG download trigger`);
  }
});

test("edge serves /leads/<slug>/card.svg, dated /leads/<slug>@YYYY-MM-DD/card.svg with that day's figure, and /case/<id>@YYYY-MM-DD/card.svg", async () => {
  const { env, caseId } = makeTwoDayEnv();

  const currentCard = await edge.fetch(new Request("https://cityscroll.org/leads/comment-under-7-days/card.svg"), env, {});
  assert.equal(currentCard.status, 200);
  assert.equal(currentCard.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  const currentSvg = await currentCard.text();
  assert.ok(currentSvg.includes("127 contract notices"));
  assert.ok(currentSvg.includes("127 out of 2,402"));

  const datedCard = await edge.fetch(new Request("https://cityscroll.org/leads/comment-under-7-days@2026-12-28/card.svg"), env, {});
  assert.equal(datedCard.status, 200);
  assert.equal(datedCard.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.equal(datedCard.headers.get("cache-control"), DATED_PAGE_CACHE_CONTROL);
  assert.equal(datedCard.headers.get("x-robots-tag"), "noindex");
  const datedSvg = await datedCard.text();
  assert.ok(datedSvg.includes("119 contract notices"));
  assert.ok(datedSvg.includes("119 out of 2,390"));
  assert.ok(datedSvg.includes("https://cityscroll.org/leads/comment-under-7-days@2026-12-28"));

  const caseCard = await edge.fetch(new Request(`https://cityscroll.org/case/${caseId}@2026-12-28/card.svg`), env, {});
  assert.equal(caseCard.status, 200);
  assert.equal(caseCard.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  const caseSvg = await caseCard.text();
  assert.ok(caseSvg.includes("Printed on 2026-12-16 with 0 days to comment."));
  assert.ok(caseSvg.includes("119 out of 2,390"));
  assert.ok(caseSvg.includes(`https://cityscroll.org/case/${caseId}@2026-12-28`));

  const plainCaseCard = await edge.fetch(new Request(`https://cityscroll.org/case/${caseId}/card.svg`), env, {});
  assert.equal(plainCaseCard.status, 200);
  assert.ok((await plainCaseCard.text()).includes("13 days to comment."));
});
