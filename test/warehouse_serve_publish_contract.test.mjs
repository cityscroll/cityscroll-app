import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  assertServePublishLookup,
  assertServePublishTwins,
  SERVE_LOOKUP_CONTRACTS,
  servePublishFindings,
} from "../warehouse/lib/serve_publish_contract.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMMITTED_SERVES = Object.freeze({
  city_record_pin_chain: "city_record_pin_chain_warehouse_lookup.json",
  payroll_title: "payroll_title_warehouse_lookup.json",
});
const COMMITTED_CANONICAL_SERVES = Object.freeze({
  ocp_awards: "ocp_awards_warehouse_lookup.json",
  zap_projects: "zap_projects_warehouse_lookup.json",
  zap_bbl: "zap_bbl_warehouse_lookup.json",
  doing_business: "doing_business_warehouse_lookup.json",
  irs_eo_bmf_ny: "irs_eo_bmf_ny/manifest.json",
  nys_dol_contractor_registry: "nys_dol_contractor_registry/manifest.json",
  nyc_sca_prequalified_firms: "nyc_sca_prequalified_firms/manifest.json",
  dos_entities: "dos_entities_vendor_lookup.json",
});

function canaryDoc(contract, stamped = "2026-08-18T00:00:00.000Z") {
  const timestampField = contract.timestamp_field || "materialized_at";
  return {
    schema_version: 1,
    materialized_at: stamped,
    [timestampField]: stamped,
    rows: contract.canaries.map((canary) => ({ [canary.field]: canary.value })),
    ...(contract.min_active_vendor_population ? { coverage: {
      active_vendor_population: contract.min_active_vendor_population,
      vendor_names_considered: contract.min_active_vendor_population,
    } } : {}),
  };
}

function timestampMs(doc, field = "materialized_at") {
  return Date.parse(String(doc?.[field] || ""));
}

/**
 * Reference clock for the committed-twin gate: the newest site/worker stamp.
 * A same-day refresh is in-window by construction, so this case cannot rot
 * against a frozen calendar day. Age and future guards are proven separately
 * against this derived now with synthetic docs.
 */
function referenceNowFromTwins(siteDoc, workerDoc, timestampField = "materialized_at") {
  const stamps = [timestampMs(siteDoc, timestampField), timestampMs(workerDoc, timestampField)].filter(
    Number.isFinite,
  );
  assert.ok(stamps.length, "serve twins have no parseable materialized_at");
  return new Date(Math.max(...stamps)).toISOString();
}

