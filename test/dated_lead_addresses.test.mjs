import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  DATED_PAGE_CACHE_CONTROL,
  LEAD_HISTORY_SCHEMA,
  parseCivilDay,
  resolveLeadHistoryDay,
} from "../capabilities/lead_history.mjs";
import { LEAD_CASE_GROUP_SCHEMA } from "../capabilities/leads.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { resolveAnalyticsSurface } from "../site/analytics_surface_taxonomy.mjs";
import { handleLeads } from "../worker/src/leads.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const baseLeads = JSON.parse(readFileSync(new URL("../site/data/leads.json", import.meta.url), "utf8"));

function makeLeadsSnapshot({ day, commentCount, commentOutOf }) {
  const doc = structuredClone(baseLeads);
  doc.generated_at = day;
  const lead = doc.leads["comment-under-7-days"];
  lead.count = commentCount;
  lead.out_of = commentOutOf;
  lead.figures.count.value = commentCount;
  lead.figures.out_of.value = commentOutOf;
  const diff = commentCount - baseLeads.leads["comment-under-7-days"].count;
  const outDiff = commentOutOf - baseLeads.leads["comment-under-7-days"].out_of;
  lead.parts[0].value += diff;
  lead.parts[lead.parts.length - 1].value += (outDiff - diff);
  return doc;
}

function makeCaseSnapshot({ id, day, daysToComment }) {
  return {
    schema: "cityscroll.lead_case.v1",
    id,
    lead: "comment-under-7-days",
    mismatch_kind: "Dates out of order",
    statement: "Printed on {printed_on} with {days} days to comment.",
    label: "candidate",
    sides: [
      {
        source: "City Record Online",
        publisher: "Department of Citywide Administrative Services",
        record_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261204022",
        read_on: day,
        fields: [
          { name: "printed_on", label: "Printed on", value: "2026-12-16" },
          { name: "comments_close", label: "Comments close", value: "2026-12-16" },
          { name: "days", label: "Days to comment", value: daysToComment },
        ],
      },
    ],
    differs: ["printed_on", "comments_close"],
    timeline: [
      { date: "2026-12-16", event: "Notice printed", source: "City Record Online" },
    ],
    searched: [],
    ordinary_explanation: "A date printed in error and later corrected.",
    would_settle_it: "Check Checkbook NYC for the registration date.",
    sources: [
      { source: "City Record Online", publisher: "DCAS", url: "https://a856-cityrecord.nyc.gov/", read_on: day },
    ],
  };
}

function twoDayDataPlane() {
  const day1Doc = makeLeadsSnapshot({ day: "2026-12-28", commentCount: 119, commentOutOf: 2390 });
  const day2Doc = makeLeadsSnapshot({ day: "2026-12-30", commentCount: 127, commentOutOf: 2402 });
  const day1Text = `${JSON.stringify(day1Doc)}\n`;
  const day2Text = `${JSON.stringify(day2Doc)}\n`;
  const day1Hash = sha256(day1Text);
  const day2Hash = sha256(day2Text);

  const caseId = "crol-20261204022";
  const bucket = sha256(caseId).slice(0, 2);
  const caseDay1Group = `${JSON.stringify({ schema: LEAD_CASE_GROUP_SCHEMA, cases: { [caseId]: makeCaseSnapshot({ id: caseId, day: "2026-12-28", daysToComment: 0 }) } })}\n`;
  const caseDay2Group = `${JSON.stringify({ schema: LEAD_CASE_GROUP_SCHEMA, cases: { [caseId]: makeCaseSnapshot({ id: caseId, day: "2026-12-30", daysToComment: 13 }) } })}\n`;
  const caseDay1Hash = sha256(caseDay1Group);
  const caseDay2Hash = sha256(caseDay2Group);

  const history = {
    schema: LEAD_HISTORY_SCHEMA,
    objects: "objects/<sha256>",
    days: [
      {
        day: "2026-12-28",
        build_commit: "a".repeat(40),
        lead_file: day1Hash,
        index: sha256("index-day1"),
        pages: {},
        case_groups: { [bucket]: caseDay1Hash },
      },
      {
        day: "2026-12-30",
        build_commit: "b".repeat(40),
        lead_file: day2Hash,
        index: sha256("index-day2"),
        pages: {},
        case_groups: { [bucket]: caseDay2Hash },
      },
    ],
  };

  const objects = {
    "/data/leads/history.json": `${JSON.stringify(history)}\n`,
    [`/data/objects/${day1Hash}`]: day1Text,
    [`/data/objects/${day2Hash}`]: day2Text,
    [`/data/objects/${caseDay1Hash}`]: caseDay1Group,
    [`/data/objects/${caseDay2Hash}`]: caseDay2Group,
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
    LEAD_HISTORY_STORE: {
      history: async () => history,
      object: async (digest) => JSON.parse(objects[`/data/objects/${digest}`]),
    },
    LEADS_READ_MODEL: day2Doc,
    GIT_COMMIT_SHA: "b".repeat(40),
  };

  return { env, history, caseId, day1Doc, day2Doc };
}

