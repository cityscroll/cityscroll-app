import assert from "node:assert/strict";
import { formatPublisherWhen } from "../site/hearing_attend_pack.mjs";
import { renderAgencyIdentitySection } from "../site/agency_identity_evidence.mjs";
import { renderAgencyCategorySection } from "../site/agency_constellation_sections/category_section.mjs";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  AGENCY_CONSTELLATION_CATEGORIES,
  AGENCY_CONSTELLATION_ER_BASIS,
  agencyCategoryArchiveHref,
  agencyCategoryBrowseHref,
  agencyConstellationFollowHref,
  agencyPath,
  agencySubjectRef,
  buildAgencyEdgeSummary,
  buildAgencyConstellationView,
  constellationObjectHref,
  renderAgencyConstellationDeferredFragment,
  renderAgencyConstellationDocument,
} from "../site/agency_constellation.mjs";
import {
  addDerivedFeatureObservation,
  createDerivedFeatureRollup,
  finalizeDerivedFeatureRollup,
} from "../site/derived_feature_rollup.mjs";
import { AGENCY_CONSTELLATION_SECTIONS } from "../site/agency_constellation_section_registry.mjs";
import {
  agencyIdentityCorrection,
  agencyRouteAliasTarget,
  reconcileAgencyIdentity,
  resolveAgencyIdentity,
} from "../site/agency_identity.mjs";
import { AGENCY_ROUTE_CLASSIFICATIONS } from "../tools/lib/agency_route_classifications.mjs";
import { agencyPublisherCollisions, publisherAgencyRows } from "../tools/lib/agency_publisher_crosswalk.mjs";
import {
  buildAgencyRouteIdentityReport,
  publishedRedirects,
  candidateAgencyIds,
  previouslyPublishedAgencyIds,
} from "../tools/build_agency_constellation_documents.mjs";
import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import { renderEdgeProvenanceInspector } from "../site/graph_edge_provenance.mjs";
import { buildAgencyObligationsLookup } from "../site/agency_obligations.mjs";
import * as CrolScope from "../site/scope_v0.mjs";
import { parksMeetingsWindow } from "./helpers/parks_meetings_window.mjs";
import { parksRulesWindow } from "./helpers/parks_rules_window.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const intelligence = JSON.parse(
  readFileSync(join(ROOT, "site/data/entity_intelligence_lookup.json"), "utf8"),
);
const certification = JSON.parse(
  readFileSync(join(ROOT, "test/fixtures/exam_certification_constellation.json"), "utf8"),
);
const staffingExams = JSON.parse(
  readFileSync(join(ROOT, "site/data/staffing_exams.json"), "utf8"),
);
// The agency pages are built with the meetings snapshot as the meetings source
// (tools/build_agency_constellation_documents.mjs), and the Parks meetings
// expectations follow that snapshot, so the views below are built with it too.
const meetingsDomain = JSON.parse(
  readFileSync(join(ROOT, "site/data/meetings_domain_observations.json"), "utf8"),
);
const obligations = existsSync(join(ROOT, "site/data/agency_obligations_lookup.json"))
  ? JSON.parse(readFileSync(join(ROOT, "site/data/agency_obligations_lookup.json"), "utf8"))
  : null;
const publisherCrosswalk = JSON.parse(
  readFileSync(join(ROOT, "worker/src/data/agency_crosswalk.json"), "utf8"),
);
const publisherRows = publisherAgencyRows(publisherCrosswalk);

const PARKS = "parks-and-recreation";

test("institution navigation uses the in-memory route identity report bound on the view", () => {
  const section = AGENCY_CONSTELLATION_SECTIONS.find((row) => row.id === "institution-navigation");
  const html = section.render({
    view: {
      kind: "agency-constellation",
      canonical_id: "housing-authority",
      display_name: "New York City Housing Authority",
      identity_evidence: {
        observations: [{ source_system: "oti" }],
        institution: { classification_status: "unclassified" },
      },
      categories: [],
      route_identity_report: {
        schema: "cityscroll.agency_route_identity_report.v1",
        generated_at: "2099-01-02T00:00:00.000Z",
        cases: [{
          classification: "alias_to_canonical",
          source_id: "n-y-c-housing-authority",
          canonical_id: "housing-authority",
          redirect_from: "/agencies/n-y-c-housing-authority/",
          canonical_path: "/agencies/housing-authority/",
          basis: "punctuation-only publisher alias",
        }],
        collisions: { ambiguous_publisher_keys: [] },
      },
    },
  });
  assert.match(html, /2099-01-02/);
  assert.match(html, /n-y-c-housing-authority/);
});

test("section registry composes every capability in stable order", () => {
  assert.deepEqual(
    AGENCY_CONSTELLATION_SECTIONS.map(({ id, order }) => [id, order]),
    [
      ["as-of", 0],
      ["leadership", 2],
      ["institution-navigation", 4],
      ["identity", 5],
      ["record-capacity", 6],
      ["mandate-predictions", 10],
      ["mandate-reports", 20],
      ["mandate-rules", 30],
      ["mandate-meetings", 35],
      ["mandate-contracts", 36],
      ["mandate-land-use", 37],
      ["fiscal-context", 39],
      ["contracts", 40],
      ["vendors", 41],
      ["lobbying-funding", 42],
      ["contracting-findings", 43],
      ["agency-lifecycle-conformance", 45],
      ["budget-requests", 46],
      ["meetings", 50],
      ["rules", 60],
      ["obligations", 70],
      ["staffing", 80],
      ["provenance", 90],
    ],
  );
  for (const section of AGENCY_CONSTELLATION_SECTIONS) {
    assert.equal(typeof section.render, "function", `${section.id} exposes render(view)`);
  }
});

test("resident-facing mandate labels stay canonical across hydrated surfaces", () => {
  const temporalRuntime = readFileSync(join(ROOT, "site/civic_time_ledger_runtime.mjs"), "utf8");
  const searchRuntime = readFileSync(join(ROOT, "site/search_document.mjs"), "utf8");

  assert.match(temporalRuntime, /"Watch mandates and deadlines"/);
  assert.doesNotMatch(temporalRuntime, /"Watch obligations and deadlines"/);
  assert.match(searchRuntime, /mandates:\s*"Mandates"/);
  assert.doesNotMatch(searchRuntime, /mandates:\s*"Obligations"/);
});

