/**
 * Read the bid-document manifest from the release production serves.
 *
 * The documents are published to the data store by the scheduled refresh and are
 * not committed to Git, so a builder cannot read them from its checkout. A builder
 * that writes a committed file from them reads the manifest here and records the
 * release id and the SHA-256 of the bytes it read in that file. Every published
 * object stays readable by its digest, so the recorded digest names the exact
 * input: pass it back as `sha256` to read the same bytes after the channel has
 * moved to a later release.
 *
 * A read never throws for a network or data condition. It returns a stable
 * `unavailableReason` so the caller decides whether to publish without the
 * documents or to stop.
 */
import { createHash } from "node:crypto";

export const PROCUREMENT_DOCUMENTS_DATASET_ID = "open-procurement-documents";
export const PROCUREMENT_DOCUMENTS_SERVED_PATH = "/data/procurement_documents.json";
export const PROCUREMENT_DOCUMENTS_ORIGIN = "https://cityscroll.org";

const SHA256_RE = /^[a-f0-9]{64}$/;
const RELEASE_ID_RE = /^\d{8}T\d{6}Z-[a-f0-9]{12}$/;

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function unavailable(reason) {
  return { manifest: null, release: null, unavailableReason: reason };
}

function header(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) || "");
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key ? String(headers[key]) : "";
}

async function fetchBytes(fetchImpl, url) {
  try {
    const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!response || response.status !== 200) return null;
    return { headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
  } catch {
    return null;
  }
}

function servedByDataStore(headers) {
  const plane = header(headers, "x-cityscroll-data-plane").toLowerCase();
  return plane === "r2" || plane === "r2-group-head";
}

// `open-procurement-documents@<release id>`, or null for any other value.
function servedReleaseId(headers) {
  const [datasetId, releaseId] = header(headers, "x-cityscroll-data-release").split("@");
  if (datasetId !== PROCUREMENT_DOCUMENTS_DATASET_ID || !RELEASE_ID_RE.test(releaseId || "")) return null;
  return releaseId;
}

/** Parse manifest bytes and describe them as one release input. */
export function describeProcurementDocuments(bytes, releaseId = null) {
  let manifest;
  try {
    manifest = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return unavailable("procurement_documents_invalid");
  }
  return {
    manifest,
    release: {
      dataset_id: PROCUREMENT_DOCUMENTS_DATASET_ID,
      release_id: releaseId,
      manifest_sha256: sha256Hex(bytes),
    },
    unavailableReason: null,
  };
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.origin] public origin of the data store
 * @param {string|null} [options.sha256] read these recorded bytes instead of the active release
 */
export async function readServedProcurementDocuments({
  fetchImpl = globalThis.fetch,
  origin = PROCUREMENT_DOCUMENTS_ORIGIN,
  sha256 = null,
} = {}) {
  const base = String(origin).replace(/\/+$/, "");
  if (sha256 !== null) {
    if (!SHA256_RE.test(String(sha256))) throw new Error("sha256 must be 64 lowercase hex characters");
    const pinned = await fetchBytes(fetchImpl, `${base}/data/objects/${sha256}`);
    if (!pinned) return unavailable("procurement_documents_fetch_failed");
    if (sha256Hex(pinned.bytes) !== sha256) return unavailable("procurement_documents_digest_mismatch");
    return describeProcurementDocuments(pinned.bytes);
  }
  const served = await fetchBytes(fetchImpl, `${base}${PROCUREMENT_DOCUMENTS_SERVED_PATH}`);
  if (!served) return unavailable("procurement_documents_fetch_failed");
  const releaseId = servedByDataStore(served.headers) ? servedReleaseId(served.headers) : null;
  if (!releaseId) return unavailable("procurement_documents_not_released");
  return describeProcurementDocuments(served.bytes, releaseId);
}
