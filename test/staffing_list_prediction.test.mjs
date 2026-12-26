import { SITE_SOURCE } from "./helpers/site_source.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { validatePrediction } from "../worker/src/lib/prediction_contract.mjs";
import {
  STAFFING_LIST_COHORT_FLOOR,
  STAFFING_LIST_METHOD,
  attachStaffingListForecast,
  buildScheduleListPairs,
  buildStaffingLagModel,
  buildStaffingListBacktest,
} from "../worker/src/lib/staffing_list_prediction.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const history = JSON.parse(readFileSync(
  join(ROOT, "site/data/exam_sources/annual_schedule_history.json"),
  "utf8",
));
const aggregates = JSON.parse(readFileSync(
  join(ROOT, "site/data/exam_sources/civil_service_list_aggregates.json"),
  "utf8",
));
const artifact = JSON.parse(readFileSync(join(ROOT, "site/data/staffing_exams.json"), "utf8"));
const indexHtml = SITE_SOURCE;
const i18n = readFileSync(join(ROOT, "site/i18n.js"), "utf8");

const built = buildScheduleListPairs(history.records, aggregates.records);
const model = buildStaffingLagModel(built.pairs);

test("historical schedule exact-join produces a meaningful aggregate-only corpus", () => {
  assert.equal(built.join.method, "exact_exam_number_zero_pad");
  assert.ok(built.join.matched_pairs >= 200, `matched pairs=${built.join.matched_pairs}`);
  assert.equal(built.join.matched_pairs, built.pairs.length);
  assert.equal(
    built.join.distinct_schedule_exams,
    built.join.matched_pairs + Object.values(built.join.misses).reduce((sum, n) => sum + n, 0),
  );
  assert.ok(built.pairs.every((pair) => pair.application_close <= pair.established_date));
  assert.doesNotMatch(JSON.stringify(built.pairs), /first_name|last_name|list_rank|applicant_name/i);
});

test("nearest-rank ECDF cohorts honor the n>=20 floor and citywide back-off", () => {
  assert.equal(model.floor, STAFFING_LIST_COHORT_FLOOR);
  assert.ok(model.cohorts.citywide.n >= 200);
  assert.ok(model.cohorts.open_competitive.n >= STAFFING_LIST_COHORT_FLOOR);
  assert.ok(model.cohorts.promotion.n >= STAFFING_LIST_COHORT_FLOOR);
  for (const cohort of Object.values(model.cohorts)) {
    assert.ok(cohort.p10_days <= cohort.p50_days);
    assert.ok(cohort.p50_days <= cohort.p90_days);
  }
  // Cohort sizes move when the active-list aggregate snapshot refreshes; keep the
  // n≥20 floor + distinct open vs promotion medians as the durable ratchet.
  assert.ok(model.cohorts.open_competitive.n >= 200);
  assert.ok(model.cohorts.promotion.n >= STAFFING_LIST_COHORT_FLOOR);
  assert.ok(Number.isFinite(model.cohorts.open_competitive.median_months));
  assert.ok(Number.isFinite(model.cohorts.promotion.median_months));
  assert.notEqual(
    model.cohorts.open_competitive.median_months,
    model.cohorts.promotion.median_months,
    "cards must use their exam-type cohort rather than one global median",
  );
});

test("strict 2025 time-split uses the shared scorecard and withholds undercoverage", () => {
  const result = buildStaffingListBacktest(built.pairs);
  assert.ok(result.scorecard.resolved_backtest_predictions >= 50);
  assert.equal(result.scorecard.occurrence_quintiles_monotone, null);
  assert.equal(result.scorecard.ship_bar.checks.occurrence_quintiles_monotone, true);
  assert.equal(result.scorecard.ship_bar.status, "fail");
  assert.equal(result.scorecard.ship_bar.checks.interval_coverage, false);
  assert.equal(result.scorecard.public_projection, "cohort_statistic_only");
});

// The staffing artifact is refreshed from the live publisher every night, so
// exams leave the open window and gain an established list. Select exams by
// the property under test instead of naming upstream exam numbers.
const openCompetitiveForecasts = artifact.exams.filter((row) =>
  row.list_establishment_forecast?.cohort === "open_competitive");