test("upstream obligations envelopes remain ingestable without changing product identity", () => {
  // Local fixture name must not collide with the live constellation lookup
  // binding later in this file — the refresh exact-count guard is whole-file.
  const obligationsLookup = buildAgencyObligationsLookup({
    schema_version: "upstream-obligations-v1",
    obligations: [{
      obligation_id: "48909-001",
      matter_id: "48909",
      agency: "Department of Parks and Recreation",
      duty_text: "Publish a quarterly report.",
      deliverable_type: "report",
      deadline: { kind: "none", computed_date: null },
      recurrence: "quarterly",
      citation: "Administrative Code § 14-150(a)(4)",
      quote_verified: true,
    }],
    receipt: { law_count: 1, mandate_count: 1 },
  }, { generatedAt: "2026-08-15T00:00:00Z" });

  assert.equal(obligationsLookup.source_receipt.schema_version, "upstream-obligations-v1");
  assert.equal(obligationsLookup.by_agency[PARKS].count, 1);

  const html = renderAgencyConstellationDeferredFragment(buildAgencyConstellationView(PARKS, {
    obligations: obligationsLookup,
  }));
  const readerHtml = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  assert.match(readerHtml, /id="agency-statutory-mandates"/);
  assert.match(readerHtml, />Mandates\b/);
  assert.doesNotMatch(readerHtml, />Obligations\b/);
  assert.match(readerHtml, /href="https:\/\/nyc\.legistar\.com\/Gateway\.aspx\?M=L&amp;ID=48909"/);
});

test("agency path and subject ref are stable", () => {
  assert.equal(agencyPath(PARKS), "/agencies/parks-and-recreation/");
  assert.equal(agencySubjectRef(PARKS), "agency:id:parks-and-recreation");
  assert.equal(agencySubjectRef("Parks and Recreation"), "agency:id:parks-and-recreation");
});

test("publisher reconciliation retains every exact source spelling and fails closed on collisions", () => {
  for (const row of publisherRows) {
    const identity = reconcileAgencyIdentity(row.canonical_id, publisherRows);
    for (const variant of row.variants) {
      // A reviewed correction moves a spelling to the identity its cited law
      // supports. The spelling is still retained exactly once — by the other
      // identity — so nothing is dropped and nothing is readable from both.
      const correction = agencyIdentityCorrection(variant);
      if (correction && correction.corrected_id !== row.canonical_id) {
        assert.equal(
          identity.variants.includes(variant),
          false,
          `${row.canonical_id} released ${variant}`,
        );
        assert.ok(
          reconcileAgencyIdentity(correction.corrected_id, publisherRows).variants.includes(variant),
          `${correction.corrected_id} retains ${variant}`,
        );
        continue;
      }
      assert.ok(identity.variants.includes(variant), `${row.canonical_id} retains ${variant}`);
    }
  }
  const collisions = agencyPublisherCollisions(publisherRows);
  assert.ok(collisions.some((row) => row.comparison_key === "EQUAL EMPLOYMENT PRACTICES COMMISSION"));
  const ambiguous = reconcileAgencyIdentity("Equal Employment Practices Commission", publisherRows);
  assert.equal(ambiguous.matched, false);
});

test("Office of the Mayor meeting-name variants resolve to one canonical agency", () => {
  for (const variant of ["Mayor's Office", "Office of the Mayor", "OFFICE OF THE MAYOR"]) {
    const identity = resolveAgencyIdentity(variant);
    assert.equal(identity.canonical_id, "office-of-the-mayor");
    assert.equal(identity.canonical_name, "Office of the Mayor");
  }
  const crosswalk = publisherRows.find((row) => row.canonical_id === "office-of-the-mayor");
  assert.ok(crosswalk, "Office of the Mayor must remain in the publisher crosswalk");
  assert.deepEqual(
    ["Mayor's Office", "Office of the Mayor", "OFFICE OF THE MAYOR"].map((variant) => crosswalk.variants.includes(variant)),
    [true, true, true],
  );
});

test("all reviewed constellation-only routes have an explicit non-fuzzy disposition", () => {
  assert.equal(AGENCY_ROUTE_CLASSIFICATIONS.length, 23);
  assert.deepEqual(
    Object.fromEntries(["alias_to_canonical", "legitimate_non_crosswalk_entity", "unresolved"]
      .map((classification) => [
        classification,
        AGENCY_ROUTE_CLASSIFICATIONS.filter((row) => row.classification === classification).length,
      ])),
    { alias_to_canonical: 18, legitimate_non_crosswalk_entity: 5, unresolved: 0 },
  );
});

test("Parks constellation spans contracts, meetings, rules, obligations, and staffing", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
    meetings_domain: meetingsDomain,
  });
  assert.equal(view.kind, "agency-constellation");
  assert.equal(view.subject_ref, "agency:id:parks-and-recreation");
  assert.equal(view.display_name, "Parks and Recreation");
  assert.deepEqual(
    view.categories.map((category) => category.id),
    AGENCY_CONSTELLATION_CATEGORIES.map((category) => category.id),
  );

  const byId = Object.fromEntries(view.categories.map((category) => [category.id, category]));
  assert.equal(byId.contracts.status, "matched");
  assert.ok(byId.contracts.count >= 1);
  assert.ok(byId.contracts.items.length >= 1);
  assert.equal(byId.meetings.status, parksMeetingsWindow().status);
  const parksRules = parksRulesWindow();
  assert.equal(byId.rules.status, parksRules.status);
  assert.equal(byId.obligations.status, "matched");
  assert.ok(byId.obligations.count >= 1);
  assert.equal(byId.staffing.status, "matched");
  assert.ok(byId.staffing.count >= 1);
  assert.ok(byId.staffing.items.length >= 1);
  assert.equal(byId.staffing.method, "publisher_certification_record_v1");
  // Staffing count is document-backed only — never the raw certification edge total.
  const documentable = new Set(
    (staffingExams.exams || []).map((exam) => String(exam.exam_number || "").trim()).filter(Boolean),
  );
  assert.ok(byId.staffing.count <= documentable.size);
  for (const item of byId.staffing.items) {
    assert.ok(documentable.has(String(item.id)), `staffing item ${item.id} must be document-backed`);
  }
  assert.equal(view.summary.matched_categories, parksRulesWindow().matchedCategories);
  assert.equal(view.summary.er_match_basis, AGENCY_CONSTELLATION_ER_BASIS);
  assert.equal(view.summary.iteration, "v1");
});

