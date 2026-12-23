import assert from "node:assert/strict";
import { test } from "node:test";

import { buildAnalyticalProjectionShardArtifacts } from "../../site/analytical_projection_shards.mjs";
import { handleContractsBrowse } from "../src/contracts.mjs";
import {
  councilFundingShardPath,
  LOBBYING_LINKS_PATH,
  lobbyingShardPath,
} from "../src/lib/vendor_document_evidence.mjs";

const request = (query) => new Request(`https://api.cityscroll.org/contracts?${query}`);
const asOf = "2026-12-15";
const registrations = {
  schema: "cityscroll.analytics_registered_contracts.v1",
  snapshot_date: asOf,
  rows: [
    { prime_contract_id: "CT-1", prime_vendor: "North Coast LLC", agency: "Parks", current_registered_amount: 600, registration_date: "2026-12-10", contract_purpose: "Tree care", prime_vendor_mwbe_category: "Women (Non-Minority)" },
    { prime_contract_id: "CT-2", prime_vendor: "NORTH COAST LLC", agency: "Health", current_registered_amount: null, registration_date: null },
    { prime_contract_id: "CT-N", prime_vendor: "North Coast Supply LLC", agency: "Parks", current_registered_amount: 900 },
  ],
};
const payment = (overrides) => ({
  agency: "Parks", payee_name: "NORTH COAST, LLC", fiscal_year: 2026, contract_id: "CT-1",
  contract_id_complete: true, contract_count: 1, actual_payment_amount: 14.25, ...overrides,
});
const payments = {
  schema: "cityscroll.analytics_payments.v1", fact: "payment", snapshot_date: asOf,
  rows: [
    payment({}),
    payment({ fiscal_year: 2027, actual_payment_amount: -2.10 }),
    payment({ agency: "Health", contract_id: "CT-2", contract_id_complete: false, actual_payment_amount: 8 }),
    payment({ agency: "Other", contract_id: "OTHER", actual_payment_amount: 0 }),
    payment({ agency: null, contract_id: null, actual_payment_amount: 5 }),
    payment({ payee_name: "North Coast Supply LLC", actual_payment_amount: 900 }),
  ],
};
const register = {
  dataset_id: "72mk-a8z7",
  materialized_at: asOf,
  rows: [{ organization_name: "North Coast LLC", ownership_structure_code: "LLC", doing_business_start_date: "0020-02-01" }],
};
const contributions = {
  source_contract: "rjkp-yttg", gate: { promoted: true }, publisher_updated_at: asOf,
  business_donors: [{ name: "NORTH COAST LLC", contributor_code: "LLC" }],
};
const documents = {
  "data/analytics_payments.json": payments,
  "data/doing_business_warehouse_lookup.json": register,
  "data/official_cfb_influence_lookup.json": contributions,
};
function fixture(overrides = {}) {
  const reads = [];
  const env = {
    ANALYTICAL_PROJECTION: registrations,
    PROCUREMENT_BROWSE_CAPABILITY_INDEX: { entries: [], freshness: { as_of: asOf }, entry_count: 0 },
    VENDOR_EVIDENCE_READER: async (path) => {
      reads.push(path);
      const document = { ...documents, ...overrides }[path];
      if (!document) throw new Error("snapshot unavailable");
      return document;
    },
  };
  return { reads, env };
}

