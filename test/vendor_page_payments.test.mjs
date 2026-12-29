import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import edgeWorker from "../site/pages_edge.mjs";
import { buildVendorDocumentView } from "../site/vendor_document.mjs";
import { renderVendorCapabilityPage, vendorPageXmlPayload } from "../site/vendor_capability_page.mjs";
import { handleContractsBrowse } from "../worker/src/contracts.mjs";
import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import { vendorPaymentsDataPlane } from "../worker/test/vendor_payments_fixture.mjs";

const browse = JSON.parse(readFileSync(new URL("./fixtures/vendor_document/abm_contracts_browse.json", import.meta.url), "utf8"));
const BUILD = "b".repeat(40);

// A real contract record, repeated under one vendor name the way the published index holds it.
function contractIndex(vendor, count) {
  const { provenance, coverage, freshness, amount, ...record } = structuredClone(browse.results[0]);
  const text = JSON.stringify({ ...record, fields: { ...record.fields, vendor_name: vendor } });
  const details = Array.from({ length: count }, (_, index) => ({
    ...JSON.parse(text.replaceAll("CT102520248802814", `CT10252024880${String(index).padStart(4, "0")}`)),
    amount_value: 100,
    source_observations: [{ source_system: "checkbook_contracts", note: "x".repeat(4000) }],
  }));
  return {
    entry_count: count,
    freshness: { as_of: "2026-12-28T00:00:00Z", generated_at: "2026-12-28T00:00:00Z" },
    sources: {},
    entries: details.map(({ procurement_id }) => ({ procurement_id, vendor: vendor.toLowerCase(), agency: "", stages: [], source_systems: [], search_text: "" })),
    details,
  };
}

function deployment({ vendor = "AECOM USA Inc.", contracts = 27, payments = true } = {}) {
  return {
    ...vendorPaymentsDataPlane({ payments }),
    PROCUREMENT_BROWSE_CAPABILITY_INDEX: contractIndex(vendor, contracts),
    ANALYTICAL_PROJECTION: { schema: "cityscroll.analytical_projection.v1", generated_at: "2026-12-28T00:00:00Z", rows: [] },
    VENDOR_EVIDENCE_READER: async () => { throw new Error("snapshot unavailable"); },
  };
}

async function readApi(stem, env) {
  const url = new URL("https://api.cityscroll.org/contracts");
  for (const [key, value] of Object.entries({ vendor: stem, limit: "100", vendor_document: "1" })) url.searchParams.set(key, value);
  return (await handleContractsBrowse(new Request(url), env)).json();
}

async function servedPage(t, path, env) {
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    return new URL(request.url).pathname === "/contracts" ? handleContractsBrowse(request, env) : new Response(null, { status: 404 });
  });
  const response = await edgeWorker.fetch(new Request(`https://cityscroll.org${path}`), {
    ASSETS: {
      fetch: async (request) => (new URL(request.url).pathname === "/artifact-manifest.json"
        ? Response.json({ schema: "x", source_commit_sha: BUILD })
        : new Response("missing", { status: 404 })),
    },
  });
  return { response, html: await response.text() };
}

const mainOf = (html) => /<main[\s\S]*<\/main>/.exec(html)[0];
const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("the AECOM page leads with what the City paid in fiscal 2026, by agency, before any contract value", async (t) => {
  const env = deployment();
  const { response, html } = await servedPage(t, "/vendors/AECOM/", env);
  assert.equal(response.status, 200);
  const text = textOf(mainOf(html));
  assert.match(text, /The City paid this company \$108,535,490 in fiscal year 2026 ?, in 11,835 payments from 11 agencies and accounts\./);
  assert.match(text, /Environmental Protection (→ )?\$37,008,158 807 School Construction Authority \$35,692,114 10,211 Transportation (→ )?\$8,517,222 189/);
  // The other six come to $12,666,078.75.
  assert.match(text, /6 others \$12,666,079 589/);
  assert.match(text, /AECOM-HILL JV (→ )?Joint venture \$28,880,769/);
  // Read at 03:47 UTC on December 26, which was the evening of the 25th in New York.
  assert.match(text, /read Dec 25, 2026/);
  assert.ok(text.indexOf("$108,535,490") < text.indexOf("Contracts and awards"));
  assert.ok(text.indexOf("Contracts and awards") < text.indexOf("Registered contract value"));
  assert.match(text, /not money paid/i);
});

test("the page names the exact record it read and the build that wrote it", async (t) => {
  const env = deployment();
  const { html } = await servedPage(t, "/vendors/AECOM/", env);
  const served = await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/vendor-payments/aecom-usa-inc.json"), env);
  const digest = createHash("sha256").update(Buffer.from(await served.arrayBuffer())).digest("hex");
  assert.ok(html.includes(`<meta name="input-sha256" content="${digest}">`));
  assert.ok(html.includes(`<meta name="build-commit" content="${BUILD}">`));
  assert.ok(mainOf(html).includes('href="https://www.checkbooknyc.com/"'));
  assert.match(mainOf(html), /href="https:\/\/www\.checkbooknyc\.com\/smart_search\/citywide\?search_term=AECOM\+USA\+INC"/);
});

