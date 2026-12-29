import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import edgeWorker from "../site/pages_edge.mjs";
import { renderVendorCapabilityPage, vendorPageXmlPayload } from "../site/vendor_capability_page.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import {
  LOBBYING_LINKS_PATH,
  VENDOR_DOCUMENT_INLINE_LIMIT,
  buildVendorDocumentView,
  councilFundingShardPath,
  lobbyingShardPath,
  readVendorPublicRecords,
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
  // The only script the vendor page loads is the Cite or reproduce copy button.
  ["script", /<script(?![^>]*src="\/cite_or_reproduce_client\.mjs")/i],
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
  assert.match(html, /As of Dec 1, 2026\./);
});

test("a configured external handoff renders the return link and nothing else changes", () => {
  const view = buildVendorDocumentView("ABM INDUSTRY GROUPS", browse);
  const bridge = {
    label: "Partner Tool",
    basePath: "/partner/",
    returnFromParam: "partner",
    returnLabel: "← Return to Partner Tool",
  };
  const plain = renderVendorCapabilityPage(view, { currentHref: "https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/", externalBridge: bridge });
  const handoff = renderVendorCapabilityPage(view, { currentHref: "https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/?from=partner", externalBridge: bridge });
  assert.match(handoff, /href="\/partner\/">← Return to Partner Tool<\/a>/);
  assert.doesNotMatch(plain, /Return to Partner Tool/);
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

test("a long vendor list folds the rows past the first page and links to the full set", () => {
  const many = structuredClone(browse);
  many.results = Array.from({ length: VENDOR_DOCUMENT_INLINE_LIMIT + 8 }, (_, index) => ({
    ...structuredClone(browse.results[0]),
    procurement_id: `procurement:contract:CT${index}`,
    compatibility: { canonical_href: `/procurements/procurement%3Acontract%3ACT${index}`, city_record_notice_hrefs: [] },
  }));
  many.total_matches = 300;
  many.pagination = { ...many.pagination, truncated: true };
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", many));
  assert.equal((html.split("<details")[0].match(/<li class="node-record vendor-contract"/g) || []).length, VENDOR_DOCUMENT_INLINE_LIMIT);
  assert.equal((html.match(/<li class="node-record vendor-contract"/g) || []).length, VENDOR_DOCUMENT_INLINE_LIMIT + 8);
  assert.match(html, /<summary>Show 8 more contracts<\/summary>/);
  assert.match(html, /Browse all 300 matching contracts/);
  assert.match(html, /48 contracts, 252 more matched contracts are not listed here/);
  assert.ok((html.match(/48 contracts, 252 more matched contracts are not listed here/g) || []).length >= 2);
});

test("a published purpose is the contract title and the code stays a label", () => {
  const coded = structuredClone(browse);
  coded.results[0].fields.short_title = "UPK-BTF";
  coded.results[0].fields.purpose = "Universal pre-kindergarten seats";
  coded.results[1].fields.short_title = "3 Bids-Services";
  delete coded.results[1].fields.purpose;
  delete coded.results[1].fields.contract_purpose;
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", coded));
  assert.match(html, /Universal pre-kindergarten seats/);
  assert.match(html, /class="vendor-contract-code">UPK-BTF</);
  assert.match(html, /3 Bids-Services/);
  assert.doesNotMatch(html, /class="vendor-contract-code">3 Bids-Services</);
  assert.doesNotMatch(visibleText(html), /\d{4}-\d{2}-\d{2}/);
});

test("the lede and the registered tile use one contract count when the list is short", () => {
  const short = structuredClone(browse);
  short.total_matches = 9;
  short.pagination = { ...short.pagination, truncated: true };
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", short));
  const line = "2 contracts, 7 more matched contracts are not listed here";
  assert.ok((html.match(new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length >= 2);
  assert.doesNotMatch(html, /Latest \d+ of \d+ contracts/);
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
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/?from=partner"), {
      ...edgeEnv(),
      EXTERNAL_BRIDGES_JSON: JSON.stringify({
        procurement: {
          label: "Partner Tool",
          basePath: "/partner/",
          returnFromParam: "partner",
          returnLabel: "← Return to Partner Tool",
        },
      }),
    });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<h1>ABM INDUSTRY GROUPS LLC<\/h1>/);
    assert.match(html, /← Return to Partner Tool/);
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

test("Checkbook-only top registered vendors fall back to contracts.analysis when detail browse is empty", async () => {
  const emptyBrowse = {
    capability_reference: "contracts.browse@1",
    availability: "empty",
    results: [],
    total_matches: 0,
    pagination: { limit: 100, returned: 0, truncated: false, next_cursor: null },
    freshness: { as_of: "2026-12-02T00:00:00Z" },
  };
  const analysisPayload = {
    capability_reference: "contracts.analysis@1",
    availability: "complete",
    group_by: "vendor",
    freshness: { as_of: "2026-12-01T00:00:00Z" },
    groups: [
      {
        label: "Transformative Reform Group LLC",
        value: 2977891839,
        contract_count: 2,
        contract_sample: [
          { id: "CT185020258803144", procurement_id: null, href: null },
          { id: "CT185020248809339", procurement_id: null, href: null },
        ],
        drill_through: { href: "/browse/contracts/?mode=award&ap_vendor=Transformative+Reform+Group+LLC" },
      },
      {
        label: "Tutor Perini O&G A Joint Venture",
        value: 3770251168,
        contract_count: 2,
        contract_sample: [
          { id: "CT185020258806440", procurement_id: null, href: null },
        ],
        drill_through: { href: "/browse/contracts/?mode=award&ap_vendor=Tutor+Perini+O%26G+A+Joint+Venture" },
      },
    ],
  };
  await withContractsRead(async (input) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.includes("/contracts/analysis")) return Response.json(analysisPayload);
    return Response.json(emptyBrowse);
  }, async (requested) => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/TRANSFORMATIVE%20REFORM%20GROUP/"), edgeEnv());
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<h1>Transformative Reform Group LLC<\/h1>/);
    assert.match(html, /\$2,977,891,839/);
    assert.match(html, /CT185020258803144/);
    assert.match(html, /CT185020248809339/);
    assert.match(html, /ap_vendor=Transformative/);
    assert.doesNotMatch(html, /No contracts match this vendor name/);
    assertNoLeaks(html);
    assert.equal(requested.length, 2);

    const perini = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/TUTOR%20PERINI%20O%20G%20A%20JOINT%20VENTURE/"), edgeEnv());
    assert.equal(perini.status, 200);
    const periniHtml = await perini.text();
    assert.match(periniHtml, /<h1>Tutor Perini O&amp;G A Joint Venture<\/h1>/);
    assert.match(periniHtml, /\$3,770,251,168/);
    assert.match(periniHtml, /CT185020258806440/);
    assert.doesNotMatch(periniHtml, /No contracts match this vendor name/);
  });
});

