// Featured lead rule, hand-set override, 'New this week' strip, lead page
// 'N new since <date>', rule documentation, and GET /leads/changes API parity.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  LEAD_CHANGES_SCHEMA,
  LEAD_FEATURED_OVERRIDE_SCHEMA,
  summarizeLeadChanges,
  validateFeaturedOverride,
} from "../capabilities/lead_changes.mjs";
import committedOverride from "../site/data/lead_featured_override.json" with { type: "json" };
import edge from "../site/pages_edge.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { renderLeadsFrontPage } from "../site/leads_page.mjs";
import { handleLeads } from "../worker/src/leads.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const committedLeadsText = read("site/data/leads.json");
const committedLeads = JSON.parse(committedLeadsText);
const slugs = Object.keys(committedLeads.leads);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const COMMIT = "b".repeat(40);

function makeCase(id, { printedOn, commentsClose = null, agency = "DOT", title = "Street repair", statement = null } = {}) {
  const values = { agency, short_title: title, printed_on: printedOn };
  if (commentsClose) values.comments_close = commentsClose;
  return {
    id,
    label: "count",
    file: `leads/case/${id.slice(-2)}.json`,
    ...(statement ? { statement } : {}),
    records: [
      {
        record_kind: "City Record notice",
        record_url: `https://a856-cityrecord.nyc.gov/RequestDetail/${id.replace(/\D/g, "") || "1"}`,
        read_on: printedOn,
        values,
      },
    ],
  };
}

function makeChanges({ generatedAt = "2026-12-30", readBefore = "2026-12-23", compared = true, days = [] } = {}) {
  const counts = new Map();
  for (const d of days) {
    for (const block of d.changes || []) {
      counts.set(block.lead, (counts.get(block.lead) || 0) + (block.new?.length || 0));
    }
  }
  return {
    schema: LEAD_CHANGES_SCHEMA,
    generated_at: generatedAt,
    build_commit: COMMIT,
    compared,
    published_before: compared ? readBefore : null,
    read_before: compared ? readBefore : null,
    read_after: generatedAt,
    keep_days: 90,
    left_reasons: {},
    leads: slugs.map((slug) => ({
      slug,
      cases_available: counts.has(slug),
      new_count: counts.get(slug) || 0,
      left_count: 0,
      count_before: counts.has(slug) ? 10 : null,
      count_after: counts.has(slug) ? 10 + (counts.get(slug) || 0) : null,
    })),
    days,
    corrected: [],
  };
}

// Five distinct change files for rule tests.
const SLUG_A = "comment-under-7-days";
const SLUG_B = "one-bidder";
const SLUG_C = "leased-and-vacant";

// 1. Clear winner by count in last 7 days (with 4 new cases -> top 3 shown + timeline).
const CHANGES_CLEAR_WINNER = makeChanges({
  days: [
    {
      day: "2026-12-30",
      compared: true,
      read_before: "2026-12-23",
      read_after: "2026-12-30",
      changes: [
        {
          lead: SLUG_A,
          new: [
            makeCase("crol-101", { printedOn: "2026-12-29", commentsClose: "2026-12-30", statement: "DOT notice closed one day after printing." }),
            makeCase("crol-102", { printedOn: "2026-12-28", commentsClose: "2026-12-29", statement: "DEP notice closed one day after printing." }),
            makeCase("crol-103", { printedOn: "2026-12-27", commentsClose: "2026-12-28", statement: "Parks notice closed one day after printing." }),
            makeCase("crol-104", { printedOn: "2026-12-26", commentsClose: "2026-12-27", statement: "Fourth notice that should stay behind the top three." }),
          ],
          left: [],
        },
        {
          lead: SLUG_B,
          new: [makeCase("crol-201", { printedOn: "2026-12-30", statement: "Single-bidder award for bridge inspection." })],
          left: [],
        },
      ],
    },
  ],
});

