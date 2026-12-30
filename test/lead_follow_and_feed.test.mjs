// Follow this lead, daily lead alert job (one email/day max, none for unchanged),
// /following/ lead preview, and Atom feeds (/leads/feed.xml & /leads/<slug>/feed.xml).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { LEAD_CHANGES_SCHEMA } from "../capabilities/lead_changes.mjs";
import { projectLeadDetail } from "../capabilities/leads.mjs";
import {
  LEAD_ALERT_CASES_MAX,
  LEAD_FEED_CONTENT_TYPE,
  renderLeadAtomFeed,
  runLeadAlertJob,
} from "../capabilities/lead_feed.mjs";
import edge from "../site/pages_edge.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { handleFollowing } from "../worker/src/following.mjs";
import { prepareWatchFilter } from "../worker/src/lib/filter.mjs";
import { handleSubscribe } from "../worker/src/subscribe.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const committedLeadsText = read("site/data/leads.json");
const committedLeads = JSON.parse(committedLeadsText);
const COMMIT = "d".repeat(40);
const SLUG_CHANGED = "comment-under-7-days";
const SLUG_UNCHANGED = "leased-and-vacant";

function makeCase(index) {
  return {
    id: `crol-90000${String(index).padStart(4, "0")}`,
    label: "accepted",
    statement: `Notice ${index} closed in under seven days.`,
    records: [
      {
        record_kind: "City Record notice",
        record_url: `https://a856-cityrecord.nyc.gov/RequestDetail/90000${String(index).padStart(4, "0")}`,
        read_on: "2026-12-30",
        values: { agency: "DOT", short_title: `Contract ${index}`, printed_on: "2026-12-29" },
      },
    ],
  };
}

// Change file 1: SLUG_CHANGED gains 12 new cases (alert should list up to 10); SLUG_UNCHANGED has 0 new.
const CHANGES_DAY_1 = {
  schema: LEAD_CHANGES_SCHEMA,
  generated_at: "2026-12-30",
  build_commit: COMMIT,
  compared: true,
  published_before: "2026-12-29",
  read_before: "2026-12-29",
  read_after: "2026-12-30",
  keep_days: 90,
  left_reasons: {},
  leads: Object.keys(committedLeads.leads).map((slug) => ({
    slug,
    cases_available: slug === SLUG_CHANGED || slug === SLUG_UNCHANGED,
    new_count: slug === SLUG_CHANGED ? 12 : 0,
    left_count: 0,
    count_before: slug === SLUG_CHANGED ? 115 : (slug === SLUG_UNCHANGED ? 64 : null),
    count_after: slug === SLUG_CHANGED ? 127 : (slug === SLUG_UNCHANGED ? 64 : null),
  })),
  days: [
    {
      day: "2026-12-30",
      compared: true,
      read_before: "2026-12-29",
      read_after: "2026-12-30",
      changes: [
        {
          lead: SLUG_CHANGED,
          count_before: 115,
          count_after: 127,
          new: Array.from({ length: 12 }, (_, idx) => makeCase(idx + 1)),
          left: [],
        },
      ],
    },
  ],
  corrected: [],
};

// Change file 2: Next day, nothing changed on either lead.
const CHANGES_DAY_2_EMPTY = {
  ...CHANGES_DAY_1,
  generated_at: "2026-12-31",
  published_before: "2026-12-30",
  read_before: "2026-12-30",
  read_after: "2026-12-31",
  leads: Object.keys(committedLeads.leads).map((slug) => ({
    slug,
    cases_available: slug === SLUG_CHANGED || slug === SLUG_UNCHANGED,
    new_count: 0,
    left_count: 0,
    count_before: slug === SLUG_CHANGED ? 127 : (slug === SLUG_UNCHANGED ? 64 : null),
    count_after: slug === SLUG_CHANGED ? 127 : (slug === SLUG_UNCHANGED ? 64 : null),
  })),
  days: [
    {
      day: "2026-12-31",
      compared: true,
      read_before: "2026-12-30",
      read_after: "2026-12-31",
      changes: [],
    },
    ...CHANGES_DAY_1.days,
  ],
};