test("vendor documents render NY DOS corporate registry only for exact one_match stems and preserve fallback details", () => {
  // The named canary is fixed evidence for the renderer. The live vendor population
  // rolls and may hold this organization's name with different punctuation.
  const dosLookup = { matches: [{
    stem: "CHINATOWN MANPOWER PROJECT",
    status: "one_match",
    records: [{
      register_record_id: "268736",
      name: "CHINATOWN MANPOWER PROJECT, INC.",
      entity_type: "DOMESTIC NOT-FOR-PROFIT CORPORATION",
      source_url: "https://data.ny.gov/d/n9v6-gdp6",
    }],
  }, {
    stem: "C GLOBAL CONSULTING",
    status: "several_matches",
    records: [{ register_record_id: "2", name: "C GLOBAL CONSULTING LLC" }],
  }] };
  const oneMatchBrowse = {
    ...browse,
    results: [{
      procurement_id: "procurement:chinatown-1",
      fields: {
        vendor_name: "Chinatown Manpower Project Inc",
        agency_name: "Department of Youth and Community Development",
        short_title: "Workforce training services",
        contract_amount: 250000,
      },
      lifecycle_stages: [{ stage: "award", status: "observed", amount: 250000, date: "2026-11-10" }],
    }],
  };
  const matched = buildVendorDocumentView("CHINATOWN MANPOWER PROJECT", oneMatchBrowse, { dosLookup });
  assert.equal(matched.corporate_entity?.dos_id, "268736");
  assert.equal(matched.corporate_entity?.legal_name, "CHINATOWN MANPOWER PROJECT, INC.");
  const matchedHtml = renderVendorCapabilityPage(matched);
  assert.match(matchedHtml, /data-vendor-dos-entity="1"/);
  assert.match(matchedHtml, /268736/);
  assert.match(matchedHtml, /DOMESTIC NOT-FOR-PROFIT CORPORATION/);
  assert.match(matchedHtml, /https:\/\/data\.ny\.gov\/d\/n9v6-gdp6/);
  assertNoLeaks(matchedHtml);

  const ambiguousBrowse = {
    ...browse,
    results: [{
      procurement_id: "procurement:cglobal-1",
      fields: {
        vendor_name: "C Global Consulting LLC",
        agency_name: "Department of Transportation",
        short_title: "Consulting services",
      },
      lifecycle_stages: [{ stage: "award", status: "observed", amount: 50000, date: "2026-11-10" }],
    }],
  };
  const ambiguous = buildVendorDocumentView("C GLOBAL CONSULTING", ambiguousBrowse, { dosLookup });
  assert.equal(ambiguous.corporate_entity, null, "several_matches must never auto-link a corporate entity");
  assert.doesNotMatch(renderVendorCapabilityPage(ambiguous), /data-vendor-dos-entity="1"/);

  const richFallback = buildVendorDocumentView("TRANSFORMATIVE REFORM GROUP", {
    capability_reference: "contracts.browse@1",
    availability: "empty",
    results: [],
    total_matches: 0,
    freshness: { as_of: "2026-12-02T00:00:00Z" },
    registered_fallback: {
      label: "Transformative Reform Group LLC",
      value: 500000,
      contract_count: 1,
      contract_sample: [{
        id: "CT185020258803144",
        title: "Bridge structural repair",
        agency_name: "Department of Transportation",
        amount: 500000,
        date: "2026-10-15",
      }],
    },
  });
  assert.equal(richFallback.rows[0].title, "Bridge structural repair");
  assert.equal(richFallback.rows[0].agency_name, "Department of Transportation");
  assert.equal(richFallback.rows[0].amount, 500000);
  assert.equal(richFallback.rows[0].date, "2026-10-15");
  assert.equal(richFallback.agencies.length, 1);
});

