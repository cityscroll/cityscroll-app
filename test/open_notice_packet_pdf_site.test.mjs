// Bid-packet PDF work sites bridged into open-notice bidder_geography.
// Run: node --test test/open_notice_packet_pdf_site.test.mjs
//
// Packet digests here are synthetic; the batch fixture binds them to captured notice ids.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  BIDDER_GEOGRAPHY_BASES,
  BIDDER_GEOGRAPHY_BOROUGHS,
  OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA,
  attachOpenNoticeBidderGeography,
  buildBidderGeography,
} from "../site/open_notice_bidder_geography.mjs";
import {
  BIDDER_GEOGRAPHY_PRECEDENCE,
  PACKET_PDF_SITE_RULE_VERSION,
  PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA,
  applyPacketPdfSites,
  packetPdfSiteCandidate,
  packetSiteDigestsFromManifest,
  resolveBidderGeography,
  selectBidderGeography,
} from "../tools/lib/open_notice_packet_pdf_site.mjs";
import { buildAll, readPacketSiteDigests } from "../tools/build_batch_precompute_snapshots.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const NOW = new Date("2026-11-17T11:30:00.000Z");
const AS_OF = "2026-11-17";
const REF = "https://example.test/packets/cr-20260101001.pdf#page=2";

// [packet label form (with a trailing borough name), notice-text stoplist form]
const HQ_BID_DROP_ADDRESSES = [
  ["1 Centre Street, New York, Manhattan, NY 10007", "1 Centre Street, New York, NY 10007"],
  ["30-30 Thomson Avenue, Long Island City, Queens, NY 11101", "30-30 Thomson Avenue, L.I.C., NY 11101"],
  ["59-17 Junction Boulevard, Flushing, Queens, NY 11373", "59-17 Junction Boulevard, Flushing, NY 11373"],
  ["255 Greenwich Street, New York, Manhattan, NY 10007", "255 Greenwich Street, New York, NY 10007"],
  ["125 Worth Street, Manhattan, NY 10013", "125 Worth Street, New York, NY 10013"],
  ["50 Water Street, New York, Manhattan, NY 10004", "50 Water Street, New York, NY 10004"],
  ["42-09 28th Street, Long Island City, Queens, NY 11101", "42-09 28th Street, Long Island City, NY 11101"],
  ["96-05 Horace Harding Expressway, Corona, Queens, NY 11368", "96-05 Horace Harding Expressway, Flushing, NY 11368"],
];

function digest(boroughs, label, sourceRef = REF) {
  return { work_site_boroughs: boroughs, work_site_label: label, work_site_source_ref: sourceRef };
}

// One trigger per basis, each naming a distinct borough set so the winner is visible.
const TRIGGERS = {
  exact_site: {
    workSites: [{ address: "90 Church Street, New York, NY 10007", borough: "Manhattan" }],
    boroughs: ["Manhattan"],
  },
  packet_pdf_site: {
    packetDigest: digest(["Staten Island"], "Project location: 1000 Richmond Terrace, Staten Island, NY."),
    boroughs: ["Staten Island"],
  },
  named_borough: { title: "Roof repairs in Queens", boroughs: ["Queens"] },
  agency_or_code: { agency: "Brooklyn Bridge Park", boroughs: ["Brooklyn"] },
  facility_gazetteer: { description: "<p>Elevator work at Lincoln Hospital.</p>", boroughs: ["Bronx"] },
  citywide_scope: { description: "<p>Services at various locations.</p>", boroughs: [...BIDDER_GEOGRAPHY_BOROUGHS] },
  unspecified: { boroughs: [] },
};

function inputFor(bases) {
  const notice = { request_id: "20260101001", agency_name: "Department of Example", short_title: "General services" };
  const descriptions = [];
  const input = { notice, workSites: [], packetDigest: null };
  for (const basis of bases) {
    const trigger = TRIGGERS[basis];
    if (trigger.workSites) input.workSites = trigger.workSites;
    if (trigger.packetDigest) input.packetDigest = trigger.packetDigest;
    if (trigger.title) notice.short_title = trigger.title;
    if (trigger.agency) notice.agency_name = trigger.agency;
    if (trigger.description) descriptions.push(trigger.description);
  }
  if (descriptions.length) notice.additional_description_1 = descriptions.join("");
  return input;
}

