import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { planningEntriesForThread } from "../site/procurement_planning_surface.mjs";
import { handleDataPlaneRequest, annotatePlannedGroupMiss } from "../worker/src/lib/data_plane_origin.mjs";
import {
  CHANNEL_SCHEMA,
  GROUP_SCHEMA,
  RELEASE_SCHEMA,
  groupDerivationText,
  groupIdFor,
  groupKeyFor,
  objectKeyForHash,
} from "../worker/src/lib/data_plane_manifest.mjs";
import {
  PLANNED_PROJECT_SCHEMA_V0,
  SCA_FACET,
  activatePlannedCollections,
  collectionStatus,
  groupScaForecasts,
  capabilityFamilies,
  normalizeLegacy,
  projectIcapLeads,
  projectPlannedCollections,
  readBackThroughEvidence,
  resetPlannedProjectEvidence,
  unmatchedPlansAsForecasts,
} from "../site/planned_project_evidence.mjs";


const SCA_URL = "https://data.cityofnewyork.us/d/tsak-vtv3";
const ICAP_URL = "https://data.cityofnewyork.us/d/qvi9-rhg4";

function payloadDigest(doc) {
  const payload = { facet: doc.facet, release_revision: doc.release_revision, as_of: doc.as_of, rows: doc.rows || [] };
  return createHash("sha256").update(Buffer.from(JSON.stringify(payload))).digest("hex");
}

function manifest(partial) {
  const doc = {
    schema: "cityscroll.publisher_release_manifest.v1",
    state: "complete",
    count: partial.rows.length,
    source_url: partial.facet === SCA_FACET ? SCA_URL : ICAP_URL,
    receipt: { verified: true, status: "accepted", generation: partial.generation },
    ...partial,
  };
  doc.digest = payloadDigest(doc);
  doc.count = doc.rows.length;
  return doc;
}

const scaRows = [
  { source_id: "tsak-vtv3", design_number: "D023809", title: "Chelsea school", borough: "Manhattan", place: "Chelsea", scope: "windows", amount_lower: 4000000, amount_upper: null, source_url: SCA_URL, forecast_month: "2026-04", time_precision: "quarter", quarter: 2, pin: "should-not-stick", closing_date: "2026-12-01", representative: "Ada", estimated_amount: 9000000 },
  { source_id: "tsak-vtv3", design_number: "D023809", scope: "roofing", trade: "roofing", amount_band: "$4M-plus", source_url: SCA_URL },
  { source_id: "tsak-vtv3", design_number: "D023809", scope: "flood", source_url: SCA_URL },
  { source_id: "tsak-vtv3", design_number: "D023809", scope: "masonry", source_url: SCA_URL },
  { source_id: "tsak-vtv3", design_number: "", project_key: "capacity-seats", title: "Capacity seats", borough: "Queens", scope: "seats", source_url: SCA_URL },
];

const icapRows = [
  { source_id: "qvi9-rhg4", project_id: "ICAP-2026-118", title: "Brooklyn electrical upgrade", borough: "Brooklyn", location: "Brooklyn", trade: "electrical", lead_on: "2026-08-20", source_url: ICAP_URL, source_published_on: "2026-08-01", subcontract_amount: 100, live_bid: true },
];

function writeDir(docs) {
  const dir = mkdtempSync(join(tmpdir(), "planned-evidence-"));
  docs.forEach((doc, index) => writeFileSync(join(dir, `${index}.json`), JSON.stringify(doc)));
  return dir;
}

