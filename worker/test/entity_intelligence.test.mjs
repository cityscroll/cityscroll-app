/**
 * Worker entity-intelligence route + materialization serve path.
 *
 * verify:
 *   node --test worker/test/entity_intelligence.test.mjs
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readFileSync } from "node:fs";

import { attachVendorFootprint, handleEntityIntelligence } from "../src/entity_intelligence.mjs";
import { lookupEntityIntelligence } from "../../entity_resolution/cross_domain/index.mjs";
import { resetEntityIntelligenceReadModelCache } from "../src/lib/entity_intelligence_read_model.mjs";
import { entityIntelligenceD1 } from "./helpers/entity_intelligence_d1.mjs";
import { parksMeetingsWindow } from "../../test/helpers/parks_meetings_window.mjs";
import { parksRulesWindow } from "../../test/helpers/parks_rules_window.mjs";

const { env } = entityIntelligenceD1();
resetEntityIntelligenceReadModelCache();

const FROZEN_HPD_DOC = JSON.parse(
  readFileSync(new URL("../../test/fixtures/entity-intelligence/hpd_connection_view.json", import.meta.url), "utf8"),
);
const SYNTHETIC_PASSPORT_GRAPH = JSON.parse(
  readFileSync(new URL("../../test/fixtures/passport_ei_graph/graph_sample.json", import.meta.url), "utf8"),
);

function req(path, headers = {}) {
  return new Request(`https://cityscroll.org${path}`, {
    method: "GET",
    headers: { Accept: "application/json", ...headers },
  });
}

describe("GET /entity-intelligence", () => {
  it("serves demo with people matched when person-level votes are productized", async () => {
    const res = await handleEntityIntelligence(req("/entity-intelligence?demo=1"), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.demo, true);
    assert.ok(body.root?.ref);
    assert.ok(body.metrics.domains_matched >= 2);
    // People domain is live: demo must include ≥1 official object (City Council field case).
    assert.equal(body.domains.people.status, "matched");
    assert.ok(body.domains.people.count >= 1);
    assert.ok(
      (body.domains.people.objects || []).some(
        (o) => o.subject_ref === "entity:official:7801" || /official:\d+/.test(o.subject_ref || ""),
      ),
    );
    assert.ok(body.links.every((l) => l.provenance?.source_system));
  });

  it("City Council people domain is matched; Parks remains multi-domain without inventing people", async () => {
    const councilRes = await handleEntityIntelligence(
      req("/entity-intelligence?kind=agency&name=City%20Council"),
      env,
    );
    assert.equal(councilRes.status, 200);
    const council = await councilRes.json();
    assert.equal(council.domains.people.status, "matched");
    assert.ok(council.domains.people.count >= 1);

    const parksRes = await handleEntityIntelligence(
      req("/entity-intelligence?kind=agency&name=Department%20of%20Parks%20and%20Recreation"),
      env,
    );
    assert.equal(parksRes.status, 200);
    const parks = await parksRes.json();
    assert.equal(parks.root.ref, "agency:id:parks-and-recreation");
    // Money and land always match; rules and meetings follow their snapshots.
    assert.ok(
      parks.metrics.domains_matched
        >= 2 + Number(parksRulesWindow().present) + Number(parksMeetingsWindow().present),
    );
    assert.equal(parks.domains.money.status, "matched");
    assert.doesNotMatch(JSON.stringify(parks), /FIX\d|FIXZAP|FIXTURE VENDOR/);
    // Parks has no person-vote rows — empty, not permanent not_yet_ingested theater.
    assert.equal(parks.domains.people.status, "empty");
  });

  it("resolves agency by name and by id", async () => {
    const byName = await handleEntityIntelligence(
      req("/entity-intelligence?kind=agency&name=Department%20of%20Parks%20and%20Recreation"),
      env,
    );
    const byId = await handleEntityIntelligence(
      req("/entity-intelligence?kind=agency&id=parks-and-recreation"),
      env,
    );
    assert.equal(byName.status, 200);
    assert.equal(byId.status, 200);
    const a = await byName.json();
    const b = await byId.json();
    assert.equal(a.root.ref, b.root.ref);
    assert.equal(a.root.ref, "agency:id:parks-and-recreation");
  });

  it("serves confidence-safe connection metadata and materialization coverage framing", async () => {
    // Serve the frozen HPD acceptance vintage so exact linked/strong counts stay
    // independent of the daily first-class refresh of the live lookup.
    const { env: frozenEnv } = entityIntelligenceD1(FROZEN_HPD_DOC);
    resetEntityIntelligenceReadModelCache();
    const res = await handleEntityIntelligence(
      req("/entity-intelligence?kind=agency&name=Housing%20Preservation%20and%20Development"),
      frozenEnv,
    );
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.root.ref, "agency:id:housing-preservation-and-development");
    assert.equal(body.metrics.domains_matched, 5);
    assert.equal(body.coverage.eligible, null);
    // Exact linked count is pinned to the frozen HPD fixture above. Coverage
    // stays unmeasured (no eligible denominator, so no rate) and every
    // connection carries a strong or tentative confidence, never weak.
    assert.equal(body.coverage.linked, 21);
    assert.equal(body.coverage.rate, null);
    assert.match(body.coverage.vintage, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(body.domains.land.strong_count, 0);
    assert.equal(body.domains.land.tentative_count, 2);
    assert.ok(body.domains.money.strong_count > 0);

    const connections = Object.values(body.domains)
      .flatMap((domain) => domain.objects || [])
      .flatMap((object) => object.connected_entities || []);
    assert.ok(connections.some((connection) => connection.entity_ref.startsWith("vendor:stem:")));
    assert.ok(connections.every((connection) => ["strong", "tentative"].includes(connection.confidence)));
    assert.ok(connections.every((connection) => connection.confidence !== "weak"));
    resetEntityIntelligenceReadModelCache();
  });

  it("lists multi-domain entities", async () => {
    const res = await handleEntityIntelligence(req("/entity-intelligence?list=1"), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.multi_domain_count >= 1);
    assert.ok(Array.isArray(body.entities));
    assert.ok(body.entities.some((e) => e.ref === "agency:id:parks-and-recreation"));
  });

  it("400 on missing query; 400 on unresolved root", async () => {
    const missing = await handleEntityIntelligence(req("/entity-intelligence"), env);
    assert.equal(missing.status, 400);
    // Empty kind without name
    const bad = await handleEntityIntelligence(req("/entity-intelligence?kind=agency"), env);
    assert.equal(bad.status, 400);
  });

  it("materialization miss is honest empty (not fabricated)", async () => {
    const miss = lookupEntityIntelligence({ by_ref: {} }, {
      kind: "vendor",
      name: "Completely Unknown Vendor XYZ Inc",
    });
    assert.equal(miss.ok, true);
    assert.equal(miss.serve, "materialization_miss");
    assert.equal(miss.metrics.link_count, 0);
    assert.equal(miss.domains.money.count, 0);
  });

  it("attaches build-derived vendor coverage even when the bounded graph has no dossier", async () => {
    const res = await handleEntityIntelligence(
      req("/entity-intelligence?kind=vendor&name=CAMBA"),
      env,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.root.ref, "vendor:stem:CAMBA");
    assert.equal(body.vendor_footprint.qualifier_required, true);
    assert.ok(body.vendor_footprint.award_coverage.eligible > 0);
    assert.equal(body.vendor_footprint.census.strategy, "full_corpus_vendor_profile_aggregate");
    assert.equal(
      body.vendor_footprint.census.survival.published,
      body.vendor_footprint.census.survival.scored,
    );
    assert.match(
      body.vendor_footprint.award_coverage.label,
      /^showing \d+ of \d+ known awards linked so far \([\d.]+%\)$/,
    );
    assert.deepEqual(body.vendor_footprint.excluded_confidence, [
      "tentative",
      "review_only",
      "not_scored",
    ]);
  });

  it("gc-08: PASSPort/Checkbook contract corroboration (VI-02) counts separately from awards and payments", async () => {
    // The served selection is a bounded slice of the candidate population, so
    // which vendors it carries moves with each publisher refresh. Naming one
    // here pins the test to a vintage rather than to the behaviour it is for,
    // so the witness is found in the selection the build actually produced:
    // any vendor whose contract rows are corroborated across both systems and
    // whose award notice stays separate. That there is at least one is itself
    // part of what VI-02 claims.
    const vendors = await env.DB
      .prepare("SELECT display_name FROM entity_intelligence_entities WHERE entity_ref LIKE 'vendor:%'")
      .all();

    let witness = null;
    for (const row of vendors.results || []) {
      resetEntityIntelligenceReadModelCache();
      const probe = await handleEntityIntelligence(
        req(`/entity-intelligence?kind=vendor&name=${encodeURIComponent(row.display_name)}`),
        env,
      );
      if (probe.status !== 200) continue;
      const candidate = await probe.json();
      const objects = candidate.domains?.money?.objects || [];
      const contracts = objects.filter((object) => object.object_kind === "contract");
      const sources = new Set(contracts.map((object) => object.provenance?.source_system));
      const counts = candidate.vendor_footprint?.section_counts || {};
      if (sources.has("passport-public-contracts")
        && sources.has("checkbook-contracts")
        && objects.some((object) => object.object_kind === "award")
        && (counts.contracts?.confirmed_count || 0) >= 1
        && (counts.awards?.confirmed_count || 0) >= 1) {
        witness = { name: row.display_name, body: candidate, contracts, sources };
        break;
      }
    }

    assert.ok(witness, "the served selection carries a vendor whose contracts are corroborated across both systems");
    // Contract rows are corroborated across both systems, and the award notice
    // stays a separate object_kind rather than being folded into the contracts.
    assert.ok(witness.contracts.length >= 1, witness.name);
    assert.ok(witness.sources.has("passport-public-contracts"), witness.name);
    assert.ok(witness.sources.has("checkbook-contracts"), witness.name);
    assert.ok(
      (witness.body.domains.money.objects || []).some((object) => object.object_kind === "award"),
      witness.name,
    );
    assert.ok(witness.body.vendor_footprint.section_counts.contracts.confirmed_count >= 1, witness.name);
    assert.ok(witness.body.vendor_footprint.section_counts.awards.confirmed_count >= 1, witness.name);
  });

  it("keyed miss and store failure stay empty without loading the corpus", async () => {
    resetEntityIntelligenceReadModelCache();
    const missRes = await handleEntityIntelligence(
      req("/entity-intelligence?kind=vendor&name=Completely%20Unknown%20Vendor%20XYZ%20Inc"),
      env,
    );
    assert.equal(missRes.status, 200);
    const miss = await missRes.json();
    assert.equal(miss.serve, "materialization_miss");
    assert.equal(miss.metrics.link_count, 0);

    resetEntityIntelligenceReadModelCache();
    const throwingDb = {
      prepare() {
        throw new Error("d1 unavailable");
      },
    };
    const failed = await handleEntityIntelligence(
      req("/entity-intelligence?kind=agency&id=parks-and-recreation"),
      { DB: throwingDb },
    );
    assert.equal(failed.status, 200);
    const failedBody = await failed.json();
    assert.equal(failedBody.serve, "materialization_miss");
    assert.equal(failedBody.root.ref, "agency:id:parks-and-recreation");
    assert.equal(failedBody.metrics.link_count, 0);

    const listDown = await handleEntityIntelligence(req("/entity-intelligence?list=1"), {});
    assert.equal(listDown.status, 200);
    const listBody = await listDown.json();
    assert.equal(listBody.serve, "unavailable");
    assert.deepEqual(listBody.entities, []);
  });

  it("attachVendorFootprint degrades cleanly without a bundled PASSPort graph and accepts an injected graph", () => {
    const view = {
      domains: {
        money: {
          objects: [
            { object_kind: "contract", confidence: "strong", subject_ref: "ctr:1" },
            { object_kind: "contract", confidence: "tentative", subject_ref: "ctr:2" },
          ],
        },
      },
    };
    const root = { kind: "vendor", ref: "vendor:stem:DEMO%20SYNTHETIC%20VENDOR", stem: "DEMO SYNTHETIC VENDOR" };
    const source = {
      vendor_footprint: {
        schema_version: 1,
        status: "measured",
        qualifier_required: true,
        sections: ["contracts"],
        excluded_confidence: ["weak"],
        census: null,
        promotion: null,
        provenance: null,
      },
    };
    const withoutGraph = attachVendorFootprint(view, root, source, { rows: [] });
    assert.equal(withoutGraph.vendor_footprint.section_counts.contracts.confirmed_count, 1);
    assert.equal(withoutGraph.vendor_footprint.section_counts.contracts.mention_count, 2);

    const withGraph = attachVendorFootprint(view, root, source, { rows: [] }, SYNTHETIC_PASSPORT_GRAPH);
    assert.equal(withGraph.vendor_footprint.section_counts.contracts.confirmed_count, 7);
    assert.equal(withGraph.vendor_footprint.section_counts.contracts.mention_count, 7);
  });
});
