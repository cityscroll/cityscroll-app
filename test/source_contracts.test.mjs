import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { AWARD_SOURCE_REGISTRY } from "../site/external_awards.js";
import { checkGeneratedSourceFiles } from "../tools/generate_source_docs.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import {
  OBSERVED_SNAPSHOT_ARTIFACTS,
  resolveWarehouseSnapshotObservation,
} from "../tools/warehouse_snapshot_observation.mjs";
import {
  awardCoverage,
  classifyMocsFieldCase,
  loadSourceContractFixtures,
  loadSourceContracts,
  readRetainedVintage,
  REGISTRY_PATH,
  resolveProbeEndpoint,
  validateSourceContractFixtures,
  validateSourceContracts,
  verifyCodeReferences,
} from "../tools/source_contracts.mjs";
import {
  hydrateContractsAwardsRelease,
} from "../tools/hydrate_contracts_awards_release.mjs";
import {
  contentDigest,
  formatFetchError,
  freshnessLimit,
  verifyCheckbook,
  verifyCsv,
  verifyHtml,
  verifyLiveContract,
  withMonitorSnapshot,
  verifySocrata,
} from "../tools/verify_source_contracts.mjs";

test("source-contract registry is valid and its generated public docs are current", () => {
  const registry = loadSourceContracts();
  assert.deepEqual(validateSourceContracts(registry), []);
  assert.deepEqual(validateSourceContractFixtures(registry, loadSourceContractFixtures()), []);
  assert.deepEqual(verifyCodeReferences(registry), []);
  assert.deepEqual(checkGeneratedSourceFiles(), []);
});

test("OCP and ZAP contracts record their warehouse product snapshots", () => {
  const registry = loadSourceContracts();
  // The OCP snapshot advances with every warehouse ingest, so the registry
  // declares only its artifact path and the vintage and count are observed
  // from the lookup the entry names.
  const ocpArtifact = "site/data/ocp_awards_warehouse_lookup.json";
  const ocpLookup = JSON.parse(readFileSync(new URL(`../${ocpArtifact}`, import.meta.url), "utf8"));
  const expected = {
    "ocp-recent-contract-awards": {
      artifact: ocpArtifact,
      row_count: ocpLookup.row_count,
      materialized_at: ocpLookup.materialized_at,
      observed: true,
    },
    "zap-projects": {
      artifact: "site/data/zap_projects_warehouse_lookup.json",
      row_count: 238,
    },
    "zap-bbl": {
      artifact: "site/data/zap_bbl_warehouse_lookup.json",
      row_count: 50514,
    },
  };

  for (const [id, snapshot] of Object.entries(expected)) {
    const contract = registry.contracts.find((entry) => entry.id === id);
    assert.equal(contract.delivery_tier, "edge-materialized");
    assert.equal(contract.warehouse_snapshot.status, "materialized");
    assert.equal(contract.warehouse_snapshot.artifact, snapshot.artifact);
    const resolved = resolveWarehouseSnapshotObservation(contract);
    assert.deepEqual(resolved.problems, []);
    assert.equal(resolved.row_count, snapshot.row_count);
    if (snapshot.observed) {
      assert.equal(contract.warehouse_snapshot.row_count, undefined);
      assert.equal(contract.warehouse_snapshot.materialized_at, undefined);
      assert.equal(resolved.basis, "lookup");
      assert.equal(resolved.materialized_at, snapshot.materialized_at);
    } else {
      assert.equal(resolved.basis, "registry");
      assert.equal(contract.warehouse_snapshot.row_count, snapshot.row_count);
      assert.match(contract.warehouse_snapshot.materialized_at, /^\d{4}-\d{2}-\d{2}T/);
    }
  }
});

test("live verification reads the pinned OCP snapshot in isolation and fails closed", async () => {
  const expectedPinPath = fileURLToPath(new URL("../ops/first-class-refresh/contracts-awards-release-pin.json", import.meta.url));
  const expectedDataset = "ocp-awards-warehouse-lookup";
  const artifact = "site/data/ocp_awards_warehouse_lookup.json";
  const workspaceArtifact = fileURLToPath(new URL(`../${artifact}`, import.meta.url));
  const workspacePin = readFileSync(expectedPinPath);
  const workspaceRegistry = readFileSync(REGISTRY_PATH);
  const workspaceArtifactDigest = existsSync(workspaceArtifact)
    ? createHash("sha256").update(readFileSync(workspaceArtifact)).digest("hex")
    : null;
  const releasePin = JSON.parse(workspacePin);
  assert.deepEqual(
    releasePin.datasets.find((dataset) => dataset.dataset_id === expectedDataset)?.files.map((file) => file.path),
    [artifact],
  );

  const body = Buffer.from(JSON.stringify({
    dataset_id: "qyyg-4tf5", materialized_at: "2026-12-01T00:00:00Z", row_count: 1, rows: [{}],
  }));
  const digest = createHash("sha256").update(body).digest("hex");
  const writeControlledPin = (root) => {
    const controlledPinPath = join(root, "controlled-pin.json");
    writeFileSync(controlledPinPath, JSON.stringify({
      schema: "cityscroll.contracts_awards_release_pin.v1",
      origin: "https://controlled.invalid",
      datasets: [{
        dataset_id: expectedDataset,
        release_id: "controlled-release",
        files: [{ path: artifact, sha256: digest, bytes: body.length }],
      }],
    }));
    return controlledPinPath;
  };
  let scratch;
  const hydrate = async ({ root, pinPath, datasetId, disposableTree, mode }) => {
    scratch = root;
    assert.equal(pinPath, expectedPinPath);
    assert.equal(datasetId, expectedDataset);
    assert.equal(disposableTree, true);
    assert.equal(mode, "live");
    return hydrateContractsAwardsRelease({
      root,
      pinPath: writeControlledPin(root),
      datasetId,
      disposableTree,
      mode: "live",
      fetchImpl: async (url) => {
        assert.equal(url, `https://controlled.invalid/data/objects/${digest}`);
        return new Response(body, { headers: { "x-cityscroll-data-plane": "r2" } });
      },
    });
  };
  await withMonitorSnapshot(({ root }) => {
    assert.equal(root, scratch);
    assert.deepEqual(validateSourceContracts(loadSourceContracts(), { root }), []);
    assert.deepEqual(checkGeneratedSourceFiles({ root }), []);
    unlinkSync(join(root, artifact));
    assert.throws(() => checkGeneratedSourceFiles({ root }), /lookup .* missing/);
  }, { hydrate });
  assert.equal(existsSync(scratch), false);
  let failedScratch;
  const failedRequests = [];
  await assert.rejects(withMonitorSnapshot(() => assert.fail("no probes on a bad pin"), {
    hydrate: async ({ root, pinPath, datasetId, disposableTree, mode }) => {
      failedScratch = root;
      assert.equal(pinPath, expectedPinPath);
      assert.equal(datasetId, expectedDataset);
      assert.equal(disposableTree, true);
      assert.equal(mode, "live");
      return hydrateContractsAwardsRelease({
        root,
        pinPath: writeControlledPin(root),
        datasetId,
        disposableTree,
        mode: "live",
        fetchImpl: async (url) => {
          failedRequests.push(url);
          return new Response("untrusted", { headers: {
            "x-cityscroll-data-plane": "r2",
            "x-cityscroll-data-release": `${expectedDataset}@controlled-release`,
          } });
        },
      });
    },
  }), /bytes do not match the pin/);
  assert.equal(existsSync(failedScratch), false);
  assert.deepEqual(failedRequests, [
    `https://controlled.invalid/data/objects/${digest}`,
    "https://controlled.invalid/data/ocp_awards_warehouse_lookup.json",
  ]);
  assert.deepEqual(readFileSync(expectedPinPath), workspacePin);
  assert.deepEqual(readFileSync(REGISTRY_PATH), workspaceRegistry);
  assert.equal(
    existsSync(workspaceArtifact)
      ? createHash("sha256").update(readFileSync(workspaceArtifact)).digest("hex")
      : null,
    workspaceArtifactDigest,
  );
});