test("derived feature rollups accumulate counts, spans, lifecycle, and freshness incrementally", () => {
  const accumulator = createDerivedFeatureRollup({
    totalCount: 3,
    referenceDay: "2026-08-15",
    maxAgeDays: 2,
  });
  addDerivedFeatureObservation(accumulator, {
    id: "one",
    date: "2026-08-10",
    observed_at: "2026-08-11",
    status: "open",
    relation: "hosts_meeting",
  }, { state: "matched" });
  addDerivedFeatureObservation(accumulator, {
    id: "two",
    date: "2026-08-14",
    observed_at: "2026-08-14",
    status: "closed",
    relation: "hosts_meeting",
  }, { state: "matched" });
  // A repeated graph delivery must not inflate the incremental result.
  addDerivedFeatureObservation(accumulator, {
    id: "two",
    date: "2026-08-14",
    status: "closed",
  });

  const rollup = finalizeDerivedFeatureRollup(accumulator);
  assert.equal(rollup.counts.total, 3);
  assert.equal(rollup.counts.materialized, 2);
  assert.equal(rollup.counts.dated, 2);
  assert.equal(rollup.lifecycle.by_bucket.current, 1);
  assert.equal(rollup.lifecycle.by_bucket.historical, 1);
  assert.equal(rollup.lifecycle.complete, false);
  assert.deepEqual(rollup.spans.valid, { start: "2026-08-10", end: "2026-08-14" });
  assert.deepEqual(rollup.spans.observed, { start: "2026-08-11", end: "2026-08-14" });
  assert.equal(rollup.freshness.latest_day, "2026-08-14");
  assert.equal(rollup.freshness.age_days, 1);
  assert.equal(rollup.freshness.status, "fresh");

  const view = buildAgencyConstellationView(PARKS, { intelligence, certification });
  assert.equal(view.derived_feature_rollup.schema, "cityscroll.derived_feature_rollup.v1");
  assert.ok(view.categories.every((category) => category.derived_feature_rollup));
  const edges = buildAgencyEdgeSummary(view);
  assert.ok(edges.every((edge) => edge.derived_feature_rollup));
});

test("agency previews and Browse destinations share open/linked totals and snapshot dates", () => {
  const moneyOpen = {
    open_as_of: "2026-08-11",
    notices: Array.from({ length: 10 }, (_, index) => ({
      request_id: `police-contract-${index + 1}`,
      agency_name: "Police Department",
      entity_refs_all: ["agency:id:police-department"],
      short_title: `Open police service ${index + 1}`,
      type_of_notice_description: "Solicitation",
      due_date: `2026-09-${String(index + 10).padStart(2, "0")}`,
      start_date: "2026-08-01",
    })),
  };
  const meetingsDomain = {
    retrieved_at: "2026-08-11",
    rows: Array.from({ length: 3 }, (_, index) => ({
      request_id: `police-meeting-${index + 1}`,
      agency_name: "Police Department",
      entity_refs_all: ["agency:id:police-department"],
      title: `Police public hearing ${index + 1}`,
      type_of_notice_description: "Public Hearing",
      event_date: `2026-09-${String(index + 10).padStart(2, "0")}`,
    })),
  };
  const view = buildAgencyConstellationView("police-department", {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
    money_open: moneyOpen,
    meetings_domain: meetingsDomain,
  });
  const byId = Object.fromEntries(view.categories.map((category) => [category.id, category]));

  assert.equal(byId.contracts.count, 10);
  assert.equal(byId.contracts.total_count, 10);
  assert.equal(byId.contracts.items.length, 8);
  assert.equal(byId.contracts.as_of, "2026-08-11");
  assert.equal(byId.contracts.universe, "open");
  assert.match(byId.contracts.view_all_href, /connection_relation/);
  assert.match(byId.contracts.view_all_href, /mode=open/);
  assert.match(byId.contracts.view_all_href, /as_of=2026-08-11/);
  assert.match(agencyCategoryArchiveHref("police-department", "contracts"), /mode=archive/);

  assert.equal(byId.meetings.count, 3);
  assert.equal(byId.meetings.total_count, 3);
  assert.equal(byId.meetings.items.length, 3);
  assert.equal(byId.meetings.as_of, "2026-08-11");
  assert.equal(byId.meetings.universe, "linked");
  assert.match(byId.meetings.view_all_href, /connection_relation/);
  assert.match(byId.meetings.view_all_href, /as_of=2026-08-11/);

  const html = renderAgencyConstellationDeferredFragment(view);
  assert.match(html, /Showing 8 of 10 open/);
  assert.match(html, /data-total-count="10"/);
  assert.match(html, /Open records as of Aug 11, 2026/);
  assert.match(html, /Browse archived awards and contracts/);
});

test("passport EI graph hydrates a denser precomputed contracts category", () => {
  const passportGraph = {
    observed_on: "2026-08-18",
    by_agency: {
      "police-department": {
        selected_rows: 12,
        core_rows: 3,
        preview: Array.from({ length: 8 }, (_, index) => ({
          subject_ref: `contract:CT1-056-${index + 1}`,
          object_kind: "contract",
          label: `Police vendor ${index + 1}`,
          vendor_name: `Police vendor ${index + 1}`,
          contract_id: `CT1-056-${index + 1}`,
          when: `2026-0${(index % 8) + 1}-15`,
          confidence: "strong",
          method: "passport_ei_graph_v1",
        })),
      },
    },
  };
  const view = buildAgencyConstellationView("police-department", {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
    money_open: {
      open_as_of: "2026-08-11",
      notices: [{
        request_id: "police-open-1",
        agency_name: "Police Department",
        entity_refs_all: ["agency:id:police-department"],
        short_title: "Open police service",
        type_of_notice_description: "Solicitation",
      }],
    },
    passport_graph: passportGraph,
  });
  const byId = Object.fromEntries(view.categories.map((category) => [category.id, category]));
  assert.equal(byId.contracts.count, 12);
  assert.equal(byId.contracts.total_count, 12);
  assert.equal(byId.contracts.items.length, 8);
  assert.equal(byId.contracts.method, "passport_ei_graph_v1");
  assert.equal(byId.contracts.universe, "linked");
  assert.equal(byId.contracts.as_of, "2026-08-18");
  assert.ok(byId.contracts.count > 1, "graph inventory must exceed the open-RFP snapshot");
  assert.match(byId.contracts.view_all_href, /mode=award/);
  assert.doesNotMatch(byId.contracts.view_all_href, /mode=open/);
  const html = renderAgencyConstellationDeferredFragment(view);
  assert.match(html, /data-total-count="12"/);
  // The category's own links stay inside the site; the publisher address
  // belongs to the evidence inspector, which names the official source for
  // every claim it discloses.
  const categoryLinks = html.match(/<a class="node-action civic-object-action"[^>]*>/g) || [];
  assert.ok(categoryLinks.length);
  for (const link of categoryLinks) assert.doesNotMatch(link, /https?:\/\/a0333-passportpublic/);
});

