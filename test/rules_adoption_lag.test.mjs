/**
 * Public view and committed-artifact contract checks for rules adoption-lag
 * estimates. Offline model fitting and backtests live outside the public runtime.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  attachAdoptionLagEstimate,
  adoptionLagGhostFromModel,
} from "../site/rules_adoption_lag_view.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_NAME = "rules_adoption_lag";

describe("rules adoption lag — ghost segment", () => {
  it("renders only after comment_close has occurred", () => {
    const model = {
      model_name: MODEL_NAME,
      train_from: "2013-01-01",
      train_to: "2024-12-31",
      backtest: { ship_bar_passed: true, public_projection: "per_matter_projection" },
      citywide: {
        cohort: "citywide · rules.comment_close→rules.adoption",
        n: 100,
        p10_days: 14,
        p50_days: 42,
        p90_days: 120,
        p25_days: 28,
        p75_days: 70,
        quantiles_complete: true,
        train_from: "2013-01-01",
        probability_adoption_365d: 0.5,
      },
      agencies: {},
    };
    const open = {
      request_id: "20260101001",
      stage: "comment-open",
      agency: "Transportation",
      events: [
        {
          event_type: "comment_close",
          valid_at: "2026-09-01",
          status: "scheduled",
        },
      ],
    };
    assert.equal(adoptionLagGhostFromModel(open, model, { now: "2026-07-01" }), null);

    const closed = {
      ...open,
      stage: "comment-closed",
      events: [
        {
          event_type: "comment_close",
          valid_at: "2026-06-01",
          status: "occurred",
        },
      ],
    };
    const ghost = adoptionLagGhostFromModel(closed, model, { now: "2026-07-01" });
    assert.ok(ghost);
    assert.equal(ghost.event_dot, false);
    assert.equal(ghost.dashed, true);
    assert.equal(ghost.chip, "Estimate");
    assert.match(ghost.pattern_line, /Comments closed 2026-06-01/);

    const adopted = {
      ...closed,
      events: [
        ...closed.events,
        { event_type: "adoption", valid_at: "2026-06-20", status: "occurred" },
      ],
    };
    assert.equal(adoptionLagGhostFromModel(adopted, model, { now: "2026-07-01" }), null);
  });

  it("attachAdoptionLagEstimate stamps the phase view", () => {
    const model = {
      train_from: "2013-01-01",
      backtest: { ship_bar_passed: true },
      citywide: {
        n: 50,
        p10_days: 10,
        p50_days: 40,
        p90_days: 100,
        p25_days: 20,
        p75_days: 60,
        quantiles_complete: true,
        train_from: "2013-01-01",
      },
      agencies: {},
    };
    const view = { request_id: "x", phases: [] };
    const rec = {
      request_id: "x",
      stage: "comment-closed",
      events: [{ event_type: "comment_close", valid_at: "2026-05-01", status: "occurred" }],
    };
    const next = attachAdoptionLagEstimate(view, rec, model, { now: "2026-06-01" });
    assert.ok(next.adoption_lag_estimate);
  });
});

describe("rules adoption lag — committed artifacts", () => {
  it("ships model + evidence with a passing ship bar", () => {
    const modelPath = join(ROOT, "site/data/rules_adoption_lag_model.json");
    const evidencePath = join(ROOT, "docs/evidence/rules-adoption-lag/backtest.json");
    assert.ok(existsSync(modelPath), "model artifact missing");
    assert.ok(existsSync(evidencePath), "backtest evidence missing");
    const model = JSON.parse(readFileSync(modelPath, "utf8"));
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    assert.equal(model.model_name, MODEL_NAME);
    assert.equal(model.method, "phase_duration_ecdf");
    assert.ok(model.citywide?.quantiles_complete);
    assert.equal(evidence.ship_bar_passed, true);
    assert.ok(evidence.local_scorecard.resolved_backtest_predictions >= 50);
    assert.ok(evidence.local_scorecard.interval_coverage != null);
    const cov = evidence.local_scorecard.interval_coverage;
    assert.ok(Math.abs(cov - 0.8) <= 0.1 + 1e-9, `coverage ${cov}`);
    const parity = evidence.refresh_measurement?.lifecycle_census;
    assert.equal(parity?.count_equals_scope, true);
    for (const stage of ["all", "proposal", "public_process", "adoption", "effective", "unstaged"]) {
      assert.equal(parity.stepper_counts[stage], parity.filter_scope_counts[stage]);
      assert.equal(parity.stepper_counts[stage], parity.record_census[stage]);
    }
    assert.equal(
      parity.stepper_counts.adoption,
      parity.record_census.adoption,
      "adoption step count must equal the underlying record census",
    );
    assert.ok(parity.adoption_parity.newly_included_stale_records > 0);
    assert.ok(parity.adoption_parity.legacy_signals_outside_stepper > 0);
    assert.equal(
      Object.values(parity.adoption_parity.honest_gap_counts_by_stepper_stage)
        .reduce((sum, count) => sum + count, 0),
      parity.adoption_parity.legacy_signals_outside_stepper,
    );

    const view = JSON.parse(readFileSync(join(ROOT, "site/data/rules_adoption_predictions.json"), "utf8"));
    assert.ok(view.items.every((item) => item.lifecycle_phase === "public_process"));
    assert.ok(view.items.some((item) => item.assertion?.status === "expired"));
  });
});

describe("rules adoption lag — contract tests still green (smoke)", () => {
  it("prediction contract rejects unknown event kinds", async () => {
    const { buildPrediction } = await import("../worker/src/lib/prediction_contract.mjs");
    assert.throws(
      () => buildPrediction({
        subject_ref: "notice:1",
        predicted_event_kind: "rules.predicted_adoption",
        claim: "timing",
        predicted_window: { p10: "2026-01-01", p50: "2026-02-01", p90: "2026-03-01" },
        probability: 0.5,
        basis: {
          method: "phase_duration_ecdf",
          n: 10,
          train_from: "2020-01-01",
          train_to: "2024-12-31",
          cohort: "citywide",
          evidence_event_ids: ["e1"],
          statute_ref: null,
        },
        model_name: MODEL_NAME,
        model_version: "1.0.0",
        generated_at: "2025-01-01T12:00:00.000Z",
        supersedes_prediction_id: null,
        status: "open",
        resolved_by_event_id: null,
      }),
      /unknown predicted_event_kind/,
    );
  });
});
