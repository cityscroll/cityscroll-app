// Worker-safe R2 + WASM inverted index search reader (Pilots A + C + D).
// Zero top-level Node builtins so it stays Cloudflare Worker bundle safe.
//
// Per-isolate caches:
//   - `${prefix}/meta.json`       (~5 KB)
//   - `${prefix}/index.bin`       (~2.3 MB, loaded into search_index_wasm.wasm)
//   - `${prefix}/docs.index.bin`  (~281 KB, CSRG v1 offset/length table)
// Per-query hydration:
//   - Coalesced native R2 byte-range reads on `${prefix}/docs.records.bin`
//     for ONLY the matching document IDs returned by WASM.

import { loadDefaultSearchIndexWasm } from "./search_index_wasm.mjs";

const RANGE_HEADER_BYTES = 16;
const RANGE_ENTRY_BYTES = 12;
const DEFAULT_R2_PREFIX = "search/v1";
const COALESCE_GAP_BYTES = 8192;
const MAX_COALESCED_SPAN_BYTES = 512 * 1024;

const textDecoder = new TextDecoder("utf-8");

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
} = {}) {
  if (!docIds.length) return { documents: [], rangeCalls: 0, bytesRead: 0 };
  const items = [];
  for (let i = 0; i < docIds.length; i += 1) {
    const e = rangeIndex.entry(docIds[i]);
    if (!e || e.length === 0) continue;
    items.push({ reqIdx: i, offset: e.offset, length: e.length, end: e.offset + e.length });
  }
  if (!items.length) return { documents: [], rangeCalls: 0, bytesRead: 0 };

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
    if (!buf || buf.byteLength < length) {
      throw new Error(`short range read at offset=${g.start} expected=${length}`);
    }
    bytesRead += buf.byteLength;
    for (const item of g.items) {
      const relStart = item.offset - g.start;
      const slice = buf.subarray(relStart, relStart + item.length);
      try {
        out[item.reqIdx] = JSON.parse(textDecoder.decode(slice));
      } catch {
        out[item.reqIdx] = null;
      }
    }
  }));

  return {
    documents: out.filter(Boolean),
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
  return [...new Set(variants)];
}

export function buildWasmQueryGroups(resolved) {
  const rawGroups = resolved?.retrieval_groups?.length
    ? resolved.retrieval_groups
    : (resolved?.canonical_tokens || []).map((token) => [token]);
  const groups = [];
  for (const group of rawGroups) {
    const variants = [];
    for (const raw of group) {
      for (const v of pluralVariants(raw)) {
        // Match the Rust tokenizer (`is_ascii_alphanumeric`, len >= 2).
        const parts = v.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
        for (const p of parts) variants.push(p);
      }
    }
    const unique = [...new Set(variants)];
    if (unique.length > 0) groups.push(unique);
  }
  return groups;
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
      const [metaObj, indexObj, docsIdxObj, adapter] = await Promise.all([
        bucket.get(`${prefix}/meta.json`),
        bucket.get(`${prefix}/index.bin`),
        bucket.get(`${prefix}/docs.index.bin`),
        loadDefaultSearchIndexWasm(),
      ]);
      if (!metaObj || !indexObj || !docsIdxObj) return null;
      const [meta, indexBuf, docsIdxBuf] = await Promise.all([
        metaObj.json(),
        indexObj.arrayBuffer(),
        docsIdxObj.arrayBuffer(),
      ]);
      adapter.loadIndexBin(new Uint8Array(indexBuf));
      const rangeIndex = openDocsRangeIndex(new Uint8Array(docsIdxBuf));
      return { prefix, meta, adapter, rangeIndex };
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

  const docIds = Array.isArray(res?.doc_ids) ? res.doc_ids : [];
  const recordsKey = `${bundle.prefix}/docs.records.bin`;
  const hydrated = await hydrateDocsByRange(
    bundle.rangeIndex,
    docIds,
    async (offset, length) => {
      const obj = await env.DATA_PLANE.get(recordsKey, { range: { offset, length } });
      if (!obj) return null;
      return new Uint8Array(await obj.arrayBuffer());
    },
  );
  const totalMs = performance.now() - t0;

  return {
    family,
    documents: hydrated.documents,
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
