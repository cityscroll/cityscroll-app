import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ACQUISITION_RECEIPT_SCHEMA,
  buildSourceHealthObservations,
  evaluateFreshnessWatchdog,
  externalScheduleReceiptRows,
  loadWatchdogSourceHealthInputs,
  validateAcquisitionReceipt,
} from "../tools/source_health_observations.mjs";
import { loadSourceContracts } from "../tools/source_contracts.mjs";
import { buildDataSourceGraph } from "../tools/data_source_graph.mjs";
import { sourceAcquisitionReceipt } from "../worker/src/lib/source_acquisition_receipt.mjs";
import { handleDataPlaneRequest, createChannelManifestLoader } from "../worker/src/lib/data_plane_origin.mjs";
import { createLocalObjectStore, publishDatasetRelease } from "../tools/publish_data_release.mjs";
import { preparePublishedSourceAcquisitions } from "../tools/refresh_published_source_acquisitions.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const NOW = "2026-08-24T12:00:00.000Z";
const YESTERDAY = "2026-08-23T11:00:00.000Z";
const REVISION = "a".repeat(64);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_DATASETS = {
  "nycha-awarded-contracts": "nycha-awarded-contracts-snapshot",
  "oath-trial-calendar": "oath-trial-calendar",
  "sbs-certified-business-list": "sbs-certified-businesses",
};

function contract(overrides = {}) {
  return {
    id: "freshness-fixture",
    name: "Freshness fixture",
    owner: "Fixture publisher",
    status: "live",
    landing_page: "https://example.test/source",
    publisher_cadence: "Weekly",
    acquisition_cadence_days: 7,
    delivery_tier: "edge-materialized",
    freshness_contract: {
      mode: "periodic",
      max_stale_days: 30,
      clock_basis: "publisher_updated",
      serving_max_age_days: null,
    },
    health_policy: { public_visibility: "backstage-only" },
    ...overrides,
  };
}

test("canonical validator rejects a benchmark-only timestamp and accepts an acquisition receipt", () => {
  const benchmark = { measured_at: NOW, phase: "WH-05" };
  assert.ok(validateAcquisitionReceipt(benchmark).some((error) => /observed_at/.test(error)));
  const receipt = {
    schema: ACQUISITION_RECEIPT_SCHEMA,
    source_contract_id: "freshness-fixture",
    observed_at: NOW,
    status: "succeeded",
    run_id: "fixture-run-1",
    publisher_clock_basis: "publisher_response",
    publisher_updated_at: null,
  };
  assert.deepEqual(validateAcquisitionReceipt(receipt, { sourceIds: new Set(["freshness-fixture"]) }), []);
});

test("fresh acquisition and a missing scheduler slot remain distinct visible graph events", () => {
  const source = contract();
  const canonical = buildSourceHealthObservations(
    { contracts: [source] },
    {
      asOf: NOW,
      warehouseReceipts: [{
        source_id: source.id,
        source_contract_id: source.id,
        observed_at: NOW,
        status: "succeeded",
        run_id: "worker-run-1",
        publisher_clock_basis: "publisher_response",
        publisher_updated_at: null,
        clock_kind: "acquisition",
      }],
      schedulerHeartbeats: [{
        source_contract_id: "source-contracts-live",
        observed_at: "2026-08-20T10:23:00.000Z",
        status: "succeeded",
        run_id: "monitor-run-20",
        publisher_clock_basis: null,
        publisher_updated_at: null,
      }],
    },
  );
  const row = canonical.observations[0];
  assert.equal(row.freshness_watchdog.status, "STALE");
  assert.deepEqual(row.freshness_watchdog.reason_codes, ["monitor-missing"]);
  assert.equal(row.operator.acquisition_receipts[0].source_contract_id, source.id);
  assert.equal(row.operator.acquisition_receipts[0].observed_at, NOW);
  assert.equal(row.operator.acquisition_receipts[0].status, "succeeded");
  assert.equal(row.operator.acquisition_receipts[0].run_id, "worker-run-1");

  const graph = buildDataSourceGraph({ registry: { contracts: [source] }, healthObservations: canonical, inputs: [] });
  const graphSource = graph.sources[0];
  assert.equal(graphSource.freshness_watchdog.status, "STALE");
  assert.equal(graphSource.freshness_watchdog.reason_codes[0], "monitor-missing");
  assert.ok(graphSource.freshness_events.some((event) => (
    event.source_contract_id === source.id
    && event.observed_at === NOW
    && event.status === "succeeded"
    && event.run_id === "worker-run-1"
  )));
  assert.ok(graphSource.freshness_events.some((event) => (
    event.source_contract_id === source.id
    && event.status === "failed"
    && event.run_id.startsWith("missing:")
  )));
});

