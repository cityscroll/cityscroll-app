import assert from "node:assert/strict";
import test from "node:test";

import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import { vendorContractDataPlane } from "./vendor_contract_record_fixture.mjs";

test("a vendor address is the one shard record, and a withheld name is not served", async () => {
  const env = vendorContractDataPlane();
  const response = await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/vendor-contract-record/north-pier-builders-inc.json"), env);
  assert.equal(response.status, 200);
  const document = await response.json();
  assert.equal(document.schema, "cityscroll.vendor_contract_record.v1");
  assert.equal(document.contract_list[0].contract_id, "CT-PIER-3");
  assert.equal(document.measure, "registered_contract_amount");
  const withheld = await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/vendor-contract-record/n-a-privacy-security.json"), env);
  assert.equal(withheld.status, 404);
  const index = await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/vendor-contract-record/index.json"), env);
  assert.equal((await index.json()).schema, "cityscroll.vendor_contract_record_index.v1");
});
