import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { renderEdgeNotice, renderNoticeDocument } from "../site/pages_edge.mjs";
import { renderClientNoticeReaderParts } from "../site/notice_subject_client.mjs";
import { renderNoticeClientActionRegions } from "../site/research_discovery.mjs";

// Rows trimmed from published City Record notices; the clock is pinned.
const OPEN_BID = Object.freeze({
  request_id: "20261014020",
  start_date: "2026-10-21T00:00:00.000",
  agency_name: "Environmental Protection",
  type_of_notice_description: "Solicitation",
  category_description: "Construction/Construction Services",
  short_title: "82626B0015-BWT-TI-181 Replacement of the Multi-Rake Climber Screen & Degritting System Installation",
  selection_method_description: "Competitive Sealed Bids",
  section_name: "Procurement",
  pin: "82626B0015",
  due_date: "2026-12-02T10:00:00.000",
  additional_description_1: "<p>This bid is released through PASSPort.</p>",
});
const HEARING = Object.freeze({
  request_id: "20261028024",
  start_date: "2026-10-28T00:00:00.000",
  agency_name: "Landmarks Preservation Commission",
  type_of_notice_description: "Public Hearing",
  short_title: "Public hearing on landmark designations",
  section_name: "Public Hearings and Meetings",
  additional_description_1: "<p>The commission will hold a public hearing.</p>",
});
// 2026-12-01, 10 pm Eastern.
const NOW = new Date("2026-12-02T03:00:00Z");
const BRIDGE = Object.freeze({
  label: "Partner Tool",
  basePath: "/partner/",
  noticeFitHrefTemplate: "/partner/fit?request_id={request_id}",
  noticeFitLabel: "Check fit in Partner Tool",
  noticeSaveHrefTemplate: "/partner/save?request_id={request_id}",
  noticeSaveLabel: "Save in Partner Tool",
});

const renderEdge = (row, extra = {}) => renderEdgeNotice(row, row.request_id, null, null, { titleElement: "h1", now: NOW, ...extra });
const renderPage = (row, extra = {}) => renderNoticeDocument({
  title: row.short_title,
  canonical: `https://cityscroll.org/notices/${row.request_id}`,
  id: row.request_id,
  bodyHtml: renderEdge(row, extra),
});

/** Open tags in document order, ignoring inline phrasing wrappers. */
function elementSequence(html) {
  return [...html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)]
    .filter(([, tag]) => !/^(span|a|br|strong|em|mark|code|svg|path)$/i.test(tag))
    .map(([, tag, attrs]) => ({ tag: tag.toLowerCase(), attrs }));
}

const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("with a deadline, the deadline pill sits against the title before any reference number or action", () => {
  for (const extra of [{}, { externalBridge: BRIDGE }]) {
    const html = renderEdge(OPEN_BID, extra);
    const seq = elementSequence(html);
    const titleAt = seq.findIndex((el) => el.tag === "h1");
    assert.ok(titleAt > 0, "title renders");
    assert.match(seq[titleAt - 1].attrs, /data-notice-deadline="open"/, "deadline pill is the element next to the title");
    assert.match(seq[titleAt + 1].attrs, /data-notice-summary="1"/, "one plain sentence follows the title");
    const pill = html.indexOf("data-notice-deadline");
    const title = html.indexOf("<h1");
    const summary = html.indexOf("data-notice-summary");
    const actions = html.indexOf("data-notice-primary-actions");
    const text = html.indexOf("notice-text-heading");
    const refs = html.indexOf("data-notice-references");
    const foot = html.indexOf("data-notice-foot");
    assert.ok(pill < title && title < summary && summary < actions, "pill, title, sentence, actions");
    assert.ok(actions < text && text < refs && refs < foot, "reference numbers follow the notice text, the foot is last");
    assert.ok(html.indexOf("82626B0015") > text || html.indexOf("82626B0015") === -1 || html.indexOf(">82626B0015<") > text, "PIN value appears only after the notice text");
    assert.equal(html.slice(0, text).includes(">20261014020<"), false, "notice number is not above the notice text");
  }
});

test("the two reader actions are equal and the official record is a link beside them", () => {
  const html = renderEdge(OPEN_BID, { externalBridge: BRIDGE });
  const actions = html.slice(html.indexOf("data-notice-primary-actions"), html.indexOf("</div>", html.indexOf("data-notice-primary-actions")));
  const fit = actions.match(/<a class="([^"]+)" data-notice-action="fit"[^>]*>([^<]+)</);
  const email = actions.match(/<a class="([^"]+)" data-notice-action="email"[^>]*>([^<]+)</);
  assert.ok(fit && email);
  assert.equal(fit[1], email[1], "same weight");
  assert.equal(fit[2], "Check fit in Partner Tool");
  assert.equal(email[2], "Email me changes");
  assert.match(actions, /class="ui-official-source-link notice-source-link"[^>]*>Official record</);
  assert.doesNotMatch(actions, /class="[^"]*\bact\b[^"]*"[^>]*>Official record/, "the official record is a link, not a button");
  assert.match(actions, /data-notice-action="save" href="\/partner\/save\?request_id=20261014020">Save in Partner Tool</);
  assert.match(html, /data-notice-summary="1">Environmental Protection wants bids for Construction\/Construction Services by Dec 2, 2026, 10:00 AM ET, and the official record says how to respond\.</);
});