test("D023809 is one forecast with four scopes and one band; Brooklyn electrical stays a lead", () => {
  const forecasts = groupScaForecasts(scaRows);
  const chelsea = forecasts.find((row) => row.project_key === "D023809");
  assert.equal(forecasts.filter((row) => row.project_key === "D023809").length, 1);
  assert.deepEqual(chelsea.scopes, ["windows", "roofing", "flood", "masonry"]);
  assert.equal(chelsea.amount_band, "$4M-plus");
  assert.equal(chelsea.procurement_identifier, null);
  assert.equal("pin" in chelsea, false);
  assert.equal("closing_date" in chelsea, false);
  assert.equal("estimated_amount" in chelsea, false);
  assert.equal(chelsea.source_url, SCA_URL);
  const seats = forecasts.find((row) => row.title === "Capacity seats");
  assert.ok(seats);
  assert.notEqual(seats.project_key, "D023809");

  const leads = projectIcapLeads(icapRows);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].borough, "Brooklyn");
  assert.equal(leads[0].trade, "electrical");
  assert.equal(leads[0].location, "Brooklyn");
  assert.equal(leads[0].source_url, ICAP_URL);
  assert.equal(leads[0].kind, "icap_lead");
  assert.equal("subcontract_amount" in leads[0], false);
  assert.equal("live_bid" in leads[0], false);
});

test("unmatched plans stay forecasts and an exact planning link is unchanged", () => {
  const plans = [
    { source: "mocs_ll63", source_record_id: "plan-open", title: "Unmatched roof plan", source_url: "https://www.nyc.gov/site/mocs/plans" },
    { source: "mocs_ll63", source_record_id: "plan-linked", title: "Linked plan", source_url: "https://www.nyc.gov/site/mocs/plans" },
  ];
  const edges = [{ plan_source_record_id: "plan-linked", plan_source: "mocs_ll63", target_id: "req-1", target_source: "city_record", method: "exact", score: 1 }];
  const forecasts = unmatchedPlansAsForecasts(plans, edges);
  assert.equal(forecasts.length, 1);
  assert.equal(forecasts[0].project_key, "plan-open");
  assert.equal(forecasts[0].procurement_identifier, null);
  const payload = {
    schema: "cityscroll.procurement_planning.v1",
    generated_at: "2026-11-01T00:00:00.000Z",
    fiscal_year: 2027,
    contract: { unmatched_rows_remain_unmatched: true, infer_budget_from_agency_total: false, budget_provenance_required: true },
    plans,
    bridge_edges: edges,
  };
  const entries = planningEntriesForThread(payload, {}, { request_id: "req-1" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].detail.plan.source_record_id, "plan-linked");
});

test("evidence reader round-trips both collections and a bad manifest stays isolated", async () => {
  const good = writeDir([
    manifest({ facet: "sca_forecasts", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "2026-11-30.sca", rows: scaRows }),
    manifest({ facet: "icap_leads", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "2026-11-30.icap", rows: icapRows }),
  ]);
  const projected = projectPlannedCollections(good);
  assert.equal(projected.collections.sca_forecasts.rows.filter((row) => row.project_key === "D023809").length, 1);
  assert.equal(projected.collections.icap_leads.rows[0].trade, "electrical");
  const read = await readBackThroughEvidence(projected);
  assert.equal(read.sca.state, "available");
  assert.equal(read.sca.rows.filter((row) => row.project_key === "D023809").length, 1);
  assert.equal(read.sca.rows.find((row) => row.project_key === "D023809").scopes.length, 4);
  assert.equal(read.icap.rows[0].borough, "Brooklyn");
  assert.equal(read.sca.requests, 2);

  const broken = manifest({ facet: "sca_forecasts", release_revision: "bad", as_of: "2026-11-30", generation: "bad", rows: scaRows });
  broken.digest = "0".repeat(64);
  const mixed = writeDir([
    broken,
    manifest({ facet: "icap_leads", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "2026-11-30.icap", rows: icapRows }),
  ]);
  const isolated = projectPlannedCollections(mixed);
  assert.equal(isolated.collections.sca_forecasts.status, "unavailable");
  assert.equal(isolated.collections.icap_leads.status, "complete");
  assert.ok(isolated.problems.some((item) => item.endsWith(":digest")));
  rmSync(good, { recursive: true, force: true });
  rmSync(mixed, { recursive: true, force: true });
});

