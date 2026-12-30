import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { renderVendorContractRecord } from "../site/vendor_contract_record_section.mjs";
import { buildVendorDocumentView } from "../site/vendor_document.mjs";
import { renderVendorCapabilityPage } from "../site/vendor_capability_page.mjs";
import { handleContractsBrowse } from "../worker/src/contracts.mjs";
import { vendorContractDataPlane } from "../worker/test/vendor_contract_record_fixture.mjs";

const browse = JSON.parse(readFileSync(new URL("./fixtures/vendor_document/abm_contracts_browse.json", import.meta.url), "utf8"));

function contractIndex(vendor) {
  const { provenance, coverage, freshness, amount, ...record } = structuredClone(browse.results[0]);
  const text = JSON.stringify({ ...record, fields: { ...record.fields, vendor_name: vendor } });
  const detail = {
    ...JSON.parse(text),
    amount_value: 100,
    source_observations: [{ source_system: "checkbook_contracts", note: "fixture" }],
  };
  return {
    entry_count: 1,
    freshness: { as_of: "2026-12-28T00:00:00Z", generated_at: "2026-12-28T00:00:00Z" },
    sources: {},
    entries: [{ procurement_id: detail.procurement_id, vendor: vendor.toLowerCase(), agency: "", stages: [], source_systems: [], search_text: "" }],
    details: [detail],
  };
}

function deployment({ contractRecords = true } = {}) {
  return {
    ...vendorContractDataPlane({ contractRecords }),
    PROCUREMENT_BROWSE_CAPABILITY_INDEX: contractIndex("AECOM USA Inc."),
    ANALYTICAL_PROJECTION: { schema: "cityscroll.analytical_projection.v1", generated_at: "2026-12-28T00:00:00Z", rows: [] },
    VENDOR_EVIDENCE_READER: async () => { throw new Error("snapshot unavailable"); },
  };
}

async function readApi(env) {
  const url = new URL("https://api.cityscroll.org/contracts");
  for (const [key, value] of Object.entries({ vendor: "AECOM", limit: "100", vendor_document: "1" })) url.searchParams.set(key, value);
  return (await handleContractsBrowse(new Request(url), env)).json();
}

const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("the vendor page shows the contract record after what the City paid", async () => {
  const body = await readApi(deployment());
  assert.equal(body.vendor_contract_record.contracts, 1);
  const view = buildVendorDocumentView("AECOM", body, { dosLookup: null });
  const html = renderVendorCapabilityPage(view);
  const paid = html.indexOf("What the City paid");
  const record = html.indexOf('id="vendor-contract-record"');
  const contracts = html.indexOf("vendor-contract-list");
  assert.ok(paid >= 0 && record > paid && (contracts < 0 || record < contracts));
  const text = textOf(html);
  assert.match(text, /prime vendor on 1 registered contract with 1 agency, fiscal year 2024/);
  assert.match(text, /more than 30 days after the start date/);
  assert.match(text, /A spelling is not an identity/);
  assert.match(text, /What this record does not show/);
  assert.match(html, /href="\/vendor-contract-record\?company=AECOM%20USA%20INC"/);
  assert.doesNotMatch(text, /\$730,000|730000/);
  assert.equal(renderVendorContractRecord(view.contract_record).includes("not added into one total"), true);
});

test("a vendor with no contract record keeps the rest of the page", async () => {
  const withRecord = await readApi(deployment());
  const without = await readApi(deployment({ contractRecords: false }));
  assert.equal(without.vendor_contract_record, null);
  const before = renderVendorCapabilityPage(buildVendorDocumentView("AECOM", withRecord, { dosLookup: null }));
  const after = renderVendorCapabilityPage(buildVendorDocumentView("AECOM", without, { dosLookup: null }));
  assert.match(before, /vendor-contract-record/);
  assert.doesNotMatch(after, /vendor-contract-record|Contract record/);
  assert.match(after, /What the City paid/);
});
