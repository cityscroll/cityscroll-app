import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { buildBrowseView, renderBrowseCiteRow, renderBrowseView } from "../site/browse_view.mjs";
import { asOfFilterCanNarrow } from "../site/civic_time_ledger.mjs";
import {
  CITE_AS_OF_TARGET,
  buildCitationText,
  citeAsOfHref,
  renderCiteOrReproduceRow,
} from "../site/cite_or_reproduce.mjs";
import { copyCitation } from "../site/cite_or_reproduce_client.mjs";
import { renderExamDocument } from "../site/exam_document.mjs";
import { buildLandProjectDocumentView, renderLandProjectDocument } from "../site/land_project_document.mjs";
import { renderNoticeCiteRow } from "../site/notice_reader_head.mjs";
import { renderEdgeNotice } from "../site/pages_edge.mjs";
import { renderNoticeClientActionRegions } from "../site/research_discovery.mjs";
import { RESEARCH_REPLAY_QUERY_SCHEMA, replayResearchQuery, researchReplayReceipt } from "../site/research_replay.mjs";
import { renderVendorCapabilityPage } from "../site/vendor_capability_page.mjs";
import { buildVendorDocumentView } from "../site/vendor_document.mjs";
import { datasetsText, partitionTexts } from "./fixtures/research_replay/partitions.mjs";

// Pinned clock and inputs: a row trimmed from a published City Record notice,
// the notice mirror's retrieval stamp, and the replay fixture's pinned release.
const NOW = new Date("2026-12-02T03:00:00Z");
const NOTICE = Object.freeze({
  request_id: "20261028024",
  start_date: "2026-10-28T00:00:00.000",
  agency_name: "Landmarks Preservation Commission",
  type_of_notice_description: "Public Hearing",
  short_title: "Public hearing on landmark designations",
  section_name: "Public Hearings and Meetings",
  additional_description_1: "<p>The commission will hold a public hearing.</p>",
});
const RETRIEVED = "2026-10-29T06:12:00Z";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const row = (html) => {
  const match = html.match(/<section class="cite-reproduce[^"]*" data-cite-reproduce="1"[\s\S]*?<\/section>/);
  assert.ok(match, "the Cite or reproduce row is present");
  return match[0];
};
const citation = (html) => {
  const value = row(html).match(/data-citation="([^"]*)"/)?.[1];
  assert.ok(value, "Copy citation carries its text");
  return value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
};
// The page's receipt comes from the existing replay; no second query mechanism.
function citeQueryReceipt({ dataset, query, partitionTexts, sha256: digest, path = null }) {
  const replay = replayResearchQuery(dataset, query, partitionTexts, { sha256: digest });
  return replay.ok ? researchReplayReceipt(replay, { path, sha256: digest }) : null;
}
const controls = (html) => [...row(html).matchAll(/data-cite-control="([a-z-]+)"/g)].map((match) => match[1]);

function procurementReceipt() {
  const entry = JSON.parse(datasetsText()).datasets[1];
  const release = entry.releases[0];
  const all = partitionTexts();
  const texts = Object.fromEntries(release.partitions.map((partition) => [partition.partition_id, all[partition.partition_id]]));
  const query = {
    schema: RESEARCH_REPLAY_QUERY_SCHEMA,
    dataset_id: entry.dataset_id,
    release_id: release.release_id,
    release_digest: release.release_digest,
    grain: "award",
    relation: { family: "class_awarded", direction: "out" },
    clocks: { as_of: "2026-10-31", known_as_of: "2026-10-31" },
    filters: [{ field: "industry", op: "eq", value: "Construction Services" }],
  };
  return { entry, texts, receipt: citeQueryReceipt({ dataset: entry, query, partitionTexts: texts, sha256, path: "/browse/contracts/" }) };
}

