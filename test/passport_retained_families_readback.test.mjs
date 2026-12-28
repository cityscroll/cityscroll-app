import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const retained = JSON.parse(readFileSync(
  new URL("../site/data/passport_sources/retained_contract_families.json", import.meta.url),
));
const mergeReceipt = JSON.parse(readFileSync(
  new URL("../warehouse/receipts/proof/passport_retained_families_latest.json", import.meta.url),
));
const rowsByCtrId = new Map(retained.rows.map((row) => [String(row.ctr_id), row]));
const row = (ctrId) => rowsByCtrId.get(String(ctrId));

function tameerRevisionRows() {
  const base = row("4579402");
  return retained.rows
    .filter((candidate) => candidate.contract_id === base.contract_id && candidate.ctr_id !== base.ctr_id)
    .sort((left, right) => left.epin_norm.localeCompare(right.epin_norm));
}

test("A1 Firematic and TAMEER retained source rows keep their expected amounts", () => {
  const firematicBase = row("4561064");
  const firematicAction = row("4618449");
  assert.deepEqual(
    {
      ctr_ids: [firematicBase.ctr_id, firematicAction.ctr_id],
      original_amount: firematicBase.award_amount,
      current_amount: firematicBase.current_amount,
      action_amount: firematicAction.current_amount,
    },
    {
      ctr_ids: ["4561064", "4618449"],
      original_amount: 158997.84,
      current_amount: 208687.62,
      action_amount: 49689.78,
    },
  );

  const tameerBase = row("4579402");
  const tameerAction = row("5372858");
  const revisions = tameerRevisionRows();
  assert.deepEqual(
    revisions.map((revision) => revision.ctr_id),
    [
      "4980664", "4982079", "4983925", "5224471", "5240965", "5243993",
      "5247650", "5340426", "5359354", "5371783", "5372858",
    ],
  );
  assert.equal(tameerBase.award_amount, 1442820.77);
  assert.equal(tameerBase.current_amount, 1779343.45);
  assert.equal(tameerAction.current_amount, 26112.93);
});

test("A2 TAMEER revision identity and publisher titles stay intact in retained source rows", () => {
  const revisions = tameerRevisionRows();
  const base = retained.rows.find((candidate) => (
    candidate.contract_id === revisions[0].contract_id
    && candidate.contract_type === "General Contract (CT1)"
  ));
  assert.equal(base.ctr_id, "4579402");
  assert.equal(revisions.length, 11);
  for (const ctrId of ["4980664", "5371783", "5372858"]) {
    assert.equal(typeof row(ctrId).title, "string");
    assert.ok(row(ctrId).title.length > 0, ctrId);
  }
});

test("A3 AHA and BHRAGS retained source rows keep their expected amounts", () => {
  const aha = row("5778239");
  const bhrags = row("5050251");
  assert.equal(aha.current_amount, 46673.32);
  assert.equal(bhrags.paid_amount, 7385672.19);
  assert.equal(bhrags.encumbered_amount, 7385672.52);
});

test("A4 exclusion and offline stage counts stay consistent in the merge receipt", () => {
  const stages = mergeReceipt.stages;
  assert.equal(stages.excluded, 0);
  assert.equal(mergeReceipt.excluded.length, 0);
  assert.equal(retained.rows.length, stages.retained_supplied);
});
