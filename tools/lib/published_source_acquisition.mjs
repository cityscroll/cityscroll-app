// The source builders already retain acquisition evidence inside these released
// payloads. Reading the active bytes keeps the proof and the source revision
// on the same release, including when a release is rolled back.
import { createHash } from "node:crypto";
import { SERVED_PATH_TARGETS } from "../../worker/src/lib/data_plane_production_head.mjs";
import { OATH_TRIAL_CALENDAR_SCHEMA } from "../../site/oath_trial_calendar.mjs";
import { SBS_SCHEMA } from "../../site/sbs_certified_business_lookup.mjs";
import { NYCHA_SNAPSHOT_SCHEMA } from "./nycha_awarded_contracts.mjs";

// Public artifact paths whose active bytes are served from a release-group
// member. The member id is read from SERVED_PATH_TARGETS so this table cannot
// name a dataset the Worker does not serve for that path.
const SERVED_MEMBER_PATH = Object.freeze({
  "nycha-awarded-contracts": "data/nycha_awarded_contracts_snapshot.json",
  "oath-trial-calendar": "data/oath_trial_calendar.json",
  "sbs-certified-business-list": "data/sbs_certified_businesses.json",
});

function servedMemberDatasetId(sourceId) {
  const datasetId = SERVED_PATH_TARGETS[SERVED_MEMBER_PATH[sourceId]]?.datasetId;
  if (!datasetId) throw new Error(`served path target missing for ${sourceId}`);
  return datasetId;
}

export const PUBLISHED_ACQUISITION_SOURCES = Object.freeze({
  "nycha-awarded-contracts": {
    artifactId: "contracts-nycha-awarded-contracts",
    datasetId: "nycha-awarded-contracts-snapshot",
    groupDatasetId: servedMemberDatasetId("nycha-awarded-contracts"),
  },
  "oath-trial-calendar": {
    artifactId: "oath-trial-calendar",
    datasetId: "oath-trial-calendar",
    groupDatasetId: servedMemberDatasetId("oath-trial-calendar"),
  },
  "sbs-certified-business-list": {
    artifactId: "sbs-certified-businesses",
    datasetId: "sbs-certified-businesses",
    groupDatasetId: servedMemberDatasetId("sbs-certified-business-list"),
  },
});

const SHA256 = /^[a-f0-9]{64}$/;
const ACCEPTED_PLANES = new Set(["r2", "r2-group-head"]);
const digestOf = (bytes) => createHash("sha256").update(bytes).digest("hex");

function releaseMatchesSource(path, datasetId, release) {
  if (typeof release !== "string" || !release) return false;
  const servedKey = String(path).replace(/^site\//, "").replace(/^\//, "");
  const memberId = SERVED_PATH_TARGETS[servedKey]?.datasetId;
  const prefixes = new Set([datasetId, memberId].filter(Boolean));
  for (const prefix of prefixes) {
    if (release.startsWith(`${prefix}@`) && release !== `${prefix}@`) return true;
  }
  return false;
}
const instant = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)
  && Number.isFinite(Date.parse(value));

