import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  evaluateMandateNodeWorthiness,
  renderMandateDocument,
} from "../site/mandate_document.mjs";
import { projectMandateSearchDocuments } from "../site/universal_search_mandate_producer.mjs";
import {
  AGENCY_OBLIGATIONS_CERTIFICATION,
  AGENCY_OBLIGATIONS_METHOD,
  AGENCY_OBLIGATIONS_SCHEMA,
} from "../site/agency_obligations.mjs";
import {
  auditMandateWorthiness,
  auditRulesRulemakingStitch,
} from "../tools/audit_bare_records.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeMandate(overrides = {}) {
  return {
    obligation_id: "77001-001",
    matter_id: "77001",
    agency_id: "sanitation",
    agency_name: "Department of Sanitation",
    duty_text: "Submit an annual waste diversion report to the Council.",
    deliverable_type: "report",
    recurrence: "annual",
    deadline: { kind: "recurring", text: "January 15", computed_date: "2027-01-15" },
    citation: "Administrative Code § 16-305",
    certification: {
      status: "auto_certified",
      basis: AGENCY_OBLIGATIONS_CERTIFICATION,
      quote_verified: true,
    },
    ...overrides,
  };
}

function makeLookup(rows) {
  return {
    schema: AGENCY_OBLIGATIONS_SCHEMA,
    method: AGENCY_OBLIGATIONS_METHOD,
    certification_basis: AGENCY_OBLIGATIONS_CERTIFICATION,
    generated_at: "2026-12-15T00:00:00Z",
    as_of: "2026-12-15",
    by_agency: {
      sanitation: {
        agency_id: "sanitation",
        obligations: rows,
      },
    },
  };
}

test("evaluateMandateNodeWorthiness gates 0-edge mandates to inline-only and promotes linked mandates", () => {
  const unlinked = evaluateMandateNodeWorthiness(makeMandate());
  assert.equal(unlinked.worthy, false);
  assert.equal(unlinked.reason, "no_linked_civic_edges");
  assert.equal(unlinked.inline_fallback_href, "/agencies/sanitation/#agency-statutory-mandates");

  const viaNotice = evaluateMandateNodeWorthiness(
    makeMandate({ notice_evidence_refs: ["notice:20261201001"] }),
  );
  assert.equal(viaNotice.worthy, true);
  assert.equal(viaNotice.linked_notice_count, 1);

  const viaProvision = evaluateMandateNodeWorthiness(makeMandate(), {
    provisionJoin: { edges: [{ status: "accepted", provision_id: "nyc-admin-code:16-305" }] },
  });
  assert.equal(viaProvision.worthy, true);
  assert.equal(viaProvision.accepted_provision_count, 1);
});

test("renderMandateDocument stamps data-mandate-node-worthiness and inline fallback link on 0-edge mandates", () => {
  const inlineHtml = renderMandateDocument(makeMandate());
  assert.match(inlineHtml, /data-mandate-node-worthiness="inline-only"/);
  assert.match(inlineHtml, /data-mandate-inline-only="1"/);
  assert.match(inlineHtml, /\/agencies\/sanitation\/#agency-statutory-mandates/);

  const linkedHtml = renderMandateDocument(makeMandate(), {
    noticeEvidence: ["20261201001"],
  });
  assert.match(linkedHtml, /data-mandate-node-worthiness="linked"/);
  assert.doesNotMatch(linkedHtml, /data-mandate-inline-only="1"/);
});

test("projectMandateSearchDocuments enforces Node-Worthiness Gate by default", () => {
  const unlinkedRow = makeMandate({ obligation_id: "77001-001" });
  const linkedRow = makeMandate({
    obligation_id: "77001-002",
    notice_evidence_refs: ["notice:20261201001"],
  });

  const gated = projectMandateSearchDocuments(makeLookup([unlinkedRow, linkedRow]));
  assert.equal(gated.documents.length, 1);
  assert.equal(gated.documents[0].object_ref, "mandate:77001-002");
  assert.equal(gated.coverage.not_indexed_reasons.no_linked_civic_edges, 1);

  const ungated = projectMandateSearchDocuments(makeLookup([unlinkedRow, linkedRow]), {
    requireLinkedEdge: false,
  });
  assert.equal(ungated.documents.length, 2);
});

test("committed rules_domain_observations.json carries multi-stage rulemaking stitches >=25%", () => {
  const rulesDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/rules_domain_observations.json"), "utf8"),
  );
  const metrics = auditRulesRulemakingStitch(rulesDoc);
  assert.equal(metrics.available, true);
  assert.ok(metrics.row_count > 0);
  assert.ok(
    metrics.multi_notice_rate >= 0.25,
    `expected >=25% multi-stage rulemaking stitch rate, got ${(metrics.multi_notice_rate * 100).toFixed(1)}%`,
  );
  assert.ok(metrics.distinct_multi_notice_subjects >= 10);

  const worthiness = auditMandateWorthiness(
    makeLookup([
      makeMandate({ obligation_id: "77001-001" }),
      makeMandate({ obligation_id: "77001-002", notice_evidence_refs: ["notice:20261201001"] }),
    ]),
    null,
  );
  assert.equal(worthiness.available, true);
  assert.equal(worthiness.worthy_count, 1);
  assert.equal(worthiness.inline_only_count, 1);
});