test("external monitor results carry canonical check receipts and a heartbeat", () => {
  const rows = externalScheduleReceiptRows([{
    path: ".external-schedule-state/results/source-contracts-live/run.json",
    run_key: "2026-08-24T10-23",
    result: {
      observed_at: "2026-08-24T10:23:00.000Z",
      healthy: ["freshness-fixture"],
      failures: [],
    },
  }]);
  assert.deepEqual(rows[0], {
    schema: ACQUISITION_RECEIPT_SCHEMA,
    source_contract_id: "freshness-fixture",
    observed_at: "2026-08-24T10:23:00.000Z",
    status: "succeeded",
    run_id: "2026-08-24T10-23:freshness-fixture",
    publisher_clock_basis: null,
    publisher_updated_at: null,
    clock_kind: "check",
  });
});

test("Worker runtime adapter emits the same canonical fields", () => {
  const receipt = sourceAcquisitionReceipt({
    source_contract_id: "abo-local-authorities",
    observed_at: NOW,
    status: "succeeded",
    run_id: "worker-run-abo",
    publisher_clock_basis: "publisher_metadata",
    publisher_updated_at: "2026-08-20",
  });
  assert.deepEqual(Object.keys(receipt).slice(0, 7), [
    "schema",
    "source_contract_id",
    "observed_at",
    "status",
    "run_id",
    "publisher_clock_basis",
    "publisher_updated_at",
  ]);
  assert.equal(receipt.schema, ACQUISITION_RECEIPT_SCHEMA);
});

test("doing-business-entities is monitored by live publisher age and fetch health, not a false owned acquisition cadence", () => {
  // Edge-materialized runtime source: Worker re-fetches during vendor-profile
  // rebuild. There is no scheduled job that publishes acquisition receipts, so
  // acquisition_cadence_days must not invent an owned weekly/monthly acquisition
  // promise the freshness watchdog cannot clear. Freshness stays on the live
  // source-contract check: metadata/schema/sample fetch health, and publisher
  // rowsUpdatedAt against max_stale_days (monthly cycle plus margin ≈ 45 days).
  const registry = loadSourceContracts();
  const contract = (registry.contracts || []).find((row) => row.id === "doing-business-entities");
  assert.ok(contract, "doing-business-entities must remain a registered source contract");
  assert.equal(contract.delivery_tier, "edge-materialized");
  assert.equal(contract.acquisition_cadence_days, undefined);
  assert.equal(contract.freshness_contract?.acquisition_cadence_days, undefined);
  assert.equal(contract.max_stale_days, 45);
  assert.equal(contract.freshness_contract?.max_stale_days, 45);
  assert.equal(contract.freshness_contract?.clock_basis, "publisher_updated");

  const watchdog = evaluateFreshnessWatchdog(
    contract,
    { acquired_at: "2026-11-03T19:29:08.996Z" },
    {
      now: "2026-11-13T10:30:00.000Z",
      schedulerHeartbeat: {
        observed_at: "2026-11-13T10:30:00.000Z",
        status: "succeeded",
        run_id: "source-freshness-watchdog:fixture",
      },
    },
  );
  assert.equal(watchdog.status, "CURRENT");
  assert.deepEqual(watchdog.reason_codes, []);
  assert.equal(watchdog.acquisition.cadence_days, null);
});