test("qualified emission uses cityscroll.prediction.v0 and the registered staffing kind", () => {
  const exam = openCompetitiveForecasts[0];
  assert.ok(exam, "the refreshed artifact carries at least one open-competitive forecast");
  const stamped = attachStaffingListForecast(exam, model, {
    publicProjection: "per_matter_projection",
    generatedAt: "2026-08-03T00:00:00Z",
  });
  const prediction = stamped.list_establishment_forecast.prediction;
  validatePrediction(prediction);
  assert.equal(prediction.subject_ref, `exam:${exam.exam_number}`);
  assert.equal(prediction.predicted_event_kind, "staffing.list_established");
  assert.equal(prediction.basis.method, STAFFING_LIST_METHOD);
});

test("materialized staffing artifact exposes only cohort statistics below the ship bar", () => {
  assert.equal(artifact.list_establishment_prediction.join.matched_pairs, built.pairs.length);
  assert.equal(artifact.list_establishment_prediction.backtest.scorecard.public_projection,
    "cohort_statistic_only");
  assert.deepEqual(artifact.list_establishment_predictions, []);
  const withForecast = artifact.exams.filter((exam) => exam.list_establishment_forecast);
  assert.ok(withForecast.length > 20);
  assert.ok(withForecast.every((exam) => exam.list_establishment_forecast.prediction === null));
  for (const exam of artifact.exams) {
    for (const key of Object.keys(exam.list_aggregate || {})) {
      assert.doesNotMatch(key, /first_name|last_name|list_rank|score|applicant/i);
    }
  }
});

test("exam phase spine links to the compact eligible-list timing explainer", () => {
  assert.match(indexHtml, /data-staffing-list-benchmark="1"/);
  assert.match(indexHtml, /data-staffing-list-prediction="1"/);
  assert.match(indexHtml, /data-staffing-list-law-context="1"/);
  assert.match(indexHtml, /flags-and-historical-patterns\/\?lang=.*#eligible-list-timing/);
  assert.match(indexHtml, /data-benchmark-subject="eligible-list-establishment"/);
  assert.match(indexHtml, /data-benchmark-cohort=/);
  assert.match(indexHtml, /data-prediction-subject="eligible-list-establishment"/);
  assert.match(indexHtml, /data-prediction-value=/);
  assert.match(i18n, /exam_list_benchmark_html:\s*"\{cohort\} benchmark: Across \{n\} exams since \{year\}/);
  assert.doesNotMatch(i18n, /Past exams like this show an eligible list about/);
  assert.doesNotMatch(i18n, /exam_list_benchmark_html:\s*"Predicted based on/);
  const guide = readFileSync(new URL("../site/guide/_articles/flags-and-historical-patterns.md", import.meta.url), "utf8");
  assert.match(guide, /No applicant names, scores, or ranks/);
  assert.match(guide, /by exam number, from the filing deadline to list establishment/);
});

test("cohort-only resident copy names the exam-type benchmark, not a title-specific estimate", () => {
  assert.ok(openCompetitiveForecasts.length >= 2, "two open-competitive forecasts to compare");
  const [openA, openB] = openCompetitiveForecasts;
  const promotion = artifact.exams.find((row) => row.list_establishment_forecast?.cohort === "promotion");
  assert.ok(openA?.list_establishment_forecast);
  assert.ok(openB?.list_establishment_forecast);
  assert.ok(promotion?.list_establishment_forecast);
  assert.equal(openA.list_establishment_forecast.prediction, null);
  assert.equal(openB.list_establishment_forecast.prediction, null);
  assert.equal(openA.list_establishment_forecast.cohort, openB.list_establishment_forecast.cohort);
  assert.equal(openA.list_establishment_forecast.median_months, openB.list_establishment_forecast.median_months);
  assert.equal(openA.list_establishment_forecast.public_projection, "cohort_statistic_only");
  assert.match(i18n, /exam_list_benchmark_cohort_open_competitive:\s*"Open-competitive"/);
  assert.match(i18n, /exam_list_benchmark_cohort_promotion:\s*"Promotion"/);
  assert.notEqual(
    promotion.list_establishment_forecast.median_months,
    openA.list_establishment_forecast.median_months,
  );
  assert.equal(promotion.list_establishment_forecast.n, model.cohorts.promotion.n);
});
