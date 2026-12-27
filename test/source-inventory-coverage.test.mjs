import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EVIDENCE_SCHEMA,
  PINNED_COMPARISON,
  REQUIRED_ASSERTIONS,
  checkSourceInventoryCoverage,
  normalizeEvidence,
  replayInventoryGeneration,
} from "../tools/check_source_inventory_coverage.mjs";
import { isRetiredAcquisitionPath, loadSourceContracts } from "../tools/source_contracts.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const registry = loadSourceContracts();

function ledger(overrides = {}) {
  return {
    schema: "cityscroll.source-comparison.v1",
    receipt: {
      pin: PINNED_COMPARISON.pin_revision,
      counts: { ...PINNED_COMPARISON.counts },
      assertions: [...REQUIRED_ASSERTIONS],
    },
    publications: [
      { id: "tsak-vtv3", disposition: "forecast", kind: "dataset", lineage: [], inputs: { mirror: [0], operations: [], tables: [] } },
      { id: "6m3u-8rbh", disposition: "forecast", kind: "dataset", lineage: [], inputs: { mirror: [1], operations: [], tables: [] } },
      { id: "pq0f-sca1", disposition: "bound", kind: "dataset", lineage: [{ register: "sources", id: "nyc-sca-prequalified-firms" }], inputs: { mirror: [2], operations: [], tables: [] } },
      { id: "qvi9-rhg4", disposition: "catalog-only", kind: "dataset", lineage: [], inputs: { mirror: [3], operations: [], tables: [] } },
      { id: "ebkm-iyma", disposition: "bound", kind: "dataset", lineage: [{ register: "sources", id: "dycd-program-sites" }], inputs: { mirror: [4], operations: [], tables: [] } },
      { id: "graj-69em", disposition: "catalog-only", kind: "dataset", lineage: [], inputs: { mirror: [5], operations: [], tables: [] } },
    ],
    rows: [
      { input: "mirror", id: "dg92-zbpx", kind: "view", disposition: "derived-view", lineage: [] },
      { input: "operations", operation: "listContracts", service: "mocs-passport", disposition: "notice-index", lineage: [], fields: [
        { name: "request_id", role: "notice-identity" },
        { name: "start_date", role: "publication-date" },
        { name: "end_date", role: "publication-date" },
      ] },
      { input: "operations", operation: "write", dataset: "qvi9-rhg4", disposition: "unsupported-write", lineage: [] },
    ],
    ...overrides,
  };
}

test("the production register validates and the pinned receipt is accepted", () => {
  const result = checkSourceInventoryCoverage(registry);
  assert.equal(result.ok, true, [...result.contract_errors, ...result.replay.problems].join("; "));
  assert.ok(Array.isArray(result.unavailable_acquisitions));
  assert.equal(result.replay.generation, "accepted");
  assert.equal(result.replay.activated, true);
  assert.equal(result.replay.readback.pin_revision, PINNED_COMPARISON.pin_revision);
  assert.deepEqual(result.replay.readback.counts, PINNED_COMPARISON.counts);
  const traced = new Map(result.replay.readback.traced.map((row) => [row.id, row]));
  assert.equal(traced.get("sca-cip-forecast").entry_status, "gated");
  assert.equal(traced.get("sca-cap-forecast").entry_status, "gated");
  assert.equal(traced.get("icap-subcontracting-leads").entry_status, "gated");
  assert.equal(traced.get("dycd-program-sites").entry_status, "live");
  assert.equal(traced.get("mocs-people-restricted").entry_status, "gated");
  assert.equal(traced.get("mocs-people-restricted").relation, "dormant-reader");
  assert.equal(traced.get("mocs-ll63-plans").entry_status, "manual");
  assert.equal(traced.get("bid-tabulations-historical").entry_status, "disabled");
  assert.equal(traced.get("city-record-online").relation, "alias");
  for (const row of registry.nyc_source_evidence.registrations) {
    for (const consumer of row.consumers) {
      if (isRetiredAcquisitionPath(consumer.path)) continue;
      assert.equal(existsSync(join(root, consumer.path)), true, consumer.path);
      assert.equal(consumer.test, "test/source-inventory-coverage.test.mjs");
    }
  }
});

