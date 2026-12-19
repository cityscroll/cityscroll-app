import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MIN_METHOD_GROUP_SAMPLE,
  PROCUREMENT_METHOD_GROUPS,
  classifyMethodGroup,
} from "../site/procurement_method_group.mjs";

test("canonical procurement method groups are the declared taxonomy", () => {
  assert.deepEqual([...PROCUREMENT_METHOD_GROUPS], [
    "small_purchase",
    "mwbe_small_purchase",
    "csb",
    "rfp",
    "pql",
    "negotiated_acquisition",
    "discretionary_council_bp",
    "other",
  ]);
  assert.equal(MIN_METHOD_GROUP_SAMPLE, 10);
});

test("Checkbook award methods classify into the canonical groups", () => {
  assert.equal(classifyMethodGroup("SMALL PURCHASE - WRITTEN"), "small_purchase");
  assert.equal(classifyMethodGroup("SMALL PURCHASE - UNDER $5,000"), "small_purchase");
  assert.equal(classifyMethodGroup("SM PURCH GOODS SERVICES 100K"), "small_purchase");
  assert.equal(classifyMethodGroup("SMALL PURCH - IT- 25 K TO 100K"), "small_purchase");
  assert.equal(classifyMethodGroup("M/WBE SMALL PURCHASE"), "mwbe_small_purchase");
  assert.equal(classifyMethodGroup("M/WBE Non Competitive Small Purchase"), "mwbe_small_purchase");
  assert.equal(classifyMethodGroup("COMPETITIVE SEALED BIDDING"), "csb");
  assert.equal(classifyMethodGroup("REQUEST FOR PROPOSAL (RFP)"), "rfp");
  assert.equal(classifyMethodGroup("Open RFP"), "rfp");
  assert.equal(classifyMethodGroup("RFP FROM A PQVL"), "pql");
  assert.equal(classifyMethodGroup("NEGOTIATED ACQUISITION"), "negotiated_acquisition");
  assert.equal(classifyMethodGroup("BORO NEEDS/DISCRETIONARY FUND"), "discretionary_council_bp");
  assert.equal(classifyMethodGroup("SM PURCHASE COUNCIL & BP NEEDS"), "discretionary_council_bp");
  assert.equal(classifyMethodGroup("BP/City Council Discretionary"), "discretionary_council_bp");
  assert.equal(classifyMethodGroup("FORCE ACCOUNT NEGOTIATION"), "other");
  assert.equal(classifyMethodGroup("RENEWAL OF CONTRACT"), "other");
  assert.equal(classifyMethodGroup("GRANTS"), "other");
  assert.equal(classifyMethodGroup(""), "other");
  assert.equal(classifyMethodGroup(null), "other");
});

test("City Record selection methods classify into the canonical groups", () => {
  assert.equal(classifyMethodGroup("Competitive Sealed Bids"), "csb");
  assert.equal(classifyMethodGroup("Competitive Sealed Proposals"), "rfp");
  assert.equal(classifyMethodGroup("Request for Proposals"), "rfp");
  assert.equal(classifyMethodGroup("M/WBE Noncompetitive Small Purchase"), "mwbe_small_purchase");
  assert.equal(classifyMethodGroup("MWBE Non Competitive Small Purchase"), "mwbe_small_purchase");
  assert.equal(classifyMethodGroup("Negotiated Acquisition"), "negotiated_acquisition");
  assert.equal(classifyMethodGroup("Small Purchase"), "small_purchase");
  assert.equal(classifyMethodGroup("MICROPURCHASE"), "small_purchase");
  assert.equal(classifyMethodGroup("BP/City Council Discretionary"), "discretionary_council_bp");
  assert.equal(classifyMethodGroup("Request for Qualifications"), "other");
});

test("Council and borough-president discretionary methods never collapse into M/WBE small purchase", () => {
  const discretionary = classifyMethodGroup("SM PURCHASE COUNCIL & BP NEEDS");
  const mwbe = classifyMethodGroup("M/WBE SMALL PURCHASE");
  assert.equal(discretionary, "discretionary_council_bp");
  assert.equal(mwbe, "mwbe_small_purchase");
  assert.notEqual(discretionary, mwbe);
  assert.notEqual(classifyMethodGroup("BORO NEEDS/DISCRETIONARY FUND"), "small_purchase");
  assert.notEqual(classifyMethodGroup("BORO NEEDS/DISCRETIONARY FUND"), "mwbe_small_purchase");
});