test("vendor-specific Contracts HTTP adds exact fallback facts and independent public evidence", async () => {
  const { env, reads } = fixture();
  // This longer name would match ordinary substring search. It must be
  // excluded from the vendor document before the detail tier is read.
  env.PROCUREMENT_BROWSE_CAPABILITY_INDEX.entries = [{
    procurement_id: "procurement:contract:CT-N",
    vendor: "north coast supply llc",
  }];
  const response = await handleContractsBrowse(request("vendor=NORTH+COAST&vendor_document=1"), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.capability_reference, "contracts.browse@1");
  assert.equal(body.total_matches, 0);
  assert.equal(body.registered_fallback.contract_count, 2);
  assert.equal(body.registered_fallback.amount_count, 1);
  assert.equal(body.registered_fallback.value, 600);
  assert.deepEqual(body.registered_fallback.contract_sample.map((row) => [row.id, row.agency, row.amount, row.registration_date]), [
    ["CT-1", "Parks", 600, "2026-12-10"], ["CT-2", "Health", null, null],
  ]);
  const evidence = body.vendor_evidence;
  assert.deepEqual(evidence.mwbe_categories, ["Women (Non-Minority)"]);
  assert.deepEqual(evidence.payments.fiscal_years, [2026, 2027]);
  assert.deepEqual(evidence.payments.by_agency, [
    { agency: null, paid_amount: 5 }, { agency: "Health", paid_amount: 8 },
    { agency: "Other", paid_amount: 0 }, { agency: "Parks", paid_amount: 12.15 },
  ]);
  assert.deepEqual(evidence.payments.by_contract, [{ contract_id: "CT-1", paid_amount: 12.15 }]);
  assert.equal(evidence.doing_business.start_date, "2020-02-01");
  assert.equal(new URL(evidence.doing_business.source_url).searchParams.get("organization_name"), "North Coast LLC");
  assert.equal(new URL(evidence.campaign_finance.source_url).searchParams.get("c_code"), "LLC");
  assert.equal(evidence.lobbying, null);
  assert.equal(evidence.council_funding, null);
  assert.deepEqual(reads.sort(), [
    ...Object.keys(documents),
    LOBBYING_LINKS_PATH,
    councilFundingShardPath("NORTH COAST"),
  ].sort());
});

test("regular browse skips enrichment and vendor reads survive missing or ambiguous evidence", async () => {
  const { env, reads } = fixture({
    "data/analytics_payments.json": null,
    "data/doing_business_warehouse_lookup.json": {
      ...register, rows: [...register.rows, { organization_name: "North Coast Inc" }],
    },
    "data/official_cfb_influence_lookup.json": {
      ...contributions, business_donors: [{ name: "North Coast, LLC", contributor_code: "LLC" }],
    },
  });
  const standard = await handleContractsBrowse(request("vendor=NORTH+COAST"), env);
  assert.equal(standard.status, 200);
  assert.equal(Object.hasOwn(await standard.json(), "vendor_evidence"), false);
  assert.deepEqual(reads, []);
  const response = await handleContractsBrowse(request("vendor=NORTH+COAST&vendor_document=1"), env);
  const body = await response.json();
  assert.equal(body.registered_fallback.value, 600);
  assert.equal(body.vendor_evidence.payments, null);
  assert.equal(body.vendor_evidence.doing_business, null);
  assert.equal(body.vendor_evidence.campaign_finance, null);
  assert.equal(body.vendor_evidence.lobbying, null);
  assert.equal(body.vendor_evidence.council_funding, null);
});

test("vendor fallback reads each published registration shard and refuses an incomplete snapshot", async (t) => {
  const { env } = fixture();
  delete env.ANALYTICAL_PROJECTION;
  const { manifest, shards } = buildAnalyticalProjectionShardArtifacts(registrations, { maxShardBytes: 600 });
  assert.ok(shards.length > 1);
  const reads = [];
  let missing = false;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    reads.push(url.pathname);
    assert.equal(url.origin, "https://cityscroll.org");
    if (url.pathname === "/data/analytics_registered_contracts.json") return Response.json(manifest);
    const index = manifest.shards.findIndex((shard) => url.pathname === `/data/${shard.path}`);
    if (index >= 0 && !(missing && index === 1)) return Response.json(shards[index]);
    return new Response(null, { status: 404 });
  });

  const response = await handleContractsBrowse(request("vendor=NORTH+COAST&vendor_document=1"), env);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).registered_fallback.contract_sample.map(({ id }) => id), ["CT-1", "CT-2"]);
  assert.deepEqual(reads, ["/data/analytics_registered_contracts.json", ...manifest.shards.map(({ path }) => `/data/${path}`)]);

  missing = true;
  const partial = await handleContractsBrowse(request("vendor=NORTH+COAST&vendor_document=1"), env);
  const body = await partial.json();
  assert.equal(body.registered_fallback, null);
  assert.equal(body.registered_fallback_unavailable, true);
  assert.ok(body.vendor_evidence.payments, "the independent spending snapshot can still be read");
});