test("an accepted ledger activates only bound live contracts and keeps aliases from creating an acquisition", () => {
  const replay = replayInventoryGeneration({
    registry,
    generation: "accepted",
    ledger: ledger(),
    receipt: registry.nyc_source_evidence.import_receipt,
  });
  assert.equal(replay.available, true);
  assert.equal(replay.activated, true);
  const byId = new Map(replay.facts.map((fact) => [fact.id, fact]));
  assert.equal(byId.get("sca-prequalified-firms").activates, true);
  assert.equal(byId.get("dycd-program-sites").activates, true);
  assert.equal(byId.get("sca-cip-forecast").activates, false);
  assert.equal(byId.get("sca-cap-forecast").activates, false);
  assert.equal(byId.get("icap-subcontracting-leads").activates, false);
  assert.equal(byId.get("dycd-contract-funding").entry_status, "gated");
  assert.equal(replay.facts.every((fact) => fact.acquisition_created === false), true);
  assert.equal(replay.readback.traced.some((row) => row.id === "dg92-zbpx" && row.relation === "alias" && row.acquisition_created === false), true);
  assert.equal(replay.isolated.some((row) => row.reason === "unsupported-write"), true);
  assert.notEqual(replay.readback.content_sha256, undefined);
  assert.notEqual(JSON.stringify(replay.readback), JSON.stringify(replay.facts));
});

test("absent, invalid and rollback generations do not activate new facts", () => {
  const previous = replayInventoryGeneration({
    registry,
    generation: "accepted",
    ledger: ledger(),
    receipt: registry.nyc_source_evidence.import_receipt,
  });
  const absent = replayInventoryGeneration({
    registry,
    generation: "absent",
    ledger: null,
    previous,
  });
  assert.equal(absent.available, false);
  assert.equal(absent.activated, false);
  assert.equal(absent.readback.available, false);
  assert.deepEqual(absent.facts, previous.facts);

  const invalid = replayInventoryGeneration({
    registry,
    generation: "accepted",
    ledger: ledger({
      receipt: {
        pin: "a".repeat(64),
        counts: { mirror: 1, operations: 1, tables: 1 },
        assertions: ["catalog-only-never-bound"],
      },
    }),
    receipt: registry.nyc_source_evidence.import_receipt,
    previous,
  });
  assert.equal(invalid.generation, "invalid");
  assert.equal(invalid.activated, false);
  assert.deepEqual(invalid.facts, previous.facts);
  assert.equal(invalid.isolated[0].reason, "invalid ledger");

  const promoted = structuredClone(registry);
  promoted.nyc_source_evidence.import_receipt = {
    ...promoted.nyc_source_evidence.import_receipt,
    generation: "invalid",
    activates_facts: true,
  };
  const refused = replayInventoryGeneration({
    registry: promoted,
    generation: "accepted",
  });
  assert.equal(refused.activated, false);
  assert.match(refused.problems.join("\n"), /only an accepted receipt/);

  const rollback = replayInventoryGeneration({
    registry,
    generation: "rollback",
    ledger: ledger(),
    previous,
  });
  assert.equal(rollback.generation, "rollback");
  assert.equal(rollback.activated, false);
  assert.equal(rollback.readback.restored, true);
  assert.deepEqual(rollback.facts, previous.facts);
});

test("a notice request id or publication date cannot become contract identity, and a City Record view cannot be a second acquisition", () => {
  const bad = ledger();
  bad.rows[1].fields[0].role = "contract-identity";
  const replay = replayInventoryGeneration({
    registry,
    generation: "accepted",
    ledger: bad,
    receipt: registry.nyc_source_evidence.import_receipt,
  });
  assert.equal(replay.generation, "invalid");
  assert.equal(replay.activated, false);

  const second = structuredClone(registry);
  const city = second.nyc_source_evidence.registrations.find((row) => row.id === "city-record-online");
  city.contract_id = "dg92-view";
  city.relation = "new-publication";
  const rejected = replayInventoryGeneration({ registry: second, generation: "accepted" });
  assert.equal(rejected.activated, false);
  assert.match(rejected.problems.join("\n"), /second acquisition/);
});

test("a prior evidence envelope upgrades and a failing fixture stays isolated", () => {
  const prior = {
    schema: "nyc-source-evidence.v0",
    import_receipt: registry.nyc_source_evidence.import_receipt,
    entries: registry.nyc_source_evidence.registrations,
  };
  const upgraded = normalizeEvidence(prior);
  assert.equal(upgraded.schema, EVIDENCE_SCHEMA);
  assert.equal(upgraded.upgraded_from, "nyc-source-evidence.v0");
  assert.throws(() => normalizeEvidence({ schema: "nyc-source-evidence.v9" }), /unsupported/);

  const failing = replayInventoryGeneration({
    registry,
    generation: "accepted",
    ledger: { schema: "not-a-ledger" },
    receipt: registry.nyc_source_evidence.import_receipt,
    previous: { generation: "accepted", facts: [{ id: "kept", activates: true }] },
  });
  assert.equal(failing.generation, "invalid");
  assert.equal(failing.facts[0].id, "kept");
  assert.equal(failing.isolated[0].reason, "invalid ledger");
});
