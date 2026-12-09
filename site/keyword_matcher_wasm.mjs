/**
 * Opt-in browser & Node.js Strangler Fig adapter reusing the verified
 * `keyword_matcher_wasm.wasm` binary (`cityscroll.keyword_match.v1`).
 *
 * Default engine is `"js"` (`./keyword_matcher.mjs`): zero bytes are fetched
 * and existing pages have zero runtime overhead unless explicitly opted in via
 * `?kw_engine=shadow|wasm`, `globalThis.__CITYSCROLL_KW_ENGINE__`, or
 * `{ engine: "shadow" | "wasm" }`. Any fetch, instantiation, or runtime failure
 * transparently falls back to the JS oracle.
 */

import {
  keywordTextMatches as jsKeywordTextMatches,
  matchKeywordDocument as jsMatchKeywordDocument,
  resolveKeywordQuery,
  searchKeywordDocuments as jsSearchKeywordDocuments,
} from "./keyword_matcher.mjs";

export const DEFAULT_SITE_WASM_URL = new URL("./keyword_matcher_wasm.wasm", import.meta.url);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function shouldUseNodeFsSiteWasmLoader(opts = {}) {
  const metaUrl = Object.hasOwn(opts, "metaUrl") ? opts.metaUrl : import.meta.url;
  const proc = Object.hasOwn(opts, "proc")
    ? opts.proc
    : (typeof process !== "undefined" ? process : undefined);
  return typeof metaUrl === "string"
    && metaUrl.startsWith("file:")
    && Boolean(proc?.versions?.node);
}

export function resolveSiteKeywordEngine({
  search = typeof globalThis?.location?.search === "string" ? globalThis.location.search : "",
  globalObj = globalThis,
  env = typeof process !== "undefined" ? process.env : undefined,
} = {}) {
  const fromQuery = search ? new URLSearchParams(search).get("kw_engine") : null;
  const raw = String(
    fromQuery
    ?? globalObj?.__CITYSCROLL_KW_ENGINE__
    ?? env?.SITE_KEYWORD_MATCHER_ENGINE
    ?? "js",
  ).trim().toLowerCase();
  if (raw === "wasm" || raw === "shadow" || raw === "js") return raw;
  return "js";
}

