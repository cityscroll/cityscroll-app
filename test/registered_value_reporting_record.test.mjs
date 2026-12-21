import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { comparativeSignalCsvFields } from "../site/investigation_comparative_signal.mjs";
import {
  REGISTERED_VALUE_REPORTING_RECORD_SCHEMA,
  REPORTING_RECORD_ITEM_TYPE,
  addReportingRecordToInvestigation,
  buildRegisteredValueReportingRecord,
  correctRegisteredValueReportingRecord,
  dismissRegisteredValueReportingRecord,
  investigationItemForReportingRecord,
  parseRegisteredValueReportingRecord,
  reopenRegisteredValueReportingRecord,
  reportingObservationBytes,
} from "../site/registered_value_reporting_record.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const fixture = readJson("./fixtures/registered_value_reporting_record.json");
const cases = readJson("./fixtures/registered_value_cases.json");

function caseInput(extras = {}) {
  return {
    agency: fixture.agency,
    as_of: fixture.as_of,
    selected_period: fixture.selected_period,
    release_id: fixture.release_id,
    ledger_cutoff: fixture.ledger_cutoff,
    rows: cases.rows,
    actions: cases.actions,
    subjects: fixture.subjects,
    ...extras,
  };
}

function subject(record, prime) {
  return record.subjects.find((entry) => entry.prime_contract_id === prime);
}

test("A1 Firematic and the held TAMEER explanation export from an agency and date", () => {
  const record = buildRegisteredValueReportingRecord(caseInput());
  assert.equal(record.schema, REGISTERED_VALUE_REPORTING_RECORD_SCHEMA);
  assert.equal(record.supported, true);
  assert.equal(record.reader, "registered_value_evidence");
  assert.equal(record.agency, fixture.agency);
  assert.equal(record.as_of, fixture.as_of);
  assert.equal(record.publication, "withheld");

  const firematic = subject(record, "CT1-857-20228800365");
  assert.equal(firematic.fact.original_amount, fixture.expected.firematic_original);
  assert.equal(firematic.fact.current_amount, fixture.expected.firematic_current);
  assert.equal(firematic.fact.delta_cents, fixture.expected.firematic_delta_cents);
  assert.equal(firematic.explanation.explains_observed_movement, true);
  assert.equal(firematic.evidence_receipt.as_of, "2026-11-10");
  assert.equal(firematic.primary_citations[0].locator.includes("CT1-857-20228800365@3"), true);
  assert.equal(firematic.duplicate_decisions.some((entry) => entry.decision === "repeated_import"), true);
  assert.ok(record.cohort.included_identities.includes("CT107120258801626@7"));

  const tameer = subject(record, "CT1-850-20228802305");
  assert.equal(tameer.fact.delta_cents, fixture.expected.tameer_delta_cents);
  assert.equal(tameer.explanation.explained_amount, fixture.expected.tameer_explained);
  assert.equal(tameer.explanation.residual_amount, fixture.expected.tameer_residual);
  assert.equal(tameer.explanation.explains_observed_movement, false);
  assert.ok(tameer.held_reasons.includes("unallocated_residual"));
  assert.equal(tameer.alternative_explanations[0].id, "unallocated_residual");
  assert.equal(JSON.stringify(record).includes("misconduct"), false);

  const bytes = reportingObservationBytes(record);
  const correctedRows = cases.rows.map((row) => (
    row.prime_contract_id === "CT1-857-20228800365"
      ? { ...row, current_registered_amount: fixture.correction.current_registered_amount }
      : row
  ));
  const corrected = correctRegisteredValueReportingRecord(record, caseInput({
    as_of: fixture.correction.as_of,
    rows: correctedRows,
  }));
  assert.equal(corrected.correction_history[0].observation_bytes, bytes);
  assert.equal(corrected.correction_history[0].observation_sha256, record.observation_sha256);
  assert.equal(reportingObservationBytes(record), bytes);
  assert.equal(subject(corrected, "CT1-857-20228800365").fact.delta_cents, fixture.expected.firematic_delta_cents + 1);
  assert.notEqual(corrected.observation_sha256, record.observation_sha256);
  assert.equal(corrected.previous_observations[0].record_id, record.record_id);

  const dismissed = dismissRegisteredValueReportingRecord(record, fixture.dismissal);
  assert.equal(dismissed.status, "dismissed");
  assert.equal(reportingObservationBytes(dismissed), bytes);
  assert.equal(dismissRegisteredValueReportingRecord(record, { reason: "", dismissed_on: "2026-11-12" }), null);

  const unchanged = reopenRegisteredValueReportingRecord(dismissed, caseInput());
  assert.equal(unchanged.status, "dismissed");
  const reopened = reopenRegisteredValueReportingRecord(dismissed, caseInput({
    as_of: fixture.correction.as_of,
    rows: correctedRows,
  }));
  assert.equal(reopened.status, "open");
  assert.equal(reopened.dismissal, null);
  assert.equal(reopened.correction_history.some((entry) => entry.kind === "dismissal_superseded"), true);
  assert.equal(parseRegisteredValueReportingRecord(JSON.stringify(reopened)).record_id, reopened.record_id);
});