test("vendor HTML and XML show Checkbook spending, registration facts and verified public links", async () => {
  const asOf = "2026-12-15";
  const responseBody = {
    capability_reference: "contracts.browse@1",
    availability: "empty",
    results: [],
    registered_fallback: {
      label: "North Coast LLC", value: 600, contract_count: 2, amount_count: 1, as_of: asOf,
      contract_sample: [
        { id: "CT-1", title: "Tree care", agency: "Parks", amount: 600, registration_date: "2026-12-10" },
        { id: "CT-2", agency: "Health", amount: null, registration_date: null },
      ],
    },
    vendor_evidence: {
      schema: "cityscroll.vendor_evidence.v1", stem: "NORTH COAST",
      payments: {
        as_of: asOf, fiscal_years: [2026],
        by_agency: [{ agency: "Parks", paid_amount: 12.15 }, { agency: "Health", paid_amount: 0 }],
        by_contract: [{ contract_id: "CT-1", paid_amount: 12.15 }],
      },
      mwbe_categories: ["Women (Non-Minority)"],
      doing_business: { name: "North Coast LLC", source_url: "https://data.cityofnewyork.us/d/72mk-a8z7", start_date: "2020-02-01", as_of: asOf },
      campaign_finance: { name: "NORTH COAST LLC", source_url: "https://data.cityofnewyork.us/d/rjkp-yttg", as_of: asOf },
    },
  };
  await withContractsRead(async () => Response.json(responseBody), async (requested) => {
    const url = "https://cityscroll.org/vendors/NORTH%20COAST/";
    const html = await (await edgeWorker.fetch(new Request(url), edgeEnv())).text();
    const xml = await (await edgeWorker.fetch(new Request(`${url}?format=xml`), edgeEnv())).text();
    assert.match(html, /Registered \$600 · Paid \$12\.15/);
    assert.match(html, /Health<\/strong> <span>Paid \$0<\/span>/);
    assert.match(html, /Tree care/);
    assert.match(html, /Dec 10, 2026/);
    assert.match(html, /Matched Checkbook payments \$12\.15/);
    assert.match(html, /M\/WBE category in Checkbook contracts/);
    assert.match(xml, /<registered_amount type="number">600<\/registered_amount>/);
    assert.match(xml, /<paid_amount type="number">12\.15<\/paid_amount>/);
    assert.match(xml, /<paid_amount type="number">0<\/paid_amount>/);
    assert.match(xml, /<date>2026-12-10<\/date>/);
    for (const text of [html, xml]) {
      assert.match(text, /Women \(Non-Minority\)/);
      assert.match(text, /data\.cityofnewyork\.us\/d\/72mk-a8z7/);
      assert.match(text, /data\.cityofnewyork\.us\/d\/rjkp-yttg/);
    }
    assert.equal(requested.length, 2, "the exact fallback is part of the single Contracts read per representation");
    assert.ok(requested.every((read) => new URL(read).searchParams.get("vendor_document") === "1"));
  });

  const detail = structuredClone(browse);
  detail.vendor_evidence = { ...responseBody.vendor_evidence, stem: "ABM INDUSTRY GROUPS" };
  const view = buildVendorDocumentView("ABM INDUSTRY GROUPS", detail);
  assert.equal(view.checkbook_spending.agencies.find((row) => row.agency === "Law Department").award_amount, 209598);
  assert.equal(view.checkbook_spending.agencies.find((row) => row.agency === "Parks").registered_amount, null);
  assert.equal(view.rows[0].paid_amount, undefined);
  assert.equal(buildVendorDocumentView("ABM INDUSTRY GROUPS", { ...detail, vendor_evidence: responseBody.vendor_evidence }).checkbook_spending, undefined);
});