export function publishedAcquisitionReceipt(sourceId, payload) {
  let observedAt;
  let sourceRevision;
  let publisherUpdatedAt = null;
  let publisherClockBasis = null;
  switch (sourceId) {
    case "nycha-awarded-contracts": {
      const feed = payload?.feed;
      const years = feed?.years;
      if (payload?.schema !== NYCHA_SNAPSHOT_SCHEMA || feed?.state !== "live"
        || !(payload.count > 0) || payload.rows?.length !== payload.count
        || !years?.length || !years.every((row) => SHA256.test(row.sha256) && row.bytes > 0)) return null;
      observedAt = feed.fetched_at;
      sourceRevision = digestOf(JSON.stringify(years.map(({ year, sha256 }) => [year, sha256])));
      break;
    }
    case "oath-trial-calendar": {
      const capture = payload?.records?.[0]?.source_receipt;
      const status = capture?.fetch_status;
      if (payload?.schema !== OATH_TRIAL_CALENDAR_SCHEMA || capture?.source_id !== sourceId
        || capture.status !== "ok" || !["snapshot", "not_modified"].includes(status)
        || !(capture.bytes > 0) || !SHA256.test(capture.source_revision)
        || capture.source_revision !== payload.source_revision
        || !instant(capture.acquired_at) || !instant(capture.checked_at)
        || capture.observed_at !== capture.checked_at
        || Date.parse(capture.acquired_at) > Date.parse(capture.checked_at)
        || (status === "snapshot" && capture.acquired_at !== capture.checked_at)) return null;
      observedAt = capture.checked_at;
      sourceRevision = capture.source_revision;
      break;
    }
    case "sbs-certified-business-list":
      if (payload?.schema !== SBS_SCHEMA || !SHA256.test(payload.content_sha256)
        || !(payload.row_count > 0) || payload.publisher_row_count !== payload.row_count
        || !instant(payload.rows_updated_at) || Date.parse(payload.rows_updated_at) > Date.parse(payload.collected_at)) return null;
      observedAt = payload.collected_at;
      sourceRevision = payload.content_sha256;
      publisherUpdatedAt = payload.rows_updated_at;
      publisherClockBasis = "socrata_rows_updated_at";
      break;
    default:
      return null;
  }
  if (!instant(observedAt)) return null;
  return {
    schema: "cityscroll.source_acquisition_receipt.v1",
    source_id: sourceId,
    source_contract_id: sourceId,
    observed_at: observedAt,
    status: "succeeded",
    run_id: `${sourceId}:${observedAt}`,
    publisher_clock_basis: publisherClockBasis,
    publisher_updated_at: publisherUpdatedAt,
    clock_kind: "acquisition",
    content_hash: sourceRevision,
  };
}

export async function readActivatedDataFile(path, datasetId, {
  origin = "https://cityscroll.org",
  fetchImpl = globalThis.fetch,
  expectedRelease = null,
} = {}) {
  const response = await fetchImpl(new URL(path.replace(/^site\//, "/"), origin), {
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
    redirect: "error",
  });
  const release = response.headers.get("x-cityscroll-data-release");
  const plane = response.headers.get("x-cityscroll-data-plane");
  if (!response.ok || !ACCEPTED_PLANES.has(plane)
    || !releaseMatchesSource(path, datasetId, release)
    || (expectedRelease && release !== expectedRelease)) {
    await response.body?.cancel();
    return null;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = digestOf(bytes);
  // Content encoding can weaken the ETag without changing the decoded bytes.
  if (response.headers.get("etag")?.replace(/^W\//, "") !== `"${digest}"`) return null;
  return { bytes, release, digest, plane };
}

function sbsDirectoryMember(path, directory) {
  return typeof path === "string" && path.startsWith(directory + "/")
    && /^(?:rows-\d{3}|names|facets)\.json$/.test(path.slice(directory.length + 1));
}

export async function readVerifiedSbsDirectory(active, options) {
  const { DIR, MANIFEST_PATH, serveGateFindings, verifyDirectoryFiles } =
    await import("../../warehouse/lib/sbs_certified_business_directory.mjs");
  if (!active.receipt || serveGateFindings(active.payload).length) {
    throw new Error("SBS release manifest failed verification");
  }
  const datasetId = PUBLISHED_ACQUISITION_SOURCES["sbs-certified-business-list"].datasetId;
  const entries = [[MANIFEST_PATH, active.bytes]];
  for (const { path } of [...active.payload.shards, active.payload.names, active.payload.facets]) {
    if (!sbsDirectoryMember(path, DIR)) throw new Error("invalid SBS release member");
    const file = await readActivatedDataFile("site/" + path, datasetId, { ...options, expectedRelease: active.release });
    if (!file) throw new Error("SBS release member is missing or moved");
    entries.push([path, file.bytes]);
  }
  const files = new Map(entries);
  if (files.size !== entries.length || verifyDirectoryFiles((path) => files.get(path)?.toString("utf8")).length) {
    throw new Error("SBS release members failed integrity verification");
  }
  return files;
}

export async function readPublishedAcquisition(artifact, datasetId, options) {
  const active = await readActivatedDataFile(artifact.public_artifact_path, datasetId, options);
  if (!active) return null;
  const payload = JSON.parse(active.bytes.toString("utf8"));
  return {
    ...active,
    payload,
    receipt: publishedAcquisitionReceipt(artifact.source_contract_id, payload),
  };
}