function memoryKv() {
  const store = new Map();
  return {
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

test("every lead page renders 'Follow this lead' and Atom feed links", () => {
  const html = renderLeadDetailPage(committedLeads, SLUG_CHANGED);
  assert.match(html, new RegExp(`href="/following/\\?lens=lead&amp;lead_slug=${SLUG_CHANGED}"`));
  assert.match(html, /Follow this lead/);
  assert.match(html, new RegExp(`href="/leads/${SLUG_CHANGED}/feed\\.xml"`));
  assert.match(html, new RegExp(`<link rel="alternate" type="application/atom\\+xml"[^>]+href="/leads/${SLUG_CHANGED}/feed\\.xml"`));
});

test("/leads/feed.xml and /leads/<slug>/feed.xml serve valid Atom XML with one entry per day with new cases", async () => {
  const env = {
    ASSETS: {
      fetch: async () => new Response(committedLeadsText, { status: 200, headers: { "Content-Type": "application/json" } }),
    },
    DATA_PLANE_FETCH: async () => new Response(JSON.stringify(CHANGES_DAY_1), { status: 200, headers: { "Content-Type": "application/json" } }),
  };

  const allRes = await edge.fetch(new Request("https://cityscroll.org/leads/feed.xml"), env, {});
  assert.equal(allRes.status, 200);
  assert.equal(allRes.headers.get("content-type"), LEAD_FEED_CONTENT_TYPE);
  const allXml = await allRes.text();
  assert.match(allXml, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
  assert.match(allXml, /<link rel="self" type="application\/atom\+xml" href="https:\/\/cityscroll\.org\/leads\/feed\.xml"\/>/);
  assert.equal([...allXml.matchAll(/<entry>/g)].length, 1);
  assert.match(allXml, /Count changed from 115 to 127\./);
  assert.match(allXml, /https:\/\/cityscroll\.org\/case\/crol-900000001/);

  const singleRes = await edge.fetch(new Request(`https://cityscroll.org/leads/${SLUG_CHANGED}/feed.xml`), env, {});
  assert.equal(singleRes.status, 200);
  const singleXml = await singleRes.text();
  assert.equal([...singleXml.matchAll(/<entry>/g)].length, 1);
  assert.match(singleXml, new RegExp(`href="https://cityscroll\\.org/leads/${SLUG_CHANGED}/feed\\.xml"`));

  // Unchanged lead serves valid Atom XML with zero entries.
  const quietRes = await edge.fetch(new Request(`https://cityscroll.org/leads/${SLUG_UNCHANGED}/feed.xml`), env, {});
  assert.equal(quietRes.status, 200);
  const quietXml = await quietRes.text();
  assert.equal([...quietXml.matchAll(/<entry>/g)].length, 0);
  assert.match(quietXml, /<\/feed>\s*$/);

  // Unknown lead slug returns 404.
  const missingRes = await edge.fetch(new Request("https://cityscroll.org/leads/not-a-real-lead/feed.xml"), env, {});
  assert.equal(missingRes.status, 404);

  // Direct render helper matches.
  assert.equal(renderLeadAtomFeed({ leadsDocument: committedLeads, changesDocument: CHANGES_DAY_1, slug: "no-such-slug" }), null);
});

test("lead alert job sends exactly one message for a followed lead with new cases, none for unchanged, and never more than once a day", async () => {
  const alertState = memoryKv();
  const sentMessages = [];
  const subscriptions = [
    { key: "sub-1", email: "reader@example.org", lens: "lead", filter: { lead_slug: SLUG_CHANGED } },
    { key: "sub-2", email: "reader@example.org", lens: "lead", filter: { lead_slug: SLUG_UNCHANGED } },
  ];

  const run1 = await runLeadAlertJob({
    subscriptions,
    leadsDocument: committedLeads,
    changesDocument: CHANGES_DAY_1,
    alertState,
    sendEmail: async (msg) => { sentMessages.push(msg); },
    unsubscribeLinkFor: async (sub) => `https://api.cityscroll.org/unsubscribe?key=${sub.key}`,
    manageLinkFor: async () => "https://api.cityscroll.org/prefs",
  });
  assert.equal(run1.sent.length, 1);
  assert.equal(run1.sent[0].slug, SLUG_CHANGED);
  assert.equal(run1.skipped.length, 1);
  assert.equal(run1.skipped[0].slug, SLUG_UNCHANGED);
  assert.equal(run1.skipped[0].reason, "no-new-cases");

  // Verify email content: <= 10 cases listed, case URLs, before/after counts, ordinary explanation, unsubscribe link.
  const msg = sentMessages[0];
  assert.match(msg.text, /Count before: 115\. Count after: 127\./);
  assert.match(msg.text, /Ordinary explanation:/);
  assert.match(msg.text, /Unsubscribe: https:\/\/api\.cityscroll\.org\/unsubscribe\?key=sub-1/);
  const caseUrlMatches = msg.text.match(/https:\/\/cityscroll\.org\/case\/crol-\d+/g) || [];
  assert.equal(caseUrlMatches.length, LEAD_ALERT_CASES_MAX);

  // Second run on the same day must NOT send a duplicate email.
  const run1Repeat = await runLeadAlertJob({
    subscriptions,
    leadsDocument: committedLeads,
    changesDocument: CHANGES_DAY_1,
    alertState,
    sendEmail: async (m) => { sentMessages.push(m); },
  });
  assert.equal(run1Repeat.sent.length, 0);
  assert.ok(run1Repeat.skipped.some((row) => row.slug === SLUG_CHANGED && row.reason === "already-sent-today"));
  assert.equal(sentMessages.length, 1);

  // Second change file (Day 2, no new cases) sends zero messages.
  const run2 = await runLeadAlertJob({
    subscriptions,
    leadsDocument: committedLeads,
    changesDocument: CHANGES_DAY_2_EMPTY,
    alertState,
    sendEmail: async (m) => { sentMessages.push(m); },
  });
  assert.equal(run2.sent.length, 0);
  assert.equal(sentMessages.length, 1);
});

test("Following filter validation, /subscribe validation, and /following/ preview support lens=lead", async () => {
  const valid = prepareWatchFilter("lead", { lead_slug: SLUG_CHANGED });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.filter, { lead_slug: SLUG_CHANGED });

  // /following/ preview shows the lead title, count, and link.
  const previewRes = await handleFollowing(
    new Request(`https://cityscroll.org/following/?lens=lead&lead_slug=${SLUG_CHANGED}`),
    { LEADS_READ_MODEL: committedLeads },
  );
  assert.equal(previewRes.status, 200);
  const previewHtml = await previewRes.text();
  const projected = projectLeadDetail(committedLeads, SLUG_CHANGED);
  assert.match(previewHtml, new RegExp(projected.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(previewHtml, new RegExp(`href="(?:https://cityscroll\\.org)?/leads/${SLUG_CHANGED}"`));

  // /subscribe rejects an unknown lead slug with 400 unsupported-scope.
  const badSub = await handleSubscribe(
    new Request("https://api.cityscroll.org/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://cityscroll.org" },
      body: JSON.stringify({ email: "reader@example.org", lens: "lead", filter: { lead_slug: "not-a-real-lead" } }),
    }),
    { TOKEN_SECRET: "test-secret", RESEND_API_KEY: "test-key", SUBS: memoryKv(), ALERT_STATE: memoryKv(), LEADS_READ_MODEL: committedLeads },
    { verifyTurnstile: async () => ({ ok: true, status: 200 }) },
  );
  assert.equal(badSub.status, 400);
  const badBody = await badSub.json();
  assert.equal(badBody.reason, "unsupported-scope");
});