test("a refreshed OCP lookup moves the resolved observation and leaves the registry bytes alone", () => {
  withTempDirSync("ocp-observation", (root) => {
    const registryBytes = readFileSync(REGISTRY_PATH, "utf8");
    const registry = JSON.parse(registryBytes);
    const contract = registry.contracts.find((entry) => entry.id === "ocp-recent-contract-awards");
    const lookup = (materializedAt, count) => ({
      dataset_id: "qyyg-4tf5",
      materialized_at: materializedAt,
      row_count: count,
      rows: Array.from({ length: count }, (_, index) => ({ request_id: String(index) })),
    });
    const artifactPath = join(root, contract.warehouse_snapshot.artifact);
    mkdirSync(dirname(artifactPath), { recursive: true });

    writeFileSync(artifactPath, JSON.stringify(lookup("2026-12-01T00:00:00.000Z", 3)));
    const first = resolveWarehouseSnapshotObservation(contract, { root });
    assert.deepEqual(first.problems, []);
    assert.deepEqual([first.materialized_at, first.row_count], ["2026-12-01T00:00:00.000Z", 3]);

    // A refresh that produces a new lookup (new vintage, new count).
    writeFileSync(artifactPath, JSON.stringify(lookup("2026-12-02T09:30:00.000Z", 5)));
    const second = resolveWarehouseSnapshotObservation(contract, { root });
    assert.deepEqual(second.problems, []);
    assert.deepEqual([second.materialized_at, second.row_count], ["2026-12-02T09:30:00.000Z", 5]);

    // Nothing in the refresh path wrote the policy registry.
    assert.equal(readFileSync(REGISTRY_PATH, "utf8"), registryBytes);
    assert.equal(JSON.stringify(registry.contracts.find((entry) => entry.id === contract.id).warehouse_snapshot),
      JSON.stringify({ status: "materialized", artifact: contract.warehouse_snapshot.artifact }));
  });
});

test("the OCP materializer never writes the policy registry", () => {
  const source = readFileSync(new URL("../tools/build_ocp_warehouse_lookup.mjs", import.meta.url), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /source_contracts/);
  assert.doesNotMatch(code, /SOURCE_CONTRACTS|stampSourceContractSnapshot/);
});

test("OCP snapshot resolution fails loudly on an untrusted lookup or a re-stamped registry", () => {
  const registry = loadSourceContracts();
  const contract = registry.contracts.find((entry) => entry.id === "ocp-recent-contract-awards");
  withTempDirSync("ocp-observation-bad", (root) => {
    const artifactPath = join(root, contract.warehouse_snapshot.artifact);
    mkdirSync(dirname(artifactPath), { recursive: true });

    // Count that disagrees with the rows the lookup carries.
    writeFileSync(artifactPath, JSON.stringify({
      dataset_id: "qyyg-4tf5", materialized_at: "2026-12-01T00:00:00.000Z", row_count: 9, rows: [{}],
    }));
    assert.match(resolveWarehouseSnapshotObservation(contract, { root }).problems.join("\n"), /row_count/);

    // A lookup for a different dataset.
    writeFileSync(artifactPath, JSON.stringify({
      dataset_id: "other", materialized_at: "2026-12-01T00:00:00.000Z", row_count: 1, rows: [{}],
    }));
    assert.match(resolveWarehouseSnapshotObservation(contract, { root }).problems.join("\n"), /dataset_id/);

    // A registry that goes back to declaring the observation.
    writeFileSync(artifactPath, JSON.stringify({
      dataset_id: "qyyg-4tf5", materialized_at: "2026-12-01T00:00:00.000Z", row_count: 1, rows: [{}],
    }));
    const restamped = {
      ...contract,
      warehouse_snapshot: { ...contract.warehouse_snapshot, materialized_at: "2026-12-01T00:00:00.000Z", row_count: 1 },
    };
    assert.match(resolveWarehouseSnapshotObservation(restamped, { root }).problems.join("\n"), /must not declare/);
    assert.ok(validateSourceContracts({
      ...registry,
      contracts: registry.contracts.map((entry) => (entry.id === contract.id ? restamped : entry)),
    }).some((error) => /must not declare/.test(error)));

    // Missing lookup.
    rmSync(artifactPath);
    assert.match(resolveWarehouseSnapshotObservation(contract, { root }).problems.join("\n"), /missing/);
  });
});

test("legacy warehouse snapshots still declare their own observation", () => {
  const registry = loadSourceContracts();
  const legacy = registry.contracts.filter((entry) => entry.warehouse_snapshot && !OBSERVED_SNAPSHOT_ARTIFACTS[entry.id]);
  assert.ok(legacy.length >= 2);
  for (const contract of legacy) {
    assert.ok(contract.warehouse_snapshot.materialized_at, `${contract.id} keeps materialized_at`);
    assert.ok(contract.warehouse_snapshot.row_count > 0, `${contract.id} keeps row_count`);
  }
  const stripped = { ...legacy[0], warehouse_snapshot: { status: "materialized", artifact: legacy[0].warehouse_snapshot.artifact } };
  assert.ok(validateSourceContracts({
    ...registry,
    contracts: registry.contracts.map((entry) => (entry.id === stripped.id ? stripped : entry)),
  }).some((error) => /needs artifact and materialized_at/.test(error)));
});

test("LL48 contract records the exact-BBL graph-slice measurement", () => {
  const registry = loadSourceContracts();
  const contract = registry.contracts.find((entry) => entry.id === "suitability-city-owned-leased-property-ll48");
  assert.equal(contract.dataset_id, "4e2n-s75z");
  assert.deepEqual(contract.required_fields, ["bbl", "address", "parcel_name", "agency", "potential_urban_ag", "date_created"]);
  assert.equal(contract.join_measurement.eligible, 320);
  assert.equal(contract.join_measurement.linked, 23);
  assert.equal(contract.join_measurement.rate, 0.0719);
  assert.equal(contract.warehouse_snapshot.artifact, "site/data/property_ll48_lookup.json");
});

test("LL48 declares a two-year cadence and retained vintage that resolves", () => {
  const registry = loadSourceContracts();
  const contract = registry.contracts.find((entry) => entry.id === "suitability-city-owned-leased-property-ll48");
  assert.equal(contract.max_stale_days, 730);
  assert.equal(contract.freshness_policy.limit_days, 730);
  assert.equal(contract.freshness_contract.max_stale_days, 730);
  assert.equal(contract.freshness_contract.serving_max_age_days, 730);
  assert.equal(freshnessLimit(contract), 730);
  assert.match(contract.publisher_cadence, /Every 2 years \(NYC OpenData metadata\)/);
  assert.match(contract.freshness_policy.derivation, /730-day freshness limit/);
  assert.match(contract.freshness_policy.evidence, /Update Frequency Every 2 years/);
  assert.equal(contract.freshness_policy.observed_metadata_lag_days, 0);
  const vintage = readRetainedVintage(contract.freshness_contract.retained_vintage);
  assert.equal(vintage.field, "observed_at");
  assert.equal(vintage.at, "2025-09-17");
});

test("MIH freshness limit records its observed publisher-quiet period derivation", () => {
  const registry = loadSourceContracts();
  const mih = registry.contracts.find((entry) => entry.id === "mandatory-inclusionary-housing");
  assert.equal(mih.max_stale_days, 365);
  assert.equal(mih.freshness_policy.limit_days, 365);
  assert.match(mih.freshness_policy.derivation, /169-day observed publisher-quiet period \+ 196-day margin = 365-day limit/);
  assert.match(mih.freshness_policy.evidence, /revision endpoint exposes only the current revision/);
});

test("MIH declares retained vintage that resolves under the event-driven annual contract", () => {
  const registry = loadSourceContracts();
  const mih = registry.contracts.find((entry) => entry.id === "mandatory-inclusionary-housing");
  assert.equal(mih.max_stale_days, 365);
  assert.equal(mih.freshness_contract.max_stale_days, 365);
  assert.equal(mih.freshness_contract.serving_max_age_days, 365);
  assert.match(mih.publisher_cadence, /Monthly \(Open Data metadata; 31-day working cadence\)/);
  const vintage = readRetainedVintage(mih.freshness_contract.retained_vintage);
  assert.equal(vintage.field, "observed_at");
  // The file is read again when the City changes it, so its date moves.
  const housing = JSON.parse(readFileSync(new URL("../site/data/mih_project_lookup.json", import.meta.url), "utf8"));
  assert.equal(vintage.at, housing.materialized_at);
  assert.ok(vintage.at >= "2026-08-05");
});

