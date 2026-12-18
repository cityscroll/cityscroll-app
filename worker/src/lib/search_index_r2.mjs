// Worker-safe R2 + WASM inverted index search reader (Pilots A + C + D).
// Zero top-level Node builtins so it stays Cloudflare Worker bundle safe.
//
// Per-isolate caches:
//   - `${prefix}/meta.json`       (~5 KB) artifact pins + family metadata
//   - `${prefix}/index.bin`       (~2.3 MB, loaded into search_index_wasm.wasm)
//   - `${prefix}/docs.index.bin`  (~281 KB, CSRG v1 offset/length table)
// Per-query hydration:
//   - Coalesced native R2 byte-range reads on `${prefix}/docs.records.bin`
//     for ONLY the matching document IDs returned by WASM.
//
// All four pieces are pinned to one verified bundle: loading hashes index.bin
// and docs.index.bin against meta.json, checks the index header and range
// table against the pinned doc count and records size, and refuses stale or
// missing pieces so the caller can fall back to authoritative D1.

import { loadDefaultSearchIndexWasm } from "./search_index_wasm.mjs";

const RANGE_HEADER_BYTES = 16;
const RANGE_ENTRY_BYTES = 12;
const DEFAULT_R2_PREFIX = "search/v1";
const COALESCE_GAP_BYTES = 8192;
const MAX_COALESCED_SPAN_BYTES = 512 * 1024;
const BUNDLE_SCHEMA = "cityscroll.search_index_bundle.v1";
const INDEX_BIN_VERSION = 2;
const REQUIRED_ARTIFACTS = Object.freeze(["index.bin", "docs.index.bin", "docs.records.bin"]);

const textDecoder = new TextDecoder("utf-8");

export function formatSearchSummaryCurrency(summary, { object_type: objectType, domain } = {}) {
  if (typeof summary !== "string" || !summary) return summary ?? null;
  if (objectType !== "procurement" && objectType !== "contract_award" && domain !== "contracts") {
    return summary;
  }
  const parts = summary.split(" · ");
  if (parts.length < 2) return summary;
  const last = parts[parts.length - 1].trim();
  if (/^\d{3,}(?:\.\d{1,2})?$/.test(last)) {
    const num = Number(last);
    if (Number.isFinite(num) && num >= 100) {
      const hasCents = last.includes(".") && !/\.00?$/.test(last);
      parts[parts.length - 1] = `$${num.toLocaleString("en-US", hasCents ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`;
      return parts.join(" · ");
    }
  }
  return summary;
}

export function normalizeSearchDocument(doc) {
  if (!doc || typeof doc !== "object") return doc;
  if (typeof doc.summary === "string") {
    doc.summary = formatSearchSummaryCurrency(doc.summary, doc);
  }
  return doc;
}

