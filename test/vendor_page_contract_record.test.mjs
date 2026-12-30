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

test("the contract record names contract groups in plain words and uses the page's table style", async () => {
  const view = buildVendorDocumentView("AECOM", await readApi(deployment()), { dosLookup: null });
  const record = structuredClone(view.contract_record);
  record.by_stratum = [
    { stratum: "master_agreement_or_delivery_order_pool", document_code: "MA1", contracts: 3, current_usd: "1590000.00" },
    { stratum: "statutory_mandate_or_exempt", document_code: "CT1", contracts: 2, current_usd: "10.00" },
    { stratum: "council_or_borough_discretionary", document_code: "CT1", contracts: 2, current_usd: "10.00" },
    { stratum: "intergovernmental_procurement", document_code: "CT1", contracts: 1, current_usd: "10.00" },
    { stratum: "public_entity_or_utility", document_code: "CT1", contracts: 1, current_usd: "10.00" },
    { stratum: "standard", document_code: "CT1", contracts: 1, current_usd: "10.00" },
    { stratum: "a_group_added_later", document_code: "CT1", contracts: 1, current_usd: "10.00" },
  ];
  const html = renderVendorContractRecord(record);
  const text = textOf(html);
  for (const label of [
    "Master agreements or delivery order pools",
    "Statutory mandates or exemptions",
    "Council or borough discretionary awards",
    "Intergovernmental procurements",
    "Public entities or utilities",
    "Standard prime contracts",
    "A group added later",
  ]) assert.ok(text.includes(label), label);
  assert.doesNotMatch(text, /[a-z]_[a-z]/, "no internal key is printed");
  assert.doesNotMatch(text, /\bstrat(um|a)\b/i);
  assert.match(text, /Contract group/);
  assert.equal((html.match(/<table class="vendor-paid-table vendor-contract-record-table"/g) || []).length, 2);
});

test("the contract record says the list of contracts below it is a separate list", async () => {
  const view = buildVendorDocumentView("AECOM", await readApi(deployment()), { dosLookup: null });
  assert.match(textOf(renderVendorContractRecord(view.contract_record, { contractsListFollows: true })), /separate list/);
  assert.doesNotMatch(textOf(renderVendorContractRecord(view.contract_record)), /separate list/);
});

test("a page with a contract record does not say no contracts match the name", async () => {
  const body = await readApi(deployment());
  const view = { ...buildVendorDocumentView("AECOM", body, { dosLookup: null }), state: "empty" };
  const text = textOf(renderVendorCapabilityPage(view));
  assert.match(text, /Contract record/);
  assert.doesNotMatch(text, /No contracts match this vendor name/);
  assert.match(text, /No award notice or PASSPort contract is listed under this exact name/);
  const none = textOf(renderVendorCapabilityPage({ ...view, contract_record: null }));
  assert.match(none, /No contracts match this vendor name/);
});

test("the five-column agency table keeps a readable agency name", async () => {
  const view = buildVendorDocumentView("AECOM", await readApi(deployment()), { dosLookup: null });
  const html = renderVendorContractRecord(view.contract_record);
  assert.equal((html.match(/<div class="vendor-contract-record-scroll" role="region" tabindex="0" aria-label="[^"]+"><table /g) || []).length, 2);
  const css = readFileSync(new URL("../site/civic-documents.css", import.meta.url), "utf8");
  const rule = (selector) => (css.match(new RegExp(`${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`)) || [])[1] || "";
  assert.match(rule(".vendor-contract-record-scroll"), /overflow-x: auto/);
  assert.match(rule(".vendor-contract-record-table thead th"), /white-space: normal/);
  assert.match(rule(".vendor-contract-record-table th:first-child"), /overflow-wrap: break-word/);
  assert.match(rule(".vendor-contract-record-table th:first-child"), /min-width: /);
});
