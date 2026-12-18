// Portable Rust/WASM adapter for Pilot D (`cityscroll.search_index.v1`):
// compact delta-varint binary inverted index supporting CNF retrieval groups
// (AND across groups, OR across plural/synonym variants), BM25 ranking, and per-family filtering.
// The legacy shadow engine token is retired: unknown tokens normalize to the d1_fts5 fallback.
//
// Zero top-level Node builtins so this module stays Cloudflare Worker bundle safe.

export const SEARCH_INDEX_WASM_VERSION = "cityscroll_search_index_wasm_v1";
export const VALID_SEARCH_INDEX_ENGINES = Object.freeze(["d1_fts5", "wasm_idx"]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export function shouldUseNodeFsWasmLoader(opts = {}) {
  if (typeof globalThis.WebSocketPair !== "undefined") return false;
  if (typeof globalThis.navigator !== "undefined" && globalThis.navigator?.userAgent === "Cloudflare-Workers") {
    return false;
  }
  const proc = Object.hasOwn(opts, "proc") ? opts.proc : (typeof process !== "undefined" ? process : undefined);
  return Boolean(proc?.versions?.node);
}

export function normalizeSearchIndexEngine(env = null, fallback = "d1_fts5") {
  const raw = String(env?.SEARCH_INDEX_ENGINE ?? fallback).trim().toLowerCase();
  return VALID_SEARCH_INDEX_ENGINES.includes(raw) ? raw : fallback;
}

async function instantiateModule(source) {
  if (source instanceof WebAssembly.Instance) return source;
  if (source instanceof WebAssembly.Module) return WebAssembly.instantiate(source, {});
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    const bytes = source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return instance;
  }
  throw new TypeError("createSearchIndexWasmAdapter expects a WebAssembly.Module, Instance, ArrayBuffer, or TypedArray");
}

function buildAdapter(instance) {
  const {
    memory,
    alloc,
    dealloc,
    build_index_bin: wasmBuildIndexBin,
    load_index_bin: wasmLoadIndexBin,
    query_index_json: wasmQueryIndexJson,
  } = instance.exports;

  function callBytesExport(fn, inputBytes) {
    const inLen = inputBytes.byteLength;
    const inPtr = inLen > 0 ? alloc(inLen) : 0;
    if (inLen > 0) new Uint8Array(memory.buffer, inPtr, inLen).set(inputBytes);
    let packed;
    try {
      packed = fn(inPtr, inLen);
    } finally {
      if (inLen > 0) dealloc(inPtr, inLen);
    }
    const outPtr = Number((packed >> 32n) & 0xffffffffn);
    const outLen = Number(packed & 0xffffffffn);
    try {
      return new Uint8Array(memory.buffer, outPtr, outLen).slice();
    } finally {
      if (outPtr !== 0 && outLen > 0) dealloc(outPtr, outLen);
    }
  }

  function buildIndexBin(docs = []) {
    const payload = textEncoder.encode(JSON.stringify(docs));
    return callBytesExport(wasmBuildIndexBin, payload);
  }

  function loadIndexBin(indexBytes) {
    const bytes = indexBytes instanceof Uint8Array ? indexBytes : new Uint8Array(indexBytes);
    const ptr = alloc(bytes.byteLength);
    try {
      new Uint8Array(memory.buffer, ptr, bytes.byteLength).set(bytes);
      const rc = wasmLoadIndexBin(ptr, bytes.byteLength);
      if (rc !== 0) throw new Error(`search_index_wasm load_index_bin failed (rc=${rc})`);
    } finally {
      dealloc(ptr, bytes.byteLength);
    }
  }

  function queryIndex({ groups = [], family = null, limit = 100 } = {}) {
    const payload = textEncoder.encode(JSON.stringify({ groups, family, limit }));
    const outBytes = callBytesExport(wasmQueryIndexJson, payload);
    const parsed = JSON.parse(textDecoder.decode(outBytes));
    if (parsed?.error) throw new Error(`search_index_wasm error: ${parsed.error}`);
    return parsed;
  }

  return Object.freeze({
    version: SEARCH_INDEX_WASM_VERSION,
    buildIndexBin,
    loadIndexBin,
    queryIndex,
  });
}

export async function createSearchIndexWasmAdapter(source) {
  return buildAdapter(await instantiateModule(source));
}

let defaultPromise = null;

export async function loadDefaultSearchIndexWasm(opts = {}) {
  if (!opts.wasmSource && defaultPromise) return defaultPromise;
  const loader = (async () => {
    if (opts.wasmSource) return createSearchIndexWasmAdapter(opts.wasmSource);
    if (shouldUseNodeFsWasmLoader()) {
      const fsSpecifier = "node:fs";
      const { readFileSync } = await import(fsSpecifier);
      const bytes = readFileSync(new URL("./search_index_wasm.wasm", import.meta.url));
      return createSearchIndexWasmAdapter(bytes);
    }
    const mod = await import("./search_index_wasm.wasm");
    return createSearchIndexWasmAdapter(mod.default || mod);
  })();
  if (!opts.wasmSource) {
    defaultPromise = loader.catch((err) => {
      defaultPromise = null;
      throw err;
    });
  }
  return loader;
}
