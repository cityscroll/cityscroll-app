import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { buildFollowingViewModel, renderFollowingDocument } from "../site/following_view.mjs";

const templates = JSON.parse(readFileSync(new URL("../site/data/watch_templates.json", import.meta.url), "utf8"));

const TOPICS = [
  "Contracts and RFPs",
  "Zoning",
  "Property",
  "Rules",
  "Hearings and meetings",
  "Staffing and exams",
  "City Council District weekly",
  "Agency, vendor, or project",
  "Mandates",
];
const PLACES = ["anywhere in the city", "Manhattan", "Brooklyn", "Queens", "Bronx", "Staten Island"];

function shell() {
  return renderFollowingDocument(buildFollowingViewModel({}, templates));
}

test("the following sentence is the subscribe form", () => {
  const html = shell();
  assert.match(html, /<h1[^>]*>Get an email when something changes\.<\/h1>/);
  assert.match(html, /data-following-sentence-freq/);
  assert.match(html, />daily</);
  assert.match(html, />weekly</);
  assert.match(html, /when new/);
  assert.match(html, /mention/);
  assert.match(html, /a word, optional/);
  assert.match(html, /<button[^>]*data-following-subscribe-submit[^>]*>Start alert<\/button>/);
  assert.match(html, /One click to stop, in every email\./);
  assert.match(html, /name="email"/);
  assert.match(html, /data-following-subscribe-form/);
  assert.doesNotMatch(html, /What do you want to follow\?/);
  assert.doesNotMatch(html, /following-scope-title">Where\?/);
  assert.doesNotMatch(html, /Follow what you care about/);
  const freq = html.indexOf("data-following-sentence-freq");
  const start = html.indexOf("Start alert");
  const alerts = html.indexOf("Your alerts");
  const tabs = html.indexOf("data-following-tabs");
  assert.ok(freq > 0 && start > freq && alerts > start && tabs > start);
  for (const topic of TOPICS) {
    assert.match(html, new RegExp(`<option[^>]*>${topic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</option>`));
  }
  for (const place of PLACES) {
    assert.match(html, new RegExp(`<option[^>]*>${place}</option>`));
  }
  assert.doesNotMatch(html, /data-following-recent-count/);
});

test("a 30-day match line is shown only when that count was computed", () => {
  const withCount = renderFollowingDocument(buildFollowingViewModel({
    lens: "money",
    filter: {},
    requested: true,
    recentMatchCount: 12,
    recentWindowDays: 30,
    previewItems: [{ id: "n-1", title: "A notice", url: "/notices/n-1" }],
    matchCount: 12,
  }, templates));
  assert.match(withCount, /data-following-recent-count="12"/);
  assert.match(withCount, /12 records matched in the last 30 days/);
  assert.match(withCount, /data-following-see-matches/);
  assert.match(withCount, /id="following-preview-heading"/);

  const unknown = renderFollowingDocument(buildFollowingViewModel({
    lens: "money",
    filter: {},
    requested: true,
    matchCount: 12,
    previewItems: [{ id: "n-1", title: "A notice", url: "/notices/n-1" }],
  }, templates));
  assert.doesNotMatch(unknown, /data-following-recent-count/);
  assert.doesNotMatch(unknown, /last 30 days/);
});

test("a new visitor can submit Start alert with the default choice and an email field", () => {
  const html = shell();
  assert.match(html, /data-following-sentence-topic[^>]*>[\s\S]*<option value="money" selected>/);
  assert.match(html, /data-following-sentence-place[^>]*>[\s\S]*<option value="" selected>/);
  assert.match(html, /<input[^>]*name="q"[^>]*(?!required)/);
  assert.match(html, /<input type="email"[^>]*name="email"[^>]*required/);
  assert.doesNotMatch(html, /<input[^>]*name="q"[^>]*required/);
});