/* ---- precedence ---------------------------------------------------------------------------- */

test("precedence is exactly exact_site > packet_pdf_site > named_borough > agency_or_code > facility_gazetteer > citywide_scope > unspecified", () => {
  assert.deepEqual(BIDDER_GEOGRAPHY_PRECEDENCE, [
    "exact_site",
    "packet_pdf_site",
    "named_borough",
    "agency_or_code",
    "facility_gazetteer",
    "citywide_scope",
    "unspecified",
  ]);
  assert.deepEqual([...BIDDER_GEOGRAPHY_PRECEDENCE].sort(), [...BIDDER_GEOGRAPHY_BASES].sort());
});

for (const basis of BIDDER_GEOGRAPHY_PRECEDENCE) {
  test(`trigger for ${basis} classifies alone as ${basis}`, () => {
    const result = resolveBidderGeography(inputFor([basis]));
    assert.equal(result.basis, basis);
    assert.deepEqual(result.service_boroughs, TRIGGERS[basis].boroughs);
  });
}

for (let high = 0; high < BIDDER_GEOGRAPHY_PRECEDENCE.length; high += 1) {
  for (let low = high + 1; low < BIDDER_GEOGRAPHY_PRECEDENCE.length; low += 1) {
    const winner = BIDDER_GEOGRAPHY_PRECEDENCE[high];
    const loser = BIDDER_GEOGRAPHY_PRECEDENCE[low];
    test(`${winner} beats ${loser}`, () => {
      const result = resolveBidderGeography(inputFor([loser, winner]));
      assert.equal(result.basis, winner);
      assert.deepEqual(result.service_boroughs, TRIGGERS[winner].boroughs);
      assert.deepEqual(resolveBidderGeography(inputFor([winner, loser])), result, "input order is irrelevant");
    });
  }
}

test("selectBidderGeography ranks any candidate list by precedence and refuses unknown bases", () => {
  const make = (basis) => ({ basis, service_boroughs: [], is_citywide: false, evidence: "" });
  const all = BIDDER_GEOGRAPHY_PRECEDENCE.map(make);
  assert.equal(selectBidderGeography([...all].reverse()).basis, "exact_site");
  assert.equal(selectBidderGeography([null, make("unspecified"), make("packet_pdf_site")]).basis, "packet_pdf_site");
  assert.equal(selectBidderGeography([]), null);
  assert.throws(() => selectBidderGeography([make("vendor_address")]), /unknown basis vendor_address/);
});

/* ---- packet candidate ---------------------------------------------------------------------- */

test("an accepted packet site keeps its label as evidence and its page reference as source_ref", () => {
  const { status, result } = packetPdfSiteCandidate(
    digest(["Brooklyn", "Queens"], "Location of work: Newtown Creek bulkheads in Brooklyn and Queens."),
  );
  assert.equal(status, "accepted");
  assert.deepEqual(result, {
    service_boroughs: ["Brooklyn", "Queens"],
    is_citywide: false,
    basis: "packet_pdf_site",
    evidence: "Bid packet work site: Location of work: Newtown Creek bulkheads in Brooklyn and Queens.",
    source_ref: REF,
  });
});

test("empty or partial packet digests fall through cleanly", () => {
  for (const value of [
    null,
    undefined,
    "notice:20260101001",
    {},
  ]) {
    assert.equal(packetPdfSiteCandidate(value).result, null);
  }
  for (const value of [
    digest(null, null, null),
    digest([], "Project location: Gilboa Dam, Schoharie County."),
    digest(["Queens"], "", REF),
    digest(["Queens"], "Project location: Queens.", ""),
    digest(["Queens"], "Project location: Queens.", null),
    digest(["Long Island"], "Project location: Long Island."),
  ]) {
    assert.equal(packetPdfSiteCandidate(value).status, "no_site");
  }
  const named = resolveBidderGeography({
    notice: { request_id: "20260101001", short_title: "Roof repairs in Queens" },
    packetDigest: digest([], ""),
  });
  assert.equal(named.basis, "named_borough");
  const none = resolveBidderGeography({ notice: { request_id: "20260101001", short_title: "General services" }, packetDigest: digest([], "") });
  assert.deepEqual(none, { service_boroughs: [], is_citywide: false, basis: "unspecified", evidence: "" });
});