const lobbyingEvidence = {
  source_url: "https://data.cityofnewyork.us/d/fmf3-knd8",
  match_label: "matched by name: Common Ground Management d/b/a Breaking Ground Management",
  first_year: "2022",
  last_year: "2024",
  council_members_named: true,
  agencies: ["Department of Parks and Recreation", "Law Department"],
  subjects: ["Budget", "Local legislation"],
  years: [
    { year: "2024", compensation: 12500, firms: ["Harbor Strategies LLC", "North Advisors"] },
    { year: "2022", compensation: null, firms: ["Harbor Strategies LLC"] },
  ],
};

const councilEvidence = {
  source_url: "https://rnd.council.nyc.gov/expense_funding/",
  older_award_count: 2,
  older_year_count: 2,
  years: [
    {
      fiscal_year: 2026,
      total: 1500,
      awards: [
        { fiscal_year: 2026, sponsor: "Rivera", amount: 1000, agency: "Department of Youth and Community Development", program: "Youth services" },
        { fiscal_year: 2026, sponsor: "Rivera", amount: 500, agency: "Department of Youth and Community Development", program: "Food" },
      ],
    },
    {
      fiscal_year: 2025,
      total: 250,
      awards: [{ fiscal_year: 2025, sponsor: "Brooks-Powers", amount: 250, agency: "Department of Parks and Recreation", program: "Gardens" }],
    },
    {
      fiscal_year: 2024,
      total: null,
      awards: [{ fiscal_year: 2024, sponsor: "Unlisted", amount: null, agency: "UNLISTED", program: "Arts" }],
    },
  ],
};