test("A2 refuses an unsupported attribution, a stale release, and a missing source", () => {
  const vendorOnly = buildRegisteredValueReportingRecord(caseInput({
    subjects: [{ prime_vendor: "Firematic" }],
  }));
  assert.equal(vendorOnly.supported, false);
  assert.equal(vendorOnly.reader, "source_records");
  assert.ok(vendorOnly.held_reasons.includes("unsupported_attribution"));
  assert.equal(investigationItemForReportingRecord(vendorOnly), null);

  const stale = buildRegisteredValueReportingRecord(caseInput({
    actions: cases.actions.map((action) => (
      action.prime_contract_id === "CT1-857-20228800365" ? { ...action, release_id: "other-release" } : action
    )),
  }));
  assert.equal(stale.reader, "source_records");
  assert.ok(stale.held_reasons.includes("release_mismatch"));
  assert.equal(stale.subjects.every((entry) => entry.fact === null), true);

  const missing = buildRegisteredValueReportingRecord(caseInput({ rows: [] }));
  assert.ok(missing.held_reasons.includes("missing_source"));
  assert.equal(missing.publication, "withheld");

  const repeated = subject(buildRegisteredValueReportingRecord(caseInput()), "CT1-857-20228800365");
  assert.equal(repeated.duplicate_decisions.filter((entry) => entry.decision === "repeated_import").length >= 1, true);

  const reversal = buildRegisteredValueReportingRecord(caseInput({
    rows: [{
      prime_contract_id: "CT1-850-20228802305",
      contract_version: "4",
      original_registered_amount: 500,
      current_registered_amount: 350.5,
    }],
    actions: [
      { action_id: "cut", prime_contract_id: "CT1-850-20228802305", contract_version: "4", action_date: "2024-03-01", kind: "reduction", amount: 200 },
      { action_id: "undo", prime_contract_id: "CT1-850-20228802305", contract_version: "4", action_date: "2024-04-01", kind: "reversal", amount: 200, reverses_action_id: "cut" },
      { action_id: "later-cut", prime_contract_id: "CT1-850-20228802305", contract_version: "4", action_date: "2024-05-01", kind: "reduction", amount: 149.5 },
    ],
    subjects: [{ prime_contract_id: "CT1-850-20228802305", contract_version: "4" }],
  }));
  assert.deepEqual(
    subject(reversal, "CT1-850-20228802305").explanation.signed_actions.map((entry) => entry.kind),
    ["reduction", "reversal", "reduction"],
  );

  const items = [{ t: "signal", id: "story_signal:kept" }];
  assert.equal(addReportingRecordToInvestigation(items, buildRegisteredValueReportingRecord(caseInput())), true);
  assert.equal(addReportingRecordToInvestigation(items, buildRegisteredValueReportingRecord(caseInput())), false);
  assert.equal(items[0].t, "signal");
  assert.equal(items[1].t, REPORTING_RECORD_ITEM_TYPE);
  assert.equal(comparativeSignalCsvFields(items[1]).claim, "");
  assert.equal(comparativeSignalCsvFields(items[0]).claim, "");
});

test("A3 a changed input changes the receipt and a missing amount stays on source records", () => {
  const changed = buildRegisteredValueReportingRecord(caseInput({
    rows: cases.rows.map((row) => (
      row.prime_contract_id === "CT1-857-20228800365"
        ? { ...row, current_registered_amount: null }
        : row
    )),
  }));
  assert.equal(changed.supported, false);
  assert.equal(changed.reader, "source_records");
  assert.ok(changed.held_reasons.includes("missing_amounts"));
  assert.equal(changed.subjects.every((entry) => entry.fact === null), true);
  assert.equal(changed.source_records.some((row) => row.prime_contract_id === "CT1-857-20228800365"), true);
});