for (const [address, noticeForm] of HQ_BID_DROP_ADDRESSES) {
  test(`HQ / bid-drop address never leaks via packet_pdf_site: ${address}`, () => {
    const hq = digest(["Manhattan", "Queens"], `Project location: ${address}.`);
    assert.equal(packetPdfSiteCandidate(hq).status, "rejected_hq_or_bid_drop");
    // Falls to the next lower verified basis: a named borough in the notice title.
    const lower = resolveBidderGeography({
      notice: { request_id: "20260101001", short_title: "Elevator repairs in Staten Island" },
      packetDigest: hq,
    });
    assert.equal(lower.basis, "named_borough");
    assert.deepEqual(lower.service_boroughs, ["Staten Island"]);
    // And to unspecified when the notice text names nothing.
    const none = resolveBidderGeography({ notice: { request_id: "20260101001", short_title: "General services" }, packetDigest: hq });
    assert.equal(none.basis, "unspecified");
    // The notice-text stoplist names the same HQ address.
    assert.equal(
      buildBidderGeography({ notice: { short_title: "", description: `Work is located at ${noticeForm}.` } }).basis,
      "unspecified",
    );
  });
}

test("submission, pickup, meeting and contact boilerplate is rejected as a packet site", () => {
  for (const label of [
    "Work site: bids must be delivered to the agency contracts office in Manhattan.",
    "Project location: bid opening will be held in Brooklyn.",
    "Work site visit: a pre-bid conference will be held at the project location in Queens.",
    "Project location: hand-deliver proposals to the Bronx borough office.",
    "Project location: plans may be picked up in Staten Island; pick-up hours apply.",
    "Work site: contact the project manager in Queens.",
    "Project location: agency headquarters, Brooklyn.",
    "Project location: mailing address 10 Main Street, Queens.",
  ]) {
    assert.equal(packetPdfSiteCandidate(digest(["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island"], label)).status,
      "rejected_hq_or_bid_drop", label);
  }
});

test("a packet borough not named in the label is dropped; none named fails closed", () => {
  const partial = packetPdfSiteCandidate(digest(["Bronx", "Queens"], "Project location: 85-15 Main Street, Queens."));
  assert.equal(partial.status, "accepted");
  assert.deepEqual(partial.result.service_boroughs, ["Queens"]);
  const unnamed = digest(["Brooklyn"], "Work will be performed at various locations listed in Schedule A.");
  assert.equal(packetPdfSiteCandidate(unnamed).status, "rejected_uncorroborated");
  const fallthrough = resolveBidderGeography({
    notice: { request_id: "20260101001", agency_name: "Brooklyn Navy Yard Development Corp.", short_title: "On-Call Services" },
    packetDigest: unnamed,
  });
  assert.equal(fallthrough.basis, "agency_or_code");
});

test("packet evidence scrubs contacts and stays within the 180-character evidence bound", () => {
  const long = `Project location: 120 Broadway, Manhattan, phone 212-555-0100 ${"x ".repeat(120)}`;
  const { result } = packetPdfSiteCandidate(digest(["Manhattan"], long));
  assert.ok(result.evidence.length <= 180);
  assert.equal(result.evidence.includes("555-0100"), false);
  assert.match(result.evidence, /\[phone removed\]/);
});

/* ---- coverage ------------------------------------------------------------------------------ */

function noticeRows() {
  return [
    { request_id: "20260101001", agency_name: "Department of Example", short_title: "General services" },
    { request_id: "20260101002", agency_name: "Department of Example", short_title: "Roof repairs in Queens" },
    {
      request_id: "20260101003",
      agency_name: "Department of Example",
      short_title: "General services",
      work_sites: [{ address: "90 Church Street, New York, NY 10007", borough: "Manhattan" }],
    },
    { request_id: "20260101004", agency_name: "Department of Example", short_title: "General services" },
    { request_id: "20260101005", agency_name: "Department of Example", short_title: "General services" },
  ];
}

