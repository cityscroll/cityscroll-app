import assert from "node:assert/strict";
import test from "node:test";

import {
  DETAIL_BODY_LIMIT,
  classifyPropertyPattern,
  corpusSha256,
  currentPropertyExtraction,
  detectPropertyJargon,
  detectPropertySignals,
  evaluatePropertyA11yRatchet,
  fetchCorpus,
  propertyA11yRatchetMetrics,
  renderedNoticeSurfaces,
  searchExcerptForTerm,
} from "../tools/property_a11y_census.mjs";

test("City Record census retries transient service failures", async () => {
  const statuses = [503, 503, 200];
  const delays = [];
  const result = await fetchCorpus({}, {
    fetchImpl: async () => {
      const status = statuses.shift();
      return { ok: status === 200, status, json: async () => [{ request_id: "retry-proof" }] };
    },
    sleep: async (milliseconds) => { delays.push(milliseconds); },
  });
  assert.deepEqual(result.rows, [{ request_id: "retry-proof" }]);
  assert.deepEqual(delays, [250, 500]);
});

test("City Record census retries transient network and body-read failures", async () => {
  let calls = 0;
  const delays = [];
  const result = await fetchCorpus({}, {
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      if (calls === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => { throw new TypeError("terminated"); },
        };
      }
      return { ok: true, status: 200, json: async () => [{ request_id: "network-retry-proof" }] };
    },
    sleep: async (milliseconds) => { delays.push(milliseconds); },
  });
  assert.deepEqual(result.rows, [{ request_id: "network-retry-proof" }]);
  assert.deepEqual(delays, [250, 500]);
  assert.equal(calls, 3);
});

test("City Record census surfaces attempt count when network failures exhaust retries", async () => {
  const delays = [];
  await assert.rejects(
    fetchCorpus({}, {
      attempts: 3,
      fetchImpl: async () => { throw new TypeError("fetch failed"); },
      sleep: async (milliseconds) => { delays.push(milliseconds); },
    }),
    /network failure after 3 attempts: fetch failed/,
  );
  assert.deepEqual(delays, [250, 500]);
});

test("City Record census does not retry permanent request failures", async () => {
  let requests = 0;
  await assert.rejects(
    fetchCorpus({}, {
      fetchImpl: async () => { requests += 1; return { ok: false, status: 400 }; },
      sleep: async () => assert.fail("permanent failures must not sleep"),
    }),
    /HTTP 400 after 1 attempt/,
  );
  assert.equal(requests, 1);
});

function ratchetReport(gradeLevel, templatedFraction, lensGradeLevel) {
  return {
    overall: {
      lens_view: { mean_grade: lensGradeLevel },
      plain_language: {
        authored_summary: { mean_grade: gradeLevel },
        templated_fraction: templatedFraction,
      },
    },
  };
}

test("property census classifies specific patterns before the disposition catch-all", () => {
  const cases = [
    ["pending_destruction", "Official notice of pending destruction of unauthorized tobacco"],
    ["unclaimed_property", "Owners are wanted by the Property Clerk; property is without claimants"],
    ["forest_timber_sale", "Forest Management Project: sale of timber and firewood"],
    ["lease_or_real_property_rfp", "Request for proposals for leasing opportunities"],
    ["surplus_auction", "The City is selling surplus assets at an auto auction"],
    ["direct_property_sale", "Notice of Public Sale of Residential Property"],
    ["medallion_auction", "Notice of winning bidders from a medallion auction"],
    ["udaap", "Urban Development Action Area Project (UDAAP) disposition"],
    ["acquisition_or_easement", "Public hearing for an acquisition and easement"],
    ["disposition", "Public hearing on the proposed disposition area"],
  ];
  for (const [expected, text] of cases) {
    assert.equal(classifyPropertyPattern({ short_title: text }), expected, text);
  }
});

test("rendered surfaces mirror the title and detail-body boundaries", () => {
  const row = {
    short_title: "<b>A &amp; B</b>",
    additional_description_1: `<p>${"word ".repeat(1500)}</p>`,
    additional_description_2: "This field is fetched but not rendered in the full-notice disclosure.",
  };
  const surfaces = renderedNoticeSurfaces(row);
  assert.equal(surfaces.title, "A & B");
  assert.equal(surfaces.detail_body.length, DETAIL_BODY_LIMIT);
  assert.doesNotMatch(surfaces.combined, /fetched but not rendered/);
  assert.equal(surfaces.plain_summary, "", "an unrelated notice honestly has no forced template");
  assert.equal(surfaces.lens_view, "A & B", "fallback cards retain the original title");
});

test("the census scores the receipt-backed authored summary separately from official prose", () => {
  const surfaces = renderedNoticeSurfaces({
    request_id: "20241112003",
    section_name: "Property Disposition",
    type_of_notice_description: "Public Hearings",
    short_title: "Notice of voluntary public hearing",
    additional_description_1: "A voluntary public hearing will be held on November 26, 2024 about the listed property.",
  });
  assert.match(surfaces.plain_summary, /This notice is about a public hearing on a property matter\./);
  assert.match(surfaces.plain_summary, /The hearing was held on November 26, 2024\./);
  assert.doesNotMatch(surfaces.plain_summary, /voluntary/);
  assert.equal(surfaces.lens_view, "This is a public hearing about property; the hearing was held on November 26, 2024.");
  assert.doesNotMatch(surfaces.lens_view, /Notice of voluntary public hearing/);
});

