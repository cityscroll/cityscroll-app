import assert from "node:assert/strict";
import { test } from "node:test";

import { renderEdgeNotice } from "../site/pages_edge.mjs";
import {
  formatNoticeMoment,
  noticeDeadline,
  noticeTextBlocks,
} from "../site/notice_reader_presentation.mjs";

// Rows trimmed from the published City Record notices the Open RFP list links to.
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
  additional_description_1: "<p>This Competitive Sealed Bid (\u001aRFx\u001a) is released through PASSPort, New York City\u001as online portal.</p><p>Contact help@mocs.nyc.gov.</p>",
});
const CLOSED_BID = Object.freeze({
  request_id: "20261015010",
  start_date: "2026-10-21T00:00:00.000",
  agency_name: "Parks and Recreation",
  type_of_notice_description: "Solicitation",
  short_title: "84627B0012-Maintenance and Repair of Automated Logic WebCTRL and Carrier",
  section_name: "Procurement",
  pin: "84627B0012",
  due_date: "2026-11-09T14:00:00.000",
  additional_description_1: "<p>The work includes labor and materials.</p><ul><li>Item one</li><li>Item two</li></ul>",
});
// 2026-12-01, 10 pm Eastern.
const NOW = new Date("2026-12-02T03:00:00Z");

const render = (row, now = NOW) => renderEdgeNotice(row, row.request_id, null, null, { titleElement: "h1", now });
const visibleText = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

for (const row of [OPEN_BID, CLOSED_BID]) {
  test(`notice ${row.request_id} leaks no markup, ISO timestamps, or machine labels`, () => {
    const html = render(row);
    const text = visibleText(html);
    assert.doesNotMatch(text, /&lt;|<\/?(?:p|br|ul|li)\b/);
    assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    assert.doesNotMatch(text, /published by agency|named vendor/);
    assert.doesNotMatch(text, /\u001a/);
    assert.doesNotMatch(text, /Agency\s+Agency/);
    const reports = [...html.matchAll(/class="ui-report-issue"[^>]*>([^<]+)</g)].map((m) => m[1]);
    assert.equal(new Set(reports).size, reports.length, `report controls repeat a label: ${reports}`);
    assert.equal((html.match(/Official record/g) || []).length, 1);
  });
}

test("open bid reads as a titled brief with a human deadline and the record first", () => {
  const html = render(OPEN_BID);
  assert.match(html, /<h1 [^>]*>Replacement of the Multi-Rake Climber Screen &amp; Degritting System Installation<\/h1>/);
  assert.match(html, /data-raw-title="82626B0015-BWT-TI-181 Replacement/);
  assert.match(html, /data-notice-deadline="open">Due tomorrow · Dec 2, 2026, 10:00 AM ET</);
  assert.match(html, /<span class="notice-identifier-label">Reference<\/span> <span class="notice-identifier-value"[^>]*>82626B0015-BWT-TI-181</);
  assert.match(html, /data-external-bridge-slot="notice-fit"/);
  const bridged = renderEdgeNotice(OPEN_BID, OPEN_BID.request_id, null, null, {
    now: NOW,
    titleElement: "h1",
    externalBridge: {
      label: "Partner Tool",
      basePath: "/partner/",
      noticeFitHrefTemplate: "/partner/?request_id={request_id}",
      noticeFitLabel: "Check bid fit in Partner Tool →",
    },
  });
  assert.match(bridged, /Check bid fit in Partner Tool →/);
  const official = html.indexOf("Official record");
  assert.ok(official > 0);
  assert.ok(official < html.indexOf('data-notice-primary-facts'), "Official record precedes the facts");
  assert.ok(html.indexOf('data-notice-primary-facts') < html.indexOf("Add browser note"), "browser note follows the facts");
  assert.ok(html.indexOf("notice-text") < html.indexOf("Add browser note"), "notice text precedes the browser note");
});

test("notice text renders inline and open, never inside a closed disclosure", () => {
  const html = render(OPEN_BID);
  assert.match(html, /<section class="notice-text scope"[^>]*><h2 id="notice-text-heading">Notice text<\/h2><p>This Competitive Sealed Bid \(“RFx”\) is released through PASSPort, New York City’s online portal\.<\/p><p>Contact help@mocs\.nyc\.gov\.<\/p>/);
  assert.doesNotMatch(html, /<details class="scope"/);
  assert.match(render(CLOSED_BID), /<ul><li>Item one<\/li><li>Item two<\/li><\/ul>/);
});

test("closed bid states when it closed and offers no bid-fit link", () => {
  const html = render(CLOSED_BID);
  assert.match(html, /data-notice-deadline="closed">Closed Nov 9, 2026</);
  assert.doesNotMatch(html, /data-external-bridge-slot="notice-fit"|notice-fit-link/);
  assert.match(html, /<h1 [^>]*>Maintenance and Repair of Automated Logic WebCTRL and Carrier<\/h1>/);
});

test("without a clock the deadline is stated plainly, never relative", () => {
  const html = render(OPEN_BID, null);
  assert.match(html, /data-notice-deadline="dated">Responses due Dec 2, 2026, 10:00 AM ET</);
});

test("moments are read as published Eastern wall-clock time", () => {
  assert.equal(formatNoticeMoment("2026-12-02T10:00:00.000"), "Dec 2, 2026, 10:00 AM ET");
  assert.equal(formatNoticeMoment("2026-12-02T00:00:00.000"), "Dec 2, 2026");
  assert.equal(formatNoticeMoment("2026-12-02T13:05:00.000"), "Dec 2, 2026, 1:05 PM ET");
  assert.equal(formatNoticeMoment("not a date"), "");
});

test("deadline wording follows the Eastern calendar day", () => {
  const due = "2026-12-02T10:00:00.000";
  assert.equal(noticeDeadline(due, new Date("2026-12-02T14:00:00Z")).text, "Due today · Dec 2, 2026, 10:00 AM ET");
  assert.equal(noticeDeadline(due, new Date("2026-12-02T16:00:00Z")).state, "closed");
  assert.equal(noticeDeadline(due, new Date("2026-11-27T17:00:00Z")).text, "Due in 5 days · Dec 2, 2026, 10:00 AM ET");
  assert.equal(noticeDeadline("not a date", NOW), null);
});

test("notice text reads markup as structure and escapes everything else", () => {
  assert.deepEqual(noticeTextBlocks("&lt;p&gt;One &amp; two&lt;/p&gt;"), [{ kind: "p", text: "One & two" }]);
  assert.deepEqual(noticeTextBlocks("<p>A<br>B</p><script>x</script>"), [{ kind: "p", text: "A\nB" }, { kind: "p", text: "x" }]);
  assert.deepEqual(noticeTextBlocks("plain text only"), [{ kind: "p", text: "plain text only" }]);
  assert.deepEqual(noticeTextBlocks(""), []);
  const html = renderEdgeNotice({ ...OPEN_BID, additional_description_1: "<p>1 &lt; 2 <b>bold</b></p>" }, OPEN_BID.request_id, null, null, { now: NOW });
  assert.match(html, /<p>1 &lt; 2 bold<\/p>/);
});