test("coverage counts the packet contribution, the net gain and every rejection", () => {
  const base = attachOpenNoticeBidderGeography(noticeRows(), { asOf: AS_OF });
  const bridged = applyPacketPdfSites(base, {
    generatedAt: "2026-11-17T06:00:00.000Z",
    subjectDigests: {
      "notice:20260101001": digest(["Bronx"], "Project location: 851 Grand Concourse, Bronx."),
      "notice:20260101002": digest(["Queens"], "Project location: 85-15 Main Street, Queens."),
      "notice:20260101003": digest(["Brooklyn"], "Project location: 360 Adams Street, Brooklyn."),
      "notice:20260101004": digest(["Manhattan"], "Project location: 1 Centre Street, New York, NY 10007."),
      "notice:20260101005": digest(null, null, null),
      "notice:20269999999": digest(["Queens"], "Project location: Queens."),
    },
  });
  const coverage = bridged.coverage;
  assert.equal(coverage.schema, OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA);
  assert.equal(coverage.rule_version, PACKET_PDF_SITE_RULE_VERSION);
  assert.deepEqual(coverage.precedence, [...BIDDER_GEOGRAPHY_PRECEDENCE]);
  assert.deepEqual(Object.keys(coverage.by_basis), [...BIDDER_GEOGRAPHY_PRECEDENCE]);
  assert.deepEqual(coverage.by_basis, {
    exact_site: 1,
    packet_pdf_site: 2,
    named_borough: 0,
    agency_or_code: 0,
    facility_gazetteer: 0,
    citywide_scope: 0,
    unspecified: 2,
  });
  assert.equal(coverage.available, 3);
  assert.equal(coverage.missing, 2);
  assert.deepEqual(coverage.packet_pdf_site, {
    source: "procurement_documents.subject_digests",
    served_path: "data/procurement_documents.json",
    state: "measured",
    unavailable_reason: null,
    digests_generated_at: "2026-11-17T06:00:00.000Z",
    release_id: null,
    manifest_sha256: null,
    notices_with_digest: 5,
    notices_with_packet_site: 4,
    contributed: 2,
    net_gain: 1,
    outranked_by_exact_site: 1,
    rejected_hq_or_bid_drop: 1,
    rejected_uncorroborated: 0,
    displaced_by_basis: {
      named_borough: 1,
      agency_or_code: 0,
      facility_gazetteer: 0,
      citywide_scope: 0,
      unspecified: 1,
    },
  });
  assert.equal(coverage.available - base.coverage.available, coverage.packet_pdf_site.net_gain);
  const byId = Object.fromEntries(bridged.notices.map((row) => [row.request_id, row.bidder_geography]));
  assert.equal(byId["20260101001"].basis, "packet_pdf_site");
  assert.equal(byId["20260101002"].basis, "packet_pdf_site");
  assert.equal(byId["20260101003"].basis, "exact_site");
  assert.equal(byId["20260101004"].basis, "unspecified");
  assert.equal(byId["20260101005"].basis, "unspecified");
  // Unchanged notices keep their identity; nothing else on the row moves.
  assert.equal(bridged.notices[2], base.notices[2]);
});

test("without a document manifest the notice-text projection publishes with a stated reason", () => {
  const base = attachOpenNoticeBidderGeography(noticeRows(), { asOf: AS_OF });
  const bridged = applyPacketPdfSites(base, packetSiteDigestsFromManifest(null));
  assert.equal(bridged.coverage.available, base.coverage.available);
  assert.equal(bridged.coverage.packet_pdf_site.state, "unavailable");
  assert.equal(bridged.coverage.packet_pdf_site.unavailable_reason, "procurement_documents_unavailable");
  assert.equal(bridged.coverage.packet_pdf_site.contributed, 0);
  assert.equal(bridged.coverage.packet_pdf_site.net_gain, 0);
  assert.deepEqual(bridged.notices.map((row) => row.bidder_geography), base.notices.map((row) => row.bidder_geography));
});