// 2. Tie on count (2 vs 2) broken by newest case date.
const CHANGES_TIE_NEWEST = makeChanges({
  days: [
    {
      day: "2026-12-30",
      compared: true,
      read_before: "2026-12-23",
      read_after: "2026-12-30",
      changes: [
        {
          lead: SLUG_A,
          new: [
            makeCase("crol-301", { printedOn: "2026-12-25" }),
            makeCase("crol-302", { printedOn: "2026-12-24" }),
          ],
          left: [],
        },
        {
          lead: SLUG_B,
          new: [
            makeCase("crol-303", { printedOn: "2026-12-29" }),
            makeCase("crol-304", { printedOn: "2026-12-24" }),
          ],
          left: [],
        },
      ],
    },
  ],
});

// 3. Tie on BOTH count (2 vs 2) AND newest case date -> alphabetical slug order wins (leased-and-vacant < one-bidder).
const CHANGES_TIE_SLUG = makeChanges({
  days: [
    {
      day: "2026-12-30",
      compared: true,
      read_before: "2026-12-23",
      read_after: "2026-12-30",
      changes: [
        {
          lead: SLUG_B,
          new: [
            makeCase("crol-401", { printedOn: "2026-12-29" }),
            makeCase("crol-402", { printedOn: "2026-12-28" }),
          ],
          left: [],
        },
        {
          lead: SLUG_C,
          new: [
            makeCase("crol-403", { printedOn: "2026-12-29" }),
            makeCase("crol-404", { printedOn: "2026-12-27" }),
          ],
          left: [],
        },
      ],
    },
  ],
});

// 4. Empty week: nothing new in the last 7 days -> falls back to most recently read lead.
const CHANGES_EMPTY_WEEK = makeChanges({
  days: [
    {
      day: "2026-12-30",
      compared: true,
      read_before: "2026-12-23",
      read_after: "2026-12-30",
      changes: [],
    },
    // Older than 7 days: must be excluded from the 7-day window.
    {
      day: "2026-12-20",
      compared: true,
      read_before: "2026-12-13",
      read_after: "2026-12-20",
      changes: [
        {
          lead: SLUG_B,
          new: [makeCase("crol-501", { printedOn: "2026-12-19" })],
          left: [],
        },
      ],
    },
  ],
});

// 5. Multi-day window aggregation with duplicate case ID deduplication + out-of-window exclusion.
const CHANGES_MULTI_DAY = makeChanges({
  days: [
    {
      day: "2026-12-30",
      compared: true,
      read_before: "2026-12-29",
      read_after: "2026-12-30",
      changes: [
        { lead: SLUG_C, new: [makeCase("crol-601", { printedOn: "2026-12-29" }), makeCase("crol-602", { printedOn: "2026-12-28" })], left: [] },
      ],
    },
    {
      day: "2026-12-26",
      compared: true,
      read_before: "2026-12-25",
      read_after: "2026-12-26",
      changes: [
        // crol-602 duplicates above; crol-603 is distinct -> total 3 for SLUG_C
        { lead: SLUG_C, new: [makeCase("crol-602", { printedOn: "2026-12-28" }), makeCase("crol-603", { printedOn: "2026-12-25" })], left: [] },
      ],
    },
    {
      // Exactly 7 days before 2026-12-30 (age === 7): outside the 7-day window [Dec 24..Dec 30].
      day: "2026-12-23",
      compared: true,
      read_before: "2026-12-16",
      read_after: "2026-12-23",
      changes: [
        { lead: SLUG_A, new: [makeCase("crol-699", { printedOn: "2026-12-22" }), makeCase("crol-698", { printedOn: "2026-12-22" }), makeCase("crol-697", { printedOn: "2026-12-22" }), makeCase("crol-696", { printedOn: "2026-12-22" })], left: [] },
      ],
    },
  ],
});

test("committed featured override validates cleanly and an unknown slug fails validation", () => {
  const checked = validateFeaturedOverride(committedLeads, committedOverride);
  assert.equal(checked.valid, true);
  assert.throws(
    () => validateFeaturedOverride(committedLeads, {
      schema: LEAD_FEATURED_OVERRIDE_SCHEMA,
      slug: "no-such-lead-slug",
      until: "2027-01-15",
      reason: "Test unknown slug",
    }),
    /unknown slug/,
  );
  assert.throws(
    () => validateFeaturedOverride(committedLeads, {
      schema: LEAD_FEATURED_OVERRIDE_SCHEMA,
      slug: SLUG_A,
      until: "not-a-date",
      reason: "Test bad date",
    }),
    /valid YYYY-MM-DD until date/,
  );
});

