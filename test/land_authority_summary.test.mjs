/**
 * Bounded Land authority summary.
 *
 *   node --test test/land_authority_summary.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  LAND_PROCEDURE_PROFILE_REGISTRY,
  LAND_PROCEDURE_PROFILE_REGISTRY_VERSION,
} from "../site/land_procedure_profiles.mjs";
import { buildLandPhaseView } from "../site/land_phase_spine.mjs";
import { resolveLandActionProcedures } from "../site/land_action_procedure_resolution.mjs";
import { buildUlurpStatutoryClockView } from "../site/ulurp_statutory_clock.mjs";
import {
  LAND_AUTHORITY_SUMMARY_JOIN_VERSION,
  LAND_AUTHORITY_SUMMARY_MAX_BYTES,
  LAND_AUTHORITY_SUMMARY_RECEIPT_SCHEMA,
  LAND_AUTHORITY_SUMMARY_SCHEMA,
  LAND_AUTHORITY_SUMMARY_SPECIMENS,
  LAND_AUTHORITY_SUMMARY_STATUSES,
  assertLandAuthoritySummaries,
  buildLandAuthoritySummary,
  stampLandAuthoritySummary,
  resolveLandAuthoritySourceBasis,
  resolveLandAuthoritySummary,
  
} from "../site/land_authority_summary.mjs";
import { materializeLandAuthoritySummaries } from "../site/land_authority_summary_materialize.mjs";
import {
  landAuthoritySummaryHTML,
  landAuthorityPanelProjection,
  rememberLandAuthoritySummaries,
} from "../site/land_authority_summary_view.mjs";
import { rowToSodaShape } from "../warehouse/lib/zap_lookup.mjs";
import { shapeZapLookupRow } from "../worker/src/lib/zap_projects_lookup_kv.mjs";
import {
  PAYLOAD_JSON,
  RECEIPT_JSON,
  buildLandAuthoritySummaryFromRepo,
} from "../tools/build_land_authority_summary.mjs";
import { reconcileDerivedArchitectureEvidence } from "../tools/architecture_evidence_shards.mjs";
import { SITE_SOURCE } from "./helpers/site_source.mjs";

const requireJson = createRequire(import.meta.url);
const gold = requireJson("./fixtures/land_authority_summary/gold.v1.json");
const elurpCorpus = requireJson("./fixtures/land_authority_summary/elurp_197e_corpus.v1.json");
const geography = requireJson("../site/data/community_board_geography_lookup.json");
const warehouse = requireJson("../site/data/zap_projects_warehouse_lookup.json");
const landDefault = requireJson("../site/data/land_default_ulurp.json");
const landOutcomesSeed = requireJson("../site/data/land_outcomes_seed.json");
const hearings = requireJson("../site/data/land_upcoming_hearings.json");
// LDP-16: "Follow next decision" gates on the corpus-wide reliability
// measurement, which in turn depends on a loaded authority-summary corpus.
// Load the real committed corpus once, matching how site/app/land.mjs loads
// it before rendering any panel, so this file's affordance assertions
// measure the actual materialized reliability rather than an empty corpus.
rememberLandAuthoritySummaries(requireJson("../site/data/land_authority_summary.json"));
const materializerSrc = readFileSync(new URL("../site/land_authority_summary.mjs", import.meta.url), "utf8");
const builderSrc = readFileSync(new URL("../tools/build_land_authority_summary.mjs", import.meta.url), "utf8");
const viewSrc = readFileSync(new URL("../site/land_authority_summary_view.mjs", import.meta.url), "utf8");

// 2026Q0210, 2025M0252, 2024M0244, 2026K0123, and 2025K0305 are frozen
// specimens; their input and outcome data live in gold.v1.json's
// "frozen_rows"/"frozen_outcomes" maps instead of being looked up live, the
// same pattern used in test/land_action_procedure_resolution.test.mjs, so a
// daily refresh rotating any of them out of the live warehouse cannot break
// this file.
function warehouseRow(projectId) {
  return gold.frozen_rows?.[projectId] || (warehouse.rows || []).find((row) => row.project_id === projectId);
}

function defaultRow(projectId) {
  return (landDefault.projects || []).find((row) => row.project_id === projectId);
}

function projectHearings(projectId) {
  return (hearings.hearings || []).filter((row) => row.project_id === projectId);
}

function outcomeFor(projectId) {
  const list = landDefault.outcomes?.by_project?.[projectId] || {};
  const seed = landOutcomesSeed.by_project?.[projectId] || {};
  const frozen = gold.frozen_outcomes?.[projectId] || {};
  return { ...frozen, ...list, ...seed };
}

function summarize(projectId, overrides = {}) {
  const project = defaultRow(projectId) || warehouseRow(projectId);
  const outcome = outcomeFor(projectId);
  return buildLandAuthoritySummary({
    project,
    geography,
    outcomes: {
      dispositions: outcome.dispositions,
      generated_at: outcome.generated_at || landDefault.generated_at,
    },
    publishedOpportunities: {
      hearings: projectHearings(projectId),
      generated_at: hearings.generated_at,
    },
    asOf: landDefault.generated_at,
    generatedAt: landDefault.generated_at,
    ...overrides,
  });
}

function affectedRefs(summary) {
  return (summary.affected_actor_refs || []).map((row) => row.body_ref);
}

test("A1 2026Q0210 first paint keeps Council, CB12 observation, and published next separate", () => {
  const summary = summarize("2026Q0210");
  const expected = gold.specimens["council-2026Q0210"].expect;
  assert.equal(summary.schema, LAND_AUTHORITY_SUMMARY_SCHEMA);
  assert.equal(summary.status, expected.status);
  assert.equal(summary.procedure_id, expected.procedure_id);
  assert.equal(summary.procedure_resolution, expected.procedure_resolution);
  assert.equal(summary.current_stage.stage_id, expected.current_stage_id);
  assert.equal(summary.current_stage.spine_phase_id, expected.current_phase_id);
  assert.deepEqual(summary.current_actor_refs, expected.current_actor_refs);
  assert.equal(summary.current_role, expected.current_role);
  assert.match(summary.effect, /approve|disapprove/i);
  const firstPaintBasis = resolveLandAuthoritySourceBasis(summary);
  assert.equal(firstPaintBasis.profile.registry_version, LAND_PROCEDURE_PROFILE_REGISTRY_VERSION);
  assert.equal(firstPaintBasis.phase.source_field, "current_milestone");
  assert.equal(firstPaintBasis.geography.source_type, "affected_review_body_for");
  assert.ok(affectedRefs(summary).includes(expected.observed_cb));
  const observed = summary.observed.recommendations.find((row) => row.body_ref === expected.observed_cb);
  assert.equal(observed.value, expected.observed_value);
  assert.equal(observed.votes_for, 29);
  assert.equal(observed.votes_against, 1);
  assert.equal(summary.published_next_opportunity.status, expected.published_next_status);
  assert.equal(summary.next_procedural_body, null);
  assert.equal(summary.expected_next_stage.stage_id, "ulurp_197c.mayoral_review");
  assert.notEqual(summary.expected_next_stage?.stage_id, summary.published_next_opportunity?.source_id);

  const html = landAuthoritySummaryHTML(summary, { t: (key) => key, escape: (value) => String(value ?? "") });
  assert.match(html, /data-land-authority-summary-first-paint="1"/);
  assert.match(html, /data-land-authority-stage="ulurp_197c.city_council_review"/);
  assert.match(html, /data-land-authority-role="conditional_decision_maker"/);
  assert.match(html, /data-land-authority-effect="1"/);
  assert.match(html, /data-land-authority-expected-next="ulurp_197c.mayoral_review"/);
  assert.match(html, /data-land-authority-published-next="none"/);
  assert.match(html, /community-board:queens-cb-12/);
  assert.match(html, /Favorable/);
});

test("A1 2025K0305 keeps multi-CD bodies, draft-only observation, and source-explicit CPC next", () => {
  const summary = summarize("2025K0305");
  const expected = gold.specimens["multi-cd-draft-2025K0305"].expect;
  assert.equal(summary.status, expected.status);
  assert.equal(summary.current_stage.stage_id, expected.current_stage_id);
  assert.equal(summary.current_role, expected.current_role);
  assert.deepEqual(affectedRefs(summary), expected.affected_body_refs);
  assert.equal(summary.observed.status, expected.observed_status);
  assert.equal(summary.observed.recommendations.length, 0);
  assert.equal(summary.expected_next_stage.stage_id, expected.expected_next_stage_id);
  // The published next opportunity is the project's next listed hearing: it rotates with
  // the hearings artifact and is absent once that hearing passes. The summary states
  // which one holds, and the procedural body follows it exactly, never the profile successor.
  const publishedNext = summary.published_next_opportunity;
  assert.ok(["published", "none"].includes(publishedNext.status));
  if (publishedNext.status === "published") {
    assert.equal(summary.next_procedural_body.body_ref, publishedNext.body_ref);
    assert.ok(summary.next_procedural_body.source_id);
    assert.notEqual(summary.next_procedural_body.body_ref, "community-board:brooklyn-cb-11");
  } else {
    assert.equal(summary.next_procedural_body, null);
  }
  assert.notEqual(
    summary.published_next_opportunity.source_id,
    summary.expected_next_stage.stage_id,
    "published next stays source-explicit and is not the profile successor",
  );
});

test("A1 2025M0252 keeps CPC current-stage interpretation off observed CB5/BP outcomes", () => {
  const summary = summarize("2025M0252");
  const expected = gold.specimens["cpc-vs-observed-2025M0252"].expect;
  assert.equal(summary.current_stage.stage_id, expected.current_stage_id);
  assert.deepEqual(summary.current_actor_refs, expected.current_actor_refs);
  assert.equal(summary.current_role, expected.current_role);
  assert.equal(summary.current_actor_refs.includes("community-board:manhattan-cb-05"), false);
  assert.equal(summary.current_actor_refs.includes("borough-president:manhattan"), false);
  const observedRefs = summary.observed.recommendations.map((row) => row.body_ref);
  assert.ok(observedRefs.includes("community-board:manhattan-cb-05"));
  assert.ok(observedRefs.includes("borough-president:manhattan"));
  assert.equal(summary.expected_next_stage, null);
});

test("A2 mixed, unknown, draft-only, stale, and unresolved stay explicit", () => {
  const mixed = summarize("2024M0244");
  assert.equal(mixed.status, "unknown");
  assert.equal(mixed.reason, "mixed_procedure");
  assert.equal(mixed.current_role, null);
  assert.equal(mixed.effect, null);
  assert.equal(mixed.current_stage.spine_phase_id, "cpc");

  const unknown = summarize("2026K0123");
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.reason, "unresolved_procedure");

  const missingStage = buildLandAuthoritySummary({
    project: { ...warehouseRow("2025K0305"), current_milestone: null },
    geography,
  });
  assert.equal(missingStage.status, "unknown");
  assert.equal(missingStage.reason, "missing_current_stage");

  const stale = summarize("2026Q0210", { stale: true });
  assert.equal(stale.status, "unknown");
  assert.equal(stale.reason, "stale_source");
  assert.equal(stale.freshness.stale, true);

  const titleOnly = buildLandAuthoritySummary({
    project: {
      project_id: "TITLEONLY",
      project_name: "Community Board 12 mapping",
      current_milestone: "Community Board Review",
    },
    geography,
  });
  assert.equal(titleOnly.status, "unknown");
});

test("A3 provenance distinguishes profile, phase, geography, and publisher sources", () => {
  const summary = summarize("2026Q0210");
  // Provenance shared by every summary is published once on the payload, so a
  // reader resolves it rather than reading it off the summary directly.
  const basis = resolveLandAuthoritySourceBasis(summary);
  assert.equal(basis.profile.source_type, "reviewed_static_registry");
  assert.equal(basis.profile.effect_source, "reviewed_static_registry");
  assert.equal(basis.phase.source_type, "publisher_current_milestone");
  assert.equal(basis.geography.source_type, "affected_review_body_for");
  assert.equal(basis.publisher.source_type, "published_hearing");
  assert.equal(basis.publisher.checked, true);
});

test("A4 materializer is bounded, fetch-free, and settles inside the first-paint budget", () => {
  for (const src of [materializerSrc, builderSrc]) {
    assert.equal(/\bfetch\s*\(/.test(src), false);
    assert.equal(/zap-api-production|hgx4-8ukb|socrata/i.test(src), false);
  }
  assert.equal(/zap-api-production|hgx4-8ukb/i.test(viewSrc), false);
  assert.match(viewSrc, /data\/land_authority_summary\.json/);
  const built = buildLandAuthoritySummaryFromRepo();
  const payload = JSON.parse(readFileSync(new URL(`../${PAYLOAD_JSON}`, import.meta.url), "utf8"));
  const receipt = JSON.parse(readFileSync(new URL(`../${RECEIPT_JSON}`, import.meta.url), "utf8"));
  assert.deepEqual(built.payload, payload);
  assert.deepEqual(built.receipt, receipt);
  assertLandAuthoritySummaries(payload, receipt, { payloadBytes: receipt.generation.payload_bytes });
  assert.equal(payload.schema, LAND_AUTHORITY_SUMMARY_SCHEMA);
  assert.equal(receipt.schema, LAND_AUTHORITY_SUMMARY_RECEIPT_SCHEMA);
  assert.equal(receipt.join_version, LAND_AUTHORITY_SUMMARY_JOIN_VERSION);
  // Regression caught: land_default/receipt lockstep and resolved+unknown complement.
  assert.ok(receipt.counts.universe > 0);
  assert.equal(receipt.counts.universe, receipt.inputs.land_default.count);
  assert.equal(receipt.counts.resolved + receipt.counts.unknown, receipt.counts.universe);
  assert.equal(Object.keys(payload.summaries).length, receipt.counts.universe);
  assert.equal(Buffer.byteLength(JSON.stringify(payload)) < LAND_AUTHORITY_SUMMARY_MAX_BYTES, true);
  // LAND_AUTHORITY_SUMMARY_SPECIMENS.council (2026Q0210) left the 40-row
  // Default Land snapshot this materializer reads, so it has no entry in the
  // real production payload; any currently-resolved entry demonstrates the
  // same "materializer actually resolves something" invariant this checks.
  assert.ok(Object.values(payload.summaries).some((summary) => summary.status === LAND_AUTHORITY_SUMMARY_STATUSES.RESOLVED));
  assert.match(SITE_SOURCE, /authHTML\(|landAuthoritySummaryHTML\(/);
  assert.doesNotMatch(SITE_SOURCE, /zap-api-production\.herokuapp\.com\/projects/);
});

test("A4 stamping is additive and existing land row/phase/outcome contracts stay intact", () => {
  const original = warehouseRow("2025K0305");
  const shaped = rowToSodaShape({ ...original }, { asOf: "2026-08-30T00:00:00.000Z" });
  assert.equal(shaped.actions, original.actions);
  assert.equal(shaped.procedure_resolution, "uniform");
  assert.equal(shaped.affected_review_bodies.borough_board, true);
  assert.equal(shaped.authority_summary.procedure_id, "ulurp_197c");
  assert.equal(shaped.authority_summary.published_next_opportunity.status, "unknown");

  const workerShaped = shapeZapLookupRow({ ...original }, { asOf: "2026-08-30T00:00:00.000Z" });
  assert.equal(workerShaped.authority_summary.current_stage.spine_phase_id, "pre_application");

  const stamped = stampLandAuthoritySummary({ ...original }, { geography });
  assert.equal(stamped.actions, original.actions);
  assert.equal(stamped.community_district, original.community_district);

  const view = buildLandPhaseView({
    schema_version: 1,
    project_id: "2025M0252",
    events: [{
      id: "obs-cpc",
      kind: "zap_milestone",
      title: "CPC Public Meeting - Vote",
      time: { value: "2026-06-30", certainty: "actual" },
      source: { id: "zap", url: "https://zap.planning.nyc.gov/projects/2025M0252" },
    }],
  }, { open_data: warehouseRow("2025M0252"), geography });
  assert.equal(view.current.phase_id, "cpc");
  assert.equal(view.procedure_resolution, "uniform");
  assert.equal(view.affected_review_bodies.borough_board, false);
});

test("architecture-evidence projections reconcile the materializer card", () => {
  const result = reconcileDerivedArchitectureEvidence();
  assert.equal(result.status, "PASS", result.findings.join("; "));
  assert.equal(
    result.evidence.projections["site/data/land_authority_summary.json"].represented_card_ids.includes(
      "cityscroll-engineering/authority-summary-materializer",
    ),
    true,
  );
});

test("fixture materializer does not copy expected next into next_procedural_body", () => {
  // Keep asOf inside the published-opportunity freshness window for the
  // committed hearings vintage (LAND_AUTHORITY_PUBLISHED_OPPORTUNITY_MAX_AGE_DAYS).
  // 2025K0305's disposition/outcome history dropped out of the committed
  // outcome sources during a refresh (the project itself is still live); its
  // outcome is frozen in gold.v1.json's "frozen_outcomes" map (see outcomeFor
  // above) instead of looked up live.
  const { payload } = materializeLandAuthoritySummaries({
    landDefault: {
      generated_at: landDefault.generated_at,
      projects: [defaultRow("2025K0305") || warehouseRow("2025K0305")],
      outcomes: { by_project: { "2025K0305": outcomeFor("2025K0305") } },
    },
    geography,
    publishedOpportunities: hearings,
    artifactHashes: { land_default: "a".repeat(64), geography: "b".repeat(64), upcoming_hearings: "c".repeat(64) },
  });
  const summary = payload.summaries["2025K0305"];
  assert.equal(summary.expected_next_stage.stage_id, "ulurp_197c.community_board_review");
  // The procedural body comes only from a published hearing for this project, never from
  // the expected next stage: with a listed hearing it is that hearing's body, and with none
  // it stays absent.
  if (summary.published_next_opportunity.status === "published") {
    assert.equal(summary.next_procedural_body.body_ref, summary.published_next_opportunity.body_ref);
  } else {
    assert.equal(summary.next_procedural_body, null);
  }
  assert.ok(statSync(new URL("../site/land_authority_summary.mjs", import.meta.url)).size > 0);
});

// ---------------------------------------------------------------------------
// LDP-32: authority evidence-state and affordance gating over the real ELURP
// regression corpus (E1-E4). Project fixtures are LDP-31's own phase-spine
// specimens (they already carry the exact ZAP API vs. Open Data evidence
// this resolver needs) — reused here rather than duplicated.
// ---------------------------------------------------------------------------

function elurpProjectFixture(shortId) {
  return requireJson(`./fixtures/land_phase_spine/${shortId}.json`);
}

function summarizeElurp(specimenKey, overrides = {}) {
  const specimen = elurpCorpus.specimens[specimenKey];
  const project = elurpProjectFixture(specimen.project_id);
  return buildLandAuthoritySummary({
    ...project,
    geography,
    asOf: elurpCorpus.as_of,
    generatedAt: elurpCorpus.as_of,
    ...overrides,
  });
}

test("LDP-32 A1/A2 2024Q0356 (E1) renders DCP certification stage with a parallel CB/BP expected transition", () => {
  const expected = elurpCorpus.specimens["E1-2024Q0356"].expect;
  const summary = summarizeElurp("E1-2024Q0356");
  assert.equal(summary.status, expected.status);
  assert.equal(summary.procedure_id, expected.procedure_id);
  assert.equal(summary.procedure_resolution, expected.procedure_resolution);
  assert.equal(summary.current_stage.stage_id, expected.current_stage_id);
  assert.equal(summary.current_stage.spine_phase_id, expected.current_phase_id);
  assert.equal(summary.current_role, expected.current_role);
  assert.deepEqual(summary.current_actor_refs, expected.current_actor_refs);
  assert.match(summary.effect, /certifies.*complete/i);
  // The two distinct observed phases the corpus calls for: the CEQR-track
  // milestone mapping (environmental) and the review-track authority phase
  // (pre_application) that DCP still holds because no certification/local
  // review has started.
  assert.equal(summary.source_basis.phase.milestone_phase_id, expected.milestone_phase_id);
  assert.equal(summary.source_basis.phase.phase_id, expected.current_phase_id);
  assert.equal(summary.expected_next_stage.group_id, expected.expected_next_group_id);
  assert.deepEqual(summary.expected_next_stage.stage_ids, expected.expected_next_stage_ids);
  assert.equal(summary.next_procedural_body, null);

  const resolution = resolveLandActionProcedures(elurpProjectFixture("2024Q0356"));
  assert.equal(resolution.land_actions[0].application_id, expected.canonical_application_id);
  assert.equal(resolution.land_actions[0].action_type, expected.action_type);

  const html = landAuthoritySummaryHTML(summary, { t: (key) => key, escape: (value) => String(value ?? "") });
  assert.doesNotMatch(html, /formal ULURP/i);
  assert.doesNotMatch(html, /not found in checked materializations/i);
});

for (const [key, id] of [["E2-2024Q0419", "2024Q0419"], ["E3-2025R0257", "2025R0257"]]) {
  test(`LDP-32 A1 ${id} keeps the C-prefixed exact identifier, retains the Open Data alias, and terminates at CPC`, () => {
    const expected = elurpCorpus.specimens[key].expect;
    const summary = summarizeElurp(key);
    assert.equal(summary.status, expected.status);
    assert.equal(summary.procedure_id, expected.procedure_id);
    assert.equal(summary.procedure_resolution, expected.procedure_resolution);
    assert.equal(summary.current_stage.stage_id, expected.current_stage_id);
    assert.equal(summary.current_stage.spine_phase_id, expected.current_phase_id);
    assert.equal(summary.current_role, expected.current_role);
    assert.deepEqual(summary.current_actor_refs, expected.current_actor_refs);
    assert.equal(summary.expected_next_stage, expected.expected_next_stage_id);

    const resolution = resolveLandActionProcedures(elurpProjectFixture(id));
    const action = resolution.land_actions[0];
    assert.equal(action.action_type, expected.action_type);
    assert.equal(action.application_id, expected.canonical_application_id, "the C-prefix never converts this to ordinary ULURP");
    assert.equal(action.procedure_id, "elurp_197e");
    assert.equal(action.aliases[0].application_id, expected.open_data_alias, "the narrower Open Data id is retained as a provenance-tagged alias, not discarded");

    const clock = buildUlurpStatutoryClockView({ ...elurpProjectFixture(id).open_data, ulurp_non: "ELURP" });
    assert.equal(clock.status, "ineligible");
    assert.equal(clock.reason, "wrong_procedure");
  });
}

test("LDP-32 A8 2026X0362 (E4) exposes the observed Council path without inferring the §197-e(k) variant", () => {
  const expected = elurpCorpus.specimens["E4-2026X0362"].expect;
  const project = elurpProjectFixture("2026X0362");
  const summary = summarizeElurp("E4-2026X0362");
  // The broad procedure and canonical application id are source-observed and
  // uniform; nothing here selects the agency housing variant.
  assert.equal(summary.procedure_id, expected.procedure_id);
  assert.equal(summary.procedure_resolution, expected.procedure_resolution);
  assert.notEqual(summary.procedure_id, "elurp_197e_k");
  // The broad § 197-e profile has no city_council stage — a Council-terminal
  // observed outcome under an unresolved variant honestly stays unknown
  // rather than manufacturing a certification or CPC stage for it.
  assert.equal(summary.status, expected.status);
  assert.equal(summary.reason, expected.reason);
  assert.equal(summary.current_stage.stage_id, expected.current_stage_id);
  assert.equal(summary.current_stage.spine_phase_id, expected.observed_current_phase_id);
  assert.equal(summary.current_role, null);
  assert.equal(summary.effect, null);

  const resolution = resolveLandActionProcedures(project);
  assert.equal(resolution.land_actions[0].application_id, expected.canonical_application_id);
  assert.equal(resolution.land_actions[0].action_type, expected.action_type);

  const html = landAuthoritySummaryHTML(summary, { t: (key) => key, escape: (value) => String(value ?? "") });
  assert.doesNotMatch(html, /city planning commission/i, "no synthetic CPC stage for an observed Council-only route");
});

test("A3/A4 published_next_opportunity: published/none/unknown/stale evidence states", () => {
  const project = { ...elurpProjectFixture("2024Q0419") };

  // unknown: no hearings source supplied at all.
  const unknownSummary = buildLandAuthoritySummary({ ...project, geography, asOf: "2026-08-23" });
  assert.equal(unknownSummary.published_next_opportunity.status, "unknown");
  assert.equal(unknownSummary.published_next_opportunity.checked, false);

  // none: a checked, empty hearings source with a vintage.
  const noneSummary = buildLandAuthoritySummary({
    ...project,
    geography,
    asOf: "2026-08-23",
    publishedOpportunities: { hearings: [], generated_at: "2026-08-20T00:00:00.000Z" },
  });
  assert.equal(noneSummary.published_next_opportunity.status, "none");
  assert.equal(noneSummary.published_next_opportunity.checked, true);
  assert.equal(noneSummary.published_next_opportunity.checked_vintage, "2026-08-20");

  // published: a checked hearings source with a future dated row for this project.
  const publishedSummary = buildLandAuthoritySummary({
    ...project,
    geography,
    asOf: "2026-08-23",
    publishedOpportunities: {
      hearings: [{ project_id: "2024Q0419", hearing_date: "2026-09-15", representing: "City Planning Commission", milestone_title: "CPC Public Hearing" }],
      generated_at: "2026-08-20T00:00:00.000Z",
    },
  });
  assert.equal(publishedSummary.published_next_opportunity.status, "published");
  assert.equal(publishedSummary.published_next_opportunity.checked, true);
  assert.equal(publishedSummary.published_next_opportunity.date, "2026-09-15");

  // stale: a checked hearings source whose vintage is outside the freshness contract.
  const staleSummary = buildLandAuthoritySummary({
    ...project,
    geography,
    asOf: "2026-08-23",
    publishedOpportunities: { hearings: [], generated_at: "2026-01-01T00:00:00.000Z" },
  });
  assert.equal(staleSummary.published_next_opportunity.status, "stale");
  assert.equal(staleSummary.published_next_opportunity.checked, true);

  for (const [summary, key] of [
    [unknownSummary, "land_authority_opportunity_unknown"],
    [noneSummary, "land_authority_opportunity_none"],
    [publishedSummary, null],
    [staleSummary, "land_authority_opportunity_stale"],
  ]) {
    const html = landAuthoritySummaryHTML(summary, { t: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k), escape: (v) => String(v ?? "") });
    assert.doesNotMatch(html, /not found in checked materializations/i);
    if (key) assert.match(html, new RegExp(key));
  }
});

test("A5/A6 calendar and watch affordances gate on real inputs, not project id alone", () => {
  const project = elurpProjectFixture("2025R0257");
  const esc = (value) => String(value ?? "");
  const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);

  // No published date -> no calendar button, ever.
  const noDate = buildLandAuthoritySummary({ ...project, geography, asOf: "2026-08-23" });
  assert.equal(noDate.published_next_opportunity.date, null);
  const noDateHtml = landAuthoritySummaryHTML(noDate, { t, escape: esc });
  assert.doesNotMatch(noDateHtml, /data-land-authority-calendar="1"/);

  // A published, dated opportunity earns the calendar button.
  const dated = buildLandAuthoritySummary({
    ...project,
    geography,
    asOf: "2026-08-23",
    publishedOpportunities: {
      hearings: [{ project_id: "2025R0257", hearing_date: "2026-09-01", representing: "City Planning Commission" }],
      generated_at: "2026-08-20T00:00:00.000Z",
    },
  });
  const datedHtml = landAuthoritySummaryHTML(dated, { t, escape: esc });
  assert.match(datedHtml, /data-land-authority-calendar="1"/);

  // 2025R0257 (E3) is CPC-terminal: no materialized next decision -> "Follow this project", not "Follow next decision".
  const terminal = summarizeElurp("E3-2025R0257");
  assert.equal(terminal.expected_next_stage, null);
  const terminalHtml = landAuthoritySummaryHTML(terminal, { t, escape: esc });
  assert.match(terminalHtml, /data-project-follow="project"/);
  assert.doesNotMatch(terminalHtml, /data-project-follow="next_decision"/);

  // 2024Q0356 (E1) has a materialized parallel CB/BP transition -> "Follow next decision".
  const nextDecision = summarizeElurp("E1-2024Q0356");
  const nextDecisionHtml = landAuthoritySummaryHTML(nextDecision, { t, escape: esc });
  assert.match(nextDecisionHtml, /data-project-follow="next_decision"/);

  const projection = landAuthorityPanelProjection(terminal);
  assert.equal(projection.watch_target, "project");
  assert.equal(projection.calendar_eligible, false);
  const nextDecisionProjection = landAuthorityPanelProjection(nextDecision);
  assert.equal(nextDecisionProjection.watch_target, "next_decision");
});

test("LDP-32 negative corpus: no forbidden state ever coexists with its counterpart", () => {
  const specimenIds = ["2024Q0356", "2024Q0419", "2025R0257", "2026X0362"];
  for (const id of specimenIds) {
    const project = elurpProjectFixture(id);
    const summary = buildLandAuthoritySummary({ ...project, geography, asOf: "2026-08-23" });
    const html = landAuthoritySummaryHTML(summary, { t: (key) => key, escape: (value) => String(value ?? "") });
    const isExplicitElurp = summary.procedure_id === "elurp_197e" || summary.procedure_id === "elurp_197e_k";

    // 1. explicit ELURP and visible "formal ULURP" never coexist.
    if (isExplicitElurp) assert.doesNotMatch(html, /formal ULURP/i, `${id}: ELURP must not read as formal ULURP`);

    // 2. a resolved procedure profile and an unknown procedure_resolution never coexist.
    if (summary.source_basis.profile) {
      assert.notEqual(summary.procedure_resolution, "unknown", `${id}: a resolved profile implies a resolved action set`);
    }

    // 3. explicit ELURP and a live §197-c statutory clock never coexist.
    if (isExplicitElurp) {
      const clock = buildUlurpStatutoryClockView({ ...project.open_data, ulurp_non: "ELURP" });
      assert.equal(clock.status, "ineligible", `${id}: ELURP never gets a §197-c clock`);
      assert.equal(clock.reason, "wrong_procedure");
    }

    // 4. the ordinary (broad, non-variant) ELURP profile and a Council/Mayor stage never coexist.
    if (summary.procedure_id === "elurp_197e") {
      assert.notEqual(summary.current_stage?.stage_id, "city_council", `${id}: broad elurp_197e has no Council stage`);
      assert.doesNotMatch(String(summary.expected_next_stage?.stage_id || ""), /city_council|mayoral/i);
    }

    // 5. an unchecked source and a "not found" copy never coexist.
    if (summary.published_next_opportunity.checked !== true) {
      assert.equal(summary.published_next_opportunity.status, "unknown", `${id}: unchecked always reads as unknown, never a checked-and-empty result`);
      assert.doesNotMatch(html, /No published next opportunity found/i);
    }

    // 6. no published date and an active calendar action never coexist.
    if (!summary.published_next_opportunity.date) {
      assert.doesNotMatch(html, /data-land-authority-calendar="1"/, `${id}: no dated event means no calendar button`);
    }
  }
});

// The record-capacity projection states that an applicant is not a
// decision-maker and points the reader here for the body that decides. That
// referral is only honest if this panel keeps saying what each procedure
// actually gives a Community Board, rather than one flattened label.
test("Community Board authority stays procedure-specific and is never flattened to one label", () => {
  const boardStages = [];
  for (const profile of LAND_PROCEDURE_PROFILE_REGISTRY.profiles || []) {
    for (const stage of profile.stages || []) {
      if (!/community_board/.test(stage.stage_id)) continue;
      boardStages.push({ procedure_id: profile.procedure_id, ...stage });
    }
  }
  assert.ok(boardStages.length >= 2, "more than one procedure models a Community Board stage");

  for (const stage of boardStages) {
    assert.ok(stage.effect, `${stage.stage_id} states its own effect`);
    assert.ok(stage.role, `${stage.stage_id} states its own role`);
    // The effect describes what this procedure lets the board do, not a bare
    // verdict on its power.
    assert.match(stage.effect, /recommendation|hearing|waiver/i);
    assert.notEqual(
      stage.effect.trim().toLowerCase(),
      "nonbinding",
      `${stage.stage_id} does not reduce to a one-word verdict`,
    );
  }

  // Different procedures give a board materially different text, so a reader
  // is never shown one procedure's effect in another's place.
  const byProcedure = new Map(boardStages.map((stage) => [stage.procedure_id, stage.effect]));
  assert.ok(byProcedure.size >= 2);
  assert.equal(
    new Set(byProcedure.values()).size,
    byProcedure.size,
    "each procedure's Community Board effect is written for that procedure",
  );

  // And the summary reads its effect from the resolved profile rather than a
  // constant, so the panel a capacity row refers a reader to stays the one
  // procedure-specific source of authority language.
  const summary = summarize(LAND_AUTHORITY_SUMMARY_SPECIMENS.council);
  if (summary.status === LAND_AUTHORITY_SUMMARY_STATUSES.RESOLVED) {
    const profile = (LAND_PROCEDURE_PROFILE_REGISTRY.profiles || [])
      .find((entry) => entry.procedure_id === summary.procedure_id);
    assert.ok(profile, "the resolved summary names a registered procedure profile");
    const stage = (profile.stages || []).find((entry) => entry.stage_id === summary.current_stage?.stage_id);
    if (stage) {
      assert.equal(summary.effect, stage.effect);
      assert.equal(summary.current_role, stage.role);
    }
  }
});

test("published_next_defaults apply only to status none, never unknown or stale", () => {
  const defaults = {
    status: "none",
    checked: true,
    checked_vintage: "2026-08-20",
    source: "land_upcoming_hearings",
    source_id: null,
    label: "No published opportunity",
    date: null,
    representing: null,
    phase_id: null,
    body_ref: null,
  };
  const payload = { published_next_defaults: defaults };

  const unknown = resolveLandAuthoritySummary({
    published_next_opportunity: { status: "unknown", checked: false },
  }, payload);
  assert.equal(unknown.published_next_opportunity.status, "unknown");
  assert.equal(unknown.published_next_opportunity.checked, false);
  assert.equal(unknown.published_next_opportunity.label, undefined);

  const stale = resolveLandAuthoritySummary({
    published_next_opportunity: {
      status: "stale",
      checked: true,
      checked_vintage: "2026-01-01",
      label: null,
    },
  }, payload);
  assert.equal(stale.published_next_opportunity.status, "stale");
  assert.equal(stale.published_next_opportunity.label, null);
  assert.equal(stale.published_next_opportunity.checked_vintage, "2026-01-01");

  const none = resolveLandAuthoritySummary({
    published_next_opportunity: { status: "none" },
  }, payload);
  assert.equal(none.published_next_opportunity.status, "none");
  assert.equal(none.published_next_opportunity.checked, true);
  assert.equal(none.published_next_opportunity.label, "No published opportunity");
  assert.equal(none.published_next_opportunity.checked_vintage, "2026-08-20");
});

test("freshness source_vintages merge keeps an explicit null UNKNOWN", () => {
  const knownVintage = "2026-08-20T00:00:00.000Z";
  const summary = {
    freshness: {
      source_vintages: { hearings_generated_at: null },
    },
  };
  const payload = {
    freshness_defaults: {
      source_vintages: { hearings_generated_at: knownVintage },
    },
  };
  const resolved = resolveLandAuthoritySummary(summary, payload);
  assert.equal(
    resolved.freshness.source_vintages.hearings_generated_at,
    null,
    "explicit null on the summary must win over a hoisted default",
  );
});