test("DCAS vehicle auction freshness limit records its observed republication interval", () => {
  const registry = loadSourceContracts();
  const dcas = registry.contracts.find((entry) => entry.id === "dcas-vehicle-auction-list");
  assert.equal(dcas.max_stale_days, 120);
  assert.equal(dcas.freshness_policy.limit_days, 120);
  assert.equal(dcas.freshness_contract.max_stale_days, 120);
  assert.equal(dcas.freshness_contract.serving_max_age_days, 120);
  assert.equal(freshnessLimit(dcas), 120);
  assert.match(dcas.freshness_policy.derivation, /77-day observed republication interval \+ 43-day margin = 120-day limit/);
  assert.match(dcas.freshness_policy.evidence, /2026-07-22T13:41:16Z/);
  assert.match(dcas.freshness_policy.evidence, /2026-10-07T14:37:04Z/);
  assert.match(dcas.publisher_cadence, /Weekly \(Open Data metadata\)/);
});

test("recorded fixtures reject missing fields and non-tabular source shapes", () => {
  const registry = loadSourceContracts();
  const missingField = structuredClone(loadSourceContractFixtures());
  missingField.sources.find((source) => source.id === "city-record").fields = [];
  assert.match(
    validateSourceContractFixtures(registry, missingField).join("\n"),
    /city-record: fixture is missing fields/,
  );

  const nonTabular = structuredClone(loadSourceContractFixtures());
  nonTabular.sources.find((source) => source.id === "city-record").asset_type = "href";
  assert.match(
    validateSourceContractFixtures(registry, nonTabular).join("\n"),
    /city-record: fixture is not tabular Socrata metadata/,
  );
});

test("pull-request CI requires fixtures while independent scheduling runs live drift", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const live = readFileSync(
    new URL("../.github/workflows/source-contracts-live.yml", import.meta.url),
    "utf8",
  );
  const schedules = readFileSync(new URL("../tools/external_schedule_jobs.json", import.meta.url), "utf8");
  assert.match(ci, /name: Recorded civic-data source contracts[\s\S]*node tools\/verify_source_contracts\.mjs/);
  assert.doesNotMatch(ci, /verify_source_contracts\.mjs --live/);
  assert.doesNotMatch(live, /schedule:|verify_source_contracts\.mjs --live|issues: write|issues\.create/);
  assert.match(schedules, /"id": "source-contracts-live"/);
  assert.match(schedules, /"runner": "source-contracts"/);
});

test("ABO source contracts match the runtime registry and derive coverage prose", () => {
  const registry = loadSourceContracts();
  const coverage = awardCoverage(AWARD_SOURCE_REGISTRY);
  const contractDatasets = registry.contracts
    .filter((contract) => contract.id.startsWith("abo-"))
    .map((contract) => contract.dataset_id)
    .sort();
  assert.deepEqual(contractDatasets, coverage.datasets);
  assert.deepEqual(coverage, {
    aliases: 13,
    authorities: 12,
    sourcePairs: 12,
    nycha: 1,
    absent: 16,
    datasets: ["8w5p-k45m", "d84c-dk28", "ehig-g5x3"],
  });
});

test("MOCS field-case fixture classifies both retired IDs as unusable", () => {
  const fixture = JSON.parse(readFileSync(
    new URL("./fixtures/source_contracts/mocs-field-case.json", import.meta.url),
  ));
  assert.deepEqual(classifyMocsFieldCase(
    fixture.configured.metadata,
    fixture.configured.resource,
    fixture.documented.resource,
  ), {
    configuredNonTabular: true,
    documentedMissing: true,
  });
});