describe("warehouse serve publish contract", () => {
  it("declares an age window and an evidence floor for every committed serve", () => {
    assert.deepEqual(
      Object.keys(SERVE_LOOKUP_CONTRACTS).sort(),
      [...Object.keys(COMMITTED_SERVES), ...Object.keys(COMMITTED_CANONICAL_SERVES)].sort(),
    );
    for (const contract of Object.values(SERVE_LOOKUP_CONTRACTS)) {
      assert.ok(Number.isFinite(contract.max_age_days));
      assert.ok(contract.max_age_days > 0);
      if (contract.id === "dos_entities") {
        assert.equal(contract.min_active_vendor_population, 1000);
      } else {
        assert.ok(contract.canaries.length > 0);
      }
      assert.ok(contract.canaries.every((canary) => canary.field && canary.value));
    }
  });

  it("fails each serve after its declared maximum age", () => {
    for (const contract of Object.values(SERVE_LOOKUP_CONTRACTS)) {
      const doc = canaryDoc(contract);
      const inside = new Date(
        Date.parse(doc.materialized_at) + contract.max_age_days * 86_400_000,
      );
      assert.equal(servePublishFindings(doc, contract, { now: inside }).length, 0);

      const outside = new Date(inside.getTime() + 1);
      assert.throws(
        () => assertServePublishLookup(doc, contract, { now: outside }),
        /exceeds max/,
        contract.id,
      );
    }
  });

  it("fails each serve when its evidence floor is missing", () => {
    for (const contract of Object.values(SERVE_LOOKUP_CONTRACTS)) {
      const doc = canaryDoc(contract);
      if (contract.id === "dos_entities") {
        doc.coverage.vendor_names_considered -= 1;
        assert.throws(
          () => assertServePublishLookup(doc, contract, { now: doc.materialized_at }),
          /below complete active-vendor coverage/,
        );
        continue;
      }
      doc.rows.shift();
      assert.throws(
        () => assertServePublishLookup(doc, contract, { now: doc.materialized_at }),
        /missing canary/,
        contract.id,
      );
    }
  });

  it("accepts the current committed twins within their recorded age windows", () => {
    for (const [id, filename] of Object.entries(COMMITTED_SERVES)) {
      const site = JSON.parse(readFileSync(join(ROOT, "site/data", filename), "utf8"));
      const worker = JSON.parse(
        readFileSync(join(ROOT, "worker/src/data", filename), "utf8"),
      );
      const contract = SERVE_LOOKUP_CONTRACTS[id];
      const now = referenceNowFromTwins(site, worker, contract.timestamp_field);
      assertServePublishTwins(site, worker, contract, { now });
    }
  });

  it("accepts canonical site/data serve outputs without committed Worker duplicates", () => {
    for (const id of ["ocp_awards", "zap_projects", "zap_bbl", "doing_business"]) {
      const site = JSON.parse(
        readFileSync(join(ROOT, "site/data", COMMITTED_CANONICAL_SERVES[id]), "utf8"),
      );
      assertServePublishLookup(site, SERVE_LOOKUP_CONTRACTS[id], {
        now: site.materialized_at,
      });
    }
  });

  it("accepts committed register serve artifacts within their age windows", () => {
    const r2Reg = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
    const retiredPaths = new Set(
      (r2Reg.datasets || []).filter((d) => d.git_commit === false).flatMap((d) => d.paths || []),
    );
    for (const id of [
      "irs_eo_bmf_ny",
      "nys_dol_contractor_registry",
      "nyc_sca_prequalified_firms",
      "dos_entities",
    ]) {
      const relPath = `site/data/${COMMITTED_CANONICAL_SERVES[id]}`;
      const absPath = join(ROOT, relPath);
      const contract = SERVE_LOOKUP_CONTRACTS[id];
      if (!existsSync(absPath)) {
        const retired = [...retiredPaths].some((p) => relPath === p || relPath.startsWith(`${p}/`));
        assert.ok(retired, `${relPath} is missing from disk and not retired to R2`);
        const sample = canaryDoc(contract, "2026-08-20T08:00:00.000Z");
        assertServePublishLookup(sample, contract, { now: sample[contract.timestamp_field] });
        continue;
      }
      const site = JSON.parse(readFileSync(absPath, "utf8"));
      if (id === "dos_entities" && site.coverage?.mode === "r2_served_conformance_fixture") {
        assert.equal(site.r2_dataset_id, "dos-entities");
        assert.ok(Array.isArray(site.matches) && site.matches.length >= 1);
        const sample = canaryDoc(contract, site.collected_at || "2026-08-20T08:00:00.000Z");
        assertServePublishLookup(sample, contract, { now: sample[contract.timestamp_field] });
        continue;
      }
      const stamp = site[contract.timestamp_field] || site.collected_at || site.materialized_at;
      assertServePublishLookup(site, contract, { now: stamp });
    }
  });

  it("fails a twin stamped truly in the future or older than max_age_days relative to derived now", () => {
    for (const contract of Object.values(SERVE_LOOKUP_CONTRACTS)) {
      const current = canaryDoc(contract, "2026-08-20T08:00:00.000Z");
      const now = referenceNowFromTwins(current, current, contract.timestamp_field);
      assert.equal(servePublishFindings(current, contract, { now }).length, 0);

      const future = canaryDoc(
        contract,
        new Date(Date.parse(now) + 2 * 86_400_000).toISOString(),
      );
      assert.throws(
        () => assertServePublishTwins(future, future, contract, { now }),
        /in the future/,
        `${contract.id} future`,
      );

      const stale = canaryDoc(
        contract,
        new Date(Date.parse(now) - (contract.max_age_days + 1) * 86_400_000).toISOString(),
      );
      assert.throws(
        () => assertServePublishTwins(stale, stale, contract, { now }),
        /exceeds max/,
        `${contract.id} over-age`,
      );
    }
  });
});
