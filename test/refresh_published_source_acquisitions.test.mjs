import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadSourceContracts } from "../tools/source_contracts.mjs";
import { advanceServedSbsPin, PIN_SCHEMA } from "../tools/hydrate_org_entity_geo_release.mjs";
import { buildDirectory, MANIFEST_PATH, SBS_MIN_ROWS } from "../warehouse/lib/sbs_certified_business_directory.mjs";
import {
  acquisitionPreparationFailure,
  preparePublishedSourceAcquisitions,
} from "../tools/refresh_published_source_acquisitions.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_ID = "nycha-awarded-contracts";
const FETCHED_AT = "2026-12-22T05:24:37.041Z";
const NOW = "2026-12-22T10:30:00.000Z";
const RELEASE = "contracts-nycha-awarded-contracts@20261222T000000Z-d0ff2994b683";
const YEAR_SHA = "d0ff2994b683".padEnd(64, "0");

test("a due fenced OATH release is rebuilt by the meetings cohort and skipped by the catalog pass", async () => {
  const registry = loadSourceContracts();
  const artifact = registry.first_class_artifacts.find(({ id }) => id === "oath-trial-calendar");
  const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const previous = "2026-12-10T22:52:49.134Z";
  const sourceRev = "1bbe551aa6fa".padEnd(64, "0");
  const makeOathPayload = (checkedAt, fetchStatus) => ({
    schema: "cityscroll.oath_trial_calendar.v1",
    source_revision: sourceRev,
    generated_at: checkedAt,
    records: [{
      source_receipt: {
        source_id: "oath-trial-calendar",
        status: "ok",
        fetch_status: fetchStatus,
        bytes: 34105,
        source_revision: sourceRev,
        acquired_at: previous,
        checked_at: checkedAt,
        observed_at: checkedAt,
      },
    }],
  });
  const activePayload = JSON.stringify(makeOathPayload(previous, "snapshot"));
  const refreshedPayload = JSON.stringify(makeOathPayload(NOW, "not_modified"));
  const digest = (body) => createHash("sha256").update(body).digest("hex");
  let servedPlane = "r2-group-head";
  let servedBody = activePayload;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname.slice(1);
    if (pathname !== "data/oath_trial_calendar.json") return new Response(null, { status: 404 });
    return new Response(servedBody, {
      headers: {
        "x-cityscroll-data-plane": servedPlane,
        "x-cityscroll-data-release": "oath-trial-calendar@20261210T225249Z-489ae3045387",
        etag: '"' + digest(servedBody) + '"',
      },
    });
  };
  await withTempDir("served-oath-refresh", async (root) => {
    const outFile = join(root, artifact.public_artifact_path);
    let acquisitions = 0;
    const options = {
      root,
      now: NOW,
      registry,
      r2Registry,
      fetchImpl,
      run(_registry, { artifactIds }) {
        acquisitions += 1;
        assert.deepEqual(artifactIds, [artifact.id]);
        assert.equal(JSON.parse(readFileSync(outFile, "utf8")).generated_at, previous);
        writeFileSync(outFile, refreshedPayload);
        return { status: "succeeded", commands: [{ status: "succeeded" }] };
      },
    };
    const prepared = await preparePublishedSourceAcquisitions({ ...options, meetings: true });
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].source_contract_id, "oath-trial-calendar");
    assert.equal(prepared[0].status, "ready");
    assert.equal(prepared[0].receipt.observed_at, NOW);
    assert.equal(acquisitions, 1);

    // Catalog pass skips fenced OATH cleanly instead of failing against individual dataset pointers.
    const catalog = await preparePublishedSourceAcquisitions({ ...options, skipFencedOath: true });
    assert.equal(catalog.find(({ source_contract_id }) => source_contract_id === "oath-trial-calendar").status, "owned_by_other_publisher");
    assert.equal(acquisitions, 1);

    // Within cadence, meetings mode restores the active artifact without re-acquiring.
    servedBody = refreshedPayload;
    const withinCadence = await preparePublishedSourceAcquisitions({ ...options, meetings: true });
    assert.equal(withinCadence[0].status, "not_due");
    assert.equal(acquisitions, 1);

    // On individual r2 plane, meetings mode leaves ownership to the catalog pass.
    servedPlane = "r2";
    const unfenced = await preparePublishedSourceAcquisitions({ ...options, meetings: true });
    assert.equal(unfenced[0].status, "owned_by_other_publisher");
  });
});