function encodeCorpusBinary(documents) {
  const n = documents.length;
  let estBytes = 4 + n * 16;
  for (let i = 0; i < n; i += 1) {
    const d = documents[i];
    if (d) {
      if (d.title) estBytes += d.title.length * 3;
      if (d.summary) estBytes += d.summary.length * 3;
      if (d.search_text) estBytes += d.search_text.length * 3;
      const sid = Array.isArray(d.source_observation_refs) ? d.source_observation_refs[0] : null;
      if (sid) estBytes += sid.length * 3;
    }
  }
  let buf = new Uint8Array(estBytes);
  let dv = new DataView(buf.buffer);
  let offset = 0;

  const ensure = (extra) => {
    if (offset + extra <= buf.length) return;
    let nextCap = buf.length * 2;
    while (nextCap < offset + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(buf.subarray(0, offset));
    buf = next;
    dv = new DataView(buf.buffer);
  };

  const writeStr = (s) => {
    if (!s) {
      ensure(4);
      dv.setUint32(offset, 0, true);
      offset += 4;
      return;
    }
    const maxLen = s.length * 3;
    ensure(4 + maxLen);
    const { written } = encoder.encodeInto(s, buf.subarray(offset + 4));
    dv.setUint32(offset, written, true);
    offset += 4 + written;
  };

  dv.setUint32(0, n, true);
  offset = 4;

  for (let i = 0; i < n; i += 1) {
    const d = documents[i] || {};
    writeStr(typeof d.title === "string" ? d.title : "");
    writeStr(typeof d.summary === "string" ? d.summary : "");
    writeStr(typeof d.search_text === "string" ? d.search_text : "");
    const sid = Array.isArray(d.source_observation_refs) && typeof d.source_observation_refs[0] === "string"
      ? d.source_observation_refs[0]
      : "";
    writeStr(sid);
  }
  return buf.subarray(0, offset);
}

export async function initSiteKeywordMatcherWasm(wasmSource) {
  let instance;
  if (wasmSource instanceof WebAssembly.Module) {
    instance = await WebAssembly.instantiate(wasmSource, {});
  } else {
    const res = await WebAssembly.instantiate(wasmSource, {});
    instance = res.instance;
  }
  const ex = instance.exports;
  const mem = () => new Uint8Array(ex.memory.buffer);

  if (typeof ex.set_cldr_en_split === "function" && typeof Intl?.Segmenter === "function") {
    const seg = new Intl.Segmenter("en-US", { granularity: "word" });
    const parts = [...seg.segment("a:b")].filter((s) => s.isWordLike);
    ex.set_cldr_en_split(parts.length > 1 ? 1 : 0);
  }

  const corpusCache = new WeakMap();
  const registry = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry((id) => {
        try { ex.corpus_free(id); } catch {}
      })
    : null;

  function writeBytesToWasm(bytes) {
    const ptr = ex.wasm_alloc(bytes.length);
    if (!ptr && bytes.length > 0) throw new Error("wasm_alloc failed");
    mem().set(bytes, ptr);
    return ptr;
  }

  function readLastResultJson() {
    const len = ex.wasm_result_len();
    const ptr = ex.wasm_result_ptr();
    if (!len) return [];
    return JSON.parse(decoder.decode(mem().subarray(ptr, ptr + len)));
  }

  function ensureCorpus(documents) {
    let handle = corpusCache.get(documents);
    if (handle !== undefined) return handle;
    const bin = encodeCorpusBinary(documents);
    const ptr = writeBytesToWasm(bin);
    try {
      handle = ex.corpus_load(ptr, bin.length);
    } finally {
      ex.wasm_free(ptr, bin.length);
    }
    if (!handle) throw new Error("corpus_load failed");
    corpusCache.set(documents, handle);
    if (registry) registry.register(documents, handle);
    return handle;
  }

  function queryStringFrom(resolvedOrQuery) {
    if (typeof resolvedOrQuery === "string") return resolvedOrQuery;
    if (resolvedOrQuery && typeof resolvedOrQuery.raw_query === "string") {
      return resolvedOrQuery.raw_query;
    }
    return "";
  }

  function searchKeywordDocuments(documents = [], resolved, { limit = 8 } = {}) {
    if (!Array.isArray(documents) || documents.length === 0) return Object.freeze([]);
    const lim = Math.max(0, Number(limit) || 0);
    if (lim === 0) return Object.freeze([]);
    const qstr = queryStringFrom(resolved);
    if (!qstr) return Object.freeze([]);

    const handle = ensureCorpus(documents);
    const qbytes = encoder.encode(qstr);
    const qptr = writeBytesToWasm(qbytes);
    try {
      ex.corpus_search(handle, qptr, qbytes.length, lim);
    } finally {
      ex.wasm_free(qptr, qbytes.length);
    }
    const rawHits = readLastResultJson();
    return Object.freeze(
      rawHits.map((h) => Object.freeze({
        ...documents[h.doc_index],
        match_evidence: Object.freeze(h.evidence),
      })),
    );
  }

  function keywordTextMatches(value, resolved = resolveKeywordQuery("")) {
    const qstr = queryStringFrom(resolved);
    if (!qstr || !value) return false;
    const tbytes = encoder.encode(String(value));
    const qbytes = encoder.encode(qstr);
    const tptr = writeBytesToWasm(tbytes);
    const qptr = writeBytesToWasm(qbytes);
    try {
      return ex.text_matches(tptr, tbytes.length, qptr, qbytes.length) === 1;
    } finally {
      ex.wasm_free(tptr, tbytes.length);
      ex.wasm_free(qptr, qbytes.length);
    }
  }

  function matchKeywordDocument(document = {}, resolved = resolveKeywordQuery("")) {
    const qstr = queryStringFrom(resolved);
    if (!qstr) return null;
    const bin = encodeCorpusBinary([document]);
    const bptr = writeBytesToWasm(bin);
    const qbytes = encoder.encode(qstr);
    const qptr = writeBytesToWasm(qbytes);
    try {
      ex.search_batch(bptr, bin.length, qptr, qbytes.length, 1);
    } finally {
      ex.wasm_free(bptr, bin.length);
      ex.wasm_free(qptr, qbytes.length);
    }
    const rawHits = readLastResultJson();
    return rawHits.length ? Object.freeze(rawHits[0].evidence) : null;
  }

  return {
    ensureCorpus,
    searchKeywordDocuments,
    matchKeywordDocument,
    keywordTextMatches,
  };
}

const cachedByUrl = new Map();

export function loadSiteKeywordMatcherWasm({
  wasmUrl = DEFAULT_SITE_WASM_URL,
  fetchImpl = null,
} = {}) {
  const urlObj = wasmUrl instanceof URL ? wasmUrl : new URL(String(wasmUrl), import.meta.url);
  const cacheKey = urlObj.href;
  const hasCustomFetch = typeof fetchImpl === "function";
  if (!hasCustomFetch && cachedByUrl.has(cacheKey)) {
    return cachedByUrl.get(cacheKey);
  }
  const promise = (async () => {
    if (!hasCustomFetch && urlObj.protocol === "file:" && shouldUseNodeFsSiteWasmLoader()) {
      const fsSpecifier = "node:fs";
      const { readFileSync } = await import(fsSpecifier);
      const bytes = readFileSync(urlObj);
      return await initSiteKeywordMatcherWasm(bytes);
    }
    const resolvedFetch = hasCustomFetch
      ? fetchImpl
      : (typeof fetch === "function" ? fetch : null);
    if (typeof resolvedFetch !== "function") {
      throw new Error("fetch is unavailable for browser WASM loading");
    }
    const response = await resolvedFetch(urlObj);
    if (!response?.ok) {
      throw new Error(`failed to fetch keyword matcher WASM (${response?.status ?? "network"})`);
    }
    const contentType = String(response.headers?.get?.("content-type") || "");
    if (
      typeof WebAssembly.compileStreaming === "function"
      && contentType.includes("application/wasm")
    ) {
      const mod = await WebAssembly.compileStreaming(response);
      return await initSiteKeywordMatcherWasm(mod);
    }
    const bytes = await response.arrayBuffer();
    return await initSiteKeywordMatcherWasm(bytes);
  })().catch((err) => {
    if (!hasCustomFetch) cachedByUrl.delete(cacheKey);
    throw err;
  });
  if (!hasCustomFetch) cachedByUrl.set(cacheKey, promise);
  return promise;
}

function hitsEqual(oracleHits, wasmHits) {
  if (oracleHits.length !== wasmHits.length) return false;
  for (let i = 0; i < oracleHits.length; i += 1) {
    if (
      oracleHits[i]?.object_ref !== wasmHits[i]?.object_ref
      || JSON.stringify(oracleHits[i]?.match_evidence ?? null)
        !== JSON.stringify(wasmHits[i]?.match_evidence ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function nowMs() {
  return typeof performance?.now === "function" ? performance.now() : Date.now();
}

export function createSiteKeywordSearch({
  engine = resolveSiteKeywordEngine(),
  wasmUrl = DEFAULT_SITE_WASM_URL,
  fetchImpl = null,
  onShadow = null,
} = {}) {
  let wasmPromise = null;
  const getWasm = () => {
    if (!wasmPromise) {
      wasmPromise = loadSiteKeywordMatcherWasm({
        wasmUrl,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }
    return wasmPromise;
  };

  async function searchKeywordDocuments(documents = [], resolved, options = {}) {
    if (engine === "js") {
      return jsSearchKeywordDocuments(documents, resolved, options);
    }
    if (engine === "wasm") {
      try {
        const wasm = await getWasm();
        return wasm.searchKeywordDocuments(documents, resolved, options);
      } catch {
        return jsSearchKeywordDocuments(documents, resolved, options);
      }
    }
    const jsStart = nowMs();
    const oracleHits = jsSearchKeywordDocuments(documents, resolved, options);
    const jsMs = nowMs() - jsStart;
    try {
      const wasm = await getWasm();
      const wasmStart = nowMs();
      const wasmHits = wasm.searchKeywordDocuments(documents, resolved, options);
      const wasmMs = nowMs() - wasmStart;
      const report = {
        match: hitsEqual(oracleHits, wasmHits),
        docs: Array.isArray(documents) ? documents.length : 0,
        oracle_hits: oracleHits.length,
        wasm_hits: wasmHits.length,
        js_ms: Number(jsMs.toFixed(2)),
        wasm_ms: Number(wasmMs.toFixed(2)),
      };
      if (typeof onShadow === "function") onShadow(report);
    } catch (error) {
      if (typeof onShadow === "function") {
        onShadow({ match: null, error: error?.message || String(error) });
      }
    }
    return oracleHits;
  }

  async function matchKeywordDocument(document = {}, resolved) {
    if (engine === "wasm") {
      try {
        const wasm = await getWasm();
        return wasm.matchKeywordDocument(document, resolved);
      } catch {
        return jsMatchKeywordDocument(document, resolved);
      }
    }
    return jsMatchKeywordDocument(document, resolved);
  }

  async function keywordTextMatches(value, resolved) {
    if (engine === "wasm") {
      try {
        const wasm = await getWasm();
        return wasm.keywordTextMatches(value, resolved);
      } catch {
        return jsKeywordTextMatches(value, resolved);
      }
    }
    return jsKeywordTextMatches(value, resolved);
  }

  return {
    engine,
    searchKeywordDocuments,
    matchKeywordDocument,
    keywordTextMatches,
  };
}