test("dated lead page shows Day 1 count after Day 2 publish, with accurate band figures, noindex, canonical link, and long cache", async () => {
  const { env } = twoDayDataPlane();
  const res = await edge.fetch(new Request("https://cityscroll.org/leads/comment-under-7-days@2026-12-28"), env, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), DATED_PAGE_CACHE_CONTROL);
  assert.equal(res.headers.get("x-robots-tag"), "noindex");
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/cityscroll\.org\/leads\/comment-under-7-days">/);
  assert.match(html, /<h1>119 contract notices left less than seven days to comment<\/h1>/);
  assert.match(html, /data-lead-count="119">119</);
  assert.match(html, /data-lead-out-of="2390">2,390</);
  assert.match(html, /As read on <time datetime="2026-12-28">Dec 28, 2026<\/time>\. The newest read is <time datetime="2026-12-30">Dec 30, 2026<\/time>: <a href="\/leads\/comment-under-7-days">127 contract notices left less than seven days to comment<\/a>\./);
  assert.match(html, /Count then: 119 out of 2,390\. Count now: 127 out of 2,402\. 8 more now\./);
  assert.doesNotMatch(html, /data-dated-nearest/);
});

test("a day with no publish answers with the nearest earlier read and says so; a day before the first read answers 404", async () => {
  const { env } = twoDayDataPlane();
  const gap = await edge.fetch(new Request("https://cityscroll.org/leads/comment-under-7-days@2026-12-29"), env, {});
  assert.equal(gap.status, 200);
  const gapHtml = await gap.text();
  assert.match(gapHtml, /data-resolved-day="2026-12-28"/);
  assert.match(gapHtml, /data-dated-nearest>No publish on Dec 29, 2026; showing the nearest earlier read from Dec 28, 2026\.</);
  assert.match(gapHtml, /data-lead-count="119">119</);

  const before = await edge.fetch(new Request("https://cityscroll.org/leads/comment-under-7-days@2026-12-27"), env, {});
  assert.equal(before.status, 404);
});

test("?as_of=YYYY-MM-DD redirects 301 to the @ form, and malformed dates answer 400", async () => {
  const { env, caseId } = twoDayDataPlane();
  const redirLead = await edge.fetch(new Request("https://cityscroll.org/leads/comment-under-7-days?as_of=2026-12-28"), env, {});
  assert.deepEqual([redirLead.status, redirLead.headers.get("location")], [301, "https://cityscroll.org/leads/comment-under-7-days@2026-12-28"]);

  const redirCase = await edge.fetch(new Request(`https://cityscroll.org/case/${caseId}?as_of=2026-12-28`), env, {});
  assert.deepEqual([redirCase.status, redirCase.headers.get("location")], [301, `https://cityscroll.org/case/${caseId}@2026-12-28`]);

  for (const badPath of [
    "/leads/comment-under-7-days@not-a-date",
    "/leads/comment-under-7-days@2026-02-30",
    "/leads/comment-under-7-days?as_of=2026-13-01",
    `/case/${caseId}@2026-02-29`,
    `/case/${caseId}?as_of=yesterday`,
  ]) {
    const res = await edge.fetch(new Request(`https://cityscroll.org${badPath}`), env, {});
    assert.equal(res.status, 400, badPath);
  }
});

