/**
 * Public read contract for one coherent Documents release.
 *
 * A release is one manifest, one index and the page, observation and export
 * objects they name, all carrying a single release id. The Worker only reads:
 * a release becomes servable when its manifest and index verify by content
 * hash and matching `corpus-release` and `corpus-index` receipts name the same
 * release and the same measured source census. Until then this module answers
 * `null` and the caller keeps its existing routes.
 *
 * Layout inside the data-plane bucket:
 *   corpus/documents/head.json                       mutable pointer (current + previous release)
 *   objects/<sha256>                                 manifest, index, shards, exports (immutable)
 *   receipts/documents/corpus-release-<release>.json publisher receipt for the manifest
 *   receipts/documents/corpus-index-<release>.json   publisher receipt for the index
 *
 * Once a release is servable, a path in `data/documents/` is answered here or
 * is an honest error. It never falls through to another origin, so a missing
 * shard cannot be replaced by text from a different release.
 */
import { SHA256_RE, normalizeServedDataPath, objectKeyForHash, receiptKeyFor } from "./data_plane_manifest.mjs";

export const DOCUMENT_CORPUS_NAMESPACE = "data/documents/";
export const DOCUMENT_CORPUS_HEAD_KEY = "corpus/documents/head.json";
export const DOCUMENT_CORPUS_RECEIPT_GROUP = "documents";
export const DOCUMENT_CORPUS_HEAD_SCHEMA = "cityscroll.document_corpus_head.v1";
export const DOCUMENT_CORPUS_RELEASE_SCHEMA = "cityscroll.document_corpus_release.v1";
export const DOCUMENT_CORPUS_INDEX_SCHEMA = "cityscroll.document_corpus_index.v1";
export const DOCUMENT_CORPUS_SHARD_SCHEMA = "cityscroll.document_corpus_shard.v1";
export const DOCUMENT_CORPUS_RECEIPT_SCHEMA = "cityscroll.document_corpus_receipt.v1";
export const DOCUMENT_CORPUS_PAGE_SCHEMA = "cityscroll.document_corpus_page.v1";
export const DOCUMENT_CORPUS_CENSUS_SCHEMA = "cityscroll.document_corpus_source_census.v1";

/** Shared cost limits: every request is bounded in reads, parsed bytes and listed entries. */
export const DOCUMENT_CORPUS_LIMITS = Object.freeze({
  max_verified_object_bytes: 4 * 1024 * 1024,
  max_exports: 2048,
  max_history: 64,
  max_withdrawn_keys: 4096,
  max_withheld_objects: 4096,
  max_cold_reads_per_request: 12,
  head_ttl_ms: 30_000,
  verified_cache_entries: 32,
});

export const EXPORT_FORMATS = Object.freeze({
  parquet: { extension: "parquet", content_type: "application/vnd.apache.parquet" },
  "jsonl.gz": { extension: "jsonl.gz", content_type: "application/gzip" },
});

const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,95}$/;
const DOCUMENT_KEY_RE = /^[a-f0-9]{16,64}$/;
const FAMILY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PAGE_RE = /^[1-9][0-9]{0,5}$/;
const HEAD_CACHE = "public, max-age=60, stale-while-revalidate=300";
const PINNED_CACHE = "public, max-age=31536000, immutable";

export function isDocumentCorpusPath(servedPath) {
  return typeof servedPath === "string" && servedPath.startsWith(DOCUMENT_CORPUS_NAMESPACE);
}