test("manifest reader accepts only the procurement read-model schema and never throws", () => {
  assert.equal(packetSiteDigestsFromManifest({ schema: "other", subject_digests: {} }).unavailableReason, "procurement_documents_invalid");
  assert.equal(packetSiteDigestsFromManifest({ schema: PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA }).unavailableReason, "procurement_documents_invalid");
  assert.equal(packetSiteDigestsFromManifest({ schema: PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA, subject_digests: [] }).unavailableReason, "procurement_documents_invalid");
  const ok = packetSiteDigestsFromManifest({
    schema: PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA,
    generated_at: "2026-11-17T06:00:00.000Z",
    subject_digests: { "notice:20260101001": {} },
  });
  assert.equal(ok.unavailableReason, null);
  assert.equal(ok.generatedAt, "2026-11-17T06:00:00.000Z");
});

test("the builder reads a named local manifest without a fetch, and classifies absent and broken files", async () => {
  await withTempDir("packet-site-manifest", async (dir) => {
    assert.equal((await readPacketSiteDigests(path.join(dir, "missing.json"))).unavailableReason, "procurement_documents_unavailable");
    const broken = path.join(dir, "broken.json");
    writeFileSync(broken, "{not json");
    assert.equal((await readPacketSiteDigests(broken)).unavailableReason, "procurement_documents_invalid");
    const built = await buildAll({
      fixture: true,
      now: NOW,
      moneyOpenSolicitationsOnly: true,
      log: () => {},
      procurementDocumentsPath: path.join(dir, "missing.json"),
    });
    const coverage = built.money_open_solicitations.bidder_geography_coverage;
    assert.equal(coverage.packet_pdf_site.state, "unavailable");
    assert.equal(coverage.by_basis.packet_pdf_site, 0);
    assert.equal(coverage.available, 82);
  });
});

/* ---- batch fixture ------------------------------------------------------------------------- */

test("batch fixture: packet sites contribute 4 notices and a net gain of 2 across 194 open notices", async () => {
  const built = await buildAll({ fixture: true, now: NOW, moneyOpenSolicitationsOnly: true, log: () => {} });
  const snap = built.money_open_solicitations;
  const coverage = snap.bidder_geography_coverage;
  assert.equal(coverage.open_notices, 194);
  assert.deepEqual(coverage.by_basis, {
    exact_site: 6,
    packet_pdf_site: 4,
    named_borough: 22,
    agency_or_code: 5,
    facility_gazetteer: 12,
    citywide_scope: 35,
    unspecified: 110,
  });
  assert.equal(coverage.available, 84);
  assert.equal(coverage.packet_pdf_site.contributed, 4);
  assert.equal(coverage.packet_pdf_site.net_gain, 2);
  assert.equal(coverage.packet_pdf_site.outranked_by_exact_site, 1);
  assert.equal(coverage.packet_pdf_site.rejected_hq_or_bid_drop, 2);
  assert.equal(coverage.packet_pdf_site.rejected_uncorroborated, 1);
  const byId = Object.fromEntries(snap.notices.map((row) => [row.request_id, row.bidder_geography]));
  assert.equal(byId["20260514019"].basis, "exact_site", "a resolved exact site outranks the packet");
  assert.equal(byId["20260421016"].basis, "unspecified", "the 1 Centre Street packet label is an agency HQ");
  assert.equal(byId["20261015017"].basis, "unspecified", "bid-drop packet label fails closed");
  assert.equal(byId["20261026019"].basis, "unspecified", "uncorroborated packet borough fails closed");
  assert.deepEqual(byId["20261027026"].service_boroughs, ["Queens"], "packet narrows a broader named borough");
  for (const row of snap.notices) {
    if (row.bidder_geography.basis !== "packet_pdf_site") continue;
    assert.match(row.bidder_geography.source_ref, /^https:\/\/example\.test\/packets\/cr-\d{11}\.pdf#page=\d+$/);
  }
});
