// Follow this lead on the Worker: the /following/ lead preview and the
// /subscribe lead-slug validation. These import the Worker package graph
// (following.mjs and subscribe.mjs reach optin-token), so they live in the
// Worker test family. The lead page links, Atom feeds, alert job and the
// dependency-free filter contract are in test/lead_follow_and_feed.test.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { projectLeadDetail } from "../../capabilities/leads.mjs";
import { handleFollowing } from "../src/following.mjs";
import { handleSubscribe } from "../src/subscribe.mjs";

const committedLeads = JSON.parse(readFileSync(new URL("../../site/data/leads.json", import.meta.url), "utf8"));
const SLUG = "comment-under-7-days";

function memoryKv() {
  const store = new Map();
  return {
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

test("/following/ preview for lens=lead shows the lead title and links to the lead page", async () => {
  const previewRes = await handleFollowing(
    new Request(`https://cityscroll.org/following/?lens=lead&lead_slug=${SLUG}`),
    { LEADS_READ_MODEL: committedLeads },
  );
  assert.equal(previewRes.status, 200);
  const previewHtml = await previewRes.text();
  const projected = projectLeadDetail(committedLeads, SLUG);
  assert.match(previewHtml, new RegExp(projected.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(previewHtml, new RegExp(`href="(?:https://cityscroll\\.org)?/leads/${SLUG}"`));
});

test("/subscribe rejects an unknown lead slug with 400 unsupported-scope", async () => {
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