class CorpusError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const fail = (code) => { throw new CorpusError(code); };
const isDigest = (value) => typeof value === "string" && SHA256_RE.test(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/** The hash a page's text is published under: SHA-256 of its NFC-normalized UTF-8 bytes. */
export async function textSha256(text) {
  return sha256Hex(new TextEncoder().encode(String(text ?? "").normalize("NFC")));
}

function objectRef(ref, code) {
  if (!ref || !isDigest(ref.sha256) || !isCount(ref.bytes)) fail(code);
  return ref;
}

function exportSlot(entry) {
  return `${entry.scope}:${entry.key ?? ""}`;
}

function exportId(entry) {
  return `${exportSlot(entry)}:${entry.format}`;
}

function exportSignature(entry) {
  return `${exportSlot(entry)}|${entry.rows}|${entry.public_key_digest}|${entry.text_digest}`;
}

/** The public refusal code for one malformed export entry, or null. */
function exportProblem(entry) {
  if (!entry || !Object.hasOwn(EXPORT_FORMATS, entry.format)) return "export_format";
  if (entry.scope === "complete") {
    if (entry.key != null) return "export_key";
  } else if (entry.scope === "family") {
    if (!FAMILY_RE.test(String(entry.key || ""))) return "export_key";
  } else if (entry.scope === "month") {
    if (!MONTH_RE.test(String(entry.key || ""))) return "export_key";
  } else {
    return "export_scope";
  }
  if (!isDigest(entry.sha256) || !isCount(entry.bytes)) return "export_object";
  if (!isCount(entry.rows) || !isDigest(entry.public_key_digest) || !isDigest(entry.text_digest)) return "export_digest";
  return null;
}

function validShardEntry(prefix, ref, prefixLength) {
  return /^[a-f0-9]{1,4}$/.test(prefix) && prefix.length === prefixLength && Boolean(ref) && isDigest(ref.sha256) && isCount(ref.bytes);
}

function validReleaseRef(row) {
  return RELEASE_ID_RE.test(String(row?.release_id || "")) && isDigest(row?.manifest_sha256);
}

function validHistoryRow(row) {
  return validReleaseRef(row) && isCount(row.withdrawal_generation);
}

/** The stable download name and public tail of one export. */
export function exportTail(entry) {
  const ext = EXPORT_FORMATS[entry.format].extension;
  return entry.scope === "complete" ? `downloads/complete.${ext}` : `downloads/${entry.scope}/${entry.key}.${ext}`;
}

export function exportFileName(releaseId, entry) {
  const ext = EXPORT_FORMATS[entry.format].extension;
  const scope = entry.scope === "complete" ? "complete" : `${entry.scope}-${entry.key}`;
  return `cityscroll-documents-${releaseId}-${scope}.${ext}`;
}

/**
 * Validate a release manifest against the release id the head names. Every
 * export scope must exist in both formats and both must declare the same row
 * count, public-key digest and text digest.
 */
export function validateCorpusManifest(manifest, releaseId) {
  if (!manifest || manifest.schema !== DOCUMENT_CORPUS_RELEASE_SCHEMA) fail("manifest_schema");
  if (!RELEASE_ID_RE.test(String(releaseId || "")) || manifest.release_id !== releaseId) fail("mixed_release");
  if (!isCount(manifest.withdrawal_generation)) fail("manifest_withdrawal_generation");
  if (manifest.census?.schema !== DOCUMENT_CORPUS_CENSUS_SCHEMA || !isDigest(manifest.census?.input_digest)) fail("manifest_census");
  objectRef(manifest.index, "manifest_index");
  objectRef(manifest.documents?.coverage, "manifest_coverage");
  objectRef(manifest.documents?.methodology, "manifest_methodology");
  if (!Array.isArray(manifest.exports) || manifest.exports.length === 0) fail("manifest_exports");
  if (manifest.exports.length > DOCUMENT_CORPUS_LIMITS.max_exports) fail("manifest_export_limit");
  const problem = manifest.exports.map(exportProblem).find(Boolean);
  if (problem) fail(problem);
  if (new Set(manifest.exports.map(exportId)).size !== manifest.exports.length) fail("export_duplicate");
  if (!manifest.exports.some((entry) => entry.scope === "complete")) fail("export_complete_missing");
  // With no duplicates and equal counts, membership both ways means every scope exists in both formats.
  const parquet = manifest.exports.filter((entry) => entry.format === "parquet");
  const jsonl = manifest.exports.filter((entry) => entry.format === "jsonl.gz");
  const jsonlSlots = new Set(jsonl.map(exportSlot));
  if (parquet.length !== jsonl.length || !parquet.every((entry) => jsonlSlots.has(exportSlot(entry)))) fail("export_format_missing");
  const jsonlSignatures = new Set(jsonl.map(exportSignature));
  if (!parquet.every((entry) => jsonlSignatures.has(exportSignature(entry)))) fail("export_format_mismatch");
  return manifest;
}

export function validateCorpusIndex(index, releaseId) {
  if (!index || index.schema !== DOCUMENT_CORPUS_INDEX_SCHEMA) fail("index_schema");
  if (index.release_id !== releaseId) fail("mixed_release");
  if (!Number.isInteger(index.shard_prefix_length) || index.shard_prefix_length < 1 || index.shard_prefix_length > 4) fail("index_prefix");
  const pageShards = index.page_shards;
  const observationShards = index.observation_shards;
  if (!pageShards || typeof pageShards !== "object" || Array.isArray(pageShards)) fail("index_shards");
  if (!observationShards || typeof observationShards !== "object" || Array.isArray(observationShards)) fail("index_shards");
  const refs = [...Object.entries(pageShards), ...Object.entries(observationShards)];
  if (!refs.every((pair) => validShardEntry(pair[0], pair[1], index.shard_prefix_length))) fail("index_shard");
  return index;
}

/**
 * Both receipts must exist, name this release, bind the manifest and the
 * index by hash, and name the census the manifest was measured against.
 * Returns a public reason code, or null when the pair is acceptable.
 */
export function receiptRefusal({ manifest, manifestSha256, releaseReceipt, indexReceipt }) {
  if (!releaseReceipt || !indexReceipt) return "receipt_absent";
  for (const [receipt, kind] of [[releaseReceipt, "corpus-release"], [indexReceipt, "corpus-index"]]) {
    if (receipt.schema !== DOCUMENT_CORPUS_RECEIPT_SCHEMA || receipt.kind !== kind) return "receipt_mismatch";
    if (receipt.status !== "passed" || receipt.release_id !== manifest.release_id) return "receipt_mismatch";
    if (receipt.census_input_digest !== manifest.census.input_digest) return "receipt_census_mismatch";
  }
  if (releaseReceipt.manifest_sha256 !== manifestSha256) return "receipt_mismatch";
  if (indexReceipt.index_sha256 !== manifest.index.sha256) return "receipt_mismatch";
  return null;
}

function validHead(head) {
  if (!head || head.schema !== DOCUMENT_CORPUS_HEAD_SCHEMA) return false;
  if (!validReleaseRef(head) || !isCount(head.withdrawal_generation)) return false;
  if (head.previous != null && !validReleaseRef(head.previous)) return false;
  const history = head.history ?? [];
  if (!Array.isArray(history) || history.length > DOCUMENT_CORPUS_LIMITS.max_history) return false;
  if (!history.every(validHistoryRow)) return false;
  const withdrawn = head.withdrawn_document_keys ?? [];
  if (!Array.isArray(withdrawn) || withdrawn.length > DOCUMENT_CORPUS_LIMITS.max_withdrawn_keys) return false;
  const withheld = head.withheld_objects ?? [];
  if (!Array.isArray(withheld) || withheld.length > DOCUMENT_CORPUS_LIMITS.max_withheld_objects) return false;
  return true;
}

/**
 * A reader holds the only memo: the mutable head for a short TTL, and
 * verified immutable objects and accepted releases by content hash. Refusals
 * are never memoized past the head TTL, so a release whose receipts arrive
 * later is picked up by the next read without any writer in the Worker.
 */
export function createDocumentCorpusReader({ ttlMs = DOCUMENT_CORPUS_LIMITS.head_ttl_ms, now = () => Date.now() } = {}) {
  const verified = new Map();
  const accepted = new Map();
  let state = null;
  let expiresAt = 0;
  let wasActive = false;

  function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > DOCUMENT_CORPUS_LIMITS.verified_cache_entries) map.delete(map.keys().next().value);
    return value;
  }

  async function verifiedJson(bucket, ref) {
    if (verified.has(ref.sha256)) return verified.get(ref.sha256);
    if (ref.bytes > DOCUMENT_CORPUS_LIMITS.max_verified_object_bytes) fail("object_limit");
    const object = await bucket.get(objectKeyForHash(ref.sha256));
    if (!object) fail("object_missing");
    const bytes = await object.arrayBuffer();
    if (bytes.byteLength !== ref.bytes || (await sha256Hex(bytes)) !== ref.sha256) fail("object_corrupt");
    let parsed;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { fail("object_corrupt"); }
    return remember(verified, ref.sha256, parsed);
  }

  async function readJson(bucket, key) {
    const object = await bucket.get(key);
    if (!object) return null;
    try { return await object.json(); } catch { return null; }
  }

  /** Verify one release end to end. Returns { manifest, index } or throws a CorpusError. */
  async function resolveRelease(bucket, ref) {
    const memoKey = `${ref.release_id}:${ref.manifest_sha256}`;
    if (accepted.has(memoKey)) return accepted.get(memoKey);
    const manifestObject = await bucket.get(objectKeyForHash(ref.manifest_sha256));
    if (!manifestObject) fail("manifest_missing");
    const manifestBytes = await manifestObject.arrayBuffer();
    if (manifestBytes.byteLength > DOCUMENT_CORPUS_LIMITS.max_verified_object_bytes) fail("object_limit");
    if ((await sha256Hex(manifestBytes)) !== ref.manifest_sha256) fail("manifest_corrupt");
    let manifest;
    try { manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)); } catch { fail("manifest_corrupt"); }
    validateCorpusManifest(manifest, ref.release_id);
    const index = validateCorpusIndex(await verifiedJson(bucket, manifest.index), ref.release_id);
    const [releaseReceipt, indexReceipt] = await Promise.all([
      readJson(bucket, receiptKeyFor(DOCUMENT_CORPUS_RECEIPT_GROUP, `corpus-release-${ref.release_id}`)),
      readJson(bucket, receiptKeyFor(DOCUMENT_CORPUS_RECEIPT_GROUP, `corpus-index-${ref.release_id}`)),
    ]);
    const refusal = receiptRefusal({ manifest, manifestSha256: ref.manifest_sha256, releaseReceipt, indexReceipt });
    if (refusal) fail(refusal);
    return remember(accepted, memoKey, { manifest, index, manifest_sha256: ref.manifest_sha256 });
  }

  /**
   * The servable state: the head's release when it verifies, otherwise the
   * previous approved release, otherwise inactive.
   */
  async function resolveState(bucket) {
    const currentMs = now();
    if (state && currentMs < expiresAt) return state;
    let next;
    try {
      const head = await readJson(bucket, DOCUMENT_CORPUS_HEAD_KEY);
      if (!head) {
        next = { active: false, reason: "head_absent" };
      } else if (!validHead(head)) {
        next = { active: false, reason: "head_invalid" };
      } else {
        const candidates = [{ release_id: head.release_id, manifest_sha256: head.manifest_sha256 }];
        if (head.previous) candidates.push({ release_id: head.previous.release_id, manifest_sha256: head.previous.manifest_sha256 });
        let refusal = null;
        for (const [position, candidate] of candidates.entries()) {
          try {
            const release = await resolveRelease(bucket, candidate);
            next = { active: true, head, release, retained_prior: position > 0, refusal };
            break;
          } catch (error) {
            if (!(error instanceof CorpusError)) throw error;
            refusal ??= error.code;
          }
        }
        next ??= { active: false, reason: refusal || "release_unavailable" };
      }
    } catch (error) {
      if (error instanceof CorpusError) next = { active: false, reason: error.code };
      else next = { active: false, reason: "read_failed", unreadable: true };
    }
    if (next.active) wasActive = true;
    next.was_active = wasActive;
    state = next;
    expiresAt = currentMs + Math.max(0, ttlMs);
    return next;
  }

  return { resolveState, resolveRelease, verifiedJson };
}