test("a due fenced SBS release is rebuilt once and the pin follows the verified served generation", async () => {
  const artifact = loadSourceContracts().first_class_artifacts.find(({ id }) => id === "sbs-certified-businesses");
  const registry = loadSourceContracts();
  const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const previous = "2026-11-27T13:53:11.670Z";
  const rows = Array.from({ length: SBS_MIN_ROWS }, (_, index) => ({
    account_number: String(index + 1),
    vendor_formal_name: "Fixture Company",
    certification: index % 2 === 0 ? "MBE" : "WBE",
  }));
  const built = buildDirectory(rows, {
    collected_at: previous, rows_updated_at: previous, publisher_row_count: rows.length,
  });
  const digest = (body) => createHash("sha256").update(body).digest("hex");
  const release = "sbs-certified-businesses@previous";
  const nextRelease = "sbs-certified-businesses@next";
  const nextManifest = { ...built.manifest, collected_at: NOW };
  const oldManifest = built.files.get(MANIFEST_PATH);
  let servedRelease = release;
  let moveShard = false;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname.slice(1);
    const oldObject = path === "data/objects/" + digest(oldManifest);
    const body = oldObject ? oldManifest
      : path === MANIFEST_PATH && servedRelease === nextRelease ? JSON.stringify(nextManifest)
        : built.files.get(path);
    if (!body) return new Response(null, { status: 404 });
    return new Response(body, { headers: {
      "x-cityscroll-data-plane": "r2-group-head",
      "x-cityscroll-data-release": moveShard && path.endsWith("rows-000.json") ? release : servedRelease,
      etag: '"' + digest(body) + '"',
    } });
  };
  await withTempDir("served-sbs-refresh", async (root) => {
    const manifestFile = join(root, artifact.public_artifact_path);
    assert.equal(existsSync(manifestFile), false);
    let acquisitions = 0;
    const options = {
      root, now: NOW, registry, r2Registry, fetchImpl,
      run(_registry, { artifactIds }) {
        acquisitions += 1;
        assert.deepEqual(artifactIds, [artifact.id]);
        assert.equal(JSON.parse(readFileSync(manifestFile, "utf8")).collected_at, previous);
        writeFileSync(manifestFile, JSON.stringify(nextManifest));
        return { status: "succeeded", commands: [{ status: "succeeded" }] };
      },
    };
    const prepared = await preparePublishedSourceAcquisitions({ ...options, entityGeo: true });
    assert.equal(prepared[0].status, "ready");
    const catalog = await preparePublishedSourceAcquisitions({ ...options, skipFencedSbs: true });
    assert.equal(catalog.find(({ dataset_id }) => dataset_id === artifact.id).status, "owned_by_other_publisher");
    assert.equal(acquisitions, 1);

    const pinPath = join(root, "pin.json");
    const oldPin = JSON.stringify({ schema: PIN_SCHEMA, datasets: [{
      dataset_id: artifact.id,
      release_id: "previous",
      files: [{ path: artifact.public_artifact_path, sha256: digest(oldManifest), bytes: Buffer.byteLength(oldManifest) }],
    }] });
    writeFileSync(pinPath, oldPin);
    const pinOptions = { root, pinPath, fetchImpl };
    assert.equal(await advanceServedSbsPin(pinOptions), false, "a local rebuild alone cannot move the pin");
    servedRelease = nextRelease;
    moveShard = true;
    await assert.rejects(advanceServedSbsPin(pinOptions), /SBS release member is missing or moved/);
    assert.equal(readFileSync(pinPath, "utf8"), oldPin);
    moveShard = false;
    assert.equal(await advanceServedSbsPin(pinOptions), true);
    const [pin] = JSON.parse(readFileSync(pinPath, "utf8")).datasets;
    assert.equal(pin.release_id, "next");
    assert.equal(pin.files.length, built.files.size);
    assert.equal(pin.files[0].sha256, digest(JSON.stringify(nextManifest)));
    assert.equal(await advanceServedSbsPin(pinOptions), false, "verified pin adoption is idempotent");
    const withinCadence = await preparePublishedSourceAcquisitions({ ...options, entityGeo: true });
    assert.equal(withinCadence[0].status, "not_due");
    assert.equal(acquisitions, 1);
  });
});