function evidenceBrowse(stem, evidence) {
  return {
    capability_reference: "contracts.browse@1",
    availability: "available",
    freshness: { as_of: "2026-12-02T00:00:00Z" },
    total_matches: 1,
    results: [{
      procurement_id: "procurement:contract:CT-1",
      fields: {
        vendor_name: `${stem} LLC`,
        agency_name: "Law Department",
        short_title: "Maintenance",
        contract_amount: 1000,
      },
      lifecycle_stages: [{ stage: "award", status: "observed", amount: 1000, date: "2026-11-01" }],
    }],
    vendor_evidence: { schema: "cityscroll.vendor_evidence.v1", stem, ...evidence },
  };
}

test("a vendor with lobbying filings and Council funding shows both records", () => {
  const view = buildVendorDocumentView("COMMON GROUND", evidenceBrowse("COMMON GROUND", {
    lobbying: lobbyingEvidence,
    council_funding: councilEvidence,
  }));
  const html = renderVendorCapabilityPage(view);
  const xml = serializeCapabilityXml("contracts.browse@1", vendorPageXmlPayload(view), { route: view.canonical_href });
  assert.match(html, /<h1>COMMON GROUND LLC<\/h1><p class="vendor-name-match">matched by name: Common Ground Management d\/b\/a Breaking Ground Management<\/p>/);
  assert.match(html, /Lobbying filings/);
  assert.match(html, /2024 · Reported compensation \$12,500 · Harbor Strategies LLC; North Advisors/);
  assert.match(html, /2022 · Harbor Strategies LLC/);
  assert.match(html, /Agencies named in filings: Department of Parks and Recreation, Law Department/);
  assert.match(html, /Council members named in filings/);
  assert.match(html, /Subjects: Budget, Local legislation/);
  assert.match(html, /Report years 2022–2024/);
  assert.match(html, /Reported to the City Clerk/);
  assert.match(html, /https:\/\/data\.cityofnewyork\.us\/d\/fmf3-knd8/);
  assert.match(html, /City Council funding/);
  assert.match(html, /FY2026 · \$1,500/);
  assert.match(html, /FY2026 · Rivera · \$1,000 · Department of Youth and Community Development · Youth services/);
  assert.match(html, /FY2024 · Unlisted · UNLISTED · Arts/);
  assert.match(html, /2 awards in 2 earlier fiscal years/);
  assert.match(html, /https:\/\/rnd\.council\.nyc\.gov\/expense_funding\//);
  assert.doesNotMatch(html, /met with|influenced|won because/i);
  assert.match(xml, /<name_match>matched by name: Common Ground Management d\/b\/a Breaking Ground Management<\/name_match>/);
  assert.match(xml, /<compensation type="number">12500<\/compensation>/);
  assert.match(xml, /<older_award_count type="number">2<\/older_award_count>/);
});

test("a vendor with only Council funding omits lobbying filings", () => {
  const html = renderVendorCapabilityPage(buildVendorDocumentView("NORTH SHELTER", evidenceBrowse("NORTH SHELTER", {
    council_funding: { ...councilEvidence, older_award_count: 0, older_year_count: 0 },
  })));
  assert.match(html, /City Council funding/);
  assert.match(html, /FY2026 · \$1,500/);
  assert.doesNotMatch(html, /Lobbying filings|vendor-name-match|earlier fiscal years|Reported to the City Clerk/);
  assert.doesNotMatch(html, /met with|influenced|won because/i);
});

test("the vendor record reader keeps a filing link and a Council shard, and ignores a missing file", async () => {
  const stem = "NORTH COAST";
  const reads = [];
  const readFile = async (path) => {
    reads.push(path);
    if (path === LOBBYING_LINKS_PATH) {
      return {
        schema: "cityscroll.lobbying_client_vendor_links.v1",
        links: [{
          org_key: "HARBOR ARTS CTR",
          vendor_stem: stem,
          method: "org_name_key_v1",
          lobbying_client_name: "Common Ground Management d/b/a Breaking Ground Management",
        }],
      };
    }
    if (path === lobbyingShardPath("HARBOR ARTS CTR")) {
      return {
        schema: "cityscroll.lobbying_filings_shard.v1",
        organizations: {
          "HARBOR ARTS CTR": [{
            report_year: "2024",
            compensation_total: "100.50",
            lobbyist_name: "Harbor Strategies LLC",
            lobbyist_typed_targets: [
              { kind: "agency", agency: { canonical_name: "Department of Parks and Recreation" } },
              { kind: "council_member", person: { key: "ADA" } },
            ],
            periodic_typed_targets: [],
            lobbyist_subjects: [{ key: "budget" }],
            periodic_subjects: [],
          }],
        },
      };
    }
    if (path === councilFundingShardPath(stem)) {
      return [
        { org_key: stem, fiscal_year: 2026, amount: 40, council_member: "Rivera", agency_name: "Department of Youth and Community Development", program_name: "Youth services", source_row: 1 },
        { org_key: "OTHER", fiscal_year: 2026, amount: 9, council_member: "Other", agency: "Parks", program_name: "Other", source_row: 1 },
      ];
    }
    throw new Error("missing");
  };
  const records = await readVendorPublicRecords(readFile, stem);
  assert.equal(records.lobbying.match_label, "matched by name: Common Ground Management d/b/a Breaking Ground Management");
  assert.equal(records.lobbying.years[0].compensation, 100.5);
  assert.deepEqual(records.lobbying.subjects, ["Budget"]);
  assert.equal(records.council_funding.years[0].awards[0].sponsor, "Rivera");
  assert.equal(records.council_funding.older_award_count, 0);
  const absent = await readVendorPublicRecords(async () => { throw new Error("missing"); }, stem);
  assert.equal(absent, null);
  assert.ok(reads.includes(LOBBYING_LINKS_PATH));
  assert.ok(reads.includes(councilFundingShardPath(stem)));
});

test("a vendor with neither lobbying filings nor Council funding matches the page from before those sections", () => {
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", browse));
  const previous = readFileSync(new URL("./fixtures/vendor_document/abm_page.html", import.meta.url), "utf8");
  assert.equal(html, previous);
  assert.doesNotMatch(html, /Lobbying filings|City Council funding|vendor-name-match/);
});

test("the edge loads dos_entities_vendor_lookup.json from the data plane when ASSETS misses", async () => {
  const oneMatchBrowse = {
    ...browse,
    results: [{
      ...browse.results[0],
      fields: { ...browse.results[0].fields, vendor_name: "CHINATOWN MANPOWER PROJECT, INC." },
    }],
  };
  const dosLookup = {
    schema: "cityscroll.dos_entities_vendor_lookup.v1",
    matches: [{
      stem: "CHINATOWN MANPOWER PROJECT",
      status: "one_match",
      records: [{
        register_record_id: "268736",
        name: "CHINATOWN MANPOWER PROJECT, INC.",
        entity_type: "DOMESTIC NOT-FOR-PROFIT CORPORATION",
        status: "ACTIVE",
        source_url: "https://data.ny.gov/d/n9v6-gdp6",
      }],
    }],
  };
  const dataPlaneRequests = [];
  await withContractsRead(async () => Response.json(oneMatchBrowse), async () => {
    const response = await edgeWorker.fetch(
      new Request("https://cityscroll.org/vendors/CHINATOWN%20MANPOWER%20PROJECT/"),
      {
        ASSETS: { fetch: async () => new Response("not found", { status: 404 }) },
        CONTRACTS_READ_MODEL: "https://reads.test/contracts",
        DATA_PLANE_FETCH: async (url) => {
          dataPlaneRequests.push(String(url));
          if (String(url).endsWith("/data/dos_entities_vendor_lookup.json")) return Response.json(dosLookup);
          return new Response("not found", { status: 404 });
        },
      },
    );
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /data-vendor-dos-entity="1"/);
    assert.match(html, /268736/);
    assert.ok(dataPlaneRequests.some((url) => url.endsWith("/data/dos_entities_vendor_lookup.json")));
  });
});
