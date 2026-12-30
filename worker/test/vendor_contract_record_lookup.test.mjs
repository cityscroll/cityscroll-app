import assert from "node:assert/strict";
import test from "node:test";

import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "../../capabilities/research_response_limits.mjs";
import { formatVendorContractRecordText } from "../../capabilities/vendor_contract_record.mjs";
import { handleMcp } from "../src/mcp.mjs";
import { handleVendorContractRecord, workerVendorContractRecord } from "../src/vendor_contract_record.mjs";
import { vendorContractDataPlane } from "./vendor_contract_record_fixture.mjs";

const deployment = (options = {}) => vendorContractDataPlane(options);

async function call(name, args, env = deployment()) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env);
  return (await response.json()).result;
}

test("one call with a company name answers its contract record", async () => {
  for (const company of ["NORTH PIER BUILDERS INC", "north pier builders, inc.", "vendor:stem:NORTH%20PIER%20BUILDERS"]) {
    const { isError, structuredContent, content } = await call("get_vendor_contract_record", { company });
    assert.equal(isError, undefined, company);
    assert.equal(structuredContent.availability, "available");
    assert.equal(structuredContent.record.contracts, 3);
    assert.deepEqual(
      structuredContent.record.by_stratum.map((row) => [row.stratum, row.document_code, row.current_usd]),
      [
        ["master_agreement_or_delivery_order_pool", "MA1", "500000.00"],
        ["standard", "CTA1", "80000.00"],
        ["standard", "CTR", "150000.00"],
      ],
    );
    assert.match(structuredContent.measure.definition, /ceiling, not money the City paid/);
    assert.match(content[0].text, /ceiling, not money the City paid/);
    assert.match(content[0].text, /not added together/);
    assert.equal(structuredContent.record.as_subcontractor.rows, 2);
  }
});

test("a name several vendors carry lists them and adds nothing up", async () => {
  const { structuredContent } = await call("get_vendor_contract_record", { company: "north pier" });
  assert.equal(structuredContent.availability, "several_matches");
  assert.equal(structuredContent.record, null);
  assert.deepEqual(structuredContent.matches.map(({ name }) => name), ["NORTH PIER BUILDERS INC", "NORTH PIER BUILDERS LLC"]);
  assert.match(formatVendorContractRecordText(structuredContent), /not added together/);
});

test("one word match, a missing name, a withheld name, and a missing release", async () => {
  const only = await call("get_vendor_contract_record", { company: "quiet" });
  assert.equal(only.structuredContent.availability, "available");
  assert.equal(only.structuredContent.matched_by, "only_match");
  assert.equal(only.structuredContent.record.name, "QUIET LANE STUDIO");
  const missing = await call("get_vendor_contract_record", { company: "No Such Builders" });
  assert.equal(missing.structuredContent.availability, "not_found");
  assert.equal(missing.structuredContent.error, "not-found");
  const withheld = await call("get_vendor_contract_record", { company: "N/A (PRIVACY/SECURITY)" });
  assert.equal(withheld.structuredContent.availability, "not_found");
  assert.equal(withheld.structuredContent.record, null);
  assert.equal(withheld.structuredContent.matches, null);
  const down = await call("get_vendor_contract_record", { company: "quiet" }, deployment({ contractRecords: false }));
  assert.equal(down.structuredContent.availability, "unavailable");
});

test("the contract list is paged and the largest fixture record stays inside the research budget", async () => {
  const env = deployment({ large: true });
  const first = await call("get_vendor_contract_record", { company: "LARGE RECORD COMPANY", contract_limit: 50 }, env);
  const record = first.structuredContent.record;
  assert.equal(first.structuredContent.availability, "available");
  assert.ok(researchResponseBytes(first.structuredContent) <= RESEARCH_STRUCTURED_MAX_BYTES);
  assert.equal(record.bounds.contract_list.total, 50);
  assert.ok(record.bounds.contract_list.returned < 50);
  assert.equal(record.bounds.contract_list.cut, true);
  assert.match(formatVendorContractRecordText(first.structuredContent), /Ask again with contract_offset/);
  const next = await call("get_vendor_contract_record", {
    company: "LARGE RECORD COMPANY",
    contract_offset: record.bounds.contract_list.next_offset,
    contract_limit: record.bounds.contract_list.limit,
  }, env);
  assert.notEqual(next.structuredContent.record.contract_list[0].contract_id, record.contract_list[0].contract_id);
  assert.equal(next.structuredContent.record.contract_list[0].contract_id, `CT-LARGE-${String(record.bounds.contract_list.returned).padStart(3, "0")}`);
  assert.ok(researchResponseBytes(next.structuredContent) <= RESEARCH_STRUCTURED_MAX_BYTES);
});

test("the HTTP route answers text and JSON beside the payments route", async () => {
  const env = deployment();
  const json = await handleVendorContractRecord(new Request("https://api.cityscroll.org/vendor-contract-record?company=QUIET%20LANE%20STUDIO"), env);
  assert.equal(json.status, 200);
  const body = await json.json();
  assert.equal(body.record.registration_timing.after_end_date, 1);
  const text = await handleVendorContractRecord(new Request("https://api.cityscroll.org/vendor-contract-record?company=QUIET%20LANE%20STUDIO&format=text"), env);
  assert.match(await text.text(), /ceiling, not money the City paid/);
  const absent = await handleVendorContractRecord(new Request("https://api.cityscroll.org/vendor-contract-record?company=No%20Such"), env);
  assert.equal(absent.status, 404);
  const provider = workerVendorContractRecord(env);
  assert.equal(provider.capabilityReference, "vendor.contract_record.get@1");
});

test("the connector text names contract groups in plain words", async () => {
  const { contractGroupLabel } = await import("../../capabilities/vendor_contract_record.mjs");
  assert.equal(contractGroupLabel("master_agreement_or_delivery_order_pool"), "Master agreements or delivery order pools");
  assert.equal(contractGroupLabel("standard"), "Standard prime contracts");
  assert.equal(contractGroupLabel("a_group_added_later"), "A group added later");
  const { content, structuredContent } = await call("get_vendor_contract_record", { company: "NORTH PIER BUILDERS INC" });
  const text = content[0].text;
  assert.match(text, /By contract group and document code/);
  assert.match(text, /- Master agreements or delivery order pools, MA1: /);
  assert.doesNotMatch(text, /master_agreement_or_delivery_order_pool|\bstrat(um|a)\b/i);
  assert.equal(structuredContent.record.by_stratum[0].stratum, "master_agreement_or_delivery_order_pool");
});
