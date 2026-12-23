/**
 * An addendum that states a day and no time publishes `local: "2026-12-02"`.
 * One test for each reader of an event's `local`, or of the digest that carries it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { projectContractSizeSignals } from "../site/contract_size_signals.mjs";
import { renderEdgeNotice } from "../site/pages_edge.mjs";
import { packetPdfSiteCandidate } from "../tools/lib/open_notice_packet_pdf_site.mjs";
import { readProcurementDocumentPublication } from "../tools/publish_procurement_documents.mjs";
import { buildSubjectDigest, stageMergedProcurementPublication } from "../tools/refresh_open_procurement_documents.mjs";
import { extractTier2VerifiedFromPages } from "../warehouse/lib/tier2_document_facts.mjs";
import { contractSizeSignalLookupsFromArtifacts } from "../worker/src/search.mjs";

const DAY = "2026-12-02";
const row = (label, local, type = "questions_deadline") => ({
  document_id: label,
  label,
  official_url: `https://example.test/${encodeURIComponent(label)}.pdf`,
  page_count: 1,
  facts: [],
  events: [{ id: type.replaceAll("_", "-"), type, local, pdf_page: 1 }],
  sections: [],
});
const digestOf = (...rows) => buildSubjectDigest({ subject: { rfp_id: "1" }, rows });

test("the digest carries a day-only value unchanged for every event type", () => {
  for (const [type, field] of [
    ["questions_deadline", "questions_due_local"],
    ["bid_opening", "bid_opening_local"],
    ["pre_bid_conference", "pre_bid_local"],
    ["site_visit", "site_visit_local"],
  ]) assert.equal(digestOf(row("Addendum 1", DAY, type))[field], DAY, type);
});

test("document precedence, not the presence of a time, picks the current date", () => {
  assert.equal(digestOf(row("Bid Booklet", "2026-11-20T14:00:00"), row("Addendum 1", DAY)).questions_due_local, DAY);
  assert.equal(digestOf(row("Addendum 2", "2026-12-09T14:00:00"), row("Addendum 1", DAY)).questions_due_local, "2026-12-09T14:00:00");
  assert.equal(digestOf(row("Addendum 1", DAY), row("Postponement Notice", "2026-12-20T14:00:00")).questions_due_local, "2026-12-20T14:00:00");
});

test("a day and a time on that day are one date, and another day is superseded", () => {
  const superseded = (...rows) => digestOf(...rows).superseded_events.map((event) => event.local);
  assert.deepEqual(superseded(row("Bid Booklet", `${DAY}T14:00:00`), row("Addendum 1", DAY)), []);
  assert.deepEqual(superseded(row("Bid Booklet", DAY), row("Addendum 1", `${DAY}T14:00:00`)), []);
  assert.deepEqual(superseded(row("Bid Booklet", "2026-12-01T14:00:00"), row("Addendum 1", DAY)), ["2026-12-01T14:00:00"]);
  assert.deepEqual(superseded(row("Bid Booklet", "2026-11-30"), row("Addendum 1", DAY)), ["2026-11-30"]);
  assert.deepEqual(superseded(row("Bid Booklet", `${DAY}T14:00:00`), row("Addendum 1", `${DAY}T16:00:00`)), [`${DAY}T14:00:00`]);
});

async function tier2(events, { label = "Addendum 4", text, existingEvents = [], existingAbstentions = [] }) {
  return extractTier2VerifiedFromPages({
    sha256: null,
    label,
    pages: [{ page_number: 1, text }],
    existingEvents,
    existingAbstentions,
    ollamaUrl: "http://127.0.0.1:1",
    fetchImpl: async () => ({ ok: true, json: async () => ({ message: { content: JSON.stringify({ facts: [], events }) } }) }),
  });
}

test("the model reader cannot add an hour to a day already read", async () => {
  const text = "Schedule A bid bond. The Question Deadline has been revised to December 2, 2026. The Question Deadline was November 20, 2026 at 5:00 PM.";
  const candidate = (local, excerpt) => ({ type: "questions_deadline", local, pdf_page: 1, excerpt });
  const existingEvents = [{ type: "questions_deadline", local: DAY }];
  const sameDay = await tier2([candidate(`${DAY}T17:00:00`, "The Question Deadline has been revised to December 2, 2026.")], { text, existingEvents });
  assert.deepEqual(sameDay.events, []);
  assert.equal(sameDay.rejected[0].reason, "already_extracted");
  const otherDay = await tier2([candidate("2026-11-20T17:00:00", "The Question Deadline was November 20, 2026 at 5:00 PM.")], { text, existingEvents });
  assert.equal(otherDay.events.length, 1);
});

test("the model reader cannot publish a date the deterministic reader withheld or would withhold", async () => {
  const text = "Date: December 4, 2026 Schedule A bid bond. The bid due date is hereby extended to January 14, 2026 at 2:00PM.";
  const excerpt = "The bid due date is hereby extended to January 14, 2026 at 2:00PM.";
  const candidate = (local) => ({ type: "response_deadline", local, pdf_page: 1, excerpt });
  const withheld = await tier2([candidate("2026-01-14T14:00:00")], { text, existingAbstentions: [{ id: "response-deadline-changed-date" }] });
  assert.deepEqual(withheld.events, []);
  for (const local of ["2026-01-14T14:00:00", "2027-01-14T14:00:00"]) {
    assert.deepEqual((await tier2([candidate(local)], { text })).events, [], local);
  }
  const base = await tier2([candidate("2026-01-14T14:00:00")], { text, label: "Bid Booklet" });
  assert.equal(base.events.length, 1);
});

test("the model reader cannot quote wording an addendum deletes", async () => {
  const dropped = "The bid due date is changed to December 30, 2026 at 11:00 AM.";
  const text = `Date: December 16, 2026 Schedule A bid bond. Addendum 2 is amended by deleting the phrase "${dropped}"`;
  const candidate = { type: "response_deadline", local: "2026-12-30T11:00:00", pdf_page: 1, excerpt: dropped };
  assert.deepEqual((await tier2([candidate], { text })).events, []);
});

test("publication staging and its reader keep a day-only value as a day", () => {
  const root = mkdtempSync(path.join(tmpdir(), "day-only-"));
  try {
    const publicationDir = path.join(root, "publication");
    stageMergedProcurementPublication({
      observedShards: new Map([["38283", {
        schema: "cityscroll.procurement_document_read_model_shard.v1",
        subject: { rfp_id: "38283" },
        observation: { verified_fetches: 1 },
        rows: [row("Bid Booklet", "2026-11-20T14:00:00"), row("Addendum 1", DAY)],
      }]]),
      observedSubjects: new Map([["notice:20261238001", { rfp_id: "38283", binding: "corroborated", basis: ["pin_equals_epin"] }]]),
      publicationDir,
      generatedAt: "2026-12-16T12:00:00.000Z",
    });
    const publication = readProcurementDocumentPublication(publicationDir);
    assert.equal(publication.manifest.subject_digests["notice:20261238001"].questions_due_local, DAY);
    assert.equal(publication.shards[0].shard.rows[1].events[0].local, DAY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readers of the digest that show no event date are unchanged by a day-only value", () => {
  const timed = { ...digestOf(row("Addendum 1", `${DAY}T14:00:00`)), work_site_boroughs: ["Queens"], work_site_label: "Project location: Queens." };
  const day = { ...timed, questions_due_local: DAY };
  const notice = { request_id: "20261238001", short_title: "Roof repair", agency_name: "DCAS", section_name: "Procurement", type_of_notice_description: "Solicitation" };
  const page = (procurementDocumentDigest) => renderEdgeNotice(notice, notice.request_id, null, null, { procurementDocumentDigest });
  assert.match(page(day), /1 file/);
  assert.doesNotMatch(page(day), /Invalid Date|2026-12-02|December 2/);
  assert.equal(page(day), page(timed));
  const signals = (digest) => projectContractSizeSignals(
    { notice_id: "notice:20261238001" },
    contractSizeSignalLookupsFromArtifacts({ procurementDocuments: { subject_digests: { "notice:20261238001": digest } } }),
  );
  assert.deepEqual(signals(day), signals(timed));
  assert.deepEqual(packetPdfSiteCandidate(day), packetPdfSiteCandidate(timed));
});