test("agency scope carries across category browse URLs", () => {
  const contracts = agencyCategoryBrowseHref(PARKS, "contracts");
  const meetings = agencyCategoryBrowseHref(PARKS, "meetings");
  const rules = agencyCategoryBrowseHref(PARKS, "rules");
  const exams = agencyCategoryBrowseHref(PARKS, "staffing");

  assert.match(contracts, /^\/browse\/contracts\//);
  assert.match(meetings, /^\/browse\/meetings\//);
  assert.match(rules, /^\/browse\/rules\//);
  assert.match(exams, /^\/browse\/exams\//);

  for (const href of [contracts, meetings, rules, exams]) {
    const url = new URL(href, "https://cityscroll.org");
    const facet = JSON.parse(url.searchParams.get("facet") || "{}");
    assert.deepEqual(facet.entity_refs_all, ["agency:id:parks-and-recreation"]);
  }
  const examUrl = new URL(exams, "https://cityscroll.org");
  assert.equal(JSON.parse(examUrl.searchParams.get("facet")).connection_relation, "certified_to_agency");

  const scope = CrolScope.scopeFromRouteHash(
    `#money?${new URL(contracts, "https://cityscroll.org").search.slice(1)}`,
  );
  assert.deepEqual(scope.facets.values.entity_refs_all, ["agency:id:parks-and-recreation"]);
});

test("follow URLs are shareable entity/agency watches", () => {
  const href = agencyConstellationFollowHref(PARKS);
  assert.match(href, /\/following/);
  assert.match(href, /lens=entity/);
  assert.match(href, /Parks/);
  assert.match(href, /parks-and-recreation/);
});

test("empty categories stay honest and never invent items", () => {
  const view = buildAgencyConstellationView("campaign-finance-board", {
    intelligence: { by_ref: {}, generated_at: "test" },
    certification: { edges: [], by_agency: [], by_exam: [], generated_at: "test" },
    obligations: { by_agency: {}, generated_at: "test" },
  });
  assert.equal(view.summary.matched_categories, 0);
  for (const category of view.categories) {
    assert.equal(category.status, "empty");
    assert.equal(category.items.length, 0);
    assert.equal(category.note, null);
  }
  const html = renderAgencyConstellationDeferredFragment(view);
  // Empty families stay in the model for logic, but do not occupy the reader surface.
  assert.equal((html.match(/data-agency-constellation-category=/g) || []).length, 0);
  assert.doesNotMatch(html, /data-edge-state="empty"|No meetings or hearings linked yet/);
  assert.doesNotMatch(html, /Empty in this scoped materialization|current materialization|none in this materialization/i);
  assert.doesNotMatch(html, /not yet shown/i);
  assert.doesNotMatch(html, /fabricat/i);
  assert.deepEqual(detectNodePageCruft(html), []);
});

test("rendered document is a parcel-shaped civic object with ER basis stamp", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
    meetings_domain: meetingsDomain,
  });
  const html = renderAgencyConstellationDocument(view);
  assert.match(html, /data-civic-object-kind="agency-constellation"/);
  assert.match(html, /data-subject-ref="agency:id:parks-and-recreation"/);
  // Machine ER basis stays on a data attribute, not as reader-facing copy.
  assert.match(html, /data-er-match-basis="/);
  assert.doesNotMatch(html, /Match basis for this iteration/);
  assert.doesNotMatch(html, /Materialization methods:/i);
  assert.doesNotMatch(html, /data-agency-constellation-category=/);
  const deferred = renderAgencyConstellationDeferredFragment(view);
  assert.match(deferred, /data-agency-constellation-category="contracts"/);
  if (parksMeetingsWindow().present) {
    assert.match(deferred, /data-agency-constellation-category="meetings"/);
  } else {
    assert.doesNotMatch(deferred, /data-agency-constellation-category="meetings"/);
  }
  const parksRules = parksRulesWindow();
  if (parksRules.present) {
    assert.match(deferred, /data-agency-constellation-category="rules"/);
  } else {
    assert.doesNotMatch(deferred, /data-agency-constellation-category="rules"/);
  }
  assert.doesNotMatch(deferred, /data-civic-time-ledger="1"/);
  assert.doesNotMatch(deferred, /id="mandates-conformance"/);
  assert.match(deferred, /id="agency-statutory-mandates"/);
  assert.match(deferred, /data-agency-constellation-category="staffing"/);
  assert.match(deferred, /class="ui-constellation-link agency-edge-link"/);
  assert.match(deferred, /class="ui-official-source-link agency-source-link"/);
  assert.match(html, />Follow Parks and Recreation<\/a>/);
  assert.doesNotMatch(html, /class="agency-connection-action"/);
  assert.doesNotMatch(deferred, /class="agency-connections"/);
  const actionNav = html.match(/<nav class="node-actions civic-object-actions agency-primary-actions"[\s\S]*?<\/nav>/)?.[0] || "";
  assert.doesNotMatch(actionNav, /href="#edge-provenance"/);
  const secondaryNav = html.match(/<nav class="node-actions civic-object-actions agency-secondary-actions"[\s\S]*?<\/nav>/)?.[0] || "";
  assert.doesNotMatch(secondaryNav, /href="#edge-provenance"/);
  assert.doesNotMatch(html, /class="ui-constellation-link agency-pivot-link"/);
  assert.match(html, /main:not\(:has\(#mandates-conformance\)\) a\[href\$="#mandates-conformance"\]/);
  assert.match(html, /rel="canonical" href="https:\/\/cityscroll\.org\/agencies\/parks-and-recreation\//);
  assert.doesNotMatch(html, /civil-service certification|provenance inspector/i);
  assert.match(html, /data-agency-report="1"/);
  assert.match(html, /agency:id:parks-and-recreation#identity/);
  assert.doesNotMatch(html, /data-report-claim-id=/);
  assert.deepEqual(detectNodePageCruft(html), []);
});

test("claim deep-link report names the staffing exam and keeps the agency profile as context", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
  });
  const staffing = view.categories.find((category) => category.id === "staffing");
  const claim = staffing.items[0].claim;
  assert.match(claim.claim_id, /^staffing:exam:\d{4}$/);

  const html = renderAgencyConstellationDocument(view, { activeClaimId: claim.claim_id });
  const button = html.match(/<button class="ui-report-issue"[\s\S]*?<\/button>/)?.[0] || "";
  assert.match(html, /data-agency-report="1"/);
  assert.match(button, new RegExp(claim.claim_id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(button, />Report an issue<\/button>/);
  assert.match(html, /data-report-claim-id="/);
  assert.match(html, /data-report-entity-ref="agency:id:parks-and-recreation"/);
  assert.doesNotMatch(button, /agency:id:parks-and-recreation#identity/);
  assert.doesNotMatch(button, /\[object Object\]/);
  assert.match(html, /rel="canonical" href="https:\/\/cityscroll\.org\/agencies\/parks-and-recreation\/\?claim=/);

  const missing = renderAgencyConstellationDocument(view, { activeClaimId: "staffing:exam:0000" });
  assert.doesNotMatch(missing, /<button class="ui-report-issue"/);
  assert.doesNotMatch(missing, /data-report-claim-id=/);
});

test("deferred agency relationships preserve as-of projection and empty output", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
  });
  const asOf = renderAgencyConstellationDeferredFragment(view, { asOf: "2024-06-01" });
  assert.match(asOf, /data-agency-constellation-category=/);
  assert.doesNotMatch(asOf, /data-civic-time-ledger="1"/);
  assert.match(asOf, /data-civic-time-ledger-slot/);

  const emptyView = buildAgencyConstellationView("campaign-finance-board", {
    intelligence: { by_ref: {}, generated_at: "test" },
    certification: { edges: [], by_agency: [], by_exam: [], generated_at: "test" },
    obligations: { by_agency: {}, generated_at: "test" },
  });
  const empty = renderAgencyConstellationDeferredFragment(emptyView).trim();
  assert.match(empty, /id="institution-profile-navigation"/);
  assert.doesNotMatch(empty, /data-agency-constellation-category=/);
  assert.doesNotMatch(empty, /class="agency-connections"/);
});

test("shared agency template leads with follow + primary browse action and omits duplicate connected-record grid", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
  });
  const html = renderAgencyConstellationDocument(view);
  const deferred = renderAgencyConstellationDeferredFragment(view);
  const primaryActions = html.match(/<nav class="node-actions civic-object-actions agency-primary-actions"[\s\S]*?<\/nav>/)?.[0] || "";

  assert.match(html, /<header class="node-hero civic-object-hero agency-constellation-hero"/);
  assert.match(html, /<p class="node-kicker civic-object-kicker">City agency<\/p>/);
  assert.match(html, /<title>[^<]* · City agency · CityScroll<\/title>/);
  assert.doesNotMatch(html, /Explore \d+ kinds? of public record/);
  assert.doesNotMatch(html, /class="node-pivot civic-object-pivot"/);
  const hero = html.match(/<header class="node-hero[\s\S]*?<\/header>/)?.[0] || "";
  assert.doesNotMatch(hero, /class="agency-hero-meta"|Records updated|As of 2024-06-01/);
  assert.match(primaryActions, /aria-label="Primary agency actions"/);
  assert.equal((primaryActions.match(/<a class="/g) || []).length, 2);
  assert.match(primaryActions, />Follow Parks and Recreation<\/a>/);
  assert.match(primaryActions, />View contracts<\/a>/);
  // Parks publishes no rulemaking-petition procedure of its own. The guidance
  // stays in the page, collapsed, with the official links intact.
  const petitionDrawer = html.match(/<details class="agency-petition-drawer"[\s\S]*?<\/details>/)?.[0] || "";
  assert.match(petitionDrawer, /<summary>Take action \/ Petition<\/summary>/);
  assert.doesNotMatch(petitionDrawer.match(/<details[^>]*>/)?.[0] || "", /\sopen/);
  assert.match(petitionDrawer, /How to petition a city agency/);
  assert.match(petitionDrawer, /data-action-target="action_only_guidance"/);
  assert.match(petitionDrawer, /opens the official page in a new tab|Open the official petition form/);
  assert.doesNotMatch(petitionDrawer, />Petition this agency</);
  assert.doesNotMatch(primaryActions, /href="#edge-provenance"/);
  assert.doesNotMatch(primaryActions, /Expected mandate events|Report mandates|Rulemaking mandates|Interactive profile|Copy link|Print|Download/);
  assert.doesNotMatch(html, /data-agency-dossier-tile=|Connected public records/);
  // The summary sits under the actions; the petition guidance follows the
  // agency's own records instead of preceding them.
  const actionsAt = html.indexOf('aria-label="Primary agency actions"');
  const summaryAt = html.indexOf('data-agency-summary="1"');
  const petitionAt = html.indexOf('data-petition-drawer="1"');
  const deferredAt = html.indexOf('data-civic-object-deferred-state="loading"');
  assert.ok(actionsAt > 0 && summaryAt > actionsAt && deferredAt > summaryAt && petitionAt > deferredAt);
  const secondaryActions = html.match(/<nav class="node-actions civic-object-actions agency-secondary-actions"[\s\S]*?<\/nav>/)?.[0] || "";
  assert.doesNotMatch(secondaryActions, /href="#edge-provenance"/);

  // The duplicated below-the-fold Connected records grid is retired; the
  // dossier map above the fold + per-section Open-in links own navigation.
  assert.doesNotMatch(deferred, /<section class="agency-connections"/);
  assert.doesNotMatch(html, /Nearby agency records|\d+ connected records\./);
});

test("shared agency template selects the best available primary record action for staffing-only agencies", () => {
  const view = buildAgencyConstellationView("district-attorney-richmond-county", {
    intelligence,
    certification,
    staffing_exams: staffingExams,
  });
  const html = renderAgencyConstellationDocument(view);
  const deferred = renderAgencyConstellationDeferredFragment(view);
  const primaryActions = html.match(/<nav class="node-actions civic-object-actions agency-primary-actions"[\s\S]*?<\/nav>/)?.[0] || "";

  assert.match(primaryActions, />View staffing exams<\/a>/);
  assert.doesNotMatch(primaryActions, />View contracts<\/a>/);
  assert.doesNotMatch(deferred, /<section class="agency-connections"/);
  assert.match(deferred, /data-agency-constellation-category="staffing"/);
});

test("Parks edges carry real provenance and a shareable why-inspector", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    staffing_exams: staffingExams,
  });
  assert.ok(view.claims.length >= 4);

  const contracts = view.categories.find((category) => category.id === "contracts");
  const sample = contracts.items[0];
  assert.ok(sample.claim, "each linked item gets a claim");
  assert.equal(sample.claim.how.warrant_class, "exact");
  assert.equal(sample.claim.confidence.standable, true);
  assert.ok(sample.provenance?.source_record_id || sample.claim.where.source_record_id.available);
  assert.match(sample.claim.inspect_href, /\/agencies\/parks-and-recreation\/\?claim=/);

  const staffing = view.categories.find((category) => category.id === "staffing");
  assert.equal(staffing.items[0].claim.how.warrant_class, "exact");
  assert.ok(
    staffing.items[0].provenance?.input_value
      || staffing.items[0].claim.where.input_value.available,
  );

  const claimId = sample.claim.claim_id;
  const html = renderAgencyConstellationDeferredFragment(view, { activeClaimId: claimId });
  assert.doesNotMatch(html, /Why do we believe this\?/);
  assert.match(html, /data-edge-provenance-panel/);
  assert.match(html, /data-warrant-class="exact"/);
  assert.match(html, /edge-prov-confidence-unmatched/);
  assert.match(html, /Matched by a published record/);
  assert.doesNotMatch(html, /edge-prov-token|Why do we believe this\? · Exact/);
  assert.doesNotMatch(html, /How links are warranted/);
  assert.doesNotMatch(html, /Sources and limits/);
  assert.doesNotMatch(html, /Confidence is not identity/i);
  assert.doesNotMatch(html, /not a confirmed identity|not counted as a verified/i);
  assert.match(html, new RegExp(`data-edge-claim="${claimId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.doesNotMatch(html, /Not yet attached|How it was derived|Joined by an exact publisher key/i);
  assert.match(html, /Copy link to this connection/);
  assert.match(html, new RegExp(`claim=${encodeURIComponent(claimId).replace(/%/g, "%")}`));
  assert.doesNotMatch(html, /fabricat/i);

  for (const claim of view.claims) {
    const disclosure = renderEdgeProvenanceInspector(claim, { open: true });
    assert.match(disclosure, /class="ui-official-source-link edge-prov-source-link"/, claim.claim_id);
    assert.doesNotMatch(
      disclosure,
      /NaN|Source record|Source fields|Matching method|Link record|Resolution run|Technical details/,
      claim.claim_id,
    );
    const sourceRecord = claim.where?.source_record_id?.value;
    if (sourceRecord && /[:_]/.test(sourceRecord)) {
      assert.doesNotMatch(disclosure, new RegExp(sourceRecord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), claim.claim_id);
    }
    for (const field of claim.where?.source_fields?.value || []) {
      if (field.includes("_")) {
        assert.doesNotMatch(disclosure, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), claim.claim_id);
      }
    }
  }
});

test("tentative edges stay off the public list rather than shipping with hedges", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence: {
      by_ref: {
        "agency:id:parks-and-recreation": {
          domains: {
            money: {
              status: "matched",
              count: 2,
              objects: [
                {
                  subject_ref: "notice:strong1",
                  request_id: "strong1",
                  label: "Strong award",
                  when: "2026-01-01",
                  link_type: "published_by_agency",
                  confidence: "strong",
                  method: "agency_canonical_v1",
                  provenance: {
                    source_system: "city_record",
                    source_record_id: "city_record:strong1",
                    source_fields: ["agency_name"],
                    basis: "money_agency_name",
                    input_value: "Parks and Recreation",
                  },
                },
                {
                  subject_ref: "notice:maybe1",
                  request_id: "maybe1",
                  label: "Possible award",
                  when: "2026-01-02",
                  link_type: "published_by_agency",
                  confidence: "tentative",
                  method: "agency_canonical_v1",
                  provenance: {
                    source_system: "city_record",
                    source_record_id: "city_record:maybe1",
                    source_fields: ["agency_name"],
                    basis: "money_agency_name",
                    input_value: "Parks Dept approx",
                  },
                },
              ],
            },
          },
        },
      },
    },
    certification: { edges: [], by_agency: [], by_exam: [] },
  });
  const contracts = view.categories.find((category) => category.id === "contracts");
  assert.equal(contracts.items.length, 1);
  assert.equal(contracts.items[0].id, "strong1");
  assert.equal(contracts.warrant_summary.standable_total, 1);
  assert.equal(contracts.warrant_summary.possible_total, 0);
  const html = renderAgencyConstellationDeferredFragment(view);
  assert.match(html, /1 linked/);
  const readerHtml = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  assert.doesNotMatch(readerHtml, /not verified/i);
  assert.doesNotMatch(html, /maybe1|Possible award/);
});

test("public mandate totals count only standable constellation links", () => {
  const view = buildAgencyConstellationView(PARKS, {
    intelligence,
    certification,
    obligations,
    staffing_exams: staffingExams,
  });
  const mandates = view.categories.find((category) => category.id === "obligations");
  const source = obligations.by_agency[PARKS];
  const certified = source.obligations.filter((row) =>
    row.quote_verified || row.certification?.quote_verified || row.certification?.status === "auto_certified");

  assert.ok(source.count > certified.length, "fixture retains provisional quote-miss rows");
  assert.equal(mandates.count, certified.length);
  assert.equal(mandates.warrant_summary.verified_total, certified.length);
  assert.equal(mandates.items.every((item) => item.claim?.confidence?.standable), true);
});

test("constellationObjectHref prefers notice documents over SPA hash routes", () => {
  assert.equal(
    constellationObjectHref({
      request_id: "20260724010",
      subject_ref: "notice:20260724010",
      href: "#notice/20260724010",
      label: "Heat Pump Water Heaters",
    }),
    "/notices/20260724010",
  );
  assert.equal(
    constellationObjectHref({
      subject_ref: "notice:20210917109",
      href: "#notice/20210917109",
      label: "Award notice",
    }),
    "/notices/20210917109",
  );
  // Exam paths already document-shaped; leave them alone.
  assert.equal(
    constellationObjectHref({
      subject_ref: "exam:7016",
      href: "/exams/7016/",
      label: "Caseworker",
    }),
    "/exams/7016/",
  );
});

test("constellationObjectHref links contract rows without a notice to the vendor profile", () => {
  assert.equal(
    constellationObjectHref({
      object_kind: "contract",
      subject_ref: "contract:MA1-857-20228801961",
      contract_id: "MA1-857-20228801961",
      label: "QUADIENT INC",
      href: null,
      provenance: { source_system: "passport-public-contracts" },
    }),
    "/vendors/QUADIENT/",
  );
  assert.equal(
    constellationObjectHref({
      object_kind: "contract",
      subject_ref: "contract:MA1-857-20220000136",
      contract_id: "MA1-857-20220000136",
      label: "T MINA SUPPLY LLC",
      href: null,
    }),
    "/vendors/T%20MINA%20SUPPLY/",
  );
  // Null remains null when there is no notice and no firm name to route.
  assert.equal(
    constellationObjectHref({
      object_kind: "contract",
      subject_ref: "contract:CT-unknown",
      label: null,
      href: null,
    }),
    null,
  );
});

test("agency contracts render document notice links and vendor links for passport rows", () => {
  const view = buildAgencyConstellationView("citywide-administrative-services", {
    intelligence: {
      by_ref: {
        "agency:id:citywide-administrative-services": {
          domains: {
            money: {
              status: "matched",
              count: 2,
              objects: [
                {
                  subject_ref: "notice:20260724010",
                  request_id: "20260724010",
                  object_kind: "award",
                  label: "Heat Pump Water Heaters",
                  when: "2026-07-30",
                  href: "#notice/20260724010",
                  link_type: "published_by_agency",
                  confidence: "strong",
                  method: "agency_canonical_v1",
                  provenance: {
                    source_system: "ocp-recent-contract-awards",
                    source_record_id: "ocp:20260724010",
                    source_fields: ["agency_name"],
                    basis: "money_agency_name",
                    input_value: "Citywide Administrative Services",
                  },
                },
                {
                  subject_ref: "contract:MA1-857-20228801961",
                  object_kind: "contract",
                  contract_id: "MA1-857-20228801961",
                  label: "QUADIENT INC",
                  when: "12/16/2021",
                  href: null,
                  link_type: "published_by_agency",
                  confidence: "strong",
                  method: "agency_canonical_v1",
                  provenance: {
                    source_system: "passport-public-contracts",
                    source_record_id: "passport:MA1-857-20228801961",
                    source_fields: ["agency_name"],
                    basis: "money_agency_name",
                    input_value: "Citywide Administrative Services",
                  },
                },
              ],
            },
          },
        },
      },
    },
    certification: { edges: [], by_agency: [], by_exam: [] },
  });
  const contracts = view.categories.find((category) => category.id === "contracts");
  assert.equal(contracts.items.length, 2);
  const noticeItem = contracts.items.find((item) => item.id === "20260724010");
  const contractItem = contracts.items.find((item) => item.subject_ref === "contract:MA1-857-20228801961");
  assert.equal(noticeItem.href, "/notices/20260724010");
  assert.equal(contractItem.href, "/vendors/QUADIENT/");
  assert.equal(noticeItem.claim.object_href, "/notices/20260724010");
  assert.equal(contractItem.claim.object_href, "/vendors/QUADIENT/");

  const html = renderAgencyConstellationDeferredFragment(view);
  assert.match(
    html,
    /class="ui-constellation-link agency-edge-link" href="\/notices\/20260724010"[^>]*>[\s\S]*?Heat Pump Water Heaters/,
  );
  assert.doesNotMatch(html, /agency-edge-link" href="#notice\/20260724010"/);
  assert.match(
    html,
    /class="ui-constellation-link agency-edge-link" href="\/vendors\/QUADIENT\/"[^>]*>[\s\S]*?QUADIENT INC/,
  );
  // Exact warrant tokens stay claim inspectors, not the object destination.
  assert.match(html, /edge-prov-why[\s\S]*?claim=contracts%3Anotice%3A20260724010/);
});

// On December 31, 2026 the certification file began to use the canonical id for
// the Housing Authority. No source named the old id any more, its reviewed
// redirect left the lookup, and the evening refresh was refused. A redirect is
// needed most when nothing uses the old address any longer.
test("a published redirect is kept when no source uses the old id, for as long as its page exists", () => {
  const certified = (agency_id, agency_name) => ({ certification: { by_agency: [{ agency_id, agency_name, edge_count: 2 }] } });
  const build = (sources, ...pages) => buildAgencyRouteIdentityReport(
    { ...sources, published_redirects: publishedRedirects(new Set(pages)) }, publisherRows);
  const named = build(certified("n-y-c-housing-authority", "N.Y.C. Housing Authority"), "housing-authority");
  const unnamed = build(certified("housing-authority", "Housing Authority"), "housing-authority");
  assert.deepEqual(unnamed.aliases, [{
    from: "/agencies/n-y-c-housing-authority/", to: "/agencies/housing-authority/",
    source_id: "n-y-c-housing-authority", canonical_id: "housing-authority",
  }]);
  assert.deepEqual(unnamed.aliases, named.aliases);
  assert.equal(unnamed.constellation_only_source_count, unnamed.cases.length);
  // The report says which sources name an id today, and does not claim one that does not.
  assert.deepEqual([named, unnamed].map((report) => report.cases[0].sources), [["exam_certification"], []]);
  assert.deepEqual(build(certified("housing-authority", "Housing Authority")).aliases, [], "its page is gone");
});

test("every reviewed redirect in the lookup survives sources that name none of the old ids", () => {
  const lookup = JSON.parse(readFileSync(join(ROOT, "site/data/agency_constellation_lookup.json"), "utf8"));
  const kept = publishedRedirects(new Set(Object.keys(lookup.by_id))).map((row) => [row.source_id, row.canonical_id]);
  const reviewed = new Set(AGENCY_ROUTE_CLASSIFICATIONS.map((row) => row.source_id));
  assert.deepEqual(
    Object.fromEntries(kept),
    Object.fromEntries(Object.entries(lookup.aliases).filter(([id]) => reviewed.has(id))),
  );
});

// The old agency addresses are written in three places: the reviewed table, the
// site's own map, and the generated report. This list names every place they
// disagree, which of them hold the address, and why. It can only shrink: a new
// difference fails, and so does a listed one that is gone. The sources below are
// made up, so an evening's data cannot change the answer.
const KNOWN_REDIRECT_DIFFERENCES = Object.freeze({
  "board-meetings": {
    in: "table, report",
    why: "The table calls it a redirect to itself. It is a generic label with a page of its own, not a redirect.",
  },
  "city-university-of-new-york": {
    in: "report",
    why: "The report takes it from the publisher's own name list. Nobody has reviewed it, and the site does not redirect it.",
  },
  "mta-construction-development": {
    in: "table, map",
    why: "Reviewed, and the site redirects it. The report has never listed it, and listing it needs a new release of the agency lookup.",
  },
  "mta-nyct": {
    in: "table, map",
    why: "Reviewed, and the site redirects it. The report has never listed it, and listing it needs a new release of the agency lookup.",
  },
  "new-york-city-emergency-management": {
    in: "map",
    why: "The site redirects it. The table has no reviewed row for it.",
  },
  "new-york-city-public-schools": {
    in: "map",
    why: "The site redirects it. The table has no reviewed row for it.",
  },
});

test("the reviewed table, the site's map and the report agree on every old address but the listed ones", () => {
  const source = readFileSync(join(ROOT, "site/agency_identity.mjs"), "utf8");
  const [, rows] = source.match(/const ROUTE_ALIAS_TARGETS = new Map\((\[[\s\S]*?\n\])\);/);
  const siteMap = Object.fromEntries(JSON.parse(rows.replace(/,(\s*\])/g, "$1")));
  for (const [id, target] of Object.entries(siteMap)) assert.equal(agencyRouteAliasTarget(id), target);
  const table = Object.fromEntries(AGENCY_ROUTE_CLASSIFICATIONS
    .filter((row) => row.classification === "alias_to_canonical").map((row) => [row.source_id, row.canonical_id]));
  const unreviewed = {
    "agency:id:city-university-of-new-york": {
      root: { canonical_name: "City University of New York" },
      domains: { money: { status: "matched", count: 1, objects: [{ subject_ref: "contract:EXAMPLE", domain: "money", object_kind: "contract", label: "Example" }] } },
    },
  };
  const report = Object.fromEntries(buildAgencyRouteIdentityReport({
    intelligence: { by_ref: unreviewed },
    published_redirects: publishedRedirects(new Set(Object.values(table))),
  }, publisherRows).aliases.map((row) => [row.source_id, row.canonical_id]));
  const lists = { table, map: siteMap, report };
  const ids = [...new Set(Object.values(lists).flatMap(Object.keys))].sort();
  const differing = ids.filter((id) => new Set(Object.values(lists).map((list) => list[id])).size > 1);
  assert.deepEqual(
    Object.fromEntries(differing.map((id) => [id, Object.keys(lists).filter((name) => lists[name][id]).join(", ")])),
    Object.fromEntries(Object.entries(KNOWN_REDIRECT_DIFFERENCES).map(([id, known]) => [id, known.in])),
  );
});

test("lookup materialization includes Parks multi-category demo when built", () => {
  const path = join(ROOT, "site/data/agency_constellation_lookup.json");
  if (!existsSync(path)) {
    // Build may not have run yet in pure unit environments; model coverage above is enough.
    return;
  }
  const lookup = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(lookup.verified_demo, "agency:id:parks-and-recreation");
  assert.ok(lookup.by_id[PARKS]);
  assert.ok(lookup.by_id[PARKS].matched_categories >= 3);
  assert.equal(lookup.by_id[PARKS].categories.contracts.method, "passport_ei_graph_v1");
  assert.ok(
    lookup.by_id[PARKS].categories.contracts.count > 45,
    "Parks contracts must use the sharded PASSPort graph, not the 1550-row core slice",
  );
  assert.equal(lookup.aliases["n-y-c-housing-authority"], "housing-authority");
  assert.equal(lookup.by_id["n-y-c-housing-authority"], undefined);
  assert.equal(lookup.by_id["housing-authority"].subject_ref, "agency:id:housing-authority");

  const report = JSON.parse(readFileSync(join(ROOT, "site/data/agency_route_identity_report.json"), "utf8"));
  // Exact constellation-only and classification counts move when refresh adds
  // unresolved aliases; keep schema alignment and non-empty populations.
  assert.ok(report.cases.length > 0, "route-identity cases must stay non-empty");
  assert.equal(report.constellation_only_source_count, report.cases.length);
  assert.ok(report.cases.every((row) => row.classification && row.basis));
  const classificationCounts = report.classification_counts || {};
  const classificationValues = Object.values(classificationCounts);
  assert.ok(classificationValues.length > 0, "classification_counts must stay populated");
  assert.ok(classificationValues.every((value) => Number.isInteger(value) && value >= 0));
  assert.equal(
    classificationValues.reduce((sum, value) => sum + value, 0),
    report.cases.length,
  );
});

test("previously published constellation agencies are recoverable after a rolling window empties", () => {
  const root = mkdtempSync(join(tmpdir(), "agency-constellation-previous-"));
  try {
    const lookupPath = join(root, "agency_constellation_lookup.json");
    writeFileSync(lookupPath, JSON.stringify({
      by_id: {
        "borough-president-brooklyn": { path: "/agencies/borough-president-brooklyn/" },
        "rent-guidelines-board": { path: "/agencies/rent-guidelines-board/" },
        "charter-revision-commission": { path: "/agencies/charter-revision-commission/" },
      },
    }));
    const previous = previouslyPublishedAgencyIds(lookupPath);
    assert.equal(previous.has("borough-president-brooklyn"), true);
    assert.equal(previous.has("rent-guidelines-board"), true);
    assert.equal(previous.has("charter-revision-commission"), true);
    assert.deepEqual(previouslyPublishedAgencyIds(join(root, "missing.json")), new Set());

    // Agencies absent from AGENCY_GROUPS still enter the candidate set when they
    // were previously published, so retention can keep their directory entries.
    const candidates = new Set(candidateAgencyIds({
      intelligence: { by_ref: {} },
      certification: { by_agency: [] },
      fiscal_context: { by_agency: {} },
      authority_procurement: { notices: [] },
      publisher_agency_rows: [],
    }, previous));
    assert.equal(candidates.has("rent-guidelines-board"), true);
    assert.equal(candidates.has("charter-revision-commission"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record's publisher timestamp reads as a date and time, never as raw ISO", () => {
  const html = renderAgencyCategorySection({
    id: "meetings",
    label: "Meetings and hearings",
    status: "matched",
    count: 2,
    items: [
      { id: "20261014023", subject_ref: "notice:20261014023", label: "Joint Public Hearing", date: "2026-11-09T14:30:00.000", source: "city_record", href: "/notices/20261014023" },
      { id: "20261014026", subject_ref: "notice:20261014026", label: "Public Hearing", date: "2026-12-09", source: "city_record", href: "/notices/20261014026" },
    ],
  });
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T|\.000/);
  assert.match(text, /November 9, 2026 at 2:30 PM New York time/);
  assert.match(text, /December 9, 2026/);
});

test("source identity rows read an observation stamp as a date, never as raw ISO", () => {
  const html = renderAgencyIdentitySection({
    path: "/agencies/parks-and-recreation/",
    display_name: "Parks and Recreation",
    identity_evidence: {
      schema: "test",
      observations: [{
        source_record_ref: "source_record:city_record:20261014023",
        source_record_id: "20261014023",
        source_field: "agency_name",
        source_value: "Parks and Recreation",
        method: "exact",
        confidence: "strong",
        observed_at: "2026-11-09T14:30:00.000",
      }],
    },
  });
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.doesNotMatch(text, /T\d\d:\d\d:\d\d\.\d{3}/);
  assert.match(text, /Observed November 9, 2026 at 2:30 PM New York time/);
});

test("a publisher stamp at midnight reads as a date, and a non-stamp is left as written", () => {
  assert.equal(formatPublisherWhen("2026-11-27T00:00:00.000"), "November 27, 2026");
  assert.equal(formatPublisherWhen("2026-12-09"), "December 9, 2026");
  assert.equal(formatPublisherWhen("2026-11-09T14:30:00.000"), "November 9, 2026 at 2:30 PM New York time");
  assert.equal(formatPublisherWhen("Quarterly"), "Quarterly");
  assert.equal(formatPublisherWhen(null), "");
});
