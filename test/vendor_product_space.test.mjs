import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ARTIFACT_PATH, CHECKBOOK_CONTRACT_ID, METRIC_KIND, PRECISION_AUDIT, SBS_CONTRACT_ID, THRESHOLDS,
  auditFindings, buildMethodLadders, buildProductSpace, canonicalJson, indexTaxonomy, validateProductSpace,
} from "../tools/build_vendor_product_space.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const TAXONOMY = readJson("site/data/procurement_codes/nyc-commodity-categories.json");
const { l3Labels } = indexTaxonomy(TAXONOMY);

// Fixed vintages; fixtures never read the ambient clock.
const SBS_META = Object.freeze({ rows_updated_at: "2026-12-08T15:09:09.000Z", content_sha256: "fixture" });
const CHECKBOOK_META = Object.freeze({ generated_at: "2026-12-10T22:24:26.058Z", snapshot_date: "2026-12-10", shard_count: 1 });

// The first official 5-digit codes filed under each L3, so fixture firms use real NIGP codes.
function codesFor(l3, count = 1) {
  const codes = TAXONOMY.codes.filter((entry) => entry.l3 === l3).map((entry) => entry.code).sort();
  assert.ok(codes.length >= count, `taxonomy has ${count} code(s) for L3 ${l3}`);
  return codes.slice(0, count);
}

let account = 0;
function firms(count, l3s, largest) {
  return Array.from({ length: count }, () => {
    account += 1;
    return {
      account_number: String(account),
      nigp_codes: l3s.flatMap((l3) => codesFor(l3)).join(" | "),
      largest_value_of_contract: largest === null ? undefined : String(largest),
    };
  });
}

// A pilot-shaped cohort: specialist food and logistics firms, a Shipping -> Printing co-listing that
// passes the numeric filters, below-threshold pairs, and generalist brokers listing nine L3s.
const BROKER_L3S = ["087", "086", "063", "064", "110", "037", "351", "338", "097"];
function fixtureSbsRows() {
  account = 0;
  return [
    ...firms(40, ["063"], 7500),
    ...firms(20, ["063", "064"], 15000),
    ...firms(10, ["087"], 45000),
    ...firms(7, ["087", "086"], 12000),
    ...firms(6, ["087", "403"], 155000),
    ...firms(10, ["086"], 9000),
    ...firms(4, ["087", "097"], 80000), // 4 peers: below min_peers
    ...firms(5, ["087", "110"], 60000), // common target: below min_lift
    ...firms(80, ["110"], 250000),
    ...firms(6, BROKER_L3S, 900000),
    ...firms(3, ["037"], null), // no reported contract value
  ];
}

function ladderRows() {
  const rows = [];
  for (let v = 0; v < 12; v += 1) {
    rows.push(
      { prime_contract_id: `A${v}`, prime_vendor: `VENDOR ${v}`, award_method: "SMALL PURCHASE - UNDER $5,000", start_date: "2025-01-0" + ((v % 9) + 1), registration_date: "2025-01-15", original_registered_amount: 4000, registration_timing: "early_on_time" },
      { prime_contract_id: `B${v}`, prime_vendor: `VENDOR ${v}`, award_method: "M/WBE SMALL PURCHASE", start_date: "2025-06-01", registration_date: "2025-07-15", original_registered_amount: 4000 * (10 + v), registration_timing: "retroactive" },
    );
  }
  for (let v = 0; v < 10; v += 1) {
    rows.push(
      { prime_contract_id: `C${v}`, prime_vendor: `GROUP ${v}`, award_method: "BORO NEEDS/DISCRETIONARY FUND", start_date: "2024-07-01", registration_date: "2025-02-01", original_registered_amount: 10000, registration_timing: "retroactive" },
      { prime_contract_id: `D${v}`, prime_vendor: `GROUP ${v}`, award_method: "RENEWAL OF CONTRACT", start_date: "2025-07-01", registration_date: "2025-09-01", original_registered_amount: 120000, registration_timing: "retroactive" },
    );
  }
  // Fewer than min_ladder_vendors: never published.
  rows.push(
    { prime_contract_id: "E0", prime_vendor: "LONE", award_method: "EMERGENCY", start_date: "2025-01-01", original_registered_amount: 1000, registration_timing: "early_on_time" },
    { prime_contract_id: "E1", prime_vendor: "LONE", award_method: "SOLE SOURCE", start_date: "2025-02-01", original_registered_amount: 5000, registration_timing: "early_on_time" },
  );
  return rows;
}

function buildFixture(overrides = {}) {
  return buildProductSpace({
    sbsRows: fixtureSbsRows(),
    sbsMeta: SBS_META,
    checkbookRows: ladderRows(),
    checkbookMeta: CHECKBOOK_META,
    taxonomy: TAXONOMY,
    ...overrides,
  });
}