export function openDocsRangeIndex(indexBytes) {
  const bytes = indexBytes instanceof Uint8Array ? indexBytes : new Uint8Array(indexBytes);
  if (bytes.byteLength < RANGE_HEADER_BYTES) {
    throw new Error("docs.index.bin truncated header");
  }
  if (bytes[0] !== 0x43 || bytes[1] !== 0x53 || bytes[2] !== 0x52 || bytes[3] !== 0x47) {
    throw new Error("docs.index.bin invalid CSRG magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== 1) throw new Error(`unsupported docs.index.bin version: ${version}`);
  const count = view.getUint32(8, true);
  if (bytes.byteLength < RANGE_HEADER_BYTES + count * RANGE_ENTRY_BYTES) {
    throw new Error("docs.index.bin truncated entry table");
  }
  return {
    count,
    entry(docId) {
      if (!Number.isInteger(docId) || docId < 0 || docId >= count) return null;
      const pos = RANGE_HEADER_BYTES + docId * RANGE_ENTRY_BYTES;
      return {
        offset: Number(view.getBigUint64(pos, true)),
        length: view.getUint32(pos + 8, true),
      };
    },
  };
}

export async function hydrateDocsByRange(rangeIndex, docIds, readRange, {
  coalesceGapBytes = COALESCE_GAP_BYTES,
  maxSpanBytes = MAX_COALESCED_SPAN_BYTES,
  pinnedRecordsBytes = null,
} = {}) {
  if (!docIds.length) return { documents: [], rangeCalls: 0, bytesRead: 0 };
  const items = [];
  for (let i = 0; i < docIds.length; i += 1) {
    const docId = docIds[i];
    const e = rangeIndex.entry(docId);
    if (!e || !Number.isInteger(e.length) || e.length <= 0) {
      throw new Error(`docs.index.bin missing document id ${docId}`);
    }
    if (pinnedRecordsBytes !== null && e.offset + e.length > pinnedRecordsBytes) {
      throw new Error(`docs.index.bin entry ${docId} exceeds pinned docs.records.bin size`);
    }
    items.push({ reqIdx: i, offset: e.offset, length: e.length, end: e.offset + e.length });
  }

  const sorted = items.slice().sort((a, b) => a.offset - b.offset);
  const groups = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    if (
      last
      && item.offset <= last.end + coalesceGapBytes
      && (Math.max(last.end, item.end) - last.start) <= maxSpanBytes
    ) {
      last.end = Math.max(last.end, item.end);
      last.items.push(item);
    } else {
      groups.push({ start: item.offset, end: item.end, items: [item] });
    }
  }

  const out = new Array(docIds.length);
  let bytesRead = 0;
  await Promise.all(groups.map(async (g) => {
    const length = g.end - g.start;
    const buf = await readRange(g.start, length);
    if (!buf) {
      throw new Error(`missing range read at offset=${g.start} expected=${length}`);
    }
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (bytes.byteLength < length) {
      throw new Error(`short range read at offset=${g.start} expected=${length}`);
    }
    bytesRead += bytes.byteLength;
    for (const item of g.items) {
      const relStart = item.offset - g.start;
      const slice = bytes.subarray(relStart, relStart + item.length);
      let parsed;
      try {
        parsed = JSON.parse(textDecoder.decode(slice));
      } catch {
        throw new Error(`docs.records.bin invalid JSON for document id ${docIds[item.reqIdx]}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`docs.records.bin invalid document for document id ${docIds[item.reqIdx]}`);
      }
      out[item.reqIdx] = parsed;
    }
  }));

  for (let i = 0; i < out.length; i += 1) {
    if (!out[i]) throw new Error(`docs.records.bin missing document id ${docIds[i]}`);
  }

  return {
    documents: out,
    rangeCalls: groups.length,
    bytesRead,
  };
}

function pluralVariants(token) {
  const value = String(token || "").toLowerCase();
  const variants = [value];
  if (value.length > 3 && !/(ss|us|is)$/.test(value)) {
    variants.push(value.endsWith("s") ? value.slice(0, -1) : `${value}s`);
  }
  return variants;
}

function ftsVariant(value) {
  const token = String(value || "").replace(/[^\p{L}\p{N}_-]/gu, "");
  return token || null;
}

export function buildWasmQueryGroups(resolved) {
  const rawGroups = resolved?.retrieval_groups?.length
    ? resolved.retrieval_groups
    : (resolved?.canonical_tokens || []).map((token) => [token]);
  const groups = [];
  for (const group of rawGroups) {
    const variants = group.flatMap(pluralVariants).map(ftsVariant).filter(Boolean);
    if (variants.length > 0) groups.push(variants);
  }
  return groups;
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle?.digest) {
    throw new Error("search index verification requires Web Crypto SHA-256");
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", view);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function validateMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new Error("search index meta.json is invalid");
  }
  if (meta.schema !== BUNDLE_SCHEMA) {
    throw new Error(`unsupported search index bundle schema: ${String(meta.schema)}`);
  }
  if (!Number.isInteger(meta.doc_count) || meta.doc_count < 0) {
    throw new Error("search index meta.json has invalid doc_count");
  }
  if (!meta.families || typeof meta.families !== "object" || Array.isArray(meta.families)) {
    throw new Error("search index meta.json has invalid families");
  }
  const familyIndexes = new Set();
  for (const [familyId, family] of Object.entries(meta.families)) {
    if (!family || typeof family !== "object" || Array.isArray(family)) {
      throw new Error(`search index meta.json invalid family ${familyId}`);
    }
    if (!Number.isInteger(family.family_idx) || family.family_idx < 0 || family.family_idx > 255) {
      throw new Error(`search index meta.json invalid family_idx for ${familyId}`);
    }
    if (familyIndexes.has(family.family_idx)) {
      throw new Error(`search index meta.json duplicate family_idx ${family.family_idx}`);
    }
    familyIndexes.add(family.family_idx);
  }
  if (!meta.artifacts || typeof meta.artifacts !== "object" || Array.isArray(meta.artifacts)) {
    throw new Error("search index meta.json missing artifact pins");
  }
  for (const name of REQUIRED_ARTIFACTS) {
    const pin = meta.artifacts[name];
    if (
      !pin
      || !Number.isInteger(pin.bytes)
      || pin.bytes < 0
      || typeof pin.sha256 !== "string"
      || !/^[0-9a-f]{64}$/i.test(pin.sha256)
    ) {
      throw new Error(`search index meta.json missing valid pin for ${name}`);
    }
  }
}

function validateIndexHeader(indexBytes, meta) {
  if (indexBytes.byteLength < 16) throw new Error("index.bin truncated header");
  if (indexBytes[0] !== 0x43 || indexBytes[1] !== 0x53 || indexBytes[2] !== 0x49 || indexBytes[3] !== 0x58) {
    throw new Error("index.bin invalid CSIX magic");
  }
  const view = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== INDEX_BIN_VERSION) {
    throw new Error(`unsupported index.bin version: ${version}`);
  }
  const docCount = view.getUint32(8, true);
  if (docCount !== meta.doc_count) {
    throw new Error(`stale search index metadata: index.bin has ${docCount} documents, meta has ${meta.doc_count}`);
  }
}

async function verifyArtifactPin(meta, name, bytes) {
  const pin = meta.artifacts[name];
  if (bytes.byteLength !== pin.bytes) {
    throw new Error(`${name} size ${bytes.byteLength} does not match pinned ${pin.bytes}`);
  }
  const actual = await sha256Hex(bytes);
  if (actual !== pin.sha256.toLowerCase()) {
    throw new Error(`${name} sha256 does not match pinned metadata`);
  }
}

const bundleCache = new WeakMap();

async function loadSearchBundle(env) {
  const bucket = env?.DATA_PLANE;
  if (!bucket || typeof bucket.get !== "function") return null;
  const prefix = String(env?.SEARCH_INDEX_R2_PREFIX || DEFAULT_R2_PREFIX).replace(/^\/+|\/+$/g, "");

  let byPrefix = bundleCache.get(bucket);
  if (!byPrefix) {
    byPrefix = new Map();
    bundleCache.set(bucket, byPrefix);
  }
  if (!byPrefix.has(prefix)) {
    const promise = (async () => {
      const metaObj = await bucket.get(`${prefix}/meta.json`);
      if (!metaObj) throw new Error("search index bundle missing meta.json");
      let meta;
      try {
        meta = await metaObj.json();
      } catch {
        throw new Error("search index meta.json is unreadable");
      }
      validateMeta(meta);

      const [indexObj, docsIdxObj] = await Promise.all([
        bucket.get(`${prefix}/index.bin`),
        bucket.get(`${prefix}/docs.index.bin`),
      ]);
      if (!indexObj) throw new Error("search index bundle missing index.bin");
      if (!docsIdxObj) throw new Error("search index bundle missing docs.index.bin");
      const [indexBuf, docsIdxBuf, adapter] = await Promise.all([
        indexObj.arrayBuffer(),
        docsIdxObj.arrayBuffer(),
        loadDefaultSearchIndexWasm(),
      ]);
      if (!indexBuf || !docsIdxBuf) throw new Error("search index bundle artifact unreadable");
      const indexBytes = new Uint8Array(indexBuf);
      const docsIdxBytes = new Uint8Array(docsIdxBuf);
      await verifyArtifactPin(meta, "index.bin", indexBytes);
      await verifyArtifactPin(meta, "docs.index.bin", docsIdxBytes);
      validateIndexHeader(indexBytes, meta);
      const rangeIndex = openDocsRangeIndex(docsIdxBytes);
      if (rangeIndex.count !== meta.doc_count) {
        throw new Error(`stale search index metadata: docs.index.bin has ${rangeIndex.count} entries, meta has ${meta.doc_count}`);
      }
      const recordsBytes = meta.artifacts["docs.records.bin"].bytes;
      for (let docId = 0; docId < rangeIndex.count; docId += 1) {
        const entry = rangeIndex.entry(docId);
        if (!entry) throw new Error(`docs.index.bin missing document id ${docId}`);
        if (entry.length > 0 && entry.offset + entry.length > recordsBytes) {
          throw new Error(`docs.index.bin entry ${docId} exceeds pinned docs.records.bin size`);
        }
      }
      if (typeof bucket.head === "function") {
        const head = await bucket.head(`${prefix}/docs.records.bin`);
        if (!head) throw new Error("search index bundle missing docs.records.bin");
        if (typeof head.size === "number" && head.size !== recordsBytes) {
          throw new Error(`docs.records.bin size ${head.size} does not match pinned ${recordsBytes}`);
        }
      }
      adapter.loadIndexBin(indexBytes);
      return { prefix, meta, adapter, rangeIndex, recordsBytes, recordsPrefix: `${prefix}/docs.records.bin` };
    })().catch((err) => {
      byPrefix.delete(prefix);
      throw err;
    });
    byPrefix.set(prefix, promise);
  }
  const bundle = await byPrefix.get(prefix);
  if (!bundle) byPrefix.delete(prefix);
  return bundle;
}

export async function searchKeywordFamilyFromWasmR2(
  env,
  familyId,
  resolved,
  { limit = 100 } = {},
) {
  const t0 = performance.now();
  const bundle = await loadSearchBundle(env);
  if (!bundle) return null;
  const famMeta = bundle.meta?.families?.[familyId];
  if (!famMeta) return { family: null, documents: [], stats: { wasmMs: 0, rangeCalls: 0, bytesRead: 0 } };

  const family = {
    source: famMeta.source || null,
    as_of: famMeta.as_of || null,
    source_row_count: Number(famMeta.source_row_count) || 0,
    indexed_count: Number(famMeta.indexed_count) || 0,
    coverage: Array.isArray(famMeta.coverage) ? famMeta.coverage : [],
    documents: [],
  };

  const groups = buildWasmQueryGroups(resolved);
  if (!groups.length) {
    return { family, documents: [], stats: { wasmMs: 0, rangeCalls: 0, bytesRead: 0 } };
  }

  const candidateLimit = Math.min(250, Math.max(Number(limit) || 100, 1));
  const tQuery0 = performance.now();
  const res = bundle.adapter.queryIndex({
    groups,
    family: famMeta.family_idx,
    limit: candidateLimit,
  });
  const wasmMs = performance.now() - tQuery0;
  if (!Array.isArray(res?.doc_ids)) {
    throw new Error("search_index_wasm query response missing doc_ids");
  }
  const docIds = res.doc_ids;
  for (const docId of docIds) {
    if (!Number.isInteger(docId) || docId < 0) {
      throw new Error(`search_index_wasm query response has invalid doc id ${String(docId)}`);
    }
  }
  const recordsKey = bundle.recordsPrefix;
  const hydrated = await hydrateDocsByRange(
    bundle.rangeIndex,
    docIds,
    async (offset, length) => {
      const obj = await env.DATA_PLANE.get(recordsKey, { range: { offset, length } });
      if (!obj) throw new Error("search index bundle missing docs.records.bin");
      if (typeof obj.size === "number" && obj.size !== bundle.recordsBytes) {
        throw new Error(`docs.records.bin size ${obj.size} does not match pinned ${bundle.recordsBytes}`);
      }
      const buf = await obj.arrayBuffer();
      if (!buf) throw new Error("docs.records.bin range unreadable");
      return new Uint8Array(buf);
    },
    { pinnedRecordsBytes: bundle.recordsBytes },
  );
  const documents = hydrated.documents.map(normalizeSearchDocument);
  const totalMs = performance.now() - t0;

  return {
    family,
    documents,
    stats: {
      wasmMs: Number(wasmMs.toFixed(2)),
      totalMs: Number(totalMs.toFixed(2)),
      candidates: docIds.length,
      totalHits: Number(res?.total_hits) || docIds.length,
      rangeCalls: hydrated.rangeCalls,
      bytesRead: hydrated.bytesRead,
    },
  };
}
