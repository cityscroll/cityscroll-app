/**
 * Portable ESM Strangler Fig adapter for `cityscroll.keyword_match.v1`.
 *
 * Works identically in Cloudflare Workers (`workerd`, static CompiledWasm import)
 * and Node.js >= 18 (`node --test`, fs fallback) without `nodejs_compat`.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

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

export async function initKeywordMatcherWasm(wasmSource) {
  let instance;
  if (wasmSource instanceof WebAssembly.Module) {
    instance = await WebAssembly.instantiate(wasmSource, {});
  } else {
    const res = await WebAssembly.instantiate(wasmSource, {});
    instance = res.instance;
  }
  const ex = instance.exports;
  const mem = () => new Uint8Array(ex.memory.buffer);

  // Auto-detect host Intl.Segmenter("en-US") CLDR colon/dot tailoring (Cloudflare workerd vs Node ICU)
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
    const slice = mem().subarray(ptr, ptr + len);
    return JSON.parse(decoder.decode(slice));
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

  function searchKeywordDocumentsCached(documents = [], resolved, { limit = 8 } = {}) {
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

  function searchKeywordDocumentsBatch(documents = [], resolved, { limit = 8 } = {}) {
    if (!Array.isArray(documents) || documents.length === 0) return Object.freeze([]);
    const lim = Math.max(0, Number(limit) || 0);
    if (lim === 0) return Object.freeze([]);
    const qstr = queryStringFrom(resolved);
    if (!qstr) return Object.freeze([]);

    const bin = encodeCorpusBinary(documents);
    const bptr = writeBytesToWasm(bin);
    const qbytes = encoder.encode(qstr);
    const qptr = writeBytesToWasm(qbytes);
    try {
      ex.search_batch(bptr, bin.length, qptr, qbytes.length, lim);
    } finally {
      ex.wasm_free(bptr, bin.length);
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

  function keywordTextMatches(value, resolved) {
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

  function matchKeywordDocument(doc = {}, resolved) {
    const hits = searchKeywordDocumentsBatch([doc], resolved, { limit: 1 });
    return hits.length ? hits[0].match_evidence : null;
  }

  return {
    setCldrEnSplit: (enabled) => {
      if (typeof ex.set_cldr_en_split === "function") ex.set_cldr_en_split(enabled ? 1 : 0);
    },
    ensureCorpus,
    searchKeywordDocumentsCached,
    searchKeywordDocumentsBatch,
    keywordTextMatches,
    matchKeywordDocument,
  };
}

let defaultWasmPromise = null;

export function shouldUseNodeFsWasmLoader(opts = {}) {
  const metaUrl = Object.hasOwn(opts, "metaUrl") ? opts.metaUrl : import.meta?.url;
  const proc = Object.hasOwn(opts, "proc")
    ? opts.proc
    : (typeof process !== "undefined" ? process : undefined);
  return typeof metaUrl === "string"
    && metaUrl.startsWith("file:")
    && Boolean(proc?.versions?.node);
}

/**
 * Load and cache the bundled WASM module once per Worker isolate or Node process.
 * Static specifier inside dynamic import lets Wrangler bundle it as CompiledWasm
 * while keeping Node.js test runs free of top-level `.wasm` ESM extension errors.
 */
export function loadDefaultKeywordMatcherWasm() {
  if (!defaultWasmPromise) {
    defaultWasmPromise = (async () => {
      if (shouldUseNodeFsWasmLoader()) {
        const fsSpecifier = "node:fs";
        const { readFileSync } = await import(fsSpecifier);
        const bytes = readFileSync(new URL("./keyword_matcher_wasm.wasm", import.meta.url));
        return await initKeywordMatcherWasm(bytes);
      }
      const mod = await import("./keyword_matcher_wasm.wasm");
      return await initKeywordMatcherWasm(mod.default || mod);
    })().catch((err) => {
      defaultWasmPromise = null;
      throw err;
    });
  }
  return defaultWasmPromise;
}

