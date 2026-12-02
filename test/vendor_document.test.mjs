import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import edgeWorker from "../site/pages_edge.mjs";
import { renderVendorCapabilityPage } from "../site/vendor_capability_page.mjs";
import {
  VENDOR_DOCUMENT_INLINE_LIMIT,
  buildVendorDocumentView,
  vendorContractsFilter,
  vendorDate,
  vendorMoney,
} from "../site/vendor_document.mjs";

// A real contracts.browse@1 response for one vendor, captured from the public
// Contracts read; the document is a pure projection of it.
const browse = JSON.parse(readFileSync(new URL("./fixtures/vendor_document/abm_contracts_browse.json", import.meta.url), "utf8"));

const LEAKS = [
  ["diamond", /◆/],
  ["escaped markup", /&lt;|&gt;/],
  ["raw ISO milliseconds", /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/],
  ["half-cent amount", /\$\d[\d,]*\.\d(?!\d)/],
  ["workers.dev", /workers\.dev/],
  ["Socrata", /data\.cityofnewyork\.us/],
  ["script", /<script/i],
];

function assertNoLeaks(html) {
  for (const [label, pattern] of LEAKS) assert.doesNotMatch(html, pattern, label);
}

function visibleText(html) {
  return html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

test("the vendor view keeps only rows whose own stem equals the route stem", () => {
  const longer = structuredClone(browse);
  longer.results.push({
    ...structuredClone(browse.results[0]),
    procurement_id: "procurement:contract:OTHER",
    fields: { ...browse.results[0].fields, vendor_name: "ABM INDUSTRY GROUPS HOLDINGS LLC" },
  });
  const view = buildVendorDocumentView("ABM INDUSTRY GROUPS", longer);
  assert.equal(view.state, "available");
  assert.equal(view.rows.length, 2);
  assert.ok(view.rows.every((row) => row.vendor_name === "ABM INDUSTRY GROUPS LLC"));
  assert.equal(view.name, "ABM INDUSTRY GROUPS LLC");
  assert.deepEqual(view.agencies.map((agency) => [agency.name, agency.count]), [["Law Department", 2]]);
  assert.equal(view.registered_total, 58826 + 271961.46);
});

test("the vendor document leads with the vendor name and lists the contracts inline", () => {
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", browse), {
    currentHref: "https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/",
  });
  assert.match(html, /<h1>ABM INDUSTRY GROUPS LLC<\/h1>/);
  assert.match(html, /2 contracts with Law Department/);
  assert.match(html, /\$58,826(?!\.)/);
  assert.match(html, /\$271,961\.46/);
  assert.match(html, /href="\/procurements\/procurement%3Acontract%3ACT102520248802814"/);
  assert.match(html, /href="\/notices\/20240106109"/);
  assert.match(html, /<li class="node-record vendor-contract"/);
  assert.equal((html.match(/<li class="node-record vendor-contract"/g) || []).length, 2);
  assertNoLeaks(html);
  assert.ok(Buffer.byteLength(html) <= 35_000, `document is ${Buffer.byteLength(html)} bytes`);
  // No self-referential link back to the vendor being read.
  assert.doesNotMatch(html, /Back to ABM/i);
  assert.doesNotMatch(visibleText(html), /legal entity/);
});

test("the kicker, totals and provenance state facts without narration", () => {
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", browse));
  assert.match(html, /<dt>Registered total<\/dt><dd class="vendor-kpi-value">\$330,787\.46/);
  assert.match(html, /<dt>Agencies<\/dt><dd class="vendor-kpi-value">1/);
  assert.match(html, /Contracts are grouped by the vendor name as published\./);
  assert.match(html, /As of Dec 2, 2026\./);
});

test("the WinCityWork handoff renders the return link and nothing else changes", () => {
  const view = buildVendorDocumentView("ABM INDUSTRY GROUPS", browse);
  const plain = renderVendorCapabilityPage(view, { currentHref: "https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/" });
  const handoff = renderVendorCapabilityPage(view, { currentHref: "https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/?from=wincitywork" });
  assert.match(handoff, /href="\/wincitywork\/">← Return to WinCityWork<\/a>/);
  assert.doesNotMatch(plain, /Return to WinCityWork/);
  assert.match(plain, /All vendors/);
});

test("an unreadable or empty Contracts read is a plain state, never a blank page", () => {
  const unavailable = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", null));
  assert.match(unavailable, /<h1>ABM INDUSTRY GROUPS<\/h1>/);
  assert.match(unavailable, /could not be read/);
  const empty = renderVendorCapabilityPage(buildVendorDocumentView("NOT A REAL VENDOR", { ...browse, results: [], total_matches: 0 }));
  assert.match(empty, /No contracts match this vendor name/);
  assert.equal(buildVendorDocumentView("ab", browse), null);
});