test("broker filtering removes firms listing more than eight L3 categories before co-occurrence", () => {
  const doc = buildFixture();
  assert.equal(THRESHOLDS.max_l3_per_firm, 8);
  assert.equal(doc.cohort.brokers_dropped_l3_gt_max, 6, "the six nine-L3 brokers leave the cohort");
  assert.equal(doc.cohort.specialist_cohort, doc.cohort.firms_with_mapped_l3 - 6);
  const shipping = doc.edges_by_l3["087"];
  assert.equal(shipping.seed_firms, 32, "specialist shipping firms only");
  assert.equal(shipping.seed_firms_unfiltered, 38, "brokers are counted only in the unfiltered size");
  const meals = doc.edges_by_l3["063"].edges.find((edge) => edge.target_l3 === "064");
  assert.equal(meals.peers, 20, "broker co-listings never add peers");
});

test("min_peers and min_lift are enforced on every published edge", () => {
  const doc = buildFixture();
  const targets = doc.edges_by_l3["087"].edges.map((edge) => edge.target_l3);
  assert.deepEqual(targets, ["403"], "only the specialist waste-disposal step survives");
  assert.ok(!targets.includes("097"), "four peers is below min_peers");
  assert.ok(!targets.includes("110"), "a common target below lift 2.0 is dropped");
  assert.ok(doc.edge_counts.dropped_min_peers > 0);
  assert.ok(doc.edge_counts.dropped_min_lift > 0);
  for (const entry of Object.values(doc.edges_by_l3)) {
    for (const edge of entry.edges) {
      assert.ok(edge.peers >= THRESHOLDS.min_peers);
      assert.ok(edge.lift >= THRESHOLDS.min_lift);
    }
  }
});

test("the reviewed denylist prunes Shipping and Logistics -> Printing and reports why", () => {
  const unaudited = buildFixture({ audit: { audit_version: "fixture", pilot_trades: [], trades: [] } });
  const raw = unaudited.edges_by_l3["087"].edges.find((edge) => edge.target_l3 === "086");
  assert.ok(raw, "the co-listing passes the numeric filters on its own");
  assert.equal(raw.peers, 7);
  assert.ok(raw.lift >= THRESHOLDS.min_lift);

  const doc = buildFixture();
  assert.ok(!doc.edges_by_l3["087"].edges.some((edge) => edge.target_l3 === "086"));
  const applied = doc.denylist_applied.find((d) => d.seed_l3 === "087" && d.target_l3 === "086");
  assert.equal(applied.seed_label, "Shipping and Logistics Services");
  assert.equal(applied.target_label, "Printing Services");
  assert.equal(applied.peers, 7);
  assert.match(applied.reason, /printing/i);
  assert.equal(applied.audit_version, PRECISION_AUDIT.audit_version);
  assert.equal(doc.edge_counts.dropped_denylist, doc.denylist_applied.length);
});

