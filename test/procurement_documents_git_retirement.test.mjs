// The bid documents are published to the data store by the scheduled refresh and
// are not committed to Git. A tracked copy only moved when someone delivered one
// by pull request, so every builder that read it derived committed output from a
// copy that aged. These tests hold the retirement in place: no tracked copy, no
// reader of one, and builders that name the release they read.
//
// Run: node --test test/procurement_documents_git_retirement.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  readR2DatasetRegistry,
  retiredDatasetReaders,
  retiredDatasetsGatedOnTrackedCopy,
} from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import { buildR2MigrationProgress } from "../tools/r2_migration_progress.mjs";
import { resolvePacketSiteDigests } from "../tools/build_batch_precompute_snapshots.mjs";
import { resolveProcurementDocuments } from "../tools/enrich_vendor_product_space.mjs";
import {
  PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA,
  applyPacketPdfSites,
} from "../tools/lib/open_notice_packet_pdf_site.mjs";
import {
  PROCUREMENT_DOCUMENTS_DATASET_ID,
  readServedProcurementDocuments,
} from "../tools/lib/served_procurement_documents.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATASET = "open-procurement-documents";
const RELEASE = "20261222T233000Z-0123456789ab";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function manifestBytes(overrides = {}) {
  return Buffer.from(`${JSON.stringify({
    schema: PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA,
    generated_at: "2026-12-22T23:30:00.000Z",
    subject_digests: {
      "notice:20260101001": {
        work_site_boroughs: ["Queens"],
        work_site_label: "Project location: 85-15 Main Street, Queens.",
        work_site_source_ref: "rfx-1#page=2",
      },
    },
    ...overrides,
  })}\n`);
}

function response(body, headers = {}, status = 200) {
  return {
    status,
    ok: status === 200,
    headers: new Map(Object.entries(headers)),
    arrayBuffer: async () => body,
  };
}

// A stand-in for the public origin: the channel path names the active release,
// and every published object is also readable by its digest.
function origin({ bytes = manifestBytes(), release = `${DATASET}@${RELEASE}`, plane = "r2" } = {}) {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    const { pathname } = new URL(url);
    if (pathname === "/data/procurement_documents.json") {
      return response(bytes, { "x-cityscroll-data-plane": plane, "x-cityscroll-data-release": release });
    }
    if (pathname === `/data/objects/${sha256(bytes)}`) {
      return response(bytes, { "x-cityscroll-data-plane": "r2" });
    }
    return response(Buffer.alloc(0), {}, 404);
  };
  return { fetchImpl, requested, bytes };
}

test("the bid documents are not committed to Git and nothing reads a tracked copy", () => {
  const registry = readR2DatasetRegistry(ROOT);
  const entry = registry.datasets.find((row) => row.dataset_id === DATASET);
  assert.equal(entry.git_commit, false);
  const tracked = execFileSync("git", ["-C", ROOT, "ls-files", "--", ...entry.paths], { encoding: "utf8" }).trim();
  assert.equal(tracked, "", "a tracked copy only moves when someone delivers it by pull request");
  const ignored = execFileSync(
    "git", ["-C", ROOT, "check-ignore", "site/data/procurement_documents.json", "site/data/procurement_documents/rfx-1.json"],
    { encoding: "utf8" },
  ).trim().split("\n");
  assert.equal(ignored.length, 2);

  const own = { ...registry, datasets: [entry] };
  assert.deepEqual(retiredDatasetReaders(own, { root: ROOT }), []);
  const contracts = JSON.parse(readFileSync(path.join(ROOT, "site/data/source_contracts.json"), "utf8"));
  const gated = retiredDatasetsGatedOnTrackedCopy(registry, contracts).filter((row) => row.dataset_id === DATASET);
  assert.deepEqual(gated, []);
  const artifact = contracts.first_class_artifacts.find((row) => row.id === DATASET);
  assert.equal(artifact.freshness_source, "served_release", "the freshness report reads the copy production serves");

  // What `node tools/r2_migration_progress.mjs` reports for it.
  const [progress] = buildR2MigrationProgress({
    r2Registry: own,
    sourceContracts: contracts,
    evaluateReaders: (simulated) => retiredDatasetReaders(simulated, { root: ROOT }),
    evaluateGates: retiredDatasetsGatedOnTrackedCopy,
  }).datasets;
  assert.equal(progress.stage, "fully_retired");
  assert.equal(progress.blocking_reader_count, 0);
  assert.equal(progress.blocking_gate_count, 0);
});

