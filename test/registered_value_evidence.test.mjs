import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { deriveContractSignals } from "../capabilities/procurement_contract_signals.mjs";
import {
  centsToAmount,
  reconstructRegisteredValueMovement,
  registeredAmountCents,
} from "../capabilities/registered_value_evidence.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const cases = readJson("./fixtures/registered_value_cases.json");
const appFixture = readJson("./fixtures/procurement-detail-parity/ct107120258801626.json");

const release = {
  release_id: cases.release_id,
  as_of: cases.as_of,
  ledger_cutoff: cases.ledger_cutoff,
  rows: cases.rows,
  actions: cases.actions,
};

function reproduce(prime, version, extras = {}) {
  return reconstructRegisteredValueMovement({
    ...release,
    prime_contract_id: prime,
    contract_version: version,
    ...extras,
  });
}

test("Firematic moves 158997.84 to 208687.62, an increase of 49689.78 that the dated action explains", () => {
  const result = reproduce("CT1-857-20228800365", "3");
  assert.equal(result.supported, true);
  assert.equal(result.reader, "registered_value_evidence");
  assert.equal(result.fact.original_amount, "158997.84");
  assert.equal(result.fact.current_amount, "208687.62");
  assert.equal(result.fact.delta_amount, "49689.78");
  assert.equal(result.fact.delta_cents, 4968978);
  assert.equal(result.fact.movement, "increase");
  assert.equal(result.explanation.explains_observed_movement, true);
  assert.equal(result.explanation.residual_cents, 0);
  assert.equal(result.explanation.signed_actions.length, 1);
  assert.equal(result.duplicate_decisions.some((entry) => entry.decision === "repeated_import"), true);
  assert.equal(result.fact.generic_value_change_signal.id, "value_change");
  assert.equal(result.evidence_receipt.as_of, "2026-11-10");
  assert.equal(result.evidence_receipt.observed_delta_cents, 4968978);
  assert.ok(result.cohort.included_identities.includes("CT107120258801626@7"));
});

test("TAMEER grows 336522.68 and a 26112.93 action leaves an unallocated residual", () => {
  const result = reproduce("CT1-850-20228802305", "4");
  assert.equal(result.fact.delta_amount, "336522.68");
  assert.equal(result.fact.delta_cents, 33652268);
  assert.equal(result.explanation.explained_amount, "26112.93");
  assert.equal(result.explanation.residual_amount, "310409.75");
  assert.equal(result.explanation.explains_observed_movement, false);
  assert.equal(result.supported, true);
  assert.deepEqual(result.held_reasons, []);
});

test("the app fixture version 7 keeps equal 10869881 values and emits no growth signal", () => {
  const published = appFixture.analytical_evidence.row;
  assert.equal(published.prime_contract_id, "CT107120258801626");
  assert.equal(published.contract_version, "7");
  assert.equal(published.original_registered_amount, 10869881);
  assert.equal(published.current_registered_amount, 10869881);
  const rows = cases.rows.map((row) => row.prime_contract_id === published.prime_contract_id ? { ...row, ...published } : row);
  const result = reproduce(published.prime_contract_id, published.contract_version, { rows });
  assert.equal(result.fact.original_amount_cents, 1086988100);
  assert.equal(result.fact.current_amount_cents, 1086988100);
  assert.equal(result.fact.delta_cents, 0);
  assert.equal(result.fact.movement, "unchanged");
  assert.equal(result.fact.generic_value_change_signal, null);
  assert.equal(result.explanation.explains_observed_movement, true);
  const generic = deriveContractSignals({
    valueDelta: { original_amount: 10869881, current_amount: 10869881, change_percent: 0 },
  });
  assert.equal(generic.some((signal) => signal.id === "value_change"), false);
});

test("a changed input changes the cents, and a missing amount is withheld", () => {
  const changedRows = cases.rows.map((row) => (
    row.prime_contract_id === "CT1-857-20228800365"
      ? { ...row, current_registered_amount: 208687.63 }
      : row
  ));
  const changed = reproduce("CT1-857-20228800365", "3", { rows: changedRows });
  assert.equal(changed.fact.delta_cents, 4968979);
  assert.equal(changed.explanation.explains_observed_movement, false);
  assert.equal(changed.evidence_receipt.residual_cents, 1);

  const missing = reproduce("CT1-857-20228800365", "3", {
    rows: cases.rows.map((row) => (
      row.prime_contract_id === "CT1-857-20228800365"
        ? { ...row, current_registered_amount: null }
        : row
    )),
  });
  assert.equal(missing.supported, false);
  assert.equal(missing.reader, "source_records");
  assert.equal(missing.fact, null);
  assert.ok(missing.held_reasons.includes("missing_amounts"));
  assert.equal(missing.source_records.some((row) => row.prime_contract_id === "CT1-857-20228800365"), true);
  assert.equal(JSON.stringify(missing).includes("misconduct"), false);
});