test("a long vendor list caps the inline rows and links to the full set", () => {
  const many = structuredClone(browse);
  many.results = Array.from({ length: VENDOR_DOCUMENT_INLINE_LIMIT + 8 }, (_, index) => ({
    ...structuredClone(browse.results[0]),
    procurement_id: `procurement:contract:CT${index}`,
    compatibility: { canonical_href: `/procurements/procurement%3Acontract%3ACT${index}`, city_record_notice_hrefs: [] },
  }));
  many.total_matches = 300;
  many.pagination = { ...many.pagination, truncated: true };
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", many));
  assert.equal((html.match(/<li class="node-record vendor-contract"/g) || []).length, VENDOR_DOCUMENT_INLINE_LIMIT);
  assert.match(html, /Browse all 300 matching contracts/);
  assert.match(html, /Latest 48 of 300 contracts/);
});

test("money and dates format without half cents or raw timestamps", () => {
  assert.equal(vendorMoney(58826), "$58,826");
  assert.equal(vendorMoney(253549.7), "$253,549.70");
  assert.equal(vendorMoney(null), "");
  assert.equal(vendorDate("2026-12-02T10:00:00.000Z"), "Dec 2, 2026");
  assert.equal(vendorDate("not a date"), "");
});

test("the Contracts read narrows by the full vendor stem instead of collapsing to one word", () => {
  assert.equal(vendorContractsFilter("ABM INDUSTRY GROUPS"), "ABM INDUSTRY GROUPS");
  assert.equal(vendorContractsFilter("THE CHILDREN S AID SOCIETY"), "THE CHILDREN S AID SOCIETY");
  assert.equal(vendorContractsFilter("WILLIAM A GROSS CONSTRUCTION ASSOCIATES"), "WILLIAM A GROSS CONSTRUCTION ASSOCIATES");
  assert.equal(vendorContractsFilter("HENNINGSON DURHAM RICHARDSON"), "HENNINGSON DURHAM RICHARDSON");
  assert.equal(vendorContractsFilter("JOHNSON S AUTO REPAIR"), "JOHNSON S AUTO REPAIR");
});

test("apostrophe-stemmed vendor routes match both apostrophe and apostrophe-free published spellings", () => {
  const casBrowse = {
    ...browse,
    total_matches: 2,
    results: [
      {
        ...browse.results[0],
        procurement_id: "procurement:contract:CT106820250000001",
        fields: { ...browse.results[0].fields, vendor_name: "THE CHILDRENS AID SOCIETY" },
      },
      {
        ...browse.results[0],
        procurement_id: "procurement:contract:CT106820250000002",
        fields: { ...browse.results[0].fields, vendor_name: "The Children's Aid Society" },
      },
      {
        ...browse.results[0],
        procurement_id: "procurement:contract:CT106820250000003",
        fields: { ...browse.results[0].fields, vendor_name: "The Legal Aid Society" },
      },
    ],
  };
  const view = buildVendorDocumentView("THE CHILDREN S AID SOCIETY", casBrowse);
  assert.equal(view.state, "available");
  assert.equal(view.rows.length, 2);
  assert.deepEqual(view.rows.map((r) => r.id).sort(), [
    "procurement:contract:CT106820250000001",
    "procurement:contract:CT106820250000002",
  ]);
});

function edgeEnv() {
  return { ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }, CONTRACTS_READ_MODEL: "https://reads.test/contracts" };
}

async function withContractsRead(responder, run) {
  const original = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (input, init) => {
    requested.push(String(input instanceof Request ? input.url : input));
    return responder(input, init);
  };
  try { return await run(requested); } finally { globalThis.fetch = original; }
}

test("the edge serves /vendors/<name>/ as a standalone document from the Contracts read", async () => {
  await withContractsRead(async () => Response.json(browse), async (requested) => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/?from=wincitywork"), edgeEnv());
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<h1>ABM INDUSTRY GROUPS LLC<\/h1>/);
    assert.match(html, /← Return to WinCityWork/);
    assert.match(response.headers.get("cache-control"), /s-maxage=300/);
    assertNoLeaks(html);
    assert.equal(requested.length, 1);
    const read = new URL(requested[0]);
    assert.equal(read.origin + read.pathname, "https://reads.test/contracts");
    assert.equal(read.searchParams.get("vendor"), "ABM INDUSTRY GROUPS");
    // Nothing in the document points the browser at a data host.
    assert.doesNotMatch(html, /api\.cityscroll\.org|workers\.dev|cityofnewyork/);
  });
});

test("an unavailable Contracts read answers 503 with a retry action, uncached", async () => {
  await withContractsRead(async () => new Response("down", { status: 503 }), async () => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/"), edgeEnv());
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(await response.text(), /Reload this page/);
  });
});

test("?tab= keeps the interactive profile and makes no Contracts read", async () => {
  await withContractsRead(async () => { throw new Error("must not read"); }, async (requested) => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/?tab=forecast"), edgeEnv());
    assert.equal(response.status, 200);
    assert.equal(requested.length, 0);
  });
});