test("notice: the row sits in the foot and its citation names the source, the release and both dates", () => {
  const html = renderEdgeNotice(NOTICE, NOTICE.request_id, null, null, { titleElement: "h1", now: NOW, retrievedAt: RETRIEVED });
  const foot = html.match(/<footer class="notice-foot"[\s\S]*?<\/footer>/)?.[0] || "";
  assert.match(foot, /data-cite-reproduce="1"/, "the row is inside the notice foot container");
  const text = citation(html);
  assert.match(text, /^Public hearing on landmark designations\./);
  assert.match(text, /Source: The City Record \(https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20261028024\)\./);
  assert.match(text, /Data release: NYC Open Data, City Record Online \(dg92-zbpx\)\./);
  assert.match(text, /Record date: Oct 28, 2026\./);
  assert.match(text, /Retrieved Oct 29, 2026\./);
  assert.match(text, /https:\/\/cityscroll\.org\/notices\/20261028024$/);
  // Notices have no query receipt and no as-of read of their own.
  assert.deepEqual(controls(html), ["citation"]);
  // Copy link and Print are quiet controls in the row, not in More tools.
  const secondary = row(html).match(/data-cite-secondary="1"[\s\S]*$/)[0];
  assert.match(secondary, /data-object-copy="1"[^>]*>Copy link</);
  assert.match(secondary, /data-object-print="1"[^>]*>Print \/ save PDF</);
  const moreTools = foot.match(/<details[\s\S]*?<\/details>/)?.[0] || "";
  assert.doesNotMatch(moreTools, /Copy link|data-object-print/);
});

test("notice: a mirror that does not report when it took the row leaves the retrieval date out", () => {
  const text = citation(renderEdgeNotice(NOTICE, NOTICE.request_id, null, null, { titleElement: "h1", now: NOW }));
  assert.doesNotMatch(text, /Retrieved/);
  assert.match(text, /Record date: Oct 28, 2026\./);
});

test("notice: the browser route composes the same citation as the edge", () => {
  const edge = citation(renderEdgeNotice(NOTICE, NOTICE.request_id, null, null, { titleElement: "h1", now: NOW, retrievedAt: RETRIEVED }));
  const client = renderNoticeClientActionRegions({ ...NOTICE, retrieved_at: RETRIEVED }, "https://cityscroll.org/notices/20261028024", {
    resolveAgencyIdentity: () => ({ matched: false }),
    qrButtonHTML: () => `<button type="button" id="nqr">QR</button>`,
    pinBtn: () => "",
    cleanText: (value) => String(value || ""),
    fdate: () => "Oct 28, 2026",
    renderCiteRow: ({ secondaryHtml, translate }) => renderNoticeCiteRow({
      row: { ...NOTICE, retrieved_at: RETRIEVED },
      id: NOTICE.request_id,
      sourceHref: `https://a856-cityrecord.nyc.gov/RequestDetail/${NOTICE.request_id}`,
      secondaryHtml,
      translate,
    }),
    translate: (key) => key,
  });
  assert.equal(citation(client), edge);
  const secondary = row(client).match(/data-cite-secondary="1"[\s\S]*$/)[0];
  for (const id of ["ncopy", "nprint", "nxlsx"]) assert.match(secondary, new RegExp(`id="${id}"`));
});

test("exam: the row is at the foot and the utility buttons left the top of the page", () => {
  const html = renderExamDocument({
    exam_number: "6001",
    title: "Police Officer",
    agency: "Police Department",
    notice_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/noes/202606001000.pdf",
    application_url: "https://a856-exams.nyc.gov/",
    eligibility: "open",
  }, { today: "2026-12-01", retrievedDate: "2026-11-30T06:00:00Z" });
  const main = html.match(/<main[\s\S]*<\/main>/)[0];
  assert.ok(main.trim().endsWith(`${row(html)}\n</main>`), "the row closes <main>");
  const beforeRow = main.slice(0, main.indexOf("data-cite-reproduce"));
  assert.doesNotMatch(beforeRow, /data-exam-copy|data-exam-print|data-exam-export/);
  assert.match(row(html), /data-exam-copy[\s\S]*data-exam-print[\s\S]*data-exam-export="json"[\s\S]*data-exam-export="xlsx"/);
  const text = citation(html);
  assert.match(text, /Source: NYC Department of Citywide Administrative Services \(DCAS\), notice of examination/);
  assert.match(text, /Retrieved Nov 30, 2026\./);
  assert.deepEqual(controls(html), ["citation"]);
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
  assert.match(html, /src="\/cite_or_reproduce_client\.mjs"/);
});