test("every matched contract is on the page, and totals count all of them", async (t) => {
  for (const contracts of [27, 211]) {
    const { html } = await servedPage(t, "/vendors/AECOM/", deployment({ contracts }));
    assert.equal((html.match(/<li class="node-record vendor-contract"/g) || []).length, contracts);
    assert.doesNotMatch(html, /not listed here/);
    assert.match(textOf(html), new RegExp(`${contracts} contracts`));
    t.mock.restoreAll();
  }
});

test("two more companies show their own published totals", async (t) => {
  for (const [path, vendor, figure] of [
    ["/vendors/WSP/", "WSP USA INC", "$24,696,084 in fiscal year 2026, in 1,806 payments"],
    ["/vendors/STV/", "STV INC.", "$15,020,324 in fiscal year 2026, in 770 payments"],
  ]) {
    const { html } = await servedPage(t, path, deployment({ vendor, contracts: 1 }));
    assert.ok(textOf(mainOf(html)).replaceAll(" ,", ",").includes(figure), path);
    t.mock.restoreAll();
  }
});

test("a company the City paid has a page even with no contract record", async (t) => {
  const { html } = await servedPage(t, "/vendors/AECOM/", deployment({ vendor: "SOMEONE ELSE LLC", contracts: 1 }));
  assert.match(html, /<h1>AECOM USA INC<\/h1>/);
  assert.match(textOf(mainOf(html)), /\$108,535,490/);
  assert.match(html, /No contracts match this vendor name/);
});

test("a company without payments keeps the page it has", async (t) => {
  const { html } = await servedPage(t, "/vendors/ABM%20INDUSTRY%20GROUPS/", deployment({ vendor: "ABM INDUSTRY GROUPS LLC", contracts: 2 }));
  assert.match(html, /<dt>Registered total<\/dt>/);
  assert.doesNotMatch(html, /City paid|input-sha256|vendor-paid/);
  const plain = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", browse));
  assert.doesNotMatch(plain, /City paid|input-sha256|vendor-paid/);
});

test("a year still running is never called complete and never leads a finished one", async () => {
  const body = await readApi("AECOM", deployment());
  const [year] = body.vendor_payments.by_year;
  const running = { ...structuredClone(year), fiscal_year: 2027, complete: false, payments: 3, amount_usd: "5.00" };
  body.vendor_payments.by_year.push(running);
  const view = buildVendorDocumentView("AECOM", body);
  const text = textOf(renderVendorCapabilityPage(view));
  assert.match(text, /paid this company \$108,535,490 in fiscal year 2026/);
  assert.match(text, /By fiscal year Fiscal year Paid Payments Fiscal 2026 \$108,535,490 11,835 The City's/);
  assert.match(text, /Fiscal 2027 so far \$5 in 3 payments, read Dec 25, 2026\. This year ends June 30, 2027\./);
  assert.equal(vendorPageXmlPayload(view).city_payments.by_year.length, 2);
  body.vendor_payments.by_year.shift();
  body.vendor_payments.lead_year = { ...running, agency_count: 1 };
  assert.match(textOf(renderVendorCapabilityPage(buildVendorDocumentView("AECOM", body))), /paid this company \$5 so far in fiscal year 2027/);
});

test("an agency printed two ways is counted once", async () => {
  const body = await readApi("AECOM", deployment({ contracts: 5 }));
  const printed = ["Transportation", "Department of Transportation", "Design and Construction", "Department of Design and Construction", "Department of Transportation"];
  body.results.forEach((row, index) => { row.fields.agency_name = printed[index]; });
  const view = buildVendorDocumentView("AECOM", body);
  assert.deepEqual(view.agencies.map((agency) => [agency.name, agency.count]), [["Transportation", 3], ["Design and Construction", 2]]);
  assert.match(textOf(renderVendorCapabilityPage(view)), /5 contracts across 2 agencies/);
});

test("similar names are listed from the most paid in the year shown", async () => {
  const body = await readApi("AECOM", deployment());
  const paid = (name, amounts) => ({ name, slug: name.toLowerCase(), kind: "similar_name", by_year: amounts.map(([fiscal_year, amount_usd]) => ({ fiscal_year, complete: fiscal_year < 2027, payments: 1, amount_usd })) });
  body.vendor_payments.related_payees = [paid("AAA LATER", [[2027, "900.00"]]), paid("BBB SMALL", [[2026, "9.00"], [2027, "800.00"]]), paid("CCC LARGE", [[2026, "10.00"]])];
  const text = textOf(renderVendorCapabilityPage(buildVendorDocumentView("AECOM", body)));
  const at = ["CCC LARGE", "BBB SMALL", "AAA LATER"].map((name) => text.indexOf(name));
  assert.ok(at.every((position) => position > 0) && at[0] < at[1] && at[1] < at[2], String(at));
});
