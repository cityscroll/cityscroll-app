import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { formatVendorPaymentsBlock, vendorPaymentsView, VENDOR_PAYMENTS_CAPABILITY, VENDOR_PAYMENTS_PROVIDER_ID } from "../../capabilities/vendor_payments.mjs";
import { MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS } from "../../capabilities/mcp_tool_declarations.mjs";
import { handleMcp } from "../src/mcp.mjs";
import { handleVendorPayments, VENDOR_PAYMENTS_HTTP_ADAPTER, workerVendorPayments } from "../src/vendor_payments.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");

const MODEL = {
  schema: "cityscroll.people_organizations_read_model.v2",
  row_kinds: ["agency", "vendor"], relation_states: ["published"], generated_at: "2026-12-22T00:00:00Z", counts: { vendor: 1 },
  rows: [{
    kind: "vendor", id: "vendor:stem:STV", label: "STV Inc", href: "/vendors/STV/", entity_ref: "vendor:stem:STV",
    relation_state: "published", detail: "2 linked awards across 1 agency", agency_ids: [], award_count: 2, agency_count: 1, search_text: "stv inc vendor organization",
  }],
};
const CONTRACTS = {
  schema: "cityscroll.procurement_browse_capability_index.v1",
  entries: [
    { procurement_id: "a", vendor: "aecom usa inc" }, { procurement_id: "b", vendor: "aecom usa, inc." },
    { procurement_id: "c", vendor: "quiet paving corp" }, { procurement_id: "d", vendor: null },
  ],
};

const deployment = ({ payments = true } = {}) => ({
  ...vendorPaymentsDataPlane({ payments, files: { "people_organizations_read_model.json": MODEL } }),
  PROCUREMENT_BROWSE_CAPABILITY_INDEX: CONTRACTS,
});

async function call(name, args, env = deployment()) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env);
  return (await response.json()).result;
}

function assertAecom(payments) {
  const year = payments.by_year.find((row) => row.fiscal_year === 2026);
  assert.deepEqual([payments.measure, year.payments, year.amount_usd, year.complete], ["money_paid", 11835, "108535490.43", true]);
  assert.deepEqual(year.by_agency.slice(0, 3).map(({ agency, amount_usd: amount }) => [agency, amount]), [
    ["Department of Environmental Protection", "37008158.31"], ["SCHOOL CONSTRUCTION AUTHORITY", "35692113.96"], ["Department of Transportation", "8517222.20"],
  ]);
  const venture = payments.related_payees.find((payee) => payee.slug === "aecom-hill-jv");
  assert.deepEqual([venture.kind, venture.by_year[0].amount_usd], ["joint_venture", "28880769.19"]);
  assert.match(payments.related_payees_note, /not counted in this company's total/);
}

test("one call with a company name answers what the City paid it", async () => {
  for (const company of ["AECOM USA Inc", "aecom usa, inc.", "AECOM", "vendor:stem:AECOM"]) {
    const { isError, structuredContent, content } = await call("get_vendor_payments", { company });
    assert.equal(isError, undefined, company);
    assert.equal(structuredContent.availability, "available");
    assertAecom(structuredContent.payments);
    assert.match(structuredContent.measure.definition, /not contract value/);
    assert.match(content[0].text, /The City paid AECOM USA INC \$108,535,490\.43 in fiscal year 2026, in 11,835 payments from 11 agencies/);
    assert.match(content[0].text, /AECOM-HILL JV \(joint venture\): Fiscal 2026: \$28,880,769\.19/);
  }
});

test("the answer names the published record it was read from", async () => {
  const env = deployment();
  const { structuredContent: { payments: { record } } } = await call("get_vendor_payments", { company: "AECOM USA Inc" }, env);
  const { handleDataPlaneRequest } = await import("../src/lib/data_plane_origin.mjs");
  const served = await handleDataPlaneRequest(new Request(record.url), env);
  assert.equal(record.sha256, sha(await served.text()));
});

test("a name several payees carry lists them and adds nothing up", async () => {
  const { structuredContent } = await call("get_vendor_payments", { company: "joint venture" });
  assert.equal(structuredContent.availability, "several_matches");
  assert.equal(structuredContent.payments, null);
  assert.deepEqual(structuredContent.matches.map(({ name }) => name), ["STV-DELVE UNDERGROUND A JOINT VENTURE", "HAZEN STV JOINT VENTURE", "BRADFORD STV JOINT VENTURE"]);
});

test("an unpaid name and an unreadable release are different answers", async () => {
  const missing = await call("get_vendor_payments", { company: "Quiet Paving Corp" });
  assert.equal(missing.structuredContent.availability, "not_found");
  assert.match(missing.content[0].text, /can hold a contract and have no payment yet/);
  const error = console.error;
  console.error = () => {};
  try {
    const down = await call("get_vendor_payments", { company: "AECOM" }, deployment({ payments: false }));
    assert.equal(down.structuredContent.availability, "unavailable");
  } finally { console.error = error; }
  assert.equal((await call("get_vendor_payments", { company: " " })).isError, true);
});

test("a vendor dossier carries the payments, with or without a linked notice", async () => {
  const { structuredContent, content } = await call("get_entity_dossier", { entity_id: "vendor:stem:AECOM" }, {
    ...deployment(), DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }) },
  });
  assert.equal(structuredContent.availability, "available");
  assert.equal(structuredContent.dossier.payments_status, "available");
  assertAecom(structuredContent.dossier.payments);
  assert.match(content[0].text, /\$108,535,490\.43 in fiscal year 2026/);
});