function fixturePayloads() {
  return {
    "nycha-awarded-contracts": {
      schema: "cityscroll.nycha_awarded_contracts_snapshot.v1",
      count: 1,
      rows: [{}],
      generated_at: YESTERDAY,
      feed: { state: "live", fetched_at: YESTERDAY, years: [{ year: 2026, bytes: 12, sha256: REVISION }] },
    },
    "oath-trial-calendar": {
      schema: "cityscroll.oath_trial_calendar.v1",
      source_revision: REVISION,
      records: [{ source_receipt: {
        source_id: "oath-trial-calendar",
        status: "ok",
        fetch_status: "snapshot",
        observed_at: YESTERDAY,
        checked_at: YESTERDAY,
        acquired_at: YESTERDAY,
        bytes: 25,
        source_revision: REVISION,
      } }],
    },
    "sbs-certified-business-list": {
      schema: "cityscroll.sbs_certified_businesses.v1",
      collected_at: YESTERDAY,
      rows_updated_at: "2026-08-19T11:00:00.000Z",
      content_sha256: REVISION,
      row_count: 1,
      publisher_row_count: 1,
    },
  };
}

test("the due producer and watchdog follow the active R2 acquisition proof across publication", async () => {
  await withTempDir("published-source-proof-", async (root) => {
    const canonical = loadSourceContracts();
    const registry = {
      contracts: canonical.contracts.filter(({ id }) => Object.hasOwn(SOURCE_DATASETS, id)),
      first_class_artifacts: canonical.first_class_artifacts.filter(({ source_contract_id }) =>
        Object.hasOwn(SOURCE_DATASETS, source_contract_id)),
    };
    const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json")));
    const store = createLocalObjectStore(join(root, "r2"));
    const payloads = fixturePayloads();
    const fileBySource = new Map(registry.first_class_artifacts.map((artifact) =>
      [artifact.source_contract_id, artifact.public_artifact_path]));
    const writePayload = (id, payload) => {
      const path = join(root, fileBySource.get(id));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(payload));
    };
    const publish = (id, publishedAt, expectedPreviousRelease) => publishDatasetRelease({
      store, rootDir: root, datasetId: SOURCE_DATASETS[id], paths: [fileBySource.get(id)],
      observedAt: publishedAt, now: () => new Date(publishedAt), expectedPreviousRelease,
    });
    const active = {};
    for (const [id, payload] of Object.entries(payloads)) {
      writePayload(id, payload);
      active[id] = await publish(id, NOW);
    }
    const bucket = { async get(key) {
      const bytes = await store.getBytes(key);
      return bytes ? { body: bytes, json: async () => JSON.parse(bytes) } : null;
    } };
    const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket };
    const fetchImpl = (url) => handleDataPlaneRequest(new Request(url), env, {
      loadChannel: createChannelManifestLoader({ ttlMs: 0 }),
    });
    const heartbeat = { observed_at: NOW, status: "succeeded", run_id: "fixture-heartbeat" };
    const project = async (fetcher = fetchImpl) => {
      const inputs = await loadWatchdogSourceHealthInputs(root, registry, { fetchImpl: fetcher });
      return Object.fromEntries(buildSourceHealthObservations(registry, {
        ...inputs, asOf: NOW, schedulerHeartbeats: [heartbeat],
        scheduleObservations: externalScheduleReceiptRows([{ observed_at: NOW, healthy: Object.keys(SOURCE_DATASETS) }]),
      }).observations.map((row) => [row.source_id, row]));
    };
    const before = await project();
    assert.deepEqual(before["nycha-awarded-contracts"].freshness_watchdog.reason_codes, ["acquisition-missing"]);
    assert.deepEqual(before["oath-trial-calendar"].freshness_watchdog.reason_codes, ["acquisition-missing"]);
    assert.equal(before["sbs-certified-business-list"].freshness_watchdog.status, "CURRENT");

    const attempted = [];
    const nychaId = "nycha-awarded-contracts";
    const nycha = payloads[nychaId];
    writePayload(nychaId, {
      ...nycha,
      generated_at: NOW,
      feed: { ...nycha.feed, state: "snapshot_fallback", checked_at: NOW },
    });
    const rows = await preparePublishedSourceAcquisitions({
      root, now: NOW, registry, r2Registry, fetchImpl,
      run(_registry, { artifactIds: [artifactId], dependentMaterializers }) {
        assert.equal(dependentMaterializers, false);
        attempted.push(artifactId);
        const oath = payloads["oath-trial-calendar"];
        writePayload("oath-trial-calendar", {
          ...oath,
          records: [{ source_receipt: {
            ...oath.records[0].source_receipt,
            fetch_status: "not_modified",
            checked_at: NOW,
            observed_at: NOW,
          } }],
        });
        return { status: "succeeded", commands: [{ status: "succeeded" }] };
      },
    });
    assert.deepEqual(attempted, ["oath-trial-calendar"]);
    assert.deepEqual(rows.map(({ status }) => status), ["acquisition_not_advanced", "ready", "not_due"]);
    assert.equal(rows[1].receipt.content_hash, REVISION);

    const oathId = "oath-trial-calendar";
    const promotedAt = "2026-08-24T12:02:00.000Z";
    await assert.rejects(publish(oathId, promotedAt, "moved-while-acquiring"), /changed during acquisition/);
    assert.deepEqual((await project())[oathId].freshness_watchdog.reason_codes, ["acquisition-missing"]);
    const release = await publish(oathId, promotedAt, active[oathId].release_id);
    const after = await project();
    assert.equal(after[oathId].freshness_watchdog.status, "CURRENT");
    assert.equal(after[oathId].freshness_watchdog.acquisition.observed_at, NOW);
    const receipt = after[oathId].operator.acquisition_receipts.find(({ clock_kind }) => clock_kind === "acquisition");
    assert.equal(receipt.content_hash, REVISION);
    assert.equal(receipt.production_provenance.release, `${oathId}@${release.release_id}`);
    assert.deepEqual(after["nycha-awarded-contracts"].freshness_watchdog.reason_codes, ["acquisition-missing"]);
    await publish(nychaId, promotedAt, active[nychaId].release_id);
    assert.equal((await project())[nychaId].freshness_watchdog.acquisition.observed_at, null);

    // A fresh procurement handoff is reused, and the same receipt cannot
    // authorize different bytes left in the workspace after that acquisition.
    writePayload(nychaId, { ...nycha, feed: { ...nycha.feed, fetched_at: NOW } });
    const procurementReceipt = {
      status: "rebuilt",
      generated_at: NOW,
      source_acquisitions: { [nychaId]: {
        artifact_sha256: createHash("sha256").update(readFileSync(join(root, fileBySource.get(nychaId)))).digest("hex"),
        receipt: { source_contract_id: nychaId, observed_at: NOW },
      } },
    };
    const prepare = () => preparePublishedSourceAcquisitions({
      root, now: NOW, registry, r2Registry, fetchImpl, procurementReceipt,
      run: () => assert.fail("fresh releases and a supplied NYCHA acquisition require no new fetch"),
    });
    assert.deepEqual((await prepare()).map(({ status }) => status), ["ready", "not_due", "not_due"]);
    writePayload(nychaId, nycha);
    assert.equal((await prepare())[0].status, "acquisition_not_advanced");

    const corrupt = await project(async (url) => {
      const response = await fetchImpl(url);
      return url.endsWith("/oath_trial_calendar.json") ? new Response("{}", { headers: response.headers }) : response;
    });
    assert.deepEqual(corrupt[oathId].freshness_watchdog.reason_codes, ["acquisition-missing", "active-release-unreadable"]);
    assert.ok(!corrupt[oathId].operator.acquisition_receipts.some(({ clock_kind }) => clock_kind === "acquisition"));
  });
});

test("the OATH builder rejects a capture receipt for different bytes before replacing the output", async () => {
  await withTempDir("oath-proof-mismatch-", async (root) => {
    const capture = join(ROOT, "test/fixtures/oath/daily-calendar-2026-09-15.csv");
    const output = join(root, "retained.json");
    const receipt = join(root, "capture-receipt.json");
    writeFileSync(output, "last-good");
    writeFileSync(receipt, JSON.stringify({ bytes: readFileSync(capture).length, source_revision: REVISION }));
    const result = spawnSync(process.execPath, [join(ROOT, "tools/build_oath_trial_calendar.mjs"), capture, output, receipt], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /bytes do not match the acquisition receipt/);
    assert.equal(readFileSync(output, "utf8"), "last-good");
  });
});