const defaultReader = createDocumentCorpusReader();

function publicHeaders(extra = {}) {
  return new Headers({
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2",
    "x-content-type-options": "nosniff",
    ...extra,
  });
}

function errorResponse(status, error, extra = {}) {
  return Response.json({ error, ...extra }, { status, headers: publicHeaders({ "cache-control": "no-store" }) });
}

function revalidates(request, etag) {
  const header = request.headers.get("if-none-match");
  return Boolean(header) && header.split(",").map((tag) => tag.trim()).includes(etag);
}

async function jsonDocument(request, body, context) {
  const text = JSON.stringify(body);
  const etag = `"${await sha256Hex(new TextEncoder().encode(text))}"`;
  const headers = publicHeaders({
    "content-type": "application/json; charset=utf-8",
    etag,
    "cache-control": context.cache,
    "x-cityscroll-documents-release": context.release_id,
    ...(context.retained_prior ? { "x-cityscroll-documents-state": "retained-prior" } : {}),
  });
  if (revalidates(request, etag)) return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(text, { status: 200, headers });
}

/**
 * Parse one `bytes=` range against a known size. Returns null to serve the
 * whole object (no header, several ranges, or a malformed one), or
 * { offset, length }, or { unsatisfiable: true }.
 */
export function parseByteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix === 0 || size === 0) return { unsatisfiable: true };
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start >= size) return { unsatisfiable: true };
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { offset: start, length: end - start + 1 };
}

