// Source-to-release-to-reader delivery readback verification (tracking alias: c84ce0e840f7e).
//
// Proves every ranked source in site/data/source_contracts.json reaches a
// real typed consumer or an explicit held/gated disposition, enforces all
// boundary failure modes (orphan registration, fixture-only consumer, stale
// promotion, leaked restricted fields, incompatible digest, unexplained loss,
// alias double-count), verifies rollback restores the prior reader output
// byte-for-byte through handleDataPlaneRequest, and replays absent, invalid,
// accepted, and rollback generations with separate readback records.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

import {
  READBACK_SCHEMA,
  READBACK_SCHEMA_V0,
  checkSourceDeliveryReadback,
  normalizeReadbackDocument,
  readBackDataPlaneRelease,
  reconcileDeliveryReadback,
  replayDeliveryGeneration,
  verifyConsumerReadback,
} from "../tools/source_delivery_readback.mjs";
import { PINNED_COMPARISON, REQUIRED_ASSERTIONS } from "../tools/check_source_inventory_coverage.mjs";
import { loadSourceContracts } from "../tools/source_contracts.mjs";
import { createLocalObjectStore, publishDatasetRelease, rollbackDatasetRelease } from "../tools/publish_data_release.mjs";
import { PUBLISHER_MANIFEST_SCHEMA } from "../site/planned_project_evidence.mjs";
import { CHECKBOOK_MANIFEST_SCHEMA } from "../tools/verify_procurement_relations.mjs";

const registry = loadSourceContracts();
const AS_OF = "2026-12-24";

function sha256(value) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

function makePublisherManifest(overrides = {}) {
  const scaRows = [
    {
      design_number: "DSN-001",
      project_description: "Roof replacement",
      school: "PS 101",
      borough: "Queens",
      forecast_month: "2027-02",
      source_dataset_id: "tsak-vtv3",
      source_updated_at: "2026-12-20T00:00:00Z",
    },
  ];
  const icapRows = [
    {
      project_id: "ICAP-2026-01",
      project_name: "Commercial renovation",
      borough: "Brooklyn",
      trade: "Electrical",
      contact_name: "Procurement Desk",
      source_dataset_id: "qvi9-rhg4",
      source_updated_at: "2026-12-20T00:00:00Z",
    },
  ];
  return {
    schema: PUBLISHER_MANIFEST_SCHEMA,
    release_id: "rel-20261224-01",
    published_at: "2026-12-24T00:00:00Z",
    pin_revision: PINNED_COMPARISON.pin_revision,
    data_revision: PINNED_COMPARISON.data_revision,
    counts: { ...PINNED_COMPARISON.counts },
    assertions: [...REQUIRED_ASSERTIONS],
    generation: "accepted",
    activates_facts: true,
    inputs: {
      sca_cip_forecast: { dataset_id: "tsak-vtv3", rows: scaRows, sha256: sha256(scaRows) },
      sca_cap_forecast: { dataset_id: "6m3u-8rbh", rows: [], sha256: sha256([]) },
      icap_subcontracting_leads: { dataset_id: "qvi9-rhg4", rows: icapRows, sha256: sha256(icapRows) },
    },
    ...overrides,
  };
}

function makeFundingFixture(overrides = {}) {
  const checkbookManifest = {
    schema: CHECKBOOK_MANIFEST_SCHEMA,
    status: "accepted",
    as_of: "2026-12-20",
    registrations: [
      {
        registration_key: "DYCD-2026-1234",
        suffix: "1234",
        contract_id: "CT1-260-20260001234",
        agency: "Department of Youth and Community Development",
        vendor_name: "Neighborhood Youth Works Inc",
        contract_amount: 450000,
      },
    ],
  };
  const records = [
    {
      registration_key: "DYCD-2026-1234",
      suffix: "1234",
      agency_id: "youth-and-community-development",
      source_as_of: "2026-12-20",
      total: 450000,
      periods: [{ id: "FY2026", amount: 450000, start: "2025-07-01", end: "2026-06-30" }],
    },
  ];
  return { checkbookManifest, records, ...overrides };
}

