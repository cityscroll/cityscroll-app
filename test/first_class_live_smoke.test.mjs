import assert from "node:assert/strict";
import test from "node:test";

import { primaryResidentRoutes, smokeFirstClassSurfaces } from "../tools/first_class_live_smoke.mjs";
import { FIRST_CLASS_REPORT_SCHEMA } from "../tools/first_class_refresh.mjs";

test("post-deploy route inventory covers every primary Browse lens and Now", () => {
  assert.deepEqual(primaryResidentRoutes(), [
    "/browse/",
    "/browse/contracts/",
    "/browse/exams/",
    "/browse/meetings/",
    "/browse/people/",
    "/browse/property/",
    "/browse/rules/",
    "/browse/staffing/",
    "/browse/zoning/",
    "/now/",
  ]);
});

test("post-deploy smoke rejects stale first-class data without calling it empty", async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith("first_class_freshness_report.json")) {
      return new Response(JSON.stringify({
        schema: FIRST_CLASS_REPORT_SCHEMA,
        deployment_identity: "release-a",
        surface_count: 1,
        surfaces: [{ public_artifact_path: "site/data/rules.json", freshness_state: "stale" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("<main>Resident page</main>", { status: 200 });
  };
  const receipt = await smokeFirstClassSurfaces({
    baseUrl: "https://example.test",
    fetchImpl,
    deploymentIdentity: "release-a",
    skipProcurementEvidence: true,
  });
  assert.equal(receipt.status, "failed");
  assert.match(receipt.findings.join("\n"), /deployed state is stale/);
  assert.doesNotMatch(receipt.findings.join("\n"), /empty/);
});

test("post-deploy smoke on raw pages.dev skips R2-retired and R2-release-group surfaces while still failing Git-owned stale artifacts", async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith("first_class_freshness_report.json")) {
      return new Response(JSON.stringify({
        schema: FIRST_CLASS_REPORT_SCHEMA,
        deployment_identity: "release-b",
        surface_count: 4,
        surfaces: [
          { public_artifact_path: "site/data/irs_eo_bmf_ny/manifest.json", freshness_state: "unavailable" },
          { public_artifact_path: "site/data/money_award_links.json", freshness_state: "stale" },
          { public_artifact_path: "site/data/report_only_sample.json", freshness_state: "stale", production_freshness_gate: "report_only" },
          { public_artifact_path: "site/data/rules.json", freshness_state: "fresh" },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("<main>Resident page</main>", { status: 200 });
  };
  const passed = await smokeFirstClassSurfaces({
    baseUrl: "https://abc123.cityscroll.pages.dev",
    fetchImpl,
    deploymentIdentity: "release-b",
    skipProcurementEvidence: true,
  });
  assert.equal(passed.status, "passed", passed.findings.join("\n"));
  assert.ok(passed.skipped_r2_owned_surfaces.includes("site/data/irs_eo_bmf_ny/manifest.json"));
  assert.ok(passed.skipped_r2_owned_surfaces.includes("site/data/money_award_links.json"));

  // A non-R2 Git-owned surface that is stale on pages.dev must still fail.
  const staleGitFetch = async (url) => {
    if (String(url).endsWith("first_class_freshness_report.json")) {
      return new Response(JSON.stringify({
        schema: FIRST_CLASS_REPORT_SCHEMA,
        deployment_identity: "release-b",
        surface_count: 1,
        surfaces: [{ public_artifact_path: "site/data/rules.json", freshness_state: "stale" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("<main>Resident page</main>", { status: 200 });
  };
  const failed = await smokeFirstClassSurfaces({
    baseUrl: "https://abc123.cityscroll.pages.dev",
    fetchImpl: staleGitFetch,
    deploymentIdentity: "release-b",
    skipProcurementEvidence: true,
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.findings.join("\n"), /site\/data\/rules\.json: deployed state is stale/);
});