test("absent, invalid, accepted and rollback generations", () => {
  resetPlannedProjectEvidence();
  const absent = projectPlannedCollections(join(tmpdir(), "does-not-exist-planned"));
  const first = activatePlannedCollections(absent, { at: "2026-11-01T00:00:00.000Z" });
  assert.equal(first.activated, false);
  assert.equal(first.readback.outcome, "absent");

  const acceptedDir = writeDir([
    manifest({ facet: "sca_forecasts", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "g1", rows: scaRows }),
    manifest({ facet: "icap_leads", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "g1b", rows: icapRows }),
  ]);
  const accepted = activatePlannedCollections(projectPlannedCollections(acceptedDir), { at: "2026-11-02T00:00:00.000Z" });
  assert.equal(accepted.activated, true);
  const replay = activatePlannedCollections(projectPlannedCollections(acceptedDir), { at: "2026-11-03T00:00:00.000Z" });
  assert.equal(replay.activated, false);
  assert.equal(replay.readback.reason, "replay");

  const invalid = manifest({ facet: "sca_forecasts", release_revision: "x", as_of: "2026-12-01", generation: "nope", rows: scaRows });
  invalid.receipt = { verified: false, status: "accepted", generation: "nope" };
  const invalidDir = writeDir([invalid]);
  const rejected = activatePlannedCollections(projectPlannedCollections(invalidDir), { at: "2026-11-04T00:00:00.000Z" });
  assert.equal(rejected.activated, false);
  assert.equal(rejected.active.generation, accepted.active.generation);

  const legacy = normalizeLegacy({
    schema: PLANNED_PROJECT_SCHEMA_V0,
    receipt: { verified: true, generation: "v0" },
    forecasts: [{ source_id: "tsak-vtv3", design_number: "D023809", title: "Older", scope: "roofing", source_url: SCA_URL }],
    leads: [],
  });
  assert.equal(legacy.sca_forecasts.rows[0].project_key, "D023809");

  const nextDir = writeDir([
    manifest({ facet: "sca_forecasts", release_revision: "2026-12-01", as_of: "2026-12-01", generation: "g2", rows: [] }),
    manifest({ facet: "icap_leads", release_revision: "2026-12-01", as_of: "2026-12-01", generation: "g2b", rows: icapRows }),
  ]);
  // An accepted manifest with zero SCA rows is complete and replaces the generation.
  const next = activatePlannedCollections(projectPlannedCollections(nextDir), { at: "2026-11-05T00:00:00.000Z" });
  assert.equal(next.activated, true);
  const rolled = activatePlannedCollections({
    collections: {
      sca_forecasts: { status: "unavailable" },
      icap_leads: { status: "unavailable" },
    },
    rollback: true,
    restores: next.active.generation,
  }, { at: "2026-11-06T00:00:00.000Z" });
  assert.equal(rolled.activated, true);
  assert.equal(rolled.readback.outcome, "rollback");
  assert.equal(rolled.active.sca_forecasts.rows.some((row) => row.project_key === "D023809"), true);
  const stale = collectionStatus({ now: "2026-11-20T00:00:00.000Z", sourceCheckAt: "2026-11-01T00:00:00.000Z" });
  assert.equal(stale.status, "stale");
  assert.equal(stale.erased, false);
  assert.ok(stale.collections.icap_leads.rows.length >= 1);
  rmSync(acceptedDir, { recursive: true, force: true });
  rmSync(invalidDir, { recursive: true, force: true });
  rmSync(nextDir, { recursive: true, force: true });
});

