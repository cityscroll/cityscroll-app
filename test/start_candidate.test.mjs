import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FEEDBACK_CATEGORIES } from "../worker/src/lib/feedback.mjs";
import { handleStartHomepage } from "../site/start/response.mjs";
import { renderEdgeNotice } from "../site/pages_edge.mjs";

const html = readFileSync(new URL("../site/start/index.html", import.meta.url), "utf8");
const preview = readFileSync(new URL("../site/start/preview.mjs", import.meta.url), "utf8");
const about = readFileSync(new URL("../site/about.html", import.meta.url), "utf8");

test("the promoted homepage gives each visitor intent one route and stays synced with the Worker response", async () => {
  const response = handleStartHomepage(new Request("https://cityscroll.org/"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
  assert.match(response.headers.get("content-type"), /^text\/html/);
  assert.equal(response.headers.get("cache-control"), "public, max-age=300, must-revalidate");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await response.text(), html);
  assert.match(html, /<link rel="canonical" href="https:\/\/cityscroll\.org\/">/);
  assert.match(html, /<script type="module" src="\/legacy_hash_forward\.mjs"><\/script>/);
  assert.match(html, /<a href="\/" aria-current="page">Homepage<\/a>/);
  assert.match(html, /<a href="\/wincitywork\/">WinCityWork<\/a>/);
  assert.match(html, /<a href="\/browse\/">CityScroll Data Hub<\/a>/);
  assert.match(html, /<a href="\/about\.html">About<\/a>/);
  assert.match(html, /<a href="\/about\.html\?intent=general#fbmessage">Contact<\/a>/);
  assert.match(html, />Live</);
  assert.match(html, /<a class="start-button" href="\/wincitywork\/demo">Open the WinCityWork Demo<\/a>/);
  assert.match(html, /<a class="start-secondary-link" href="\/about\.html\?intent=beta#fbmessage">Join as a beta tester →<\/a>/);
  assert.doesNotMatch(html, /Or browse live NYC solicitations|Help shape WinCityWork|class="start-beta"/);
  assert.match(html, /<a href="\/following\/">Follow City Record email alerts<\/a>/);
  assert.match(html, /The Demo uses sample data/);
  assert.match(html, />Research</);
  assert.match(html, /intent=inquiry&amp;topic=civil-service-exams#fbmessage/);
  assert.match(html, /<h2 id="start-boards">Community boards<\/h2>/);
  assert.match(html, /intent=inquiry&amp;topic=community-boards#fbmessage/);
  assert.equal(html.match(/>Help shape this research<\/a>/g)?.length, 2);
  assert.doesNotMatch(html, /Ask a research question/);
  assert.match(html, /wider than the City Record alone/);
  assert.match(html, /href="\/guide\/reference\/sources-and-coverage\/"/);
  assert.match(html, /intent=beta#fbmessage/);
  assert.doesNotMatch(html, /noindex/);
  assert.doesNotMatch(html, /href="\/start\/"/);
  assert.doesNotMatch(html, /Use preview navigation|Exit preview|id="start-feedback"|Search NYC records/);
});

test("site navigation stays on unconditionally without a preview cookie, switch, or exit control", () => {
  assert.match(preview, /\["\/", "Homepage"\]/);
  assert.match(preview, /CityScroll Data Hub/);
  assert.match(preview, /intent=general#fbmessage/);
  assert.match(preview, /a\.skip/);
  assert.match(preview, /skip\.after\(nav\)/);
  assert.doesNotMatch(preview, /\["\/start\/"|cityscroll_start_preview|Exit preview|start-toggle|start-feedback|location\.assign\("\/"\)/);
});

test("About keeps feedback, research questions, and beta signup on the same form", () => {
  for (const category of ["bug", "feature", "general", "inquiry", "beta"]) {
    assert.match(about, new RegExp(`data-cat="${category}"`));
  }
  assert.match(about, /href="\/privacy"/);
  assert.match(about, /"\/feedback"/);
  assert.match(about, /feedbackPayload\(category,message,email\)/);
  assert.deepEqual(FEEDBACK_CATEGORIES, ["bug", "feature", "general", "inquiry", "beta"]);
});

test("edge notice renders configured external documents bridge when a bid packet was read", () => {
  const parksHtml = renderEdgeNotice(
    {
      request_id: "20261015010",
      short_title: "Maintenance and Repair of Automated Logic WebCTRL and Carrier",
      agency_name: "Parks and Recreation",
      type_of_notice_description: "Solicitation",
      section_name: "Procurement",
      start_date: "2026-10-21",
      due_date: "2026-11-09T14:00:00.000",
    },
    "20261015010",
    null,
    null,
    {
      now: new Date("2026-12-09T17:00:00Z"),
      procurementDocumentDigest: { documents_read: 1 },
      externalBridge: {
        label: "Partner Tool",
        basePath: "/partner/",
        noticeDocsHrefTemplate: "/partner/documents?id=notice:{request_id}",
        noticeDocsLabel: "Open cited clauses in Partner Tool →",
      },
    },
  );
  assert.match(parksHtml, /data-notice-bid-docs="1"/);
  assert.match(parksHtml, /Bid packet read:/);
  assert.match(parksHtml, /\/partner\/documents\?id=notice:20261015010|\/partner\/documents\?id=notice%3A20261015010/);

  const unbridgedHtml = renderEdgeNotice(
    {
      request_id: "20261015010",
      short_title: "Maintenance and Repair of Automated Logic WebCTRL and Carrier",
      agency_name: "Parks and Recreation",
      type_of_notice_description: "Solicitation",
      section_name: "Procurement",
      start_date: "2026-10-21",
      due_date: "2026-11-09T14:00:00.000",
    },
    "20261015010",
    null,
    null,
    {
      now: new Date("2026-12-09T17:00:00Z"),
      procurementDocumentDigest: { documents_read: 1 },
    },
  );
  assert.match(unbridgedHtml, /data-notice-bid-docs="1"/);
  assert.match(unbridgedHtml, /data-external-bridge-slot="notice-docs"/);

  const unreadHtml = renderEdgeNotice(
    {
      request_id: "20260623056",
      short_title: "Douglass I & II",
      agency_name: "Housing Authority",
      type_of_notice_description: "Solicitation",
      section_name: "Procurement",
      start_date: "2026-06-30",
      due_date: "2026-08-13T14:00:00.000",
    },
    "20260623056",
    null,
    null,
    { now: new Date("2026-12-09T17:00:00Z") },
  );
  assert.doesNotMatch(unreadHtml, /data-notice-bid-docs/);
});