test("a group-head-served active release is read", async () => {
  const payload = {
    schema: "cityscroll.nycha_awarded_contracts_snapshot.v1",
    count: 1,
    rows: [{}],
    feed: {
      state: "live",
      fetched_at: FETCHED_AT,
      years: [{ year: 2026, bytes: 12, sha256: YEAR_SHA }],
    },
  };
  const body = Buffer.from(JSON.stringify(payload));
  const digest = createHash("sha256").update(body).digest("hex");
  const canonical = loadSourceContracts();
  const ids = new Set(["nycha-awarded-contracts", "oath-trial-calendar", "sbs-certified-business-list"]);
  const registry = {
    contracts: canonical.contracts.filter(({ id }) => ids.has(id)),
    first_class_artifacts: canonical.first_class_artifacts.filter(({ source_contract_id }) => ids.has(source_contract_id)),
  };
  const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  await withTempDir("group-head-refresh-", async (root) => {
    const fetchImpl = async (url) => {
      const href = String(url);
      if (!href.endsWith("/data/nycha_awarded_contracts_snapshot.json")) {
        return new Response("missing", { status: 404 });
      }
      return new Response(body, {
        status: 200,
        headers: {
          "x-cityscroll-data-plane": "r2-group-head",
          "x-cityscroll-data-release": RELEASE,
          etag: `"${digest}"`,
        },
      });
    };
    const rows = await preparePublishedSourceAcquisitions({
      root,
      now: NOW,
      registry,
      r2Registry,
      fetchImpl,
      run: () => ({ status: "succeeded", commands: [] }),
    });
    const nycha = rows.find((row) => row.source_contract_id === SOURCE_ID);
    assert.equal(nycha.status, "not_due");
    assert.equal(nycha.active_release, RELEASE);
    assert.notEqual(nycha.status, "active_release_unreadable");
    assert.equal(acquisitionPreparationFailure([nycha]), null);
  });
});

test("active_release_unreadable fails the preparation step", async () => {
  const canonical = loadSourceContracts();
  const ids = new Set(["nycha-awarded-contracts", "oath-trial-calendar", "sbs-certified-business-list"]);
  const registry = {
    contracts: canonical.contracts.filter(({ id }) => ids.has(id)),
    first_class_artifacts: canonical.first_class_artifacts.filter(({ source_contract_id }) => ids.has(source_contract_id)),
  };
  const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  await withTempDir("unreadable-release-", async (root) => {
    const rows = await preparePublishedSourceAcquisitions({
      root,
      now: NOW,
      registry,
      r2Registry,
      fetchImpl: async () => new Response("missing", {
        status: 404,
        headers: { "x-cityscroll-data-plane": "r2-group-head" },
      }),
      run: () => { throw new Error("an unreadable release must not refresh"); },
    });
    assert.deepEqual(rows.map(({ status }) => status), [
      "active_release_unreadable",
      "active_release_unreadable",
      "active_release_unreadable",
    ]);
    const failure = acquisitionPreparationFailure(rows);
    assert.equal(failure.status, "active_release_unreadable");
  });
});