test("every edge is a revenue_size_proxy and nothing claims a profit margin", () => {
  const doc = buildFixture();
  const edges = Object.values(doc.edges_by_l3).flatMap((entry) => entry.edges);
  assert.ok(edges.length > 0);
  for (const entry of Object.values(doc.edges_by_l3)) assert.equal(entry.metric_kind, METRIC_KIND);
  for (const edge of edges) assert.equal(edge.metric_kind, "revenue_size_proxy");
  assert.doesNotMatch(canonicalJson(doc), /margin"\s*:/i);
  assert.ok(doc.methodology_notes.some((note) => /does not publish vendor profit margins/.test(note)));
  const meals = doc.edges_by_l3["063"].edges.find((edge) => edge.target_l3 === "064");
  assert.equal(doc.edges_by_l3["063"].seed_median_largest_contract, 7500);
  assert.equal(meals.peer_median_largest_contract, 15000);
  assert.equal(meals.uplift_ratio, 2);
  assert.equal(meals.uplift_pct, 100);
});

test("a missing size stays null instead of becoming zero", () => {
  const doc = buildFixture({ sbsRows: [...firms(5, ["037", "035"], null), ...firms(30, ["110"], 1000)] });
  const entry = doc.edges_by_l3["037"];
  assert.equal(entry.seed_median_largest_contract, null);
  const edge = entry.edges.find((e) => e.target_l3 === "035");
  assert.equal(edge.peer_median_largest_contract, null);
  assert.equal(edge.uplift_ratio, null);
  assert.equal(edge.uplift_pct, null);
});

test("pilot sanity: Perishable Foods -> Prepared Meals survives on pilot-shaped data", () => {
  const doc = buildFixture();
  const entry = doc.edges_by_l3["063"];
  assert.equal(entry.seed_label, "Perishable Foods");
  assert.equal(entry.precision_audited, true);
  const meals = entry.edges.find((edge) => edge.target_l3 === "064");
  assert.equal(meals.target_label, "Prepared Meals");
  assert.ok(meals.lift >= THRESHOLDS.min_lift);
});

test("method ladders record steps, ratios and discretionary or retroactive caveats", () => {
  const { ladders, counts } = buildMethodLadders(ladderRows());
  assert.equal(counts.method_pairs_below_min_vendors, 1);
  const step = ladders.find((l) => l.first_method === "SMALL PURCHASE - UNDER $5,000");
  assert.equal(step.next_method, "M/WBE SMALL PURCHASE");
  assert.equal(step.vendor_count, 12);
  assert.equal(step.median_award_ratio, 15.5);
  assert.equal(step.metric_kind, "award_size_ratio");
  assert.equal(step.retroactive_registration_share, 0.5);
  assert.deepEqual(step.caveats, []);
  const funded = ladders.find((l) => l.first_method === "BORO NEEDS/DISCRETIONARY FUND");
  assert.equal(funded.median_award_ratio, 12);
  assert.deepEqual(funded.caveats, ["discretionary_fund_method", "majority_retroactive_registration"]);
  assert.ok(!ladders.some((l) => l.first_method === "EMERGENCY"));
});

test("the build is deterministic, compact and dated by its newest input vintage", () => {
  const a = canonicalJson(buildFixture());
  const b = canonicalJson(buildFixture());
  assert.equal(a, b);
  assert.ok(!a.includes("\n  "), "compact JSON");
  const doc = JSON.parse(a);
  assert.equal(doc.generated_at, "2026-12-10T22:24:26.058Z");
  assert.deepEqual(Object.keys(doc), [...Object.keys(doc)].sort(), "sorted keys");
  assert.deepEqual(validateProductSpace(doc), []);
});

test("the precision audit covers at least 25 trades including all six pilot trades, each denial cited", () => {
  assert.deepEqual(auditFindings(PRECISION_AUDIT, l3Labels), []);
  assert.ok(PRECISION_AUDIT.trades.length >= 25);
  const labels = new Set(PRECISION_AUDIT.trades.map((t) => t.seed_label));
  for (const pilot of [
    "Perishable Foods", "Shipping and Logistics Services", "Cleaning and Laundry Services", "IT Consulting",
    "Graphic Design and Visual Art Services", "General Contractor/Construction Services",
  ]) assert.ok(labels.has(pilot), pilot);
  const shipping = PRECISION_AUDIT.trades.find((t) => t.seed_l3 === "087");
  assert.ok(shipping.denied.some((d) => d.target_l3 === "086"));
  assert.match(PRECISION_AUDIT.review_status, /pending_human_confirmation/);
});

test("an audit entry with a drifted label or uncited reason is refused", () => {
  const bad = {
    audit_version: "x", pilot_trades: [],
    trades: [{ trade: "t", seed_l3: "087", seed_label: "Shipping", denied: [{ target_l3: "086", target_label: "Printing Services", reason: "no" }] }],
  };
  const findings = auditFindings(bad, l3Labels);
  assert.ok(findings.some((f) => /does not match taxonomy/.test(f)));
  assert.ok(findings.some((f) => /needs a cited reason/.test(f)));
  assert.throws(() => buildFixture({ audit: bad }), /precision audit invalid/);
});

test("a built product space is valid canonical JSON registered in source_contracts.json", () => {
  const doc = buildFixture();
  const text = `${canonicalJson(doc)}\n`;
  assert.equal(text, `${canonicalJson(JSON.parse(text))}\n`, "compact, sorted, newline-terminated");
  assert.deepEqual(validateProductSpace(doc), []);
  assert.equal(doc.audit_summary.audit_version, PRECISION_AUDIT.audit_version);
  assert.ok(doc.audit_summary.trades_audited >= 25);

  const registry = readJson("site/data/source_contracts.json");
  for (const id of [SBS_CONTRACT_ID, CHECKBOOK_CONTRACT_ID]) {
    const contract = registry.contracts.find((c) => c.id === id);
    assert.ok(contract, `${id} is a registered source contract`);
    assert.ok(doc.sources.some((s) => s.source_contract_id === id));
    assert.ok(
      contract.code_references.some((r) => r.path === "tools/build_vendor_product_space.mjs"),
      `${id} references the product-space builder`,
    );
  }
  const sbs = registry.contracts.find((c) => c.id === SBS_CONTRACT_ID);
  assert.ok(
    sbs.derived_artifacts.some((a) => a.path === ARTIFACT_PATH),
    `sbs contract registers ${ARTIFACT_PATH} as a derived artifact`,
  );
  assert.equal(doc.sources.find((s) => s.source_contract_id === SBS_CONTRACT_ID).dataset_id, "ci93-uc8s");

  // Population properties, not named upstream records: every denied pair is absent from the
  // published edges, and the audited share of the cohort is disclosed.
  for (const d of doc.denylist_applied) {
    assert.ok(!(doc.edges_by_l3[d.seed_l3]?.edges || []).some((e) => e.target_l3 === d.target_l3));
  }
  assert.ok(doc.cohort.brokers_dropped_l3_gt_max > 0);
  assert.ok(Object.values(doc.edges_by_l3).every((entry) => entry.edges.every((e) => e.metric_kind === METRIC_KIND)));
});