test("featured lead rule behaves deterministically across five change files (winner, ties, empty week, multi-day window)", () => {
  // 1. Clear winner
  const r1 = summarizeLeadChanges(committedLeads, CHANGES_CLEAR_WINNER);
  assert.equal(r1.featured.slug, SLUG_A);
  assert.equal(r1.featured.reason, "most_new_in_7_days");
  assert.equal(r1.featured.new_count, 4);
  assert.equal(r1.featured.new_cases.length, 3);
  assert.equal(r1.featured.new_cases[0].id, "crol-101");
  assert.ok(Array.isArray(r1.featured.timeline) && r1.featured.timeline.length >= 2);
  assert.deepEqual(r1.new_this_week.map((row) => [row.slug, row.new_count]), [[SLUG_A, 4], [SLUG_B, 1]]);

  // 2. Tie broken by newest case date
  const r2 = summarizeLeadChanges(committedLeads, CHANGES_TIE_NEWEST);
  assert.equal(r2.featured.slug, SLUG_B);
  assert.equal(r2.featured.reason, "tie_newest_case");

  // 3. Tie broken by slug order
  const r3 = summarizeLeadChanges(committedLeads, CHANGES_TIE_SLUG);
  assert.equal(r3.featured.slug, SLUG_C);
  assert.equal(r3.featured.reason, "tie_slug_order");

  // 4. Empty week falls back to most recently read lead
  const r4 = summarizeLeadChanges(committedLeads, CHANGES_EMPTY_WEEK);
  assert.equal(r4.featured.reason, "most_recently_read");
  assert.equal(r4.featured.new_count, 0);
  assert.equal(r4.new_this_week.length, 0);
  const newestDay = Object.values(committedLeads.leads)
    .flatMap((lead) => lead.what_was_read.map((reading) => reading.read_on))
    .sort()
    .at(-1);
  assert.ok(committedLeads.leads[r4.featured.slug].what_was_read.some((reading) => reading.read_on === newestDay));

  // 5. Multi-day deduplication and 7-day boundary
  const r5 = summarizeLeadChanges(committedLeads, CHANGES_MULTI_DAY);
  assert.equal(r5.featured.slug, SLUG_C);
  assert.equal(r5.featured.new_count, 3);
  assert.equal(r5.by_slug[SLUG_A].new_count, 0);
});

test("hand-set override is honoured through its end date and ignored past it", () => {
  const override = {
    schema: LEAD_FEATURED_OVERRIDE_SCHEMA,
    slug: SLUG_C,
    until: "2026-12-30",
    reason: "Editorial highlight",
  };
  const active = summarizeLeadChanges(committedLeads, CHANGES_CLEAR_WINNER, { override, asOfDay: "2026-12-30" });
  assert.equal(active.featured.slug, SLUG_C);
  assert.equal(active.featured.reason, "override");
  assert.equal(active.override.active, true);
  assert.equal(active.override.expired, false);

  const expired = summarizeLeadChanges(committedLeads, CHANGES_CLEAR_WINNER, { override, asOfDay: "2026-12-31" });
  assert.equal(expired.featured.slug, SLUG_A);
  assert.equal(expired.featured.reason, "most_new_in_7_days");
  assert.equal(expired.override.active, false);
  assert.equal(expired.override.expired, true);
});

