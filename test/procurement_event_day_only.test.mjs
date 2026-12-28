/**
 * An addendum that states a day and no time publishes `local: "2026-12-02"`.
 * Verifies public readers of the published digest handle a day-only value
 * identically to a timed value when they do not display the event date.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { projectContractSizeSignals } from "../site/contract_size_signals.mjs";
import { renderEdgeNotice } from "../site/pages_edge.mjs";
import { packetPdfSiteCandidate } from "../tools/lib/open_notice_packet_pdf_site.mjs";
import { contractSizeSignalLookupsFromArtifacts } from "../worker/src/search.mjs";

const DAY = "2026-12-02";

test("readers of the digest that show no event date are unchanged by a day-only value", () => {
  const timed = {
    rfp_id: "1",
    documents_read: 1,
    pages_read: 1,
    facts_count: 0,
    questions_due_local: `${DAY}T14:00:00`,
    work_site_boroughs: ["Queens"],
    work_site_label: "Project location: Queens.",
    superseded_events: [],
  };
  const day = { ...timed, questions_due_local: DAY };
  const notice = {
    request_id: "20261238001",
    short_title: "Roof repair",
    agency_name: "DCAS",
    section_name: "Procurement",
    type_of_notice_description: "Solicitation",
  };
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