test("browsing vendors finds companies with payments or contract records", async () => {
  const { structuredContent: found } = await call("browse_organizations", { kind: "vendor", query: "AECOM" });
  assert.deepEqual(found.results.map(({ id }) => id), ["vendor:stem:AECOM", "vendor:stem:AECOM-HILL%20JV"]);
  assert.deepEqual([found.results[0].payments.amount_usd, found.results[0].payments.measure, found.results[0].contract_record_count], ["108535490.43", "money_paid", 2]);
  assert.match(found.results[0].detail, /City paid \$108,535,490\.43 in fiscal 2026 · 2 contract records/);

  const { structuredContent: spelled } = await call("browse_organizations", { kind: "vendor", query: "AECOM USA, Inc." });
  assert.equal(spelled.results[0].id, "vendor:stem:AECOM");
  const { structuredContent: contractOnly } = await call("browse_organizations", { query: "quiet paving" });
  assert.deepEqual([contractOnly.results[0].label, contractOnly.results[0].payments], ["QUIET PAVING CORP", undefined]);
  const { structuredContent: listed } = await call("browse_organizations", { kind: "vendor", query: "stv inc" });
  assert.deepEqual(listed.results.map(({ label }) => label), ["STV Inc", "STV CONSTRUCTION INC."]);
  assert.deepEqual([listed.results[0].award_count, listed.results[0].payments.amount_usd], [2, "15020323.86"]);

  const { structuredContent: first } = await call("browse_organizations", { kind: "vendor", limit: 2 });
  const { structuredContent: second } = await call("browse_organizations", { kind: "vendor", limit: 2, cursor: first.pagination.next_cursor });
  assert.equal(new Set([...first.results, ...second.results].map(({ id }) => id)).size, 4);

  const { structuredContent: one } = await call("get_person_or_organization", { entity_id: "vendor:stem:AECOM" });
  assert.equal(one.person_or_organization.payments.amount_usd, "108535490.43");
});

test("the HTTP route and the tool give the same answer", async () => {
  assert.equal(VENDOR_PAYMENTS_CAPABILITY.adapters.find(({ kind }) => kind === "http-route").route, VENDOR_PAYMENTS_HTTP_ADAPTER.route);
  assert.equal(workerVendorPayments({}).providerId, VENDOR_PAYMENTS_PROVIDER_ID);
  assert.ok(MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS.some(({ name }) => name === "get_vendor_payments"));
  const env = deployment();
  const ask = (query) => handleVendorPayments(new Request(`https://api.cityscroll.org/vendor-payments${query}`), env);
  const response = await ask("?company=AECOM%20USA%20Inc");
  assert.equal(response.status, 200);
  const { record_dates: [paid], ...answer } = (await call("get_vendor_payments", { company: "AECOM USA Inc" }, env)).structuredContent;
  assert.deepEqual(await response.json(), answer);
  assert.deepEqual([paid.kind, paid.last_read_at], ["payments", answer.freshness.as_of]);
  assert.match(await (await ask("?company=AECOM&format=text")).text(), /money paid, not contract value/);
  assert.deepEqual([(await ask("")).status, (await ask("?company=no%20such%20firm")).status], [400, 404]);
});

test("the latest finished year leads and the running year is set apart as so far, for the company and its related payees", () => {
  const year = (fiscalYear, complete, amount) => ({
    fiscal_year: fiscalYear, complete, payments: 1, amount_usd: amount, first_issue_date: null, last_issue_date: null,
    read_at: complete ? "2026-12-26T00:00:00Z" : "2026-12-29T00:00:00Z", by_agency: [{ agency: "Parks", payments: 1, amount_usd: amount }],
  });
  const view = vendorPaymentsView({
    schema: "cityscroll.vendor_payments.v1", measure: "money_paid", slug: "a", name: "A INC", names: [], source: { name: "Checkbook NYC" },
    by_year: [year(2027, false, "4.00"), year(2026, true, "9.00")],
    related: [{ slug: "a-b-jv", name: "A-B JV", kind: "joint_venture", by_year: [{ fiscal_year: 2027, payments: 1, amount_usd: "2.00" }, { fiscal_year: 2026, payments: 1, amount_usd: "3.00" }] }],
  }, { record: { url: "u", sha256: "0".repeat(64) } });
  assert.deepEqual([view.lead_year.fiscal_year, view.lead_year.amount_usd, view.total.includes_unfinished_year], [2026, "9.00", true]);
  assert.deepEqual(view.by_year.map((row) => row.fiscal_year), [2026, 2027]);
  assert.deepEqual(view.related_payees[0].by_year.map((row) => [row.fiscal_year, row.complete]), [[2026, true], [2027, false]]);
  const text = formatVendorPaymentsBlock(view);
  assert.match(text.split("\n")[0], /\$9\.00 in fiscal year 2026, /);
  assert.match(text, /The current year is not finished\. Fiscal 2027 so far: \$4\.00/);
  assert.match(text, /A-B JV \(joint venture\): Fiscal 2026: \$3\.00 in 1 payment; Fiscal 2027 so far: \$2\.00/);
});