test("every dataset the scheduled optional refresh publishes is data-store-only", () => {
  // The scheduler's tests do not run in continuous integration. This is the
  // check that stops a catalog edit from handing it a dataset with two copies.
  const assets = readFileSync(path.join(ROOT, "ops/dagster/cityscroll_dagster/assets.py"), "utf8");
  const block = /OPTIONAL_REFRESH_DATASETS = \{([^}]*)\}/.exec(assets);
  assert.ok(block, "assets.py names the optional refresh datasets");
  const releaseIds = [...block[1].matchAll(/:\s*"([a-z0-9-]+)"/g)].map((match) => match[1]);
  assert.equal(releaseIds.length, 3);
  assert.ok(releaseIds.includes(DATASET));
  const registry = readR2DatasetRegistry(ROOT);
  for (const id of releaseIds) {
    const entry = registry.datasets.find((row) => row.dataset_id === id);
    assert.ok(entry, id);
    assert.equal(entry.git_commit, false, `${id} must not return to Git commits while the optional refresh publishes it`);
  }
});

test("a builder that writes a committed file from the documents is a reviewed release-recording reader", () => {
  const entry = readR2DatasetRegistry(ROOT).datasets.find((row) => row.dataset_id === DATASET);
  assert.deepEqual(entry.release_recording_reader_files, [
    "tools/build_batch_precompute_snapshots.mjs",
    "tools/enrich_vendor_product_space.mjs",
    "tools/lib/open_notice_packet_pdf_site.mjs",
    "tools/lib/served_procurement_documents.mjs",
  ]);
  assert.ok(entry.served_reader_files.includes("worker/src/lib/data_plane_production_head.mjs"));
  // The guard still reports a file that names the dataset without that review.
  const unreviewed = { ...entry, release_recording_reader_files: [] };
  const found = retiredDatasetReaders({ datasets: [unreviewed] }, { root: ROOT }).map((row) => row.reader);
  assert.ok(found.includes("tools/lib/served_procurement_documents.mjs"));
  for (const reader of found) assert.ok(entry.release_recording_reader_files.includes(reader), reader);
});