test("A1/A3: every ranked source in source_contracts.json is accounted for with reproducible release, consumer, counts, and assertions", async () => {
  await withTempDir("source-readback-a1-", async (dir) => {
    const manifest = makePublisherManifest();
    const funding = makeFundingFixture();
    const result = checkSourceDeliveryReadback({
      registry,
      asOf: AS_OF,
      publisherManifest: manifest,
      fundingFixture: funding,
    });
    assert.equal(result.ok, true, result.problems.join("; "));
    assert.equal(result.readback.schema, READBACK_SCHEMA);
    assert.equal(result.readback.pin_revision, PINNED_COMPARISON.pin_revision);
    assert.equal(result.readback.data_revision, PINNED_COMPARISON.data_revision);
    assert.deepEqual(result.readback.counts, PINNED_COMPARISON.counts);
    assert.deepEqual(result.readback.assertions, [...REQUIRED_ASSERTIONS]);
    assert.match(result.readback.content_sha256, /^[a-f0-9]{64}$/);
    assert.notEqual(JSON.stringify(result.facts), JSON.stringify(result.readback));

    // Every single ranked registration is accounted for across live, manual, disabled, and gated domains.
    const expectedIds = registry.nyc_source_evidence.registrations.map((r) => r.id).sort();
    const actualIds = result.readback.sources.map((s) => s.id).sort();
    assert.deepEqual(actualIds, expectedIds);

    const byId = new Map(result.readback.sources.map((s) => [s.id, s]));
    assert.equal(byId.get("city-record-online").disposition, "live-verified");
    assert.equal(byId.get("sca-prequalified-firms").disposition, "live-verified");
    assert.equal(byId.get("dycd-program-sites").disposition, "live-verified");
    assert.equal(byId.get("sca-cip-forecast").consumer.path, "site/planned_project_evidence.mjs");
    assert.equal(byId.get("sca-cap-forecast").consumer.path, "site/planned_project_evidence.mjs");
    assert.equal(byId.get("icap-subcontracting-leads").consumer.path, "site/planned_project_evidence.mjs");
    assert.equal(byId.get("dycd-contract-funding").consumer.path, "tools/verify_procurement_relations.mjs");
    assert.equal(byId.get("mocs-ll63-plans").entry_status, "manual");
    assert.equal(byId.get("bid-tabulations-historical").entry_status, "disabled");
    assert.equal(byId.get("mocs-people-restricted").restricted_isolated, true);

    // Every admitted source has reproducible release and consumer references.
    for (const source of result.readback.sources) {
      assert.ok(source.consumer?.path, `${source.id} has a named production consumer`);
      assert.ok(source.release_ref, `${source.id} carries a reproducible release reference`);
    }
  });
});

