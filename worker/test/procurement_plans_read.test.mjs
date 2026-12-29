// Bounded MOCS FY27 plan read. Fixtures stand in for the unpublished shards.
// node --test worker/test/procurement_plans_read.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  PROCUREMENT_PLANS_MAX_BYTES,
  PROCUREMENT_PLANS_MAX_ROWS,
  handleProcurementPlans,
  procurementPlanRowValid,
} from "../src/procurement_plans.mjs";

const INDEX = JSON.parse(readFileSync(new URL("../../site/data/procurement_plan_index.json", import.meta.url), "utf8"));
const SHARD = JSON.parse(readFileSync(new URL("../../test/fixtures/procurement_plans/plan_listing_shard_0.fixture.json", import.meta.url), "utf8"));

function reader(map) {
  return async (path) => {
    if (!Object.prototype.hasOwnProperty.call(map, path)) return null;
    return map[path];
  };
}

test("a plan row must match the planning schema and name its law", () => {
  assert.equal(procurementPlanRowValid(SHARD.rows[0]), true);
  assert.equal(procurementPlanRowValid({ ...SHARD.rows[0], source: "capital_projects_dashboard" }), false);
  assert.equal(procurementPlanRowValid({ ...SHARD.rows[0], budget: { amount: 10, currency: "USD", basis: "guess" } }), false);
  const ll1 = SHARD.rows.find((row) => row.source === "mocs_ll1");
  if (ll1) assert.equal(procurementPlanRowValid(ll1), true);
});

test("the default catalog is cacheable, bounded, and does not inline plan rows", async () => {
  const response = await handleProcurementPlans(
    new Request("https://api.cityscroll.org/procurement-plans"),
    {},
    { readJson: reader({ "/data/procurement_plan_index.json": INDEX }) },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /max-age=/);
  const body = await response.json();
  assert.equal(body.schema, "cityscroll.procurement_plans.v1");
  assert.equal(body.plans.length, 0);
  assert.equal(body.bounds.rows_included, false);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= PROCUREMENT_PLANS_MAX_BYTES);
  assert.equal(body.provenance.ll63.role, "standard_professional_services");
  assert.equal(body.provenance.ll63.source, "mocs_ll63");
  assert.equal(body.provenance.ll1.role, "mwbe");
  assert.equal(body.provenance.ll1.source, "mocs_ll1");
  assert.equal(body.provenance.ll63.rows_listable, INDEX.totals.by_source.ll63.rows_listable);
  assert.equal(body.provenance.ll1.rows_listable, INDEX.totals.by_source.ll1.rows_listable);
  assert.ok(body.provenance.ll1.workbooks > 0);
  assert.ok(body.provenance.ll63.workbooks > 0);
  assert.ok(body.shards.length >= 1);
  assert.ok(body.shards.length < body.population.source_rows);
});

test("mwbe and agency filters narrow the catalog without loading shards", async () => {
  const readJson = reader({ "/data/procurement_plan_index.json": INDEX });
  let reads = 0;
  const counting = async (path) => {
    reads += 1;
    return readJson(path);
  };
  const response = await handleProcurementPlans(
    new Request("https://api.cityscroll.org/procurement-plans?mwbe=1&agency=ACS"),
    {},
    { readJson: counting },
  );
  const body = await response.json();
  assert.equal(reads, 1);
  assert.ok(body.agencies.every((agency) => agency.agency_code === "ACS"));
  assert.ok(body.agencies.every((agency) => (agency.by_source.ll1?.rows_listable || 0) > 0));
});