test("served bytes round-trip through the procurement group reader", async () => {
  const dir = writeDir([
    manifest({ facet: "sca_forecasts", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "g1", rows: scaRows }),
    manifest({ facet: "icap_leads", release_revision: "2026-11-30", as_of: "2026-11-30", generation: "g1b", rows: icapRows }),
  ]);
  const projected = projectPlannedCollections(dir);
  const body = Buffer.from(`${JSON.stringify({
    schema: "cityscroll.planned_project_evidence.v1",
    sca_forecasts: projected.collections.sca_forecasts,
    icap_leads: projected.collections.icap_leads,
  })}`);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const servedPath = "data/planned_project_evidence.json";
  const release = {
    schema: RELEASE_SCHEMA,
    dataset_id: "planned-project-evidence",
    release_id: "2026-11-30",
    manifest_sha256: sha256,
    files: [{
      served_path: servedPath,
      sha256,
      object_key: objectKeyForHash(sha256),
      bytes: body.length,
      content_type: "application/json",
    }],
  };
  const releaseBytes = Buffer.from(JSON.stringify(release));
  const releaseSha = createHash("sha256").update(releaseBytes).digest("hex");
  const members = [{
    dataset_id: release.dataset_id,
    release_id: release.release_id,
    release_key: `releases/${release.dataset_id}/${release.release_id}.json`,
    release_doc_sha256: releaseSha,
    manifest_sha256: sha256,
    observed_at: "2026-11-30T00:00:00.000Z",
  }];
  const derivationHash = createHash("sha256").update(groupDerivationText({
    groupName: "procurement",
    schemaMajor: 1,
    producerCommit: "abc",
    members,
  })).digest("hex");
  const groupId = groupIdFor({ derivationHash, members });
  const descriptor = {
    schema: GROUP_SCHEMA,
    group_name: "procurement",
    group_id: groupId,
    schema_major: 1,
    derivation_hash: derivationHash,
    producer: { commit: "abc" },
    members,
  };
  const objects = new Map([
    [objectKeyForHash(sha256), body],
    [`releases/${release.dataset_id}/${release.release_id}.json`, releaseBytes],
    [groupKeyFor("procurement", groupId), Buffer.from(JSON.stringify(descriptor))],
  ]);
  const bucket = {
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return {
        async json() { return JSON.parse(bytes.toString("utf8")); },
        async arrayBuffer() { return bytes; },
        body: bytes,
      };
    },
    async list() { return { objects: [] }; },
  };
  const channel = {
    schema: CHANNEL_SCHEMA,
    channel: "production",
    routes: {},
    groups: { procurement: { group_id: groupId, schema_major: 1, derivation_hash: derivationHash } },
  };
  const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE_GROUP_READS: "true", DATA_PLANE: bucket, DATA_PLANE_CHANNEL: "production" };
  const response = await handleDataPlaneRequest(
    new Request(`https://api.cityscroll.org/data/releases/procurement/${groupId}/planned_project_evidence.json`),
    env,
    { loadChannel: async () => channel, groupLoadChannel: async () => channel },
  );
  assert.equal(response.status, 200);
  const served = await response.json();
  assert.equal(served.sca_forecasts.rows.find((row) => row.project_key === "D023809").scopes.length, 4);
  assert.equal(served.icap_leads.rows[0].trade, "electrical");

  const missing = await handleDataPlaneRequest(
    new Request("https://api.cityscroll.org/data/releases/procurement/head.json"),
    { ...env, DATA_PLANE: { async get() { return null; }, async list() { return { objects: [] }; } } },
    { loadChannel: async () => ({ schema: CHANNEL_SCHEMA, routes: {}, groups: {} }), groupLoadChannel: async () => ({ schema: CHANNEL_SCHEMA, routes: {}, groups: {} }) },
  );
  // head.json is not the planned member; a group with no head stays a 404.
  assert.equal(missing.status, 404);
  const annotated = await annotatePlannedGroupMiss("data/releases/procurement/x/planned_project_evidence.json", missing);
  assert.equal(annotated.status, 200);
  const status = await annotated.json();
  assert.equal(status.status, "missing");
  assert.equal(status.sca_forecasts.status, "unavailable");
  assert.equal(status.icap_leads.status, "unavailable");
  rmSync(dir, { recursive: true, force: true });
});

test("capabilities name both collections when no publisher directory is present", () => {
  const families = capabilityFamilies(projectPlannedCollections(null));
  const byId = Object.fromEntries(families.map((family) => [family.id, family]));
  assert.equal(byId["sca-forecasts"].status, "unavailable");
  assert.equal(byId["icap-leads"].status, "unavailable");
  assert.equal(byId["sca-forecasts"].source_id, "tsak-vtv3");
  assert.equal(byId["icap-leads"].source_id, "qvi9-rhg4");
  const committed = JSON.parse(readFileSync(new URL("../site/data/procurement_evidence_capabilities.json", import.meta.url)));
  const committedById = Object.fromEntries(committed.families.map((family) => [family.id, family]));
  assert.equal(committedById["sca-forecasts"].status, "unavailable");
  assert.equal(committedById["icap-leads"].status, "unavailable");
});
