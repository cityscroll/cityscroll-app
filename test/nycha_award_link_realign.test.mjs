import assert from "node:assert/strict";
import test from "node:test";
import { NYCHA_SNAPSHOT_SCHEMA } from "../tools/lib/nycha_awarded_contracts.mjs";
import { realignNychaLinksToSnapshot } from "../tools/lib/money_award_links.mjs";

function snapshot(rows) {
  return {
    schema: NYCHA_SNAPSHOT_SCHEMA,
    feed: { state: "live", fetched_at: "2026-12-01T12:00:00Z", checked_at: "2026-12-01T12:00:00Z" },
    rfq_numbered_count: rows.filter((row) => row.rfq_number).length,
    rows,
  };
}

function contract(contractNumber, rfq) {
  return {
    contract_number: contractNumber,
    rfq_number: rfq,
    rfq_number_printed: rfq,
    start_date: "2026-06-01",
    vendor_name: "Listed Vendor",
    total_amount: 10,
  };
}

function artifact(rows) {
  return {
    schema: "cityscroll.money_award_links.v1",
    as_of: "2026-12-16",
    nycha_feed: { state: "live", usable: true, fetched_at: "2026-12-10T00:00:00Z", contracts_read: 99 },
    population: { state: "complete", nycha_feed_state: "live" },
    coverage: { nycha: { totals: { linked: 1 } } },
    solicitations: rows,
  };
}

test("NYCHA links that name a contract missing from the pinned snapshot are joined again to that snapshot", () => {
  const kept = {
    request_id: "20260101002",
    pin: "50331",
    agency_name: "Housing Authority",
    agency_id: "housing-authority",
    solicitation_date: "2026-01-10",
    response_due_date: null,
    reason: "linked_nycha_rfq",
    link_state: "linked",
    awards: [{ contract_number: "kept-1", vendor_name: "Listed Vendor" }],
  };
  const orphan = {
    request_id: "20260101001",
    pin: "2617125",
    agency_name: "Housing Authority",
    agency_id: "housing-authority",
    solicitation_date: "2025-01-10",
    response_due_date: null,
    reason: "linked_nycha_rfq",
    link_state: "linked",
    awards: [{ contract_number: "2617125", vendor_name: "Newer Vendor" }],
  };
  const cityRecord = {
    request_id: "20260101003",
    pin: "84126B0001",
    agency_name: "Transportation",
    agency_id: "transportation",
    solicitation_date: "2026-01-02",
    reason: "linked_pin_stem",
    link_state: "linked",
    awards: [{ contract_number: "city-record" }],
  };
  const { artifact: next, changed } = realignNychaLinksToSnapshot(
    artifact([orphan, kept, cityRecord]),
    snapshot([contract("kept-1", "50331")]),
  );
  assert.ok(changed >= 1);
  assert.equal(next.solicitations[0].link_state, "cannot_link");
  assert.equal(next.solicitations[0].reason, "nycha_rfq_not_on_list");
  assert.deepEqual(next.solicitations[0].awards, []);
  assert.equal(next.solicitations[1].link_state, "linked");
  assert.equal(next.solicitations[1].awards[0].contract_number, "kept-1");
  assert.deepEqual(next.solicitations[2], cityRecord);
  const linked = next.solicitations.filter((row) => row.agency_id === "housing-authority" && row.link_state === "linked");
  assert.equal(linked.length, next.coverage.nycha.totals.linked);
  const again = realignNychaLinksToSnapshot(next, snapshot([contract("kept-1", "50331")]));
  assert.equal(again.changed, 0);
});