test("rows=1 returns a bounded validated page and keeps LL63 and LL1 distinct", async () => {
  const index = {
    schema: "cityscroll.procurement_plan_index.v1",
    fiscal_year: 2027,
    source_manifest: { path: "fixture", sha256: "abc", generated_at: "2026-12-10T18:02:59Z", plans_rows: SHARD.rows.length },
    totals: {
      rows_held: SHARD.rows.length,
      rows_listable: SHARD.rows.length,
      by_source: {
        ll63: { rows_listable: SHARD.rows.filter((row) => row.source === "mocs_ll63").length, workbooks: 1 },
        ll1: { rows_listable: SHARD.rows.filter((row) => row.source === "mocs_ll1").length, workbooks: 1 },
      },
    },
    shards: [{ path: "site/data/procurement_planning_payload/plans-000.json", sha256: "abc", rows: SHARD.rows.length, agency_codes: ["ACS"] }],
    agencies: [{
      agency_code: "ACS",
      agency_id: "administration-for-childrens-services",
      published_names: ["ACS"],
      rows_listable: SHARD.rows.length,
      by_source: { ll63: { rows_listable: 4, workbooks: [] }, ll1: { rows_listable: 1, workbooks: [] } },
      quarters: {},
      industries: {},
      estimated_amount: {},
      shards: ["site/data/procurement_planning_payload/plans-000.json"],
    }],
  };
  const dirty = {
    ...SHARD,
    rows: [
      ...SHARD.rows,
      { source_record_id: "bad", source: "capital_projects_dashboard" },
    ],
  };
  const response = await handleProcurementPlans(
    new Request("https://api.cityscroll.org/procurement-plans?rows=1&agency=administration-for-childrens-services&limit=5"),
    {},
    {
      readJson: reader({
        "/data/procurement_plan_index.json": index,
        "/data/procurement_planning_payload/plans-000.json": dirty,
      }),
    },
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.ok(body.plans.length >= 1);
  assert.ok(body.plans.length <= 5);
  assert.ok(body.plans.length <= PROCUREMENT_PLANS_MAX_ROWS);
  assert.ok(body.plans.every((row) => row.agency === "ACS" || row.agency_key === "ACS"));
  assert.equal(body.plans.some((row) => row.source === "capital_projects_dashboard"), false);
  assert.ok(body.population.rejected_rows >= 1);
  assert.ok(body.plans.every((row) => row.plan_law === "ll63" || row.plan_law === "ll1"));
  assert.ok(body.plans.every((row) => row.mwbe_plan === (row.plan_law === "ll1")));
  const method = body.plans.find((row) => row.procurement_method)?.procurement_method;
  const filtered = await handleProcurementPlans(
    new Request(`https://api.cityscroll.org/procurement-plans?rows=1&procurement_method=${encodeURIComponent(method)}&mwbe=0`),
    {},
    {
      readJson: reader({
        "/data/procurement_plan_index.json": index,
        "/data/procurement_planning_payload/plans-000.json": SHARD,
      }),
    },
  );
  const filteredBody = await filtered.json();
  assert.ok(filteredBody.plans.length >= 1);
  assert.ok(filteredBody.plans.every((row) => row.procurement_method === method));
  assert.ok(filteredBody.plans.every((row) => row.mwbe_plan === false && row.provenance === "mocs_ll63"));
  assert.ok(Buffer.byteLength(JSON.stringify(filteredBody)) <= PROCUREMENT_PLANS_MAX_BYTES);
});

test("with only the deployed bindings, the route reads the published index and shards", async () => {
  // An env built from the deployed config: the route must not rely on a binding
  // that wrangler.toml does not declare.
  const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const env = {};
  for (const [, name] of config.matchAll(/^binding\s*=\s*"(\w+)"/gm)) env[name] = {};
  assert.ok(env.DATA_PLANE, "wrangler.toml declares the data store binding");
  // The data store holds no release here, so every read reaches the published file.
  env.DATA_PLANE = { get: async () => null, head: async () => null };
  env.DATA_PLANE_ENABLED = "true";

  const published = {
    "https://cityscroll.org/data/procurement_plan_index.json": {
      ...INDEX,
      shards: [{ path: "site/data/procurement_planning_payload/plans-000.json", sha256: "s", rows: SHARD.rows.length, agency_codes: [] }],
    },
    "https://cityscroll.org/data/procurement_planning_payload/plans-000.json": {
      ...SHARD,
      schema: "cityscroll.procurement_planning.shard.v1",
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const body = published[String(input?.url ?? input)];
    return body ? Response.json(body) : new Response("not found", { status: 404 });
  };
  try {
    const catalog = await handleProcurementPlans(new Request("https://api.cityscroll.org/procurement-plans"), env);
    assert.equal(catalog.status, 200);
    const page = await handleProcurementPlans(new Request("https://api.cityscroll.org/procurement-plans?rows=1"), env);
    const body = await page.json();
    assert.ok(body.plans.length > 0);
    assert.equal(body.population.reasons.includes("shard_unavailable"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