test("mixed versions, conflicting primes, invented matches, and release mismatch stay on source records", () => {
  const mixed = reconstructRegisteredValueMovement({
    ...release,
    prime_contract_id: "CT1-857-20228800365",
    contract_version: "3",
    rows: cases.rows.concat([{ ...cases.rows[0], contract_version: "9", current_registered_amount: 1 }]),
  });
  assert.equal(mixed.supported, false);
  assert.ok(mixed.held_reasons.includes("mixed_versions"));

  const conflictingPrimes = reconstructRegisteredValueMovement({ ...release });
  assert.equal(conflictingPrimes.supported, false);
  assert.deepEqual(conflictingPrimes.held_reasons, ["multiple_conflicting_primes"]);
  assert.equal(conflictingPrimes.reader, "source_records");

  const invented = reproduce("CT1-857-20228800365", "3", {
    actions: [{
      action_id: "vendor-only",
      prime_vendor: "Firematic",
      prime_contract_id: "CT1-857-20228800365-EXTRA",
      contract_version: "3",
      action_date: "2024-06-01",
      kind: "increase",
      amount: 49689.78,
    }],
  });
  assert.equal(invented.explanation.signed_actions.length, 0);
  assert.equal(invented.explanation.explains_observed_movement, false);
  assert.ok(invented.explanation.excluded_actions.some((entry) => entry.reason === "unmatched_prime"));

  const otherRelease = reproduce("CT1-857-20228800365", "3", {
    actions: cases.actions.map((action) => (
      action.prime_contract_id === "CT1-857-20228800365" ? { ...action, release_id: "other-release" } : action
    )),
  });
  assert.equal(otherRelease.supported, false);
  assert.equal(otherRelease.reader, "source_records");
  assert.ok(otherRelease.held_reasons.includes("release_mismatch"));
  assert.equal(otherRelease.fact, null);
});

test("zero original is an absolute signed change, and downward, partial, and conflicting rows stay exact", () => {
  assert.equal(registeredAmountCents("0"), 0);
  assert.equal(centsToAmount(-150), "-1.50");
  const fromZero = reproduce("CT1-857-20228800365", "3", {
    rows: [{
      prime_contract_id: "CT1-857-20228800365",
      contract_version: "3",
      original_registered_amount: 0,
      current_registered_amount: 10,
    }],
    actions: [{
      action_id: "from-zero",
      prime_contract_id: "CT1-857-20228800365",
      contract_version: "3",
      action_date: "2024-01-02",
      kind: "increase",
      amount: 10,
    }],
  });
  assert.equal(fromZero.fact.absolute_change_only, true);
  assert.equal(fromZero.fact.generic_value_change_signal, null);
  assert.equal(fromZero.fact.delta_amount, "10.00");
  assert.equal(fromZero.explanation.explains_observed_movement, true);

  const down = reproduce("CT1-850-20228802305", "4", {
    rows: [{
      prime_contract_id: "CT1-850-20228802305",
      contract_version: "4",
      original_registered_amount: 500,
      current_registered_amount: 350.5,
    }],
    actions: [
      {
        action_id: "cut",
        prime_contract_id: "CT1-850-20228802305",
        contract_version: "4",
        action_date: "2024-03-01",
        kind: "reduction",
        amount: 200,
      },
      {
        action_id: "undo",
        prime_contract_id: "CT1-850-20228802305",
        contract_version: "4",
        action_date: "2024-04-01",
        kind: "reversal",
        amount: 200,
        reverses_action_id: "cut",
      },
      {
        action_id: "later-cut",
        prime_contract_id: "CT1-850-20228802305",
        contract_version: "4",
        action_date: "2024-05-01",
        kind: "reduction",
        amount: 149.5,
      },
      {
        action_id: "too-late",
        prime_contract_id: "CT1-850-20228802305",
        contract_version: "4",
        action_date: "2026-12-01",
        kind: "reduction",
        amount: 1,
      },
    ],
  });
  assert.equal(down.fact.movement, "reduction");
  assert.equal(down.fact.delta_amount, "-149.50");
  assert.equal(down.explanation.explains_observed_movement, true);
  assert.deepEqual(down.explanation.signed_actions.map((entry) => entry.kind), ["reduction", "reversal", "reduction"]);
  assert.ok(down.explanation.excluded_actions.some((entry) => entry.reason === "after_ledger_cutoff"));

  const conflict = reproduce("CT107120258801626", "7", {
    rows: [
      cases.rows[2],
      { ...cases.rows[2], current_registered_amount: 10869882 },
    ],
  });
  assert.equal(conflict.supported, false);
  assert.ok(conflict.held_reasons.includes("conflicting_values"));
  assert.equal(conflict.cohort.excluded_identities.some((entry) => entry.identity === "CT107120258801626@7"), true);
});