function storedChecksumMismatch(meta, sha256) {
  const stored = meta?.checksums?.sha256;
  if (!stored) return false;
  const text = typeof stored === "string" ? stored.toLowerCase() : hex(stored);
  return text !== sha256;
}

async function serveExport(request, bucket, entry, context) {
  const key = objectKeyForHash(entry.sha256);
  const etag = `"${entry.sha256}"`;
  const headers = publicHeaders({
    "content-type": EXPORT_FORMATS[entry.format].content_type,
    "content-disposition": `attachment; filename="${exportFileName(context.release_id, entry)}"`,
    "accept-ranges": "bytes",
    etag,
    "cache-control": context.cache,
    "x-cityscroll-documents-release": context.release_id,
    ...(context.retained_prior ? { "x-cityscroll-documents-state": "retained-prior" } : {}),
  });
  const meta = typeof bucket.head === "function" ? await bucket.head(key) : await bucket.get(key);
  if (!meta || meta.size !== entry.bytes || storedChecksumMismatch(meta, entry.sha256)) {
    return errorResponse(503, "documents_object_unavailable", { release_id: context.release_id });
  }
  if (revalidates(request, etag)) return new Response(null, { status: 304, headers });
  const ifRange = request.headers.get("if-range");
  const range = !ifRange || ifRange.trim() === etag ? parseByteRange(request.headers.get("range"), entry.bytes) : null;
  if (range?.unsatisfiable) {
    headers.set("content-range", `bytes */${entry.bytes}`);
    return new Response(null, { status: 416, headers });
  }
  const length = range ? range.length : entry.bytes;
  headers.set("content-length", String(length));
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${entry.bytes}`);
  if (request.method === "HEAD") return new Response(null, { status: range ? 206 : 200, headers });
  const object = await bucket.get(key, range ? { range: { offset: range.offset, length: range.length } } : undefined);
  if (!object?.body) return errorResponse(503, "documents_object_unavailable", { release_id: context.release_id });
  return new Response(object.body, { status: range ? 206 : 200, headers });
}

/** Public access to an original: an approved manifest path or an official link, never bytes. */
function publicOriginal(original) {
  if (original?.access === "official_link" && /^https:\/\/[^\s]+$/.test(String(original.url || ""))) {
    return { access: "official_link", url: original.url };
  }
  if (original?.access === "approved_manifest" && normalizeServedDataPath(original.manifest_path) === original.manifest_path) {
    return { access: "approved_manifest", manifest_path: original.manifest_path };
  }
  return { access: "withheld" };
}

async function loadShard(reader, bucket, release, kind, documentKey) {
  const prefix = documentKey.slice(0, release.index.shard_prefix_length);
  const ref = release.index[kind][prefix];
  if (!ref) return null;
  const shard = await reader.verifiedJson(bucket, ref);
  if (shard?.schema !== DOCUMENT_CORPUS_SHARD_SCHEMA || shard.release_id !== release.manifest.release_id) fail("mixed_release");
  return shard;
}

function parseTail(tail) {
  if (tail === "coverage.json" || tail === "methodology.json" || tail === "history.json" || tail === "status.json") {
    return { kind: tail.replace(".json", "") };
  }
  if (tail === "downloads/checksums.json") return { kind: "checksums" };
  let match = /^pages\/([^/]+)\/([^/]+)\.json$/.exec(tail);
  if (match) return DOCUMENT_KEY_RE.test(match[1]) && PAGE_RE.test(match[2]) ? { kind: "page", document_key: match[1], page: Number(match[2]) } : { kind: "invalid" };
  match = /^observations\/([^/]+)\.json$/.exec(tail);
  if (match) return DOCUMENT_KEY_RE.test(match[1]) ? { kind: "observations", document_key: match[1] } : { kind: "invalid" };
  match = /^downloads\/complete\.(parquet|jsonl\.gz)$/.exec(tail);
  if (match) return { kind: "export", scope: "complete", key: null, format: match[1] };
  match = /^downloads\/(family|month)\/([^/]+)\.(parquet|jsonl\.gz)$/.exec(tail);
  if (match) {
    const ok = match[1] === "family" ? FAMILY_RE.test(match[2]) : MONTH_RE.test(match[2]);
    return ok ? { kind: "export", scope: match[1], key: match[2], format: match[3] } : { kind: "invalid" };
  }
  return { kind: "unknown" };
}

function historyView(head, servingId) {
  const rows = (head.history ?? []).map((row) => {
    const revoked = row.revoked === true || row.withdrawal_generation < head.withdrawal_generation;
    return {
      release_id: row.release_id,
      published_at: typeof row.published_at === "string" ? row.published_at : null,
      status: row.release_id === servingId ? "current" : "superseded",
      downloads: revoked ? "revoked" : "available",
    };
  });
  return { schema: "cityscroll.document_corpus_history.v1", current_release_id: servingId, releases: rows };
}

function checksumsView(manifest) {
  return {
    schema: "cityscroll.document_corpus_checksums.v1",
    release_id: manifest.release_id,
    files: manifest.exports.map((entry) => ({
      name: exportFileName(manifest.release_id, entry),
      path: `/${DOCUMENT_CORPUS_NAMESPACE}releases/${manifest.release_id}/${exportTail(entry)}`,
      scope: entry.scope,
      key: entry.key ?? null,
      format: entry.format,
      bytes: entry.bytes,
      sha256: entry.sha256,
      rows: entry.rows,
      public_key_digest: entry.public_key_digest,
      text_digest: entry.text_digest,
    })),
  };
}

/**
 * Answer a `data/documents/...` GET or HEAD. While no release has passed its
 * prerequisites, only the status read is answered (there is none to serve);
 * every other path returns null so the caller keeps its existing routes. After
 * that every path in the namespace is answered here.
 */
export async function handleDocumentCorpusRequest(request, env, servedPath, { reader = defaultReader } = {}) {
  if (!isDocumentCorpusPath(servedPath)) return null;
  const bucket = env.DATA_PLANE;
  const state = await reader.resolveState(bucket);
  if (!state.active) {
    // A head that was servable and can no longer be read is an outage, not a reason to serve another origin.
    if (state.was_active) return errorResponse(503, "documents_unavailable");
    if (state.unreadable || servedPath !== `${DOCUMENT_CORPUS_NAMESPACE}status.json`) return null;
    return Response.json(
      { schema: "cityscroll.document_corpus_status.v1", state: "no_release" },
      { headers: publicHeaders({ "cache-control": "no-store" }) },
    );
  }
  const { head } = state;
  let tail = servedPath.slice(DOCUMENT_CORPUS_NAMESPACE.length);
  let release = state.release;
  let pinned = false;
  const pin = /^releases\/([^/]+)\/(.+)$/.exec(tail);
  try {
    if (pin) {
      if (!RELEASE_ID_RE.test(pin[1])) return errorResponse(400, "invalid_release");
      pinned = true;
      tail = pin[2];
      if (pin[1] !== release.manifest.release_id) {
        const known = [head, head.previous, ...(head.history ?? [])].find((row) => row?.release_id === pin[1]);
        if (!known) return errorResponse(404, "release_not_found");
        release = await reader.resolveRelease(bucket, { release_id: known.release_id, manifest_sha256: known.manifest_sha256 });
      }
    } else if (tail.startsWith("releases/")) {
      return errorResponse(404, "not_found");
    }
    const releaseId = release.manifest.release_id;
    const context = {
      release_id: releaseId,
      cache: pinned ? PINNED_CACHE : HEAD_CACHE,
      retained_prior: state.retained_prior && !pinned,
    };
    const route = parseTail(tail);
    if (route.kind === "invalid") return errorResponse(400, "invalid_path");
    if (route.kind === "unknown") return errorResponse(404, "not_found");
    if (route.kind === "status") {
      if (pinned) return errorResponse(404, "not_found");
      return jsonDocument(request, {
        schema: "cityscroll.document_corpus_status.v1",
        state: state.retained_prior ? "retained_prior" : "current",
        release_id: releaseId,
        ...(state.refusal ? { candidate_refusal: state.refusal } : {}),
        limits: DOCUMENT_CORPUS_LIMITS,
      }, { ...context, cache: "no-store" });
    }
    if (route.kind === "history") {
      if (pinned) return errorResponse(404, "not_found");
      return jsonDocument(request, historyView(head, releaseId), context);
    }
    if (route.kind === "coverage" || route.kind === "methodology") {
      const body = await reader.verifiedJson(bucket, release.manifest.documents[route.kind]);
      if (body?.release_id !== releaseId) fail("mixed_release");
      return jsonDocument(request, body, context);
    }
    if (route.kind === "checksums") return jsonDocument(request, checksumsView(release.manifest), context);
    if (route.kind === "export") {
      if (String(env?.DOCUMENT_CORPUS_BULK_DOWNLOADS_ENABLED || "").trim().toLowerCase() !== "true") {
        return errorResponse(404, "bulk_downloads_disabled", { release_id: releaseId });
      }
      // Current withdrawals apply to every edition: an export built before the latest withdrawal is revoked.
      const row = (head.history ?? []).find((item) => item.release_id === releaseId);
      if (release.manifest.withdrawal_generation < head.withdrawal_generation || row?.revoked === true) {
        return errorResponse(410, "export_revoked", { release_id: releaseId });
      }
      const entry = release.manifest.exports.find((item) => item.scope === route.scope && (item.key ?? null) === route.key && item.format === route.format);
      if (!entry) return errorResponse(404, "export_not_found", { release_id: releaseId });
      if ((head.withheld_objects ?? []).includes(entry.sha256)) return errorResponse(410, "export_revoked", { release_id: releaseId });
      return serveExport(request, bucket, entry, context);
    }
    if ((head.withdrawn_document_keys ?? []).includes(route.document_key)) {
      return errorResponse(410, "document_withdrawn", { release_id: releaseId });
    }
    if (route.kind === "observations") {
      const shard = await loadShard(reader, bucket, release, "observation_shards", route.document_key);
      const rows = shard?.observations?.[route.document_key];
      if (!Array.isArray(rows)) return errorResponse(404, "document_not_found", { release_id: releaseId });
      return jsonDocument(request, {
        schema: "cityscroll.document_corpus_observations.v1",
        release_id: releaseId,
        document_key: route.document_key,
        observations: rows,
      }, context);
    }
    const shard = await loadShard(reader, bucket, release, "page_shards", route.document_key);
    const page = shard?.pages?.[`${route.document_key}/${route.page}`];
    if (!page) return errorResponse(404, "page_not_found", { release_id: releaseId });
    const approved = page.text_status === "approved";
    // A shard that carries text for a page it does not mark approved is not an approved materialization.
    if (!approved && page.text != null) fail("object_corrupt");
    if (approved && (typeof page.text !== "string" || (await textSha256(page.text)) !== page.text_sha256)) fail("object_corrupt");
    return jsonDocument(request, {
      schema: DOCUMENT_CORPUS_PAGE_SCHEMA,
      release_id: releaseId,
      document_key: route.document_key,
      page: route.page,
      family: typeof page.family === "string" ? page.family : null,
      text_status: approved ? "approved" : "blocked",
      ...(approved ? { text: page.text, text_sha256: page.text_sha256 } : {}),
      original: publicOriginal(page.original),
    }, context);
  } catch (error) {
    if (!(error instanceof CorpusError)) throw error;
    // Public text names the condition only; object keys and upstream details stay out of it.
    const absent = error.code.startsWith("receipt_") || error.code === "manifest_missing";
    return errorResponse(absent && pinned ? 404 : 503, absent && pinned ? "release_not_found" : "documents_object_unavailable");
  }
}

/**
 * True when the current head withholds this content-addressed object, so a
 * saved digest cannot be used to read a withdrawn export by its raw key.
 */
export async function isWithheldCorpusObject(env, sha256, { reader = defaultReader } = {}) {
  const state = await reader.resolveState(env.DATA_PLANE);
  return Boolean(state.active) && (state.head.withheld_objects ?? []).includes(sha256);
}