test("front page renders featured new-this-week details, timeline, New this week strip, and falls back when changes.json cannot be read", async () => {
  const html = renderLeadsFrontPage(committedLeads, { changes: CHANGES_CLEAR_WINNER });
  assert.match(html, new RegExp(`data-lead-featured="${SLUG_A}"`));
  assert.match(html, /data-lead-featured-reason="most_new_in_7_days"/);
  assert.match(html, /4 new this week/);
  assert.match(html, /data-featured-new-cases/);
  assert.match(html, /DOT notice closed one day after printing\./);
  assert.doesNotMatch(html, /Fourth notice that should stay behind the top three\./);
  assert.match(html, /data-featured-timeline/);
  assert.match(html, /data-leads-new-week/);
  assert.match(html, /New this week/);
  assert.match(html, new RegExp(`data-new-week-slug="${SLUG_B}" data-new-week-count="1"`));

  // Unreadable changes.json on edge fetch still returns 200 with most-recently-read fallback.
  for (const mode of ["404", "500", "bad-json", "throw"]) {
    const env = {
      ASSETS: {
        fetch: async () => new Response(committedLeadsText, { status: 200, headers: { "Content-Type": "application/json" } }),
      },
      DATA_PLANE_FETCH: async () => {
        if (mode === "throw") throw new Error("network down");
        if (mode === "404") return new Response("not found", { status: 404 });
        if (mode === "500") return new Response("error", { status: 500 });
        return new Response("{broken", { status: 200, headers: { "Content-Type": "application/json" } });
      },
    };
    const res = await edge.fetch(new Request("https://cityscroll.org/leads/"), env, {});
    assert.equal(res.status, 200, mode);
    const body = await res.text();
    assert.match(body, /data-lead-featured-reason="changes_unavailable_fallback"/, mode);
    assert.doesNotMatch(body, /data-leads-new-week/, mode);
  }
});

test("lead detail page renders 'N new since <date>' when changes.json reports new cases", () => {
  const withNew = renderLeadDetailPage(committedLeads, SLUG_A, { changes: CHANGES_CLEAR_WINNER });
  assert.match(withNew, /data-lead-new-since="2026-12-23"/);
  assert.match(withNew, /4 new since <time datetime="2026-12-23">Dec 23, 2026<\/time>/);

  const withoutNew = renderLeadDetailPage(committedLeads, SLUG_C, { changes: CHANGES_CLEAR_WINNER });
  assert.doesNotMatch(withoutNew, /data-lead-new-since/);
});

test("how leads are made page documents the featured-lead rule in plain language", () => {
  const oversightHtml = read("site/oversight/index.html");
  assert.match(oversightHtml, /id="featured-lead-rule"/);
  assert.match(oversightHtml, /data\/leads\/changes\.json/);
  assert.match(oversightHtml, /GET \/leads\/changes/);
});

test("GET /leads/changes returns build_commit, exact input_sha256, featured slug + reason, and leads array matching the front page", async () => {
  const changesText = `${JSON.stringify(CHANGES_CLEAR_WINNER, null, 2)}\n`;
  const expectedSha = sha(changesText);
  const env = {
    GIT_COMMIT_SHA: COMMIT,
    LEADS_READ_MODEL: committedLeads,
    LEAD_FEATURED_OVERRIDE: committedOverride,
    LEAD_CHANGES_STORE: {
      changes: async () => ({ document: CHANGES_CLEAR_WINNER, sha256: expectedSha }),
    },
  };
  const res = await handleLeads(new Request("https://api.cityscroll.org/leads/changes"), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.build_commit, COMMIT);
  assert.equal(body.input_sha256, expectedSha);
  assert.equal(body.featured.slug, SLUG_A);
  assert.equal(body.featured.reason, "most_new_in_7_days");
  assert.equal(body.leads.length, slugs.length);
  const rowA = body.leads.find((row) => row.slug === SLUG_A);
  const rowB = body.leads.find((row) => row.slug === SLUG_B);
  const rowC = body.leads.find((row) => row.slug === SLUG_C);
  assert.deepEqual([rowA.new_count, rowB.new_count, rowC.new_count], [4, 1, 0]);

  // Front page rendered from the same inputs picks the exact same featured slug & reason.
  const frontHtml = renderLeadsFrontPage(committedLeads, { changes: CHANGES_CLEAR_WINNER, override: committedOverride });
  assert.match(frontHtml, new RegExp(`data-lead-featured-reason="${body.featured.reason}" data-lead-featured="${body.featured.slug}"`));

  // Text format works too.
  const textRes = await handleLeads(new Request("https://api.cityscroll.org/leads/changes?format=text"), env);
  assert.equal(textRes.status, 200);
  const textBody = await textRes.text();
  assert.match(textBody, new RegExp(`Featured lead: ${SLUG_A}`));
  assert.match(textBody, /most_new_in_7_days/);

  // Unknown query parameter rejected cleanly.
  const bad = await handleLeads(new Request("https://api.cityscroll.org/leads/changes?foo=bar"), env);
  assert.equal(bad.status, 400);
});