test("the served manifest is accepted only from the data store, with the release it names", async () => {
  const { fetchImpl, requested, bytes } = origin();
  const read = await readServedProcurementDocuments({ fetchImpl, origin: "https://example.test" });
  assert.equal(read.unavailableReason, null);
  assert.deepEqual(read.release, {
    dataset_id: PROCUREMENT_DOCUMENTS_DATASET_ID,
    release_id: RELEASE,
    manifest_sha256: sha256(bytes),
  });
  assert.equal(read.manifest.subject_digests["notice:20260101001"].work_site_boroughs[0], "Queens");
  assert.deepEqual(requested, ["https://example.test/data/procurement_documents.json"]);

  // A static mirror, another dataset's release or a failed read is not the release.
  const mirror = await readServedProcurementDocuments({ fetchImpl: origin({ plane: "" }).fetchImpl });
  assert.deepEqual(mirror, { manifest: null, release: null, unavailableReason: "procurement_documents_not_released" });
  const foreign = await readServedProcurementDocuments({
    fetchImpl: origin({ release: `open-notice-document-listings@${RELEASE}` }).fetchImpl,
  });
  assert.equal(foreign.unavailableReason, "procurement_documents_not_released");
  const down = await readServedProcurementDocuments({ fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal(down.unavailableReason, "procurement_documents_fetch_failed");
  const missing = await readServedProcurementDocuments({ fetchImpl: async () => response(Buffer.alloc(0), {}, 503) });
  assert.equal(missing.unavailableReason, "procurement_documents_fetch_failed");
  const broken = await readServedProcurementDocuments({ fetchImpl: origin({ bytes: Buffer.from("{not json") }).fetchImpl });
  assert.equal(broken.unavailableReason, "procurement_documents_invalid");
});

test("a recorded digest reads the same bytes again after the channel has moved on", async () => {
  const first = origin();
  const digest = sha256(first.bytes);
  // The channel now serves a later release; the recorded bytes stay addressable.
  const later = manifestBytes({ generated_at: "2026-12-23T11:30:00.000Z", subject_digests: {} });
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(new URL(url).pathname);
    if (String(url).endsWith(`/data/objects/${digest}`)) return response(first.bytes, { "x-cityscroll-data-plane": "r2" });
    return response(later, { "x-cityscroll-data-plane": "r2", "x-cityscroll-data-release": `${DATASET}@20261223T113000Z-ba9876543210` });
  };
  const pinned = await readServedProcurementDocuments({ fetchImpl, sha256: digest });
  assert.equal(pinned.unavailableReason, null);
  assert.equal(pinned.manifest.generated_at, "2026-12-22T23:30:00.000Z");
  assert.deepEqual(pinned.release, { dataset_id: DATASET, release_id: null, manifest_sha256: digest });
  assert.deepEqual(requested, [`/data/objects/${digest}`]);

  const tampered = await readServedProcurementDocuments({
    fetchImpl: async () => response(later, { "x-cityscroll-data-plane": "r2" }),
    sha256: digest,
  });
  assert.equal(tampered.unavailableReason, "procurement_documents_digest_mismatch");
  await assert.rejects(readServedProcurementDocuments({ fetchImpl, sha256: "not-a-digest" }), /sha256/);
});

test("the open-solicitation builder reads the served release and records which one", async () => {
  const { fetchImpl, bytes } = origin();
  const packet = await resolvePacketSiteDigests({ fetchImpl });
  assert.equal(packet.unavailableReason, null);
  assert.equal(packet.generatedAt, "2026-12-22T23:30:00.000Z");
  assert.deepEqual(packet.release, { dataset_id: DATASET, release_id: RELEASE, manifest_sha256: sha256(bytes) });

  const notices = [{ request_id: "20260101001", bidder_geography: { basis: "unspecified", boroughs: [] } }];
  const coverage = applyPacketPdfSites({ notices, coverage: {} }, packet).coverage.packet_pdf_site;
  assert.equal(coverage.state, "measured");
  assert.equal(coverage.release_id, RELEASE);
  assert.equal(coverage.manifest_sha256, sha256(bytes));
  assert.equal(coverage.contributed, 1);

  // Rebuilding from the recorded digest gives the same packet projection.
  const again = await resolvePacketSiteDigests({ fetchImpl, pinnedSha256: coverage.manifest_sha256 });
  const replay = applyPacketPdfSites({ notices, coverage: {} }, again);
  assert.deepEqual(replay.notices, applyPacketPdfSites({ notices, coverage: {} }, packet).notices);
  assert.equal(replay.coverage.packet_pdf_site.manifest_sha256, coverage.manifest_sha256);

  // An unreachable release publishes the notice-text projection and says why.
  const down = await resolvePacketSiteDigests({ fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal(down.subjectDigests, null);
  const unavailable = applyPacketPdfSites({ notices, coverage: {} }, down).coverage.packet_pdf_site;
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.unavailable_reason, "procurement_documents_fetch_failed");
  assert.equal(unavailable.release_id, null);
  assert.equal(unavailable.manifest_sha256, null);
});

test("a named local manifest is still read without a fetch, and its digest is recorded", async () => {
  await withTempDir("packet-site-local", async (dir) => {
    const file = path.join(dir, "procurement_documents.json");
    const bytes = manifestBytes();
    writeFileSync(file, bytes);
    const refuse = async () => { throw new Error("a local manifest must not fetch"); };
    const packet = await resolvePacketSiteDigests({ procurementDocumentsPath: file, fetchImpl: refuse });
    assert.equal(packet.unavailableReason, null);
    assert.deepEqual(packet.release, { dataset_id: DATASET, release_id: null, manifest_sha256: sha256(bytes) });
  });
});

test("the vendor product space reads the served release, or a named file, and fails when neither is there", async () => {
  const { fetchImpl, bytes } = origin();
  const served = await resolveProcurementDocuments({ fetchImpl });
  assert.equal(served.procurementDocuments.schema, PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA);
  assert.deepEqual(served.procurementDocumentsRelease, { dataset_id: DATASET, release_id: RELEASE, manifest_sha256: sha256(bytes) });

  await withTempDir("product-space-documents", async (dir) => {
    const file = path.join(dir, "procurement_documents.json");
    writeFileSync(file, bytes);
    const local = await resolveProcurementDocuments({
      documentsPath: file,
      fetchImpl: async () => { throw new Error("a local manifest must not fetch"); },
    });
    assert.deepEqual(local.procurementDocumentsRelease, { dataset_id: DATASET, release_id: null, manifest_sha256: sha256(bytes) });
  });

  // Hurdle evidence is never published as absent because a read failed.
  await assert.rejects(
    resolveProcurementDocuments({ fetchImpl: async () => { throw new Error("offline"); } }),
    /procurement_documents_fetch_failed/,
  );
});