test("live Socrata verification rejects non-tabular and stale sources", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const contract = {
    id: "field-case",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["record_id"],
    max_stale_days: 7,
  };

  globalThis.fetch = async () => new Response(JSON.stringify({
    assetType: "href",
    columns: [],
    rowsUpdatedAt: Math.floor(Date.now() / 1000),
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  await assert.rejects(verifySocrata(contract), /expected a tabular dataset/);

  globalThis.fetch = async () => new Response(JSON.stringify({
    assetType: "dataset",
    columns: [{ fieldName: "record_id" }],
    rowsUpdatedAt: 1,
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  await assert.rejects(verifySocrata(contract), /source is stale/);
});

test("formatFetchError always names source id and URL class", () => {
  const err = new Error("fetch failed");
  err.cause = { code: "ENOTFOUND", hostname: "example.invalid", message: "getaddrinfo ENOTFOUND" };
  const message = formatFetchError("city-record", "metadata", err, "https://example.invalid/api");
  assert.match(message, /^city-record: metadata fetch failed/);
  assert.match(message, /ENOTFOUND/);
  assert.doesNotMatch(message, /^fetch failed$/);
});

test("checkbook-spending contract matches product contract_id spending shape", () => {
  const registry = loadSourceContracts();
  const spending = registry.contracts.find((c) => c.id === "checkbook-spending");
  assert.ok(spending);
  assert.equal(spending.data_type, "Spending");
  assert.deepEqual(spending.required_fields, [
    "contract_id",
    "payee_name",
    "check_amount",
    "issue_date",
  ]);
  assert.ok(spending.probe_contract_id);
  assert.match(spending.product_freshness, /contract_id/i);
  assert.doesNotMatch(spending.product_freshness, /Queried by PIN/i);
});

test("live Checkbook spending probe uses contract_id criteria and real field names", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const bodies = [];
  globalThis.fetch = async (url, options = {}) => {
    bodies.push(options.body || "");
    const xml = `<?xml version="1.0"?>
      <response><status><result>success</result></status>
      <result_records><spending_transactions>
      <transaction>
        <contract_id>CT107120248803393</contract_id>
        <payee_name>EXAMPLE VENDOR</payee_name>
        <check_amount>100.00</check_amount>
        <issue_date>2025-07-01</issue_date>
      </transaction>
      </spending_transactions></result_records></response>`;
    return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
  };
  const detail = await verifyCheckbook({
    id: "checkbook-spending",
    endpoint: "https://www.checkbooknyc.com/api",
    data_type: "Spending",
    required_fields: ["contract_id", "payee_name", "check_amount", "issue_date"],
    probe_contract_id: "CT107120248803393",
  });
  assert.match(detail, /Spending/);
  assert.match(bodies[0], /<type_of_data>Spending<\/type_of_data>/);
  assert.match(bodies[0], /<name>contract_id<\/name>/);
  assert.match(bodies[0], /CT107120248803393/);
  assert.doesNotMatch(bodies[0], /<name>pin<\/name>/);
});

test("pointer-class Socrata sources skip the ingest freshness gate", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes("/api/views/")) {
      return new Response(JSON.stringify({
        assetType: "dataset",
        columns: [
          { fieldName: "pid" },
          { fieldName: "project_name" },
          { fieldName: "managing_agency" },
          { fieldName: "client_agency" },
          { fieldName: "budget_forecast" },
          { fieldName: "current_phase" },
        ],
        rowsUpdatedAt: 1, // ancient
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify([{ pid: "1" }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const detail = await verifySocrata({
    id: "capital-projects",
    domain: "https://data.cityofnewyork.us",
    dataset_id: "n7gv-k5yt",
    required_fields: [
      "pid", "project_name", "managing_agency", "client_agency",
      "budget_forecast", "current_phase",
    ],
    max_stale_days: 120,
    contract_class: "pointer",
    stale_policy: "skip",
  });
  assert.match(detail, /pointer/i);
  assert.doesNotMatch(detail, /source is stale/);
});

test("capital-projects registry row is pointer-class with no ingest freshness gate", () => {
  const registry = loadSourceContracts();
  const capital = registry.contracts.find((c) => c.id === "capital-projects");
  assert.equal(capital.contract_class, "pointer");
  assert.equal(capital.stale_policy, "skip");
  assert.equal(capital.status, "disabled");
});

test("templated and auth machine endpoints resolve to probeable URLs", () => {
  const registry = loadSourceContracts();
  const zap = registry.contracts.find((c) => c.id === "zap-api-outcomes");
  const legistar = registry.contracts.find((c) => c.id === "nyc-council-legistar");
  assert.equal(
    resolveProbeEndpoint(zap),
    "https://zap-api-production.herokuapp.com/projects/2022M0258",
  );
  assert.equal(
    resolveProbeEndpoint(legistar),
    "https://webapi.legistar.com/v1/nyc/Bodies?$top=1",
  );
  assert.equal(legistar.auth_token_env, "LEGISTAR_API_TOKEN");
  assert.equal(zap.endpoint_format, "json-api");
});

test("bot-blocked HTML with healthy machine endpoint is not drift", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes("contractData.js")) {
      return new Response("var public_ctr_data = " + JSON.stringify([["EPIN1234567890"].concat(Array(20).fill("x"))]) + ";", {
        status: 200,
        headers: { "Content-Type": "application/javascript" },
      });
    }
    return new Response("blocked", { status: 403, headers: { "Content-Type": "text/html" } });
  };
  const detail = await verifyHtml({
    id: "passport-public-contracts",
    landing_page: "https://a0333-passportpublic.nyc.gov/contracts.html",
    endpoint: "https://a0333-passportpublic.nyc.gov/dataJs/contractData.js",
    endpoint_format: "js-dump",
    landing_probe: "bot_blocked",
    required_fields: ["epin"],
  });
  assert.match(detail, /machine dump reachable|HTML \+ machine dump/i);
  assert.match(detail, /bot-blocked/i);
});

test("known bot-blocked landing without machine endpoint is explicit, not a 403 failure", async () => {
  const detail = await verifyHtml({
    id: "nycida-build-nyc-projects",
    landing_page: "https://edc.nyc/about-nycedc/financial-public-documents-recordings",
    landing_probe: "bot_blocked",
  });
  assert.match(detail, /known bot-blocked/i);
});

test("live workflow wires optional LEGISTAR_API_TOKEN for the auth probe", () => {
  const live = readFileSync(
    new URL("../.github/workflows/source-contracts-live.yml", import.meta.url),
    "utf8",
  );
  assert.match(live, /LEGISTAR_API_TOKEN:\s*\$\{\{\s*secrets\.LEGISTAR_API_TOKEN\s*\}\}/);
  assert.doesNotMatch(live, /build_boards_wall_receipt/);
  assert.doesNotMatch(live, /build_published_wall_candidates/);
  assert.doesNotMatch(live, /boards_wall_measurement\.json/);
  assert.doesNotMatch(live, /published_walls_measurement\.json/);
});

test("bot-blocked machine endpoint 403 on CI is not drift for egress_class sources", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response("blocked", {
    status: 403,
    headers: { "Content-Type": "text/html" },
  });
  const detail = await verifyHtml({
    id: "passport-public-contracts",
    landing_page: "https://a0333-passportpublic.nyc.gov/contracts.html",
    endpoint: "https://a0333-passportpublic.nyc.gov/dataJs/contractData.js",
    endpoint_format: "js-dump",
    landing_probe: "bot_blocked",
    egress_class: "bot_blocked",
    required_fields: ["epin"],
  });
  assert.match(detail, /bot-blocked machine endpoint/i);
  assert.match(detail, /product worker/i);
});

test("passport-public contracts declare bot-blocked CI egress", () => {
  const registry = loadSourceContracts();
  for (const id of ["passport-public-contracts", "passport-public-rfx"]) {
    const c = registry.contracts.find((row) => row.id === id);
    assert.equal(c.egress_class, "bot_blocked");
    assert.equal(c.landing_probe, "bot_blocked");
    assert.ok(c.endpoint.includes("dataJs"));
  }
});

// A drifted source contract has two possible causes that a single day count
// cannot tell apart: the publisher stopped publishing, or our acquisition
// stopped landing. Every freshness finding therefore names both clocks.

function socrataMetadata({ rowsUpdatedAt, fields = ["record_id"] }) {
  return new Response(JSON.stringify({
    assetType: "dataset",
    columns: fields.map((fieldName) => ({ fieldName })),
    rowsUpdatedAt,
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

test("a freshness finding names the publisher clock, our retained vintage, and the stale side", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const published = Date.UTC(2026, 0, 10) / 1000;
  globalThis.fetch = async () => socrataMetadata({ rowsUpdatedAt: published });

  // Our snapshot post-dates the publisher: the publisher is the stale side.
  const publisherBehind = {
    id: "annual-examination-schedule",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["record_id"],
    max_stale_days: 7,
  };
  const behind = await verifySocrata(publisherBehind).catch((error) => error);
  assert.match(behind.message, /publisher rowsUpdatedAt 2026-01-10, \d+ days; limit 7/);
  assert.match(behind.message, /retained vintage \d{4}-\d{2}-\d{2} from site\/data\/staffing_exams\.json/);
  assert.match(behind.message, /the publisher has not published since/);
  assert.equal(behind.finding.stale_side, "publisher");
  assert.equal(behind.finding.publisher_clock_basis, "rowsUpdatedAt");
  assert.equal(behind.finding.publisher_updated_at, "2026-01-10T00:00:00.000Z");
  assert.equal(behind.finding.limit_days, 7);
  assert.ok(Date.parse(behind.finding.retained_vintage_at) >= Date.parse(behind.finding.publisher_updated_at));

  // Our snapshot predates the publisher: our acquisition is the stale side.
  const acquisitionBehind = {
    ...publisherBehind,
    id: "acquisition-behind",
    freshness_contract: {
      mode: "periodic",
      max_stale_days: 7,
      clock_basis: "publisher_updated",
      retained_vintage: {
        artifact_path: "test/fixtures/source_contracts/retained-vintage.json",
        vintage_fields: ["missing_field", "retrieved_at"],
      },
    },
  };
  const stale = await verifySocrata(acquisitionBehind).catch((error) => error);
  assert.equal(stale.finding.stale_side, "acquisition");
  assert.match(stale.message, /acquisition has not landed the publisher's latest/);

  // A source with no declared retained vintage says so rather than guessing.
  const undeclared = await verifySocrata({ ...publisherBehind, id: "field-case" }).catch((error) => error);
  assert.equal(undeclared.finding.stale_side, "unknown");
  assert.match(undeclared.message, /retained vintage not declared/);
});

test("a declared publisher vintage field is the clock the live check reads", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requested = [];
  // The two publisher clocks disagree: the row-write stamp moved after the
  // published vintage the builder ingests, so which field is read is visible.
  const rowsUpdatedAt = Date.UTC(2026, 5, 1) / 1000;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    if (String(url).includes("/api/views/")) {
      return socrataMetadata({ rowsUpdatedAt, fields: ["record_id", "data_current_as_of"] });
    }
    if (String(url).includes("%24select=max%28")) {
      // Socrata floating timestamps carry no zone; the registry reads them as UTC.
      return new Response(JSON.stringify([{ latest: "2026-01-10T00:00:00.000" }]), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify([{ record_id: "1" }]), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  };
  const contract = {
    id: "field-case",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["record_id", "data_current_as_of"],
    max_stale_days: 7,
    freshness_contract: {
      mode: "periodic",
      max_stale_days: 7,
      clock_basis: "publisher_updated",
      publisher_vintage_field: "data_current_as_of",
    },
  };
  const error = await verifySocrata(contract).catch((reason) => reason);
  assert.equal(error.finding.publisher_clock_basis, "data_current_as_of");
  assert.equal(error.finding.publisher_updated_at, "2026-01-10T00:00:00.000Z");
  assert.notEqual(error.finding.publisher_updated_at, new Date(rowsUpdatedAt * 1000).toISOString());
  assert.ok(requested.some((url) => url.includes("max%28data_current_as_of%29")));
});

test("a stable-reference pin gates on the publisher republishing, not on elapsed days", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const pinned = Date.UTC(2024, 3, 10, 10, 0, 5);
  const contract = {
    id: "field-case",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["record_id"],
    max_stale_days: 7,
    freshness_contract: {
      mode: "periodic",
      max_stale_days: 7,
      clock_basis: "publisher_updated",
      stable_reference: {
        publisher_updated_at: "2024-04-10T10:00:05Z",
        retained_vintage_at: "2024-04-10T10:00:05Z",
        observed_on: "2026-09-07",
        method: "pin the publisher stamp",
        evidence: "unchanged since publication",
        recheck: "re-acquire and re-pin",
      },
    },
  };

  globalThis.fetch = async (url) => (String(url).includes("/api/views/")
    ? socrataMetadata({ rowsUpdatedAt: pinned / 1000 })
    : new Response(JSON.stringify([{ record_id: "1" }]), { status: 200, headers: { "Content-Type": "application/json" } }));
  const detail = await verifySocrata(contract);
  assert.match(detail, /stable reference unchanged at 2024-04-10/);

  globalThis.fetch = async (url) => (String(url).includes("/api/views/")
    ? socrataMetadata({ rowsUpdatedAt: Date.UTC(2026, 8, 1) / 1000 })
    : new Response(JSON.stringify([{ record_id: "1" }]), { status: 200, headers: { "Content-Type": "application/json" } }));
  await assert.rejects(verifySocrata(contract), /publisher republished .*re-acquire the retained snapshot/s);
});

test("the live monitor affirms an unchanged GeoJSON republish and still files genuine geometry drift", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const retainedRows = [
    { district: "MN01", districtcode: "1", objectid: "10", multipolygon: { type: "MultiPolygon", coordinates: [[[1]]] } },
    { district: "MN02", districtcode: "2", objectid: "20", multipolygon: { type: "MultiPolygon", coordinates: [[[2]]] } },
  ];
  const contract = {
    id: "field-case",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["district", "districtcode", "objectid", "multipolygon"],
    freshness_contract: {
      mode: "periodic",
      clock_basis: "publisher_updated",
      stable_reference: {
        publisher_updated_at: "2026-09-13T10:00:00Z",
        retained_vintage_at: "2026-09-13T10:00:00Z",
        observed_on: "2026-09-13",
        method: "pin the publisher stamp",
        evidence: "retained rows",
        recheck: "re-acquire and compare",
      },
      republish_content_check: { mode: "content_digest" },
    },
  };
  const retainedReceipt = {
    content_digest: {
      schema: "cityscroll.source_content_digest.v1",
      algorithm: "sha256",
      digest: contentDigest(retainedRows, contract.required_fields),
    },
  };
  const metadata = (rowsUpdatedAt) => socrataMetadata({
    rowsUpdatedAt: rowsUpdatedAt / 1000,
    fields: contract.required_fields,
  });
  let observation;
  globalThis.fetch = async (url) => String(url).includes("/api/views/")
    ? metadata(Date.UTC(2026, 8, 14, 10))
    : new Response(JSON.stringify({ type: "FeatureCollection", features: retainedRows.map((properties) => ({ type: "Feature", properties })) }), { status: 200, headers: { "Content-Type": "application/geo+json" } });
  const affirmed = await verifySocrata(contract, { retainedReceipt, onObservation: (value) => { observation = value; } });
  assert.match(affirmed, /republished, content unchanged/);
  assert.deepEqual(observation, {
    publisher_clock_basis: "rowsUpdatedAt",
    publisher_updated_at: "2026-09-14T10:00:00.000Z",
    status: "affirmed",
    content_digest: contentDigest(retainedRows, contract.required_fields),
    stable_reference: {
      publisher_updated_at: "2026-09-14T10:00:00.000Z",
      retained_vintage_at: "2026-09-14T10:00:00.000Z",
      observed_on: "2026-09-14",
    },
  });

  const changedRows = structuredClone(retainedRows);
  changedRows[1].district = "MN99";
  globalThis.fetch = async (url) => String(url).includes("/api/views/")
    ? metadata(Date.UTC(2026, 8, 14, 10))
    : new Response(JSON.stringify({ type: "FeatureCollection", features: changedRows.map((properties) => ({ type: "Feature", properties })) }), { status: 200, headers: { "Content-Type": "application/geo+json" } });
  await assert.rejects(verifySocrata(contract, { retainedReceipt }), /publisher republished .*re-acquire the retained snapshot/);
});

test("an unchanged republish affirms when the retained digest is loaded from artifact_path", async (t) => {
  // Reproduces the live monitor path: receipt comes from artifact_path on disk,
  // not from an injected retainedReceipt option. A missing ROOT made that read
  // fail open and classify identical geometry republishes as drift.
  const originalFetch = globalThis.fetch;
  const receiptRel = "test/fixtures/source_contracts/unchanged_republish_receipt.json";
  const receiptAbs = join(dirname(fileURLToPath(import.meta.url)), "fixtures/source_contracts/unchanged_republish_receipt.json");
  const retainedRows = [
    { district: "MN01", districtcode: "1", objectid: "10", multipolygon: { type: "MultiPolygon", coordinates: [[[1]]] } },
    { district: "MN02", districtcode: "2", objectid: "20", multipolygon: { type: "MultiPolygon", coordinates: [[[2]]] } },
  ];
  const contract = {
    id: "field-case",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["district", "districtcode", "objectid", "multipolygon"],
    freshness_contract: {
      mode: "periodic",
      clock_basis: "publisher_updated",
      stable_reference: {
        publisher_updated_at: "2026-09-15T10:18:58Z",
        retained_vintage_at: "2026-09-15T10:18:58Z",
        observed_on: "2026-09-15",
        method: "pin the publisher stamp",
        evidence: "retained rows",
        recheck: "re-acquire and compare",
      },
      republish_content_check: { mode: "content_digest", artifact_path: receiptRel },
    },
  };
  mkdirSync(dirname(receiptAbs), { recursive: true });
  writeFileSync(receiptAbs, `${JSON.stringify({
    content_digest: {
      schema: "cityscroll.source_content_digest.v1",
      algorithm: "sha256",
      digest: contentDigest(retainedRows, contract.required_fields),
    },
  }, null, 2)}\n`);
  t.after(() => {
    globalThis.fetch = originalFetch;
    try { unlinkSync(receiptAbs); } catch { /* test cleanup */ }
  });
  const metadata = (rowsUpdatedAt) => socrataMetadata({
    rowsUpdatedAt: rowsUpdatedAt / 1000,
    fields: contract.required_fields,
  });
  let observation;
  globalThis.fetch = async (url) => String(url).includes("/api/views/")
    ? metadata(Date.UTC(2026, 8, 16, 10, 6, 14))
    : new Response(JSON.stringify({
      type: "FeatureCollection",
      features: retainedRows.map((properties) => ({ type: "Feature", properties })),
    }), { status: 200, headers: { "Content-Type": "application/geo+json" } });
  const affirmed = await verifySocrata(contract, { onObservation: (value) => { observation = value; } });
  assert.match(affirmed, /republished, content unchanged at 2026-09-16/);
  assert.equal(observation?.status, "affirmed");
  assert.equal(observation?.stable_reference?.observed_on, "2026-09-16");
  assert.equal(observation?.content_digest, contentDigest(retainedRows, contract.required_fields));
});

test("the BID contract pins the retained vintage its receipt actually holds", () => {
  const registry = loadSourceContracts();
  const bid = registry.contracts.find((row) => row.id === "business-improvement-district-boundaries");
  const pin = bid.freshness_contract.stable_reference;
  assert.equal(pin.publisher_updated_at, pin.retained_vintage_at);
  // The retained receipt states the same publisher instant the contract pins.
  const receipt = JSON.parse(readFileSync(
    new URL("../data/geography/receipts/business_improvement_district/2024-10-08.json", import.meta.url),
    "utf8",
  ));
  assert.equal(Date.parse(pin.publisher_updated_at), Date.parse(receipt.source.publisher_updated_at));
  assert.match(receipt.source.sha256, /^[a-f0-9]{64}$/);
  assert.ok(pin.evidence.includes(receipt.source.sha256), "pin evidence names the retained acquisition hash");
  // The republish check reads that same receipt, whose digest covers exactly
  // the required fields the live monitor digests.
  assert.equal(bid.freshness_contract.republish_content_check.artifact_path, "data/geography/receipts/business_improvement_district/2024-10-08.json");
  assert.deepEqual(receipt.content_digest.required_fields, bid.required_fields);
  assert.ok(/^[a-f0-9]{64}$/.test(receipt.content_digest.digest));
  assert.ok(pin.evidence.includes(receipt.content_digest.digest), "pin evidence names the retained content digest");
  // The declaration is a retained vintage, not a raised limit: the day bound
  // stays where it was, and the builder still gates the pinned stamp.
  assert.equal(bid.max_stale_days, 730);
  assert.equal(bid.freshness_contract.max_stale_days, 730);
  const builder = readFileSync(new URL("../tools/build_civic_geography.mjs", import.meta.url), "utf8");
  assert.match(builder, /source_updated_at: "2024-10-08T15:54:16\.000Z"/);

  const drifted = structuredClone(registry);
  const target = drifted.contracts.find((row) => row.id === "business-improvement-district-boundaries");
  target.freshness_contract.stable_reference.retained_vintage_at = "2026-01-01T00:00:00Z";
  assert.deepEqual(
    validateSourceContracts(drifted).filter((error) => error.includes("stable_reference")),
    ["business-improvement-district-boundaries: stable_reference pins a publisher vintage we do not retain"],
  );
});

test("a retained-vintage BID source still alerts when the publisher republishes or stops verifying", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const pinned = Date.UTC(2024, 9, 8, 15, 54, 16);
  // Features shaped like the live Socrata GeoJSON export: the legacy the_geom
  // column arrives as the feature geometry, not as a property.
  const retainedFeatures = [
    { type: "Feature", properties: { objectid_2: "2", f_all_bids: "125th Street", f_all_bi_2: "125th Street" }, geometry: { type: "MultiPolygon", coordinates: [[[1, 1]]] } },
    { type: "Feature", properties: { objectid_2: "3", f_all_bids: "161st Street", f_all_bi_2: "161st Street" }, geometry: { type: "MultiPolygon", coordinates: [[[2, 2]]] } },
  ];
  const contract = {
    id: "bid-field-case",
    domain: "https://data.example.gov",
    dataset_id: "aaaa-bbbb",
    required_fields: ["the_geom", "objectid_2", "f_all_bids", "f_all_bi_2"],
    max_stale_days: 730,
    freshness_contract: {
      mode: "periodic",
      max_stale_days: 730,
      clock_basis: "publisher_updated",
      stable_reference: {
        publisher_updated_at: "2024-10-08T15:54:16.000Z",
        retained_vintage_at: "2024-10-08T15:54:16.000Z",
        observed_on: "2026-10-15",
        method: "pin the publisher stamp",
        evidence: "retained rows",
        recheck: "re-acquire and compare",
      },
      republish_content_check: { mode: "content_digest" },
    },
  };
  const retainedReceipt = {
    content_digest: {
      schema: "cityscroll.source_content_digest.v1",
      algorithm: "sha256",
      digest: contentDigest(retainedFeatures, contract.required_fields),
    },
  };
  const metadata = (rowsUpdatedAt) => socrataMetadata({
    rowsUpdatedAt: rowsUpdatedAt / 1000,
    fields: contract.required_fields,
  });
  const geojson = (features) => new Response(JSON.stringify({ type: "FeatureCollection", features }), {
    status: 200, headers: { "Content-Type": "application/geo+json" },
  });
  const sampleRow = new Response(JSON.stringify([{ objectid_2: "2" }]), {
    status: 200, headers: { "Content-Type": "application/json" },
  });
  const publisher = (at, features) => async (url) => {
    const target = String(url);
    if (target.includes("/api/views/")) return metadata(at);
    if (target.includes(".geojson")) return geojson(features);
    return sampleRow;
  };

  // Pin still holds: retained, verified unchanged — read as retained, not fresh.
  globalThis.fetch = publisher(pinned, retainedFeatures);
  assert.match(await verifySocrata(contract, { retainedReceipt }), /stable reference unchanged at 2024-10-08/);

  // Publisher stamp moved but the geometry is byte-for-byte the same content:
  // affirmed as an unchanged republish, never as a failure.
  let observation;
  globalThis.fetch = publisher(Date.UTC(2026, 9, 15, 12), retainedFeatures);
  const affirmed = await verifySocrata(contract, { retainedReceipt, onObservation: (value) => { observation = value; } });
  assert.match(affirmed, /republished, content unchanged at 2026-10-15/);
  assert.equal(observation.status, "affirmed");
  assert.equal(observation.content_digest, retainedReceipt.content_digest.digest);

  // Publisher stamp moved and the geometry genuinely changed: still alerts.
  const redrawn = structuredClone(retainedFeatures);
  redrawn[1].geometry.coordinates = [[[9, 9]]];
  globalThis.fetch = publisher(Date.UTC(2026, 9, 15, 12), redrawn);
  await assert.rejects(verifySocrata(contract, { retainedReceipt }), /publisher republished .*re-acquire the retained snapshot/);

  // The dataset stops verifying (metadata gone): still alerts.
  globalThis.fetch = async () => new Response("gone", { status: 404 });
  await assert.rejects(verifySocrata(contract, { retainedReceipt }), /metadata HTTP 404/);
});

test("the content digest covers legacy the_geom geometry moved onto the feature", () => {
  const fields = ["the_geom", "objectid_2", "f_all_bids", "f_all_bi_2"];
  const feature = {
    type: "Feature",
    properties: { objectid_2: "2", f_all_bids: "125th Street", f_all_bi_2: "125th Street" },
    geometry: { type: "MultiPolygon", coordinates: [[[1, 1]]] },
  };
  const redrawn = structuredClone(feature);
  redrawn.geometry.coordinates = [[[9, 9]]];
  assert.notEqual(
    contentDigest([feature], fields),
    contentDigest([redrawn], fields),
    "a geometry-only change must move the digest",
  );
  const reordered = {
    geometry: feature.geometry,
    type: "Feature",
    properties: { f_all_bi_2: "125th Street", f_all_bids: "125th Street", objectid_2: "2" },
  };
  assert.equal(contentDigest([feature], fields), contentDigest([reordered], fields));
});

test("a stable-reference pin must name a publisher vintage we actually retain", () => {
  const registry = loadSourceContracts();
  const dsny = registry.contracts.find((row) => row.id === "dsny-district-boundaries");
  const pin = dsny.freshness_contract.stable_reference;
  assert.equal(pin.publisher_updated_at, pin.retained_vintage_at);
  // The retained geometry states the same publisher instant the contract pins.
  const geography = readFileSync(new URL("../site/civic_geography_registry.mjs", import.meta.url), "utf8");
  assert.ok(geography.includes("dsny-district-boundaries"));
  const retained = readFileSync(new URL("../tools/build_civic_geography.mjs", import.meta.url), "utf8");
  assert.match(retained, /source_updated_at: "2026-09-16T10:06:14\.000Z"/);
  assert.equal(Date.parse(pin.publisher_updated_at), Date.parse("2026-09-16T10:06:14.000Z"));

  const drifted = structuredClone(registry);
  const target = drifted.contracts.find((row) => row.id === "dsny-district-boundaries");
  target.freshness_contract.stable_reference.retained_vintage_at = "2026-09-07T00:00:00Z";
  assert.deepEqual(
    validateSourceContracts(drifted).filter((error) => error.includes("stable_reference")),
    ["dsny-district-boundaries: stable_reference pins a publisher vintage we do not retain"],
  );
});

test("the exam contract reads the same publisher field and limit its builder ingests", () => {
  const registry = loadSourceContracts();
  const contract = registry.contracts.find((row) => row.id === "annual-examination-schedule");
  const field = contract.freshness_contract.publisher_vintage_field;
  assert.equal(field, "data_current_as_of");
  assert.ok(contract.required_fields.includes(field));

  // The builder that ingests this dataset gates the same column at the same
  // limit, so the two checks can no longer disagree about what "stale" means.
  const builder = readFileSync(new URL("../tools/build_staffing_exams.mjs", import.meta.url), "utf8");
  const annual = builder.slice(builder.indexOf('id: "dcas-annual-schedule"'));
  const limit = Number(annual.match(/stale_after_days: (\d+)/)[1]);
  assert.equal(limit, contract.max_stale_days);
  assert.equal(limit, contract.freshness_contract.max_stale_days);
  assert.equal(limit, contract.freshness_policy.limit_days);

  const retained = JSON.parse(readFileSync(new URL("../site/data/exam_sources/annual_schedule.json", import.meta.url), "utf8"));
  assert.equal(retained.source.stale_after_days, limit);
});

test("the annual exam schedule freshness limit records its measured republication intervals", () => {
  const registry = loadSourceContracts();
  const contract = registry.contracts.find((row) => row.id === "annual-examination-schedule");
  assert.equal(contract.max_stale_days, 500);
  assert.equal(contract.freshness_policy.limit_days, 500);
  assert.equal(contract.freshness_contract.max_stale_days, 500);
  assert.equal(contract.freshness_contract.serving_max_age_days, 500);
  assert.equal(freshnessLimit(contract), 500);
  assert.match(
    contract.freshness_policy.derivation,
    /427-day longest observed republication interval \+ 73-day margin = 500-day limit/,
  );
  assert.match(contract.freshness_policy.evidence, /annual_schedule_history\.json/);
  assert.match(contract.freshness_policy.evidence, /2023-01-04/);
  assert.match(contract.freshness_policy.evidence, /2026-07-22/);
  assert.match(contract.publisher_cadence, /116-427 days between publisher updates/);
  // The cited intervals come from the retained revision history, and the
  // longest observed gap is exactly what the limit must cover with margin.
  const history = JSON.parse(
    readFileSync(new URL("../site/data/exam_sources/annual_schedule_history.json", import.meta.url), "utf8"),
  );
  const stamps = [...new Set(history.records
    .map((row) => row.data_current_as_of)
    .filter(Boolean))].sort();
  const gaps = stamps.slice(1).map((stamp, index) =>
    (Date.parse(`${stamp}T00:00:00Z`) - Date.parse(`${stamps[index]}T00:00:00Z`)) / 86_400_000);
  assert.equal(stamps.length, 6);
  assert.equal(Math.max(...gaps), 427);
  assert.equal(contract.freshness_policy.observed_metadata_lag_days, Math.max(...gaps));
});

test("as-needed Council and CFB publication limits record their distinct cadence rationale", () => {
  const registry = loadSourceContracts();
  for (const [id, servingLimit, rationale] of [
    ["nyc-council-members", 90, /annual publication-review bound within multi-year Council terms/],
    ["cfb-campaign-contributions", 30, /one January\/July filing year \(two semiannual reporting periods\)/],
  ]) {
    const contract = registry.contracts.find((row) => row.id === id);
    assert.equal(contract.max_stale_days, 365, id);
    assert.equal(contract.freshness_policy.limit_days, 365, id);
    assert.equal(contract.freshness_contract.max_stale_days, 365, id);
    assert.equal(freshnessLimit(contract), 365, id);
    assert.equal(contract.freshness_contract.serving_max_age_days, servingLimit, id);
    assert.equal(contract.freshness_contract.mode, "periodic", id);
    assert.equal(contract.status, "live", id);
    assert.match(contract.freshness_policy.derivation, rationale, id);
    assert.match(contract.freshness_policy.derivation, /policy choice, not a measured annual cadence or a publisher guarantee/, id);
    assert.match(contract.freshness_policy.evidence, /Update Frequency As needed and Automation No/, id);
    assert.ok(contract.freshness_policy.evidence.includes(`/api/views/${contract.dataset_id}.json`), id);
    assert.match(contract.freshness_policy.evidence, /exposes only the current revision/, id);
    assert.equal(contract.freshness_policy.observed_on, "2026-09-09", id);
    const reference = contract.freshness_contract.retained_vintage;
    assert.ok(reference.artifact_path.startsWith("site/data/"), id);
    assert.ok(readRetainedVintage(reference).at, id);
  }
});

test("as-needed sources pass the next daily check but still fail beyond the annual bound", async (t) => {
  const registry = loadSourceContracts();
  let now = Date.parse("2026-09-10T10:23:00Z");
  t.mock.method(Date, "now", () => now);
  for (const [id, published] of [
    ["nyc-council-members", "2026-04-10T18:00:29Z"],
    ["cfb-campaign-contributions", "2025-12-19T15:24:13Z"],
  ]) {
    const contract = registry.contracts.find((row) => row.id === id);
    const publisherAt = Date.parse(published);
    t.mock.method(globalThis, "fetch", async (url) => String(url).includes("/api/views/")
      ? socrataMetadata({ rowsUpdatedAt: publisherAt / 1000, fields: contract.required_fields })
      : new Response(JSON.stringify([{ [contract.required_fields[0]]: "sample" }]), { status: 200 }));
    now = Date.parse("2026-09-10T10:23:00Z");
    assert.match(await verifySocrata(contract), /d old \(rowsUpdatedAt\)/, id);
    now = publisherAt + 365 * 86_400_000;
    assert.match(await verifySocrata(contract), /365d old/, id);
    now += 1;
    await assert.rejects(verifySocrata(contract), (error) => {
      assert.equal(error.finding.source_contract_id, id);
      assert.equal(error.finding.limit_days, 365);
      assert.equal(error.finding.publisher_updated_at, new Date(publisherAt).toISOString());
      return true;
    });
  }
});

test("event-driven sources pass at their measured publisher clocks but still fail beyond the recalibrated bound", async (t) => {
  const registry = loadSourceContracts();
  let now = Date.parse("2026-11-03T10:23:00Z");
  t.mock.method(Date, "now", () => now);
  for (const [id, published, limitDays, clockField = "rowsUpdatedAt"] of [
    ["dcas-vehicle-auction-list", "2026-10-07T14:37:04Z", 120],
    ["mandatory-inclusionary-housing", "2026-05-18T20:26:30Z", 365],
    ["annual-examination-schedule", "2026-07-22T00:00:00Z", 500, "data_current_as_of"],
  ]) {
    const contract = registry.contracts.find((row) => row.id === id);
    const publisherAt = Date.parse(published);
    t.mock.method(globalThis, "fetch", async (url) => {
      if (String(url).includes("/api/views/")) {
        return socrataMetadata({ rowsUpdatedAt: publisherAt / 1000, fields: contract.required_fields });
      }
      if (String(url).includes("%24select=max%28")) {
        // Socrata floating timestamps carry no zone; the registry reads them as UTC.
        return new Response(JSON.stringify([{ latest: `${published.slice(0, 10)}T00:00:00.000` }]), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([{ [contract.required_fields[0]]: "sample" }]), { status: 200 });
    });
    // The publisher clocks measured on 2026-11-03 (27, 169, and 104 days old)
    // are inside the recalibrated limits, so the daily contract check passes
    // and the scheduled monitor closes the drift findings it opened.
    assert.match(await verifySocrata(contract), new RegExp(`d old \\(${clockField}\\)`), id);
    // Genuine staleness is still detected the moment the publisher clock
    // crosses the recalibrated bound.
    now = publisherAt + limitDays * 86_400_000 + 1;
    await assert.rejects(verifySocrata(contract), (error) => {
      assert.equal(error.finding.source_contract_id, id);
      assert.equal(error.finding.limit_days, limitDays);
      assert.equal(error.finding.publisher_updated_at, new Date(publisherAt).toISOString());
      return true;
    });
    now = Date.parse("2026-11-03T10:23:00Z");
  }
});

function csvResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/csv", ...headers },
  });
}

test("csv live verifier checks declared columns, a sample row, and publisher freshness", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let now = Date.parse("2026-11-13T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const contract = {
    id: "csv-field-case",
    kind: "csv",
    endpoint: "https://publisher.example/eo.csv",
    required_fields: ["EIN", "NAME"],
    max_stale_days: 30,
    freshness_contract: { mode: "periodic", max_stale_days: 30, clock_basis: "checked_acquired" },
  };
  const freshHeader = { "Last-Modified": "Mon, 09 Nov 2026 05:11:37 GMT" };
  globalThis.fetch = async () => csvResponse('EIN,NAME,CITY\n"12","Smith, Jr","New York"\n', { headers: freshHeader });
  let observation = null;
  const detail = await verifyCsv(contract, { onObservation: (value) => { observation = value; } });
  assert.match(detail, /csv · 3 columns · sample row · \d+d old \(Last-Modified\)/);
  assert.equal(observation.publisher_clock_basis, "Last-Modified");
  assert.equal(observation.publisher_updated_at, "2026-11-09T05:11:37.000Z");

  globalThis.fetch = async () => csvResponse("EIN,CITY\n12,New York\n", { headers: freshHeader });
  await assert.rejects(verifyCsv(contract), /missing fields NAME/);

  globalThis.fetch = async () => csvResponse("EIN,NAME\n", { headers: freshHeader });
  await assert.rejects(verifyCsv(contract), /no parsable sample row/);

  globalThis.fetch = async () => new Response("<html><body>gone</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
  await assert.rejects(verifyCsv(contract), /returned text\/html/);

  globalThis.fetch = async () => csvResponse("nope", { status: 404 });
  await assert.rejects(verifyCsv(contract), /csv endpoint HTTP 404/);

  globalThis.fetch = async () => csvResponse("EIN,NAME\n12,Org\n", {
    headers: { "Last-Modified": "Tue, 01 Sep 2026 00:00:00 GMT" },
  });
  const stale = await verifyCsv(contract).catch((error) => error);
  assert.match(stale.message, /csv is stale \(publisher Last-Modified 2026-09-01/);
  assert.equal(stale.finding.classification, "stale");
  assert.equal(stale.finding.publisher_clock_basis, "Last-Modified");
  assert.equal(stale.finding.limit_days, 30);
  assert.equal(stale.finding.publisher_updated_at, "2026-09-01T00:00:00.000Z");

  globalThis.fetch = async () => csvResponse("EIN,NAME\n12,Org\n");
  const undeclaredClock = await verifyCsv(contract);
  assert.match(undeclaredClock, /publisher freshness not published/);

  globalThis.fetch = async () => csvResponse("EIN,NAME\n12,Org", { headers: freshHeader });
  assert.match(await verifyCsv(contract), /sample row · \d+d old \(Last-Modified\)/);

  const publisherClock = {
    ...contract,
    freshness_contract: { mode: "periodic", max_stale_days: 30, clock_basis: "publisher_updated" },
  };
  globalThis.fetch = async () => csvResponse("EIN,NAME\n12,Org\n");
  await assert.rejects(verifyCsv(publisherClock), /no Last-Modified freshness timestamp/);

  let pulled = 0;
  let cancelled = false;
  const encoder = new TextEncoder();
  const prefix = encoder.encode("EIN,NAME\n12,Org\n");
  const chunk = encoder.encode("x".repeat(64 * 1024));
  const stream = new ReadableStream({
    pull(controller) {
      if (pulled === 0) {
        controller.enqueue(prefix);
        pulled += prefix.byteLength;
        return;
      }
      if (cancelled || pulled > 8 * 1024 * 1024) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
      pulled += chunk.byteLength;
    },
    cancel() { cancelled = true; },
  });
  globalThis.fetch = async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/csv", ...freshHeader } });
  assert.match(await verifyCsv(contract), /sample row/);
  assert.equal(cancelled, true);
  assert.ok(pulled < 512 * 1024, `bounded sample pulled ${pulled} bytes`);
});

test("every csv source contract is checked by the csv live verifier", async (t) => {
  const registry = loadSourceContracts();
  const fixtures = loadSourceContractFixtures();
  const csvs = registry.contracts.filter((contract) => contract.kind === "csv");
  assert.ok(csvs.length >= 1);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const now = Date.parse("2026-11-13T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  for (const contract of csvs) {
    const fixture = fixtures.sources.find((row) => row.id === contract.id);
    assert.equal(fixture.response_type, "text/csv");
    assert.ok(Array.isArray(fixture.headers) && fixture.headers.length > 0);
    for (const field of contract.required_fields) {
      assert.ok(fixture.headers.includes(field), `${contract.id} fixture header lacks ${field}`);
    }
    const body = `${fixture.headers.join(",")}\n${fixture.headers.map((_, index) => `v${index}`).join(",")}\n`;
    globalThis.fetch = async (url) => {
      assert.equal(String(url), contract.endpoint);
      return csvResponse(body, { headers: { "Last-Modified": "Thu, 12 Nov 2026 00:00:00 GMT" } });
    };
    const detail = await verifyLiveContract(contract);
    assert.match(detail, /csv · \d+ columns · sample row · \d+d old \(Last-Modified\)/, contract.id);
    assert.doesNotMatch(detail, /no live verifier/);
  }
});

test("Checkbook connection errors in HTTP 200 bodies use the outage path and disclose no diagnostics", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const contract = loadSourceContracts().contracts.find(({ id }) => id === "checkbook-contracts");
  globalThis.fetch = async () => new Response("SQLSTATE[08006] [7] could not connect to server: Connection refused\nprivate diagnostics");
  await assert.rejects(verifyCheckbook(contract), {
    message: "checkbook-contracts: upstream_unavailable database connection failed",
  });
  for (const body of ["<result>error</result>", "<result>success</result>", "SQLSTATE[42000] invalid field"]) {
    globalThis.fetch = async () => new Response(body);
    await assert.rejects(verifyCheckbook(contract), /not a successful tabular XML result/);
  }
});

test("Checkbook registrations are unordered and a bounded sample cannot establish a publisher outage", async (t) => {
  const contract = loadSourceContracts().contracts.find((c) => c.id === "checkbook-contracts");
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let dates = ["2000-01-01", new Date().toISOString().slice(0, 10), "2001-01-01"];
  let request;
  let population = 101;
  globalThis.fetch = async (_, init) => {
    request = init.body;
    const rows = dates.map((day) => "<transaction>" + contract.required_fields.map((field) =>
      "<" + field + ">" + (field === "prime_contract_registration_date" ? day : "example") + "</" + field + ">"
    ).join("") + "</transaction>").join("");
    return new Response(`<response><result>success</result><record_count>${population}</record_count>${rows}</response>`);
  };
  assert.equal(await verifyCheckbook(contract), "Contracts");
  assert.match(request, /<max_records>100<\/max_records>/);
  dates = Array(100).fill("2000-01-01");
  await assert.rejects(verifyCheckbook(contract), /freshness undetermined/);
  dates = ["2000-01-01", "2001-01-01"];
  population = dates.length;
  await assert.rejects(verifyCheckbook(contract), (error) => {
    assert.equal(error.finding.publisher_updated_at, "2001-01-01T00:00:00.000Z");
    assert.equal(error.finding.stale_side, "unknown");
    assert.match(error.message, /bounded sample/);
    return true;
  });
  dates = ["unreadable"];
  await assert.rejects(verifyCheckbook(contract), /registration freshness date/);
});

test("Checkbook retries a contradictory empty registration page once with a fiscal-year bound", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const contract = loadSourceContracts().contracts.find(({ id }) => id === "checkbook-contracts");
  const requests = [];
  const empty = "<response><status><result>success</result><messages><message><code>1</code></message></messages></status><record_count>5924076</record_count></response>";
  const today = new Date().toISOString().slice(0, 10);
  const row = contract.required_fields.map((key) => `<${key}>${today}</${key}>`).join("");
  globalThis.fetch = async (_, { body }) => {
    requests.push(body);
    return new Response(requests.length === 2
      ? `<response><result>success</result><transaction>${row}</transaction></response>` : empty);
  };
  assert.equal(await verifyCheckbook(contract), "Contracts");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[0], /fiscal_year/);
  assert.match(requests[1], /<name>fiscal_year<\/name><type>value<\/type><value>\d{4}<\/value>/);
  await assert.rejects(verifyCheckbook(contract), /upstream_unavailable/);
  assert.equal(requests.length, 4);
});