test("land-use project: the row is at the foot and offers only the controls it can honour", () => {
  const view = buildLandProjectDocumentView("P2026M0001", {
    defaultUlurp: { projects: [{ project_id: "P2026M0001", project_name: "125th Street Rezoning", borough: "Manhattan" }] },
  });
  const html = renderLandProjectDocument(view);
  assert.match(citation(html), /^125th Street Rezoning\. Source: NYC Zoning Application Portal \(ZAP\)/);
  assert.deepEqual(controls(html), ["citation"]);
  assert.match(html, /cite_or_reproduce_client\.mjs/);
});

test("vendor: the row is at the foot of the vendor page", () => {
  const contracts = JSON.parse(readFileSync(new URL("./fixtures/vendor_document/abm_contracts_browse.json", import.meta.url), "utf8"));
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", contracts));
  const text = citation(html);
  assert.match(text, /^ABM INDUSTRY GROUPS LLC\. Source: City Record award notices/);
  assert.match(text, /Retrieved [A-Z][a-z]{2} \d{1,2}, \d{4}\./);
  assert.deepEqual(controls(html), ["citation"]);
});

test("filtered list: the row is at the foot and cites the list, its filters, the data file and its day", () => {
  const view = buildBrowseView("rules", { rows: [], generated_at: "2026-11-30T06:00:00Z" }, new URLSearchParams("agency=buildings"));
  const html = renderBrowseView(view);
  assert.ok(html.endsWith(`${row(html)}</div>`), "the row is the last part of the list");
  const text = citation(html);
  assert.match(text, /^Rules: 0 records \(agency=buildings\)\./);
  assert.match(text, /Source: City Record · NYC Rules\./);
  assert.match(text, /Data release: https:\/\/cityscroll\.org\/data\/rules_domain_observations\.json\./);
  assert.match(text, /Retrieved Nov 30, 2026\./);
  assert.match(text, /https:\/\/cityscroll\.org\/browse\/rules\/\?agency=buildings$/);
  // No receipt for this population and no as-of read for lists.
  assert.deepEqual(controls(html), ["citation"]);
});

test("Download the query appears only with a receipt, and the download replays to the same population", () => {
  const { entry, texts, receipt } = procurementReceipt();
  assert.ok(receipt, "the pinned fixture query replays");
  const view = buildBrowseView("rules", { rows: [], generated_at: "2026-11-30T06:00:00Z" }, new URLSearchParams("agency=buildings"), { queryReceipt: receipt });
  const html = renderBrowseCiteRow(view);
  assert.deepEqual(controls(html), ["citation", "query"]);
  const href = html.match(/data-cite-control="query" download="([^"]+)" href="([^"]+)"/);
  assert.ok(href);
  assert.match(href[1], /^procurement_class_awards-[a-f0-9]{12}\.json$/);
  const downloaded = JSON.parse(decodeURIComponent(href[2].replace(/&amp;/g, "&").replace(/^data:application\/json;charset=utf-8,/, "")));
  const replay = replayResearchQuery(entry, downloaded.query, texts, { sha256 });
  assert.equal(replay.ok, true, replay.reason);
  assert.equal(replay.member_ids.length, downloaded.members.count);
  assert.equal(replay.member_ids_digest, downloaded.members.ids_digest);
  assert.deepEqual(replay.member_ids, downloaded.members.ids);
  // A query the release cannot answer yields no receipt, so no control.
  const refused = citeQueryReceipt({ dataset: entry, query: { ...downloaded.query, release_id: "20200101T000000Z-000000000000" }, partitionTexts: texts, sha256 });
  assert.equal(refused, null);
  assert.deepEqual(controls(renderCiteOrReproduceRow({ citation: "A list.", receipt: refused })), ["citation"]);
});

