/**
 * Track A (Browse / understand) HCI improvements characterization.
 * Covers notice action order, Following labeling, money award clustering,
 * phase history disclosure, Near-you list-first, and Following sentence choices.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildFollowingViewModel, renderFollowingBody } from "../site/following_view.mjs";
import { renderNearYouBody } from "../site/near_you_view.mjs";

const noticeRoute = readFileSync(new URL("../site/notice_subject_client.mjs", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");

test("notice detail mounts the action rail before summary/context chrome", () => {
  const start = noticeRoute.indexOf("box.innerHTML = `<div style=\"max-width:880px");
  assert.ok(start > 0);
  const block = noticeRoute.slice(start, start + 1800);
  const actions = block.indexOf('id="nactions"');
  const plain = block.indexOf('id="nplain"');
  const context = block.indexOf('id="ncontext"');
  assert.ok(actions >= 0 && plain > actions && context > actions);
});

test("public subscription labels use Following / Follow, not Alerts as the synonym", () => {
  assert.match(i18n, /tab_alerts:\s*"Following"/);
  assert.match(i18n, /watch_this_search:\s*"Follow this search"/);
  assert.match(i18n, /quiz_heading:\s*"Follow CityScroll"/);
  assert.match(html, /data-i18n="quiz_heading">Follow CityScroll</);
});

test("Exams browser exposes format as the primary rail with More filters", () => {
  const start = html.indexOf('class="career-browser"');
  const section = html.slice(start, html.indexOf('<!-- ============ ALERTS', start));
  assert.match(section, /id="staffing-more-filters"/);
  assert.match(section, /id="career-format-facets"/);
  assert.ok(section.indexOf("career-toolbar") < section.indexOf("career-format-facets"));
  assert.match(section, /id="staffing-active-filters"/);
});

test("Following handoff renders the sentence choices, then the email field, then the scope chips and count", () => {
  const view = buildFollowingViewModel({
    lens: "money",
    filter: { keywords: ["housing"], agency: "Parks", borough: "Brooklyn" },
    matchCount: 12,
    previewItems: [{ id: "1", title: "Sample", url: "/notices/1" }],
    requested: true,
  });
  const body = renderFollowingBody(view);
  const sentence = body.indexOf("data-following-sentence");
  const email = body.indexOf('name="email"');
  const chips = body.indexOf("following-scope-chips");
  assert.ok(sentence >= 0 && email > sentence && chips > email);
  assert.match(body, /data-scope-axis="topic"/);
  assert.match(body, /housing/);
  assert.match(body, /Parks/);
  assert.match(body, /Brooklyn/);
  assert.match(body, /12 matching records/);
});

test("Near-you initial body keeps the map frame and exposes the deferred list", () => {
  const body = renderNearYouBody({
    lens: "meetings",
    lensLabel: "Meetings",
    level: "borough",
    hasPlace: false,
    mapped: true,
    basis: "",
    basisLabel: "",
    viewBox: "0 0 100 100",
    browseHref: "/browse/meetings/",
    watchHref: "/following/",
    shareHref: "https://cityscroll.org/near-you",
    canonicalBase: "https://cityscroll.org/near-you",
    siteBase: "",
    placePresentation: { label: "Near you" },
    scopeSummary: [{ axis: "topic", label: "Meetings" }],
    features: [],
    max: 0,
    parent: null,
    bags: {
      citywide: { kind: "citywide", label: "Citywide", count: 0, records: [], href: "#" },
      virtual: { kind: "virtual", label: "Virtual", count: 0, records: [], href: "#" },
      unlocated: { kind: "unlocated", label: "Unlocated", count: 0, records: [], href: "#" },
    },
    scope: {
      place: { boroughs: [], community_districts: [], council_districts: [], neighborhood: "" },
      facets: { agencies: [], values: {} },
    },
    results: { count: 3, records: [] },
    activity: { boundary_vintage: "test" },
  });
  assert.match(body, /What(?:'|&#39;)s near you\?/);
  assert.match(body, /Use my location/);
  assert.equal(body.includes("data-near-surface-switch"), false);
  assert.equal(body.includes('data-near-surface-panel="map"'), false);
  assert.equal(body.includes('data-near-surface-panel="records"'), false);
});