test("dated case page /case/<id>@YYYY-MM-DD renders Day 1's snapshot with top band, noindex, canonical link, and long cache", async () => {
  const { env, caseId } = twoDayDataPlane();
  const res = await edge.fetch(new Request(`https://cityscroll.org/case/${caseId}@2026-12-28`), env, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), DATED_PAGE_CACHE_CONTROL);
  assert.equal(res.headers.get("x-robots-tag"), "noindex");
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, new RegExp(`<link rel="canonical" href="https://cityscroll\\.org/case/${caseId}">`));
  assert.match(html, /<h1>Printed on 2026-12-16 with 0 days to comment\.<\/h1>/);
  assert.match(html, /The newest read is <time datetime="2026-12-30">Dec 30, 2026<\/time>: <a href="\/case\/crol-20261204022">Printed on 2026-12-16 with 13 days to comment\.<\/a>/);
  assert.match(html, /Count then: 119 out of 2,390\. Count now: 127 out of 2,402\. 8 more now\./);

  const before = await edge.fetch(new Request(`https://cityscroll.org/case/${caseId}@2026-12-27`), env, {});
  assert.equal(before.status, 404);
});

test("Worker API GET /leads/<slug>?as_of= returns Day 1 count, nearest earlier read, 404 before first read, and 400 on malformed dates", async () => {
  const { env } = twoDayDataPlane();

  const day1 = await handleLeads(new Request("https://api.cityscroll.org/leads/comment-under-7-days?as_of=2026-12-28"), env);
  assert.equal(day1.status, 200);
  assert.equal(day1.headers.get("cache-control"), DATED_PAGE_CACHE_CONTROL);
  const body1 = await day1.json();
  assert.equal(body1.lead.count, 119);
  assert.equal(body1.lead.out_of, 2390);
  assert.equal(body1.as_of.requested_day, "2026-12-28");
  assert.equal(body1.as_of.resolved_day, "2026-12-28");
  assert.equal(body1.as_of.exact, true);
  assert.equal(body1.as_of.count_then, 119);
  assert.equal(body1.as_of.count_now, 127);

  const gap = await handleLeads(new Request("https://api.cityscroll.org/leads/comment-under-7-days?as_of=2026-12-29"), env);
  assert.equal(gap.status, 200);
  const gapBody = await gap.json();
  assert.equal(gapBody.lead.count, 119);
  assert.equal(gapBody.as_of.exact, false);
  assert.equal(gapBody.as_of.resolved_day, "2026-12-28");

  const before = await handleLeads(new Request("https://api.cityscroll.org/leads/comment-under-7-days?as_of=2026-12-27"), env);
  assert.equal(before.status, 404);

  const bad = await handleLeads(new Request("https://api.cityscroll.org/leads/comment-under-7-days?as_of=2026-02-30"), env);
  assert.equal(bad.status, 400);
});

test("civil day parser, history resolver, and route registrations stay clean", () => {
  assert.equal(parseCivilDay("2026-12-28"), "2026-12-28");
  assert.equal(parseCivilDay("2026-02-29"), null);
  assert.equal(parseCivilDay("2024-02-29"), "2024-02-29");
  assert.equal(resolveLeadHistoryDay({ schema: "other", days: [] }, "2026-12-28").status, "invalid_history");
  assert.equal(edgeRequestKind("https://cityscroll.org/leads/comment-under-7-days@2026-12-28"), "lead");
  assert.equal(edgeRequestKind("https://cityscroll.org/case/crol-20261204022@2026-12-28"), "case");
  assert.equal(resolveAnalyticsSurface("/case/crol-20261204022@2026-12-28").surface, "case");
});