test("A2: fails closed on orphan registration, fixture-only consumer, stale promotion, leaked restricted fields, incompatible digest, unexplained loss, and alias double-count", () => {
  // 1. Orphan registration (contract_id missing from source_contracts)
  const orphanReg = structuredClone(registry);
  orphanReg.nyc_source_evidence.registrations.push({
    id: "orphan-source",
    publisher_id: "orph-0001",
    ledger_ids: ["orph-0001"],
    relation: "new-publication",
    contract_id: "nonexistent-contract-id",
    entry_status: "live",
    freshness: { max_stale_days: 7, clock_basis: "checked_acquired" },
    field_provenance: [],
    consumers: [{ name: "real-reader", path: "site/procurement_evidence.mjs", activates_publication: true }],
  });
  const orphanRes = reconcileDeliveryReadback({ registry: orphanReg, asOf: AS_OF, deliveries: [] });
  assert.equal(orphanRes.ok, false);
  assert.match(orphanRes.problems.join("\n"), /orphan|live contract/i);

  // 2. Fixture-only consumer (consumer path under test/ or fixtures/)
  const fixtureOnlyReg = structuredClone(registry);
  fixtureOnlyReg.nyc_source_evidence.registrations[0].consumers = [
    { name: "fake-consumer", path: "test/source-inventory-coverage.test.mjs", activates_publication: true },
  ];
  const fixtureRes = reconcileDeliveryReadback({ registry: fixtureOnlyReg, asOf: AS_OF, deliveries: [] });
  assert.equal(fixtureRes.ok, false);
  assert.match(fixtureRes.problems.join("\n"), /fixture-only consumer/i);

  // 3. Stale promotion (source_as_of exceeds max_stale_days)
  const staleRes = verifyConsumerReadback({
    sourceId: "city-record-online",
    expectedCount: 2,
    servedPayload: {
      records: [
        { id: "rec-1", agency: "DOT" },
        { id: "rec-2", agency: "DDC" },
      ],
    },
    expectedSha256: null,
    actualSha256: null,
    sourceAsOf: "2026-11-01",
    maxStaleDays: 7,
    asOf: AS_OF,
  });
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.problems.join("\n"), /stale promotion/i);

  // 4. Leaked restricted fields
  const leakedRes = verifyConsumerReadback({
    sourceId: "dycd-contract-funding",
    expectedCount: 1,
    servedPayload: {
      records: [
        { id: "rec-1", registration_key: "CT126020260001234", person_overlap: { name: "Private Principal" } },
      ],
    },
    sourceAsOf: "2026-12-20",
    maxStaleDays: 30,
    asOf: AS_OF,
  });
  assert.equal(leakedRes.ok, false);
  assert.match(leakedRes.problems.join("\n"), /restricted field/i);

  // 5. Incompatible digest
  const payload = { records: [{ id: "rec-1" }] };
  const digestRes = verifyConsumerReadback({
    sourceId: "dycd-program-sites",
    expectedCount: 1,
    servedPayload: payload,
    expectedSha256: "a".repeat(64),
    actualSha256: sha256(payload),
    sourceAsOf: "2026-12-20",
    maxStaleDays: 30,
    asOf: AS_OF,
  });
  assert.equal(digestRes.ok, false);
  assert.match(digestRes.problems.join("\n"), /incompatible digest/i);

  // 6. Unexplained loss
  const lossRes = verifyConsumerReadback({
    sourceId: "sca-prequalified-firms",
    expectedCount: 5,
    servedPayload: { records: [{ id: "firm-1" }, { id: "firm-2" }] },
    sourceAsOf: "2026-12-20",
    maxStaleDays: 30,
    asOf: AS_OF,
  });
  assert.equal(lossRes.ok, false);
  assert.match(lossRes.problems.join("\n"), /unexplained loss/i);

  // 7. Alias double-count (duplicate record identity across aliases)
  const dupRes = verifyConsumerReadback({
    sourceId: "city-record-online",
    expectedCount: 2,
    servedPayload: {
      records: [
        { id: "20261220001", alias: "dg92-zbpx" },
        { id: "20261220001", alias: "dg92-zbpx-view" },
      ],
    },
    sourceAsOf: "2026-12-22",
    maxStaleDays: 7,
    asOf: AS_OF,
  });
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.problems.join("\n"), /double[- ]count/i);
});