test("vendor evidence reads a linked lobbying record and the Council funding shard", async () => {
  const stem = "NORTH COAST";
  const links = {
    schema: "cityscroll.lobbying_client_vendor_links.v1",
    links: [{
      org_key: "HARBOR ARTS CTR",
      vendor_stem: stem,
      method: "org_name_key_v1",
      lobbying_client_name: "Common Ground Management d/b/a Breaking Ground Management",
      vendor_name: "North Coast LLC",
    }],
  };
  const shard = {
    schema: "cityscroll.lobbying_filings_shard.v1",
    organizations: {
      "HARBOR ARTS CTR": [
        {
          report_year: "2024",
          compensation_total: "100.50",
          lobbyist_name: "Harbor Strategies LLC",
          lobbyist_typed_targets: [
            { kind: "agency", agency: { canonical_id: "parks", canonical_name: "Department of Parks and Recreation" } },
            { kind: "council_member", person: { key: "ADA" } },
          ],
          periodic_typed_targets: [],
          lobbyist_subjects: [{ key: "local_legislation" }],
          periodic_subjects: [{ key: "budget" }],
        },
        {
          report_year: "2024",
          compensation_total: "10",
          lobbyist_name: "North Advisors",
          lobbyist_typed_targets: [],
          periodic_typed_targets: [],
          lobbyist_subjects: [],
          periodic_subjects: [],
        },
        {
          report_year: "2021",
          compensation_total: null,
          lobbyist_name: "Harbor Strategies LLC",
          lobbyist_typed_targets: [],
          periodic_typed_targets: [],
          lobbyist_subjects: [],
          periodic_subjects: [],
        },
      ],
      "OTHER ORG": [{ report_year: "2024", compensation_total: "9", lobbyist_name: "Elsewhere" }],
    },
  };
  const funding = [
    { org_key: "OTHER", fiscal_year: 2026, amount: 9, council_member: "Other", agency: "Parks", program_name: "Other", source_row: 1 },
    { org_key: stem, fiscal_year: 2026, amount: 1000, council_member: "Rivera", agency_name: "Department of Youth and Community Development", agency: "DYCD", program_name: "Youth services", source_row: 2 },
    { org_key: stem, fiscal_year: 2023, amount: 5, council_member: "Adams", agency: "Parks", program_name: "Trees", source_row: 1 },
    { org_key: stem, fiscal_year: 2022, amount: 7, council_member: "Adams", agency: "Parks", program_name: "Trees", source_row: 1 },
    { org_key: stem, fiscal_year: 2021, amount: 8, council_member: "Adams", agency: "Parks", program_name: "Trees", source_row: 1 },
    { org_key: stem, fiscal_year: 2024, amount: null, council_member: "  ", agency: "UNLISTED", program_name: "Arts", source_row: 4 },
  ];
  const { env } = fixture({
    [LOBBYING_LINKS_PATH]: links,
    [lobbyingShardPath("HARBOR ARTS CTR")]: shard,
    [councilFundingShardPath(stem)]: funding,
  });
  const body = await (await handleContractsBrowse(request("vendor=NORTH+COAST&vendor_document=1"), env)).json();
  const lobbying = body.vendor_evidence.lobbying;
  assert.equal(lobbying.match_label, "matched by name: Common Ground Management d/b/a Breaking Ground Management");
  assert.equal(lobbying.first_year, "2021");
  assert.equal(lobbying.last_year, "2024");
  assert.equal(lobbying.council_members_named, true);
  assert.deepEqual(lobbying.agencies, ["Department of Parks and Recreation"]);
  assert.deepEqual(lobbying.subjects, ["Budget", "Local legislation"]);
  assert.deepEqual(lobbying.years, [
    { year: "2024", compensation: 110.5, firms: ["Harbor Strategies LLC", "North Advisors"] },
    { year: "2021", compensation: null, firms: ["Harbor Strategies LLC"] },
  ]);
  const fundingView = body.vendor_evidence.council_funding;
  assert.deepEqual(fundingView.years.map((year) => year.fiscal_year), [2026, 2024, 2023]);
  assert.equal(fundingView.years[0].awards[0].agency, "Department of Youth and Community Development");
  assert.equal(fundingView.years[0].total, 1000);
  assert.equal(fundingView.years[1].awards[0].sponsor, null);
  assert.equal(fundingView.years[1].total, null);
  assert.equal(fundingView.older_award_count, 2);
  assert.equal(fundingView.older_year_count, 2);
});