export function normalizeKeywordMatcherEngine(env) {
  const raw = String(env?.KEYWORD_MATCHER_ENGINE || "js").trim().toLowerCase();
  if (raw === "shadow" || raw === "wasm") return raw;
  return "js";
}

function compareMatchArrays(oracleHits, candHits) {
  if (oracleHits.length !== candHits.length) return false;
  for (let i = 0; i < oracleHits.length; i += 1) {
    if (
      oracleHits[i]?.object_ref !== candHits[i]?.object_ref
      || JSON.stringify(oracleHits[i]?.match_evidence ?? null)
        !== JSON.stringify(candHits[i]?.match_evidence ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Execute the keyword matcher strangler seam for a bounded D1 candidate batch:
 *   - "js"     (default): unmodified JS oracle, zero WASM overhead
 *   - "shadow": JS oracle returns authoritatively; WASM compares off critical path
 *               via ctx.waitUntil() and logs non-secret parity/timing telemetry
 *   - "wasm":   WASM candidate with automatic fallback to JS oracle on any error
 */
export async function runKeywordMatcherStrangler({
  documents,
  resolved,
  limit,
  familyId = "unknown",
  env = null,
  ctx = null,
  jsSearch,
  wasmLoader = loadDefaultKeywordMatcherWasm,
  onShadowResult = null,
}) {
  const engine = normalizeKeywordMatcherEngine(env);
  if (engine === "js") {
    return jsSearch(documents, resolved, { limit });
  }

  if (engine === "wasm") {
    try {
      const wasm = await wasmLoader();
      const matches = wasm.searchKeywordDocumentsBatch(documents, resolved, { limit });
      console.log("keyword_matcher_wasm:", JSON.stringify({
        family: familyId,
        docs: Array.isArray(documents) ? documents.length : 0,
        hits: matches.length,
      }));
      return matches;
    } catch (err) {
      console.warn("keyword_matcher_wasm_fallback:", JSON.stringify({
        family: familyId,
        docs: Array.isArray(documents) ? documents.length : 0,
        error: String(err?.message || err),
      }));
      return jsSearch(documents, resolved, { limit });
    }
  }

  // engine === "shadow": JS oracle is authoritative; WASM runs non-consequentially
  const tJs0 = nowMs();
  const oracleMatches = jsSearch(documents, resolved, { limit });
  const jsMs = +(nowMs() - tJs0).toFixed(3);

  const shadowTask = (async () => {
    try {
      const wasm = await wasmLoader();
      const tWasm0 = nowMs();
      const wasmMatches = wasm.searchKeywordDocumentsBatch(documents, resolved, { limit });
      const wasmMs = +(nowMs() - tWasm0).toFixed(3);
      const match = compareMatchArrays(oracleMatches, wasmMatches);
      const receipt = {
        family: familyId,
        docs: Array.isArray(documents) ? documents.length : 0,
        oracle_hits: oracleMatches.length,
        wasm_hits: wasmMatches.length,
        match,
        js_ms: jsMs,
        wasm_ms: wasmMs,
      };
      if (onShadowResult) {
        onShadowResult(receipt);
      } else {
        console.log("keyword_matcher_shadow:", JSON.stringify(receipt));
      }
    } catch (err) {
      const receipt = {
        family: familyId,
        docs: Array.isArray(documents) ? documents.length : 0,
        oracle_hits: oracleMatches.length,
        wasm_hits: null,
        match: false,
        js_ms: jsMs,
        wasm_ms: null,
        error: String(err?.message || err),
      };
      if (onShadowResult) {
        onShadowResult(receipt);
      } else {
        console.warn("keyword_matcher_shadow_error:", JSON.stringify(receipt));
      }
    }
  })();

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(shadowTask);
  } else {
    void shadowTask;
  }

  return oracleMatches;
}