test("the notice page has no pursuit note and no generic exits", () => {
  const html = renderPage(OPEN_BID);
  assert.doesNotMatch(html, /data-pursuit-controls|Add browser note|Passed|Pursuing/);
  assert.doesNotMatch(html, />Browse public records<|>Follow public records</);
  const foot = html.slice(html.indexOf("data-notice-foot"));
  assert.match(foot, /More tools/, "More tools stays reachable in the foot");
  assert.match(foot, /Look at records as of a day/);
  assert.equal(html.slice(0, html.indexOf("data-notice-foot")).includes("Look at records as of a day"), false);
});

test("a notice that is not a solicitation keeps the title first with no pill and no bid action", () => {
  const html = renderEdge(HEARING, { externalBridge: BRIDGE });
  const seq = elementSequence(html.slice(html.indexOf("data-notice-head")));
  const titleAt = seq.findIndex((el) => el.tag === "h1");
  assert.ok(seq.slice(0, titleAt).every((el) => !/data-notice-deadline/.test(el.attrs)));
  assert.doesNotMatch(html, /data-notice-deadline|data-notice-summary|data-notice-action="fit"|notice-fit/);
  assert.match(html, /data-notice-action="email"/);
});

test("every button on the rendered notice page is a styled control", () => {
  const css = `${readFileSync(new URL("../site/civic-documents.css", import.meta.url), "utf8")}\n${readFileSync(new URL("../site/brand.css", import.meta.url), "utf8")}`;
  for (const row of [OPEN_BID, HEARING]) {
    const html = renderPage(row);
    const buttons = [...html.matchAll(/<button\b([^>]*)>/g)].map((m) => m[1]);
    assert.ok(buttons.length > 0);
    for (const attrs of buttons) {
      const classes = (attrs.match(/class="([^"]*)"/)?.[1] || "").split(/\s+/).filter(Boolean);
      const styled = classes.some((name) => new RegExp(`\\.${name.replace(/[-]/g, "\\-")}(?![a-z0-9_-])`).test(css)
        && (name !== "act" || /\.notice-edge button\.act/.test(css)));
      assert.ok(styled, `unstyled button: <button${attrs.slice(0, 120)}>`);
    }
  }
});

test("the notice foot does not repeat the official City Record link from the head", () => {
  const html = renderNoticeClientActionRegions({
    request_id: "20260701099",
    short_title: "Rehabilitation of public restrooms",
    agency_name: "Housing Preservation and Development",
    type_of_notice_description: "Solicitation",
    start_date: "2026-07-01T00:00:00.000",
  }, "https://cityscroll.org/notices/20260701099/", {
    resolveAgencyIdentity: () => ({ matched: false }),
    officialSourceLink: () => {
      throw new Error("the foot must not build a second official source link");
    },
    qrButtonHTML: () => `<button type="button" id="nqr">QR</button>`,
    pinBtn: () => "",
    REQ_URL: () => "https://a856-cityrecord.nyc.gov/RequestDetail/20260701099",
    cleanText: (value) => String(value || ""),
    fdate: () => "Jul 1, 2026",
    escape: (value) => String(value ?? ""),
    translate: (key) => key,
  });
  assert.match(html, /id="ncopy"/);
  assert.match(html, /id="notice-more-tools"/);
  assert.doesNotMatch(html, /href="[^"]*a856-cityrecord|view_in_city_record|Official record/);
});

test("the browser route composes the same head and reference row as the edge", () => {
  const identity = (key) => key;
  for (const row of [OPEN_BID, HEARING]) {
    for (const bridge of [undefined, BRIDGE]) {
      const edge = renderEdge(row, bridge ? { externalBridge: bridge } : {});
      const client = renderClientNoticeReaderParts(row, {
        now: NOW,
        translate: identity,
        translateSection: (value) => value,
        titleTag: "h1",
        bridgeOptions: bridge ? { externalBridge: bridge } : {},
      });
      const edgeHead = edge.slice(edge.indexOf("<header"), edge.indexOf("</header>") + 9);
      const edgeRefs = edge.slice(edge.indexOf('<section class="notice-references"'), edge.indexOf("</section>", edge.indexOf('<section class="notice-references"')) + 10);
      assert.deepEqual(elementSequence(client.head).map((el) => el.tag), elementSequence(edgeHead).map((el) => el.tag));
      assert.equal(textOf(client.head), textOf(edgeHead));
      assert.equal(textOf(client.references), textOf(edgeRefs));
      assert.equal(client.head, edgeHead);
    }
  }
});