test("query excerpts use the same 70-character radius and are absent without a term", () => {
  const row = { additional_description_1: `${"a".repeat(90)} hearing ${"b".repeat(90)}` };
  assert.equal(searchExcerptForTerm(row), null);
  const excerpt = searchExcerptForTerm(row, "hearing");
  assert.ok(excerpt.startsWith("…"));
  assert.ok(excerpt.endsWith("…"));
  assert.equal(excerpt.length, 2 + 70 + "hearing".length + 70);
});

test("timed-event and action signals stay source-grounded", () => {
  const signals = detectPropertySignals({
    event_date: "2026-09-01T10:00:00.000",
    additional_description_1: "Bids must be received no later than August 20. Mail an objection within 30 days. Written comments may be submitted by email.",
  });
  assert.equal(signals.structured_event_date, true);
  assert.equal(signals.bid_deadline, true);
  assert.equal(signals.objection_deadline, true);
  assert.equal(signals.object_action, true);
  assert.equal(signals.comment_action, true);
});

test("current extraction measurement reuses Property stage and participation extractors", () => {
  const current = currentPropertyExtraction({
    type_of_notice_description: "Sale",
    event_date: "2026-09-01T10:00:00.000",
    additional_description_1: "Show Dates: Prospective bidders are required to attend the public showing which will be held on August 10, 2026. All bid proposals must be received no later than August 20, 2026.",
  });
  assert.equal(current.stage_auction_or_rfp, true);
  assert.equal(current.event_date_as_action_deadline, false);
  assert.equal(current.typed_bid_deadline, true);
  assert.equal(current.bid_deadline_step, true);
  assert.equal(current.inspection_or_showing_step, true);
  assert.equal(current.objection_step, false);
  assert.equal(current.bid_action, true);
  assert.equal(current.source_receipted_action, true);
  assert.equal(current.outcome_prompt_eligible, false);
});

test("current extraction measures passed-action outcome prompts without inventing a handoff", () => {
  const current = currentPropertyExtraction({
    request_id: "20260601001",
    start_date: "2026-06-01T00:00:00.000",
    type_of_notice_description: "Sale",
    short_title: "Timber sale",
    additional_description_1: "Sealed bids must be submitted no later than July 1, 2026.",
  }, { today: "2026-08-04" });
  assert.equal(current.source_receipted_action, true);
  assert.equal(current.outcome_prompt_eligible, true);
  assert.equal(current.outcome_prompt_passed_action, true);
  assert.equal(current.outcome_prompt_official_handoff, false);
});

test("current extraction reports future source-grounded objection and comment support", () => {
  const current = currentPropertyExtraction({
    type_of_notice_description: "Public Hearings",
    short_title: "Property disposition",
    additional_description_1: "Mail written comments to the agency by September 1. Objections must be mailed to 100 Main Street within 30 days.",
  }, { today: "2026-08-04" });
  assert.equal(current.comment_step, true);
  assert.equal(current.objection_step, true);
  assert.equal(current.source_receipted_action, true);
});

test("jargon inventory only records literal source-language evidence", () => {
  const jargon = detectPropertyJargon({
    additional_description_1: "Pursuant to Section 12, notice is hereby given that the Disposition Area will be conveyed by sealed bid.",
  });
  assert.equal(jargon.pursuant_to, true);
  assert.equal(jargon.notice_hereby_given, true);
  assert.equal(jargon.disposition_area, true);
  assert.equal(jargon.conveyance, true);
  assert.equal(jargon.sealed_bid, true);
  assert.equal(jargon.udaap, false);
});

test("corpus fingerprint is deterministic and source-field sensitive", () => {
  const row = { request_id: "1", short_title: "Disposition" };
  assert.equal(corpusSha256([row]), corpusSha256([{ short_title: "Disposition", request_id: "1" }]));
  assert.notEqual(corpusSha256([row]), corpusSha256([{ ...row, short_title: "Auction" }]));
  assert.equal(corpusSha256([row]), corpusSha256([{ ...row, ignored_field: "not in the source contract" }]));
});

test("the census ratchet tracks lens grade beside authored grade and template coverage", () => {
  const baseline = {
    metrics: {
      grade_level: { direction: "max", baseline: 5.2 },
      lens_grade_level: { direction: "max", baseline: 7.1 },
      templated_fraction: { direction: "min", baseline: 0.99 },
    },
  };
  assert.deepEqual(propertyA11yRatchetMetrics(ratchetReport(5.1, 0.995, 7.0)), {
    grade_level: 5.1,
    lens_grade_level: 7,
    templated_fraction: 0.995,
  });
  assert.equal(evaluatePropertyA11yRatchet(ratchetReport(5.1, 0.995, 7.0), baseline).pass, true);

  const coverageDrop = evaluatePropertyA11yRatchet(ratchetReport(5.1, 0.98, 7.0), baseline);
  assert.equal(coverageDrop.pass, false);
  assert.equal(coverageDrop.metrics.grade_level.pass, true);
  assert.equal(coverageDrop.metrics.lens_grade_level.pass, true);
  assert.equal(coverageDrop.metrics.templated_fraction.pass, false);

  const gradeRegression = evaluatePropertyA11yRatchet(ratchetReport(5.3, 0.995, 7.0), baseline);
  assert.equal(gradeRegression.pass, false);
  assert.equal(gradeRegression.metrics.grade_level.pass, false);
  assert.equal(gradeRegression.metrics.lens_grade_level.pass, true);
  assert.equal(gradeRegression.metrics.templated_fraction.pass, true);

  const lensRegression = evaluatePropertyA11yRatchet(ratchetReport(5.1, 0.995, 7.2), baseline);
  assert.equal(lensRegression.pass, false);
  assert.equal(lensRegression.metrics.grade_level.pass, true);
  assert.equal(lensRegression.metrics.lens_grade_level.pass, false);
});