test("View as of another date appears only for a record type whose dated records can narrow", () => {
  const narrowing = { kind: "parcel", sections: { sales: { items: [{ date: "2024-01-02" }, { date: "2025-03-04" }] } } };
  const href = citeAsOfHref({ path: "/parcels/1000750001/", canNarrow: asOfFilterCanNarrow(narrowing) });
  assert.equal(href, `/parcels/1000750001/#${CITE_AS_OF_TARGET}`);
  assert.deepEqual(controls(renderCiteOrReproduceRow({ citation: "A parcel.", asOfHrefValue: href })), ["citation", "as-of"]);
  // One dated record cannot narrow; an unsupported record type has no as-of read.
  assert.equal(citeAsOfHref({ path: "/parcels/1/", canNarrow: asOfFilterCanNarrow({ kind: "parcel", sections: { sales: { items: [{ date: "2024-01-02" }] } } }) }), null);
  assert.equal(citeAsOfHref({ path: "/exams/6001/", canNarrow: asOfFilterCanNarrow({ kind: "exam", sections: narrowing.sections }) }), null);
  assert.deepEqual(controls(renderCiteOrReproduceRow({ citation: "A parcel.", asOfHrefValue: null })), ["citation"]);
});

test("a missing date or release is left out, never written as zero or guessed", () => {
  const text = buildCitationText({ name: "A record", source: "A publisher", url: "/x/" });
  assert.equal(text, "A record. Source: A publisher. https://cityscroll.org/x/");
  assert.equal(buildCitationText({ name: "A record", recordDate: "not a date" }), "A record.");
  assert.equal(renderCiteOrReproduceRow({ citation: "" }), "");
});

test("Copy citation copies the text and says so", async () => {
  let copied = null;
  const status = { textContent: "" };
  const button = {
    getAttribute: (name) => ({ "data-citation": "A record. Source: A publisher.", "data-cite-copied": "Citation copied" })[name] ?? null,
    closest: () => ({ querySelector: () => status }),
  };
  assert.equal(await copyCitation(button, { copy: async (text) => { copied = text; return true; } }), true);
  assert.equal(copied, "A record. Source: A publisher.");
  assert.equal(status.textContent, "Citation copied");
});

// Parcel and agency documents read warehouse products that are not in every
// checkout; where they are present the same row contract holds.
const CROSS_DOMAIN = new URL("../site/data/property_cross_domain_lookup.json", import.meta.url);
test("parcel: the row is at the foot with Copy link, Print and both downloads", { skip: !existsSync(CROSS_DOMAIN) && "parcel lookup not materialized in this checkout" }, async () => {
  const { buildParcelBiographyView, renderComposedObjectDocument } = await import("../site/composed_object_documents.mjs");
  const crossDomain = JSON.parse(readFileSync(CROSS_DOMAIN, "utf8"));
  const taxLien = JSON.parse(readFileSync(new URL("./fixtures/parcel_lookups/tax_lien_sale_bbl.fixture.json", import.meta.url), "utf8"));
  const cofo = JSON.parse(readFileSync(new URL("./fixtures/parcel_lookups/dob_cofo_lookup.fixture.json", import.meta.url), "utf8"));
  const bbl = Object.keys(crossDomain.by_bbl || {})[0];
  const html = renderComposedObjectDocument(buildParcelBiographyView({ bbl, crossDomain, taxLien, cofo }));
  const main = html.match(/<main[\s\S]*<\/main>/)[0];
  assert.doesNotMatch(main.slice(0, main.indexOf("data-cite-reproduce")), /data-object-copy|data-object-print|data-object-export/);
  assert.match(row(html), /data-object-copy[\s\S]*data-object-print[\s\S]*data-object-export="json"[\s\S]*data-object-export="xlsx"/);
});

const AGENCY_PUBLICATION = new URL("../site/data/agency_entity_publication.json", import.meta.url);
test("agency: the agency document module carries the row", { skip: !existsSync(AGENCY_PUBLICATION) && "agency publication not materialized in this checkout" }, async () => {
  const source = readFileSync(new URL("../site/agency_constellation.mjs", import.meta.url), "utf8");
  assert.match(source, /renderCiteOrReproduce\(/);
  assert.match(source, /citeAsOfHref\(\{ path: view\.path, canNarrow: showAsOf \}\)/);
  await import("../site/agency_constellation.mjs");
});