test("A2/A4: real publish + handleDataPlaneRequest readback + rollback restores original generation byte-for-byte, and failed acquisition returns explicit unavailable", async () => {
  await withTempDir("source-readback-rollback-", async (dir) => {
    const storeDir = join(dir, "r2");
    const store = createLocalObjectStore(storeDir);
    const dataDir = join(dir, "site", "data");
    mkdirSync(dataDir, { recursive: true });
    const filePath = join(dataDir, "dycd_readback_sample.json");

    const gen1Payload = {
      schema: "cityscroll.dycd_readback_sample.v1",
      source_as_of: "2026-12-20",
      records: [
        { id: "site-001", borough: "Queens" },
        { id: "site-002", borough: "Brooklyn" },
      ],
    };
    const gen1Json = `${JSON.stringify(gen1Payload, null, 2)}\n`;
    writeFileSync(filePath, gen1Json);

    // Publish generation 1 via publishDatasetRelease and read back through handleDataPlaneRequest.
    const release1 = await publishDatasetRelease({
      datasetId: "dycd-program-sites",
      paths: ["site/data/dycd_readback_sample.json"],
      rootDir: dir,
      store,
      channel: "production",
      observedAt: "2026-12-20T00:00:00.000Z",
      now: () => new Date("2026-12-20T00:00:00.000Z"),
    });
    const pub1 = await readBackDataPlaneRelease({
      store,
      datasetId: "dycd-program-sites",
      servedPath: "data/dycd_readback_sample.json",
      expectedCount: 2,
      expectedSha256: sha256(gen1Json),
      sourceAsOf: "2026-12-20",
      maxStaleDays: 30,
      asOf: AS_OF,
    });
    assert.equal(pub1.ok, true, pub1.problems.join("; "));
    assert.equal(pub1.status, "available");
    assert.equal(pub1.served_release, `dycd-program-sites@${release1.release_id}`);
    assert.equal(pub1.actual_sha256, sha256(gen1Json));
    assert.deepEqual(pub1.payload, gen1Payload);

    // Publish generation 2 with a third record.
    const gen2Payload = {
      schema: "cityscroll.dycd_readback_sample.v1",
      source_as_of: "2026-12-23",
      records: [
        { id: "site-001", borough: "Queens" },
        { id: "site-002", borough: "Brooklyn" },
        { id: "site-003", borough: "Bronx" },
      ],
    };
    const gen2Json = `${JSON.stringify(gen2Payload, null, 2)}\n`;
    writeFileSync(filePath, gen2Json);
    const release2 = await publishDatasetRelease({
      datasetId: "dycd-program-sites",
      paths: ["site/data/dycd_readback_sample.json"],
      rootDir: dir,
      store,
      channel: "production",
      observedAt: "2026-12-23T00:00:00.000Z",
      now: () => new Date("2026-12-23T00:00:00.000Z"),
    });
    const pub2 = await readBackDataPlaneRelease({
      store,
      datasetId: "dycd-program-sites",
      servedPath: "data/dycd_readback_sample.json",
      expectedCount: 3,
      expectedSha256: sha256(gen2Json),
      sourceAsOf: "2026-12-23",
      maxStaleDays: 30,
      asOf: AS_OF,
    });
    assert.equal(pub2.ok, true, pub2.problems.join("; "));
    assert.equal(pub2.served_release, `dycd-program-sites@${release2.release_id}`);
    assert.equal(pub2.record_count, 3);

    // Rollback to gen1 and read back through handleDataPlaneRequest: must restore gen1 byte-for-byte.
    await rollbackDatasetRelease({
      datasetId: "dycd-program-sites",
      targetReleaseId: release1.release_id,
      channel: "production",
      store,
    });
    const afterRollback = await readBackDataPlaneRelease({
      store,
      datasetId: "dycd-program-sites",
      servedPath: "data/dycd_readback_sample.json",
      expectedCount: 2,
      expectedSha256: pub1.actual_sha256,
      sourceAsOf: "2026-12-20",
      maxStaleDays: 30,
      asOf: AS_OF,
    });
    assert.equal(afterRollback.ok, true, afterRollback.problems.join("; "));
    assert.equal(afterRollback.served_release, `dycd-program-sites@${release1.release_id}`);
    assert.equal(afterRollback.actual_sha256, pub1.actual_sha256);
    assert.deepEqual(afterRollback.payload, gen1Payload);

    // Failed acquisition / unpromoted dataset returns explicit unavailable (never silent empty success).
    const missing = await readBackDataPlaneRelease({
      store,
      datasetId: "unpromoted-source",
      servedPath: "data/missing_release.json",
      expectedCount: 1,
      asOf: AS_OF,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, "unavailable");
    assert.match(missing.reason, /not_served|unavailable/i);

    // Adverse funding fixture (unmatched registration key) fails closed.
    const badFunding = checkSourceDeliveryReadback({
      registry,
      asOf: AS_OF,
      publisherManifest: makePublisherManifest(),
      fundingFixture: makeFundingFixture({
        records: [{
          registration_key: "CT199999999999999",
          suffix: "99999999999",
          agency_id: "youth-and-community-development",
          source_as_of: "2026-12-20",
          total: 100,
          periods: [{ id: "FY2026", amount: 100, start: "2025-07-01", end: "2026-06-30" }],
        }],
      }),
    });
    assert.equal(badFunding.ok, false);
    assert.match(badFunding.problems.join("\n"), /dycd-contract-funding.*unavailable/i);
  });
});

test("A4/A5: generation replay (absent, invalid, accepted, rollback), isolated failures, and prior-version v0 -> v1 compatibility", () => {
  const manifest = makePublisherManifest();
  const funding = makeFundingFixture();

  // Accepted generation activates facts with separate readback receipt.
  const accepted = replayDeliveryGeneration({
    registry,
    generation: "accepted",
    publisherManifest: manifest,
    fundingFixture: funding,
    asOf: AS_OF,
  });
  assert.equal(accepted.available, true);
  assert.equal(accepted.activated, true);
  assert.equal(accepted.generation, "accepted");
  assert.equal(accepted.readback.schema, READBACK_SCHEMA);
  assert.equal(accepted.readback.activated, true);
  assert.equal(accepted.isolated.length, 0);

  // Absent generation leaves prior facts untouched and does not activate.
  const absent = replayDeliveryGeneration({
    registry,
    generation: "absent",
    publisherManifest: null,
    previous: accepted,
    asOf: AS_OF,
  });
  assert.equal(absent.available, false);
  assert.equal(absent.activated, false);
  assert.equal(absent.readback.status, "unavailable");
  assert.deepEqual(absent.facts, accepted.facts);

  // Invalid generation (corrupted manifest digest + unverified receipt) stays isolated and preserves prior facts.
  const badManifest = makePublisherManifest({
    generation: "invalid",
    activates_facts: true,
    inputs: {
      sca_cip_forecast: { dataset_id: "tsak-vtv3", rows: [{ design_number: "BAD" }], sha256: "0".repeat(64) },
      sca_cap_forecast: { dataset_id: "6m3u-8rbh", rows: [], sha256: sha256([]) },
      icap_subcontracting_leads: { dataset_id: "qvi9-rhg4", rows: [], sha256: sha256([]) },
    },
  });
  const invalid = replayDeliveryGeneration({
    registry,
    generation: "accepted",
    publisherManifest: badManifest,
    fundingFixture: funding,
    previous: accepted,
    asOf: AS_OF,
  });
  assert.equal(invalid.available, false);
  assert.equal(invalid.activated, false);
  assert.equal(invalid.generation, "invalid");
  assert.ok(invalid.isolated.length > 0);
  assert.deepEqual(invalid.facts, accepted.facts);

  // Rollback restores prior accepted facts cleanly without activating new facts.
  const rollback = replayDeliveryGeneration({
    registry,
    generation: "rollback",
    publisherManifest: manifest,
    previous: accepted,
    asOf: AS_OF,
  });
  assert.equal(rollback.available, true);
  assert.equal(rollback.activated, false);
  assert.equal(rollback.generation, "rollback");
  assert.equal(rollback.readback.restored, true);
  assert.deepEqual(rollback.facts, accepted.facts);

  // Prior-version v0 readback document upgrades cleanly to v1; unknown versions fail closed.
  const v0 = {
    schema: READBACK_SCHEMA_V0,
    pin_revision: PINNED_COMPARISON.pin_revision,
    data_revision: PINNED_COMPARISON.data_revision,
    counts: { ...PINNED_COMPARISON.counts },
    assertions: [...REQUIRED_ASSERTIONS],
    entries: accepted.readback.sources,
  };
  const upgraded = normalizeReadbackDocument(v0);
  assert.equal(upgraded.schema, READBACK_SCHEMA);
  assert.equal(upgraded.upgraded_from, READBACK_SCHEMA_V0);
  assert.equal(upgraded.sources.length, accepted.readback.sources.length);
  assert.throws(() => normalizeReadbackDocument({ schema: "cityscroll.source-delivery-readback.v99" }), /unsupported/i);
});
