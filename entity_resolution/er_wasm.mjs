// Portable Rust/WASM Strangler Fig adapter for CityScroll entity_resolution.
//
// Zero top-level Node builtins so this module stays Worker/browser bundle safe.
// In Node.js, `loadDefaultErWasm()` loads `cityscroll_er_wasm.wasm` via dynamic
// `node:fs/promises` only when `shouldUseNodeFsWasmLoader()` returns true.
// In Cloudflare Workers or browsers, pass a compiled `WebAssembly.Module`,
// `ArrayBuffer`, or `Uint8Array` directly to `createErWasmAdapter(source)`.

import { agencyCanonicalId, vendorStem as vendorStemJs } from "./normalizers/index.mjs";
import { generateCandidates as generateCandidatesJs } from "./candidate_generation/index.mjs";
import { extractFeatures as extractFeaturesJs } from "./features/index.mjs";
import { scorePair as scorePairJs } from "./scorers/conventional_v2.mjs";
import { sha256Hex as sha256HexJs } from "./hash.mjs";
import { BLOCKER_ID } from "./eval/blockers/token_v0.mjs";

export const ER_WASM_VERSION = "cityscroll_er_wasm_v1";
export const VALID_ER_ENGINES = Object.freeze(["js", "shadow", "wasm"]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function shouldUseNodeFsWasmLoader() {
  if (typeof globalThis.WebSocketPair !== "undefined") return false;
  if (typeof globalThis.navigator !== "undefined" && globalThis.navigator?.userAgent === "Cloudflare-Workers") {
    return false;
  }
  return typeof process !== "undefined" && Boolean(process?.versions?.node);
}

export function normalizeErEngine(raw, fallback = "js") {
  const s = String(raw ?? "").trim().toLowerCase();
  return VALID_ER_ENGINES.includes(s) ? s : fallback;
}

export function resolveErEngine(env = typeof process !== "undefined" ? process.env : undefined, fallback = "js") {
  const raw = env?.ER_ENGINE ?? env?.CITYSCROLL_ER_ENGINE;
  return normalizeErEngine(raw, fallback);
}

function prepareRecordForWasm(record, defaultEntityType = "vendor") {
  if (!record || typeof record !== "object") return null;
  const entityType = record.entity_type || defaultEntityType || "vendor";
  const displayName = record.display_name !== undefined
    ? record.display_name
    : (record.vendor_name !== undefined ? record.vendor_name : record.name);
  const out = {};
  if (displayName !== undefined) out.display_name = displayName;
  if (record.vendor_name !== undefined) out.vendor_name = record.vendor_name;
  if (record.name !== undefined) out.name = record.name;
  if (record.entity_type !== undefined) out.entity_type = record.entity_type;
  if (record.pin !== undefined) out.pin = record.pin;
  if (record.epin !== undefined) out.epin = record.epin;
  if (record.contract_id !== undefined) out.contract_id = record.contract_id;
  if (record.fms_contract_id !== undefined) out.fms_contract_id = record.fms_contract_id;
  if (record.authority_key !== undefined) out.authority_key = record.authority_key;
  if (record.authority_keys !== undefined) out.authority_keys = record.authority_keys;
  if (record.attrs !== undefined) out.attrs = record.attrs;
  if (entityType === "agency") {
    out._canonical_agency_id = agencyCanonicalId(displayName ?? "");
  }
  return out;
}

async function instantiateErModule(source) {
  if (source instanceof WebAssembly.Instance) {
    return source;
  }
  if (source instanceof WebAssembly.Module) {
    return WebAssembly.instantiate(source, {});
  }
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    const bytes = source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return instance;
  }
  throw new TypeError("createErWasmAdapter expects a WebAssembly.Module, WebAssembly.Instance, ArrayBuffer, or TypedArray");
}

function buildAdapter(instance) {
  const {
    memory,
    alloc,
    dealloc,
    sha256_hex: wasmSha256Hex,
    vendor_stem_batch: wasmVendorStemBatch,
    generate_candidates_indices: wasmGenerateCandidatesIndices,
    score_pairs_batch: wasmScorePairsBatch,
    block_and_score_records: wasmBlockAndScoreRecords,
  } = instance.exports;

  function callStringExport(fn, inputString) {
    const inputBytes = textEncoder.encode(inputString);
    const inLen = inputBytes.length;
    const inPtr = inLen > 0 ? alloc(inLen) : 0;
    if (inLen > 0) {
      new Uint8Array(memory.buffer, inPtr, inLen).set(inputBytes);
    }
    let packed;
    try {
      packed = fn(inPtr, inLen);
    } finally {
      if (inLen > 0) dealloc(inPtr, inLen);
    }
    const outPtr = Number((packed >> 32n) & 0xffffffffn);
    const outLen = Number(packed & 0xffffffffn);
    try {
      return textDecoder.decode(new Uint8Array(memory.buffer, outPtr, outLen));
    } finally {
      if (outPtr !== 0 && outLen > 0) dealloc(outPtr, outLen);
    }
  }

  function callJsonExport(fn, payload) {
    const raw = callStringExport(fn, JSON.stringify(payload));
    const parsed = JSON.parse(raw);
    if (parsed && !Array.isArray(parsed) && typeof parsed.error === "string") {
      throw new Error(`cityscroll-er-wasm error: ${parsed.error}`);
    }
    return parsed;
  }

  function sha256Hex(text) {
    return callStringExport(wasmSha256Hex, String(text));
  }

  function vendorStemBatch(names = []) {
    const list = Array.isArray(names) ? names.map((n) => (n == null ? "" : String(n))) : [];
    return callJsonExport(wasmVendorStemBatch, list);
  }

  function generateCandidates(records = [], opts = {}) {
    const blocker = opts.blocker || BLOCKER_ID;
    if (blocker === "none") return [];
    if (blocker !== BLOCKER_ID && blocker !== "token_v0") {
      throw new Error(`unknown candidate blocker: ${blocker}`);
    }
    const list = Array.isArray(records) ? records : [];
    const defaultEntityType = opts.entityType || "vendor";
    const prepared = list.map((rec) => prepareRecordForWasm(rec, defaultEntityType));
    const rows = callJsonExport(wasmGenerateCandidatesIndices, {
      records: prepared,
      entity_type: defaultEntityType,
    });
    return rows.map((row) => ({
      left: list[row.left_index],
      right: list[row.right_index],
      shared_keys: row.shared_keys,
      blocker: BLOCKER_ID,
    }));
  }

  function scorePairsBatch(pairs = [], opts = {}) {
    const defaultEntityType = opts.entityType;
    const includeFeatures = Boolean(opts.includeFeatures);
    const preparedPairs = (Array.isArray(pairs) ? pairs : []).map((p) => {
      const et = p.entity_type || p.entityType || defaultEntityType || p.left?.entity_type || p.right?.entity_type || "vendor";
      return {
        left: prepareRecordForWasm(p.left, et) || {},
        right: prepareRecordForWasm(p.right, et) || {},
        entity_type: et,
      };
    });
    return callJsonExport(wasmScorePairsBatch, {
      pairs: preparedPairs,
      include_features: includeFeatures,
    });
  }

  function blockAndScore(records = [], opts = {}) {
    const blocker = opts.blocker || BLOCKER_ID;
    if (blocker === "none") return [];
    if (blocker !== BLOCKER_ID && blocker !== "token_v0") {
      throw new Error(`unknown candidate blocker: ${blocker}`);
    }
    const list = Array.isArray(records) ? records : [];
    const defaultEntityType = opts.entityType || "vendor";
    const includeFeatures = Boolean(opts.includeFeatures);
    const prepared = list.map((rec) => prepareRecordForWasm(rec, defaultEntityType));
    const rows = callJsonExport(wasmBlockAndScoreRecords, {
      records: prepared,
      entity_type: defaultEntityType,
      include_features: includeFeatures,
    });
    return rows.map((row) => {
      const out = {
        left: list[row.left_index],
        right: list[row.right_index],
        left_index: row.left_index,
        right_index: row.right_index,
        shared_keys: row.shared_keys,
        blocker: BLOCKER_ID,
        score: row.score,
      };
      if (includeFeatures && row.features) out.features = row.features;
      return out;
    });
  }

  return Object.freeze({
    version: ER_WASM_VERSION,
    sha256Hex,
    vendorStemBatch,
    generateCandidates,
    scorePairsBatch,
    blockAndScore,
  });
}

export async function createErWasmAdapter(source) {
  const instance = await instantiateErModule(source);
  return buildAdapter(instance);
}

let cachedDefaultPromise = null;

export async function loadDefaultErWasm(opts = {}) {
  const wasmUrl = opts.wasmUrl || new URL("./cityscroll_er_wasm.wasm", import.meta.url);
  if (!opts.wasmUrl && cachedDefaultPromise) return cachedDefaultPromise;

  const loader = (async () => {
    if (opts.wasmSource) {
      return createErWasmAdapter(opts.wasmSource);
    }
    const urlObj = wasmUrl instanceof URL ? wasmUrl : new URL(String(wasmUrl));
    const hasCustomFetch = typeof opts.fetchImpl === "function";
    if (!hasCustomFetch && urlObj.protocol === "file:" && shouldUseNodeFsWasmLoader()) {
      const { readFile } = await import("node:fs/promises");
      const bytes = await readFile(urlObj);
      return createErWasmAdapter(bytes);
    }
    const fetchFn = hasCustomFetch ? opts.fetchImpl : globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("No fetch implementation available to load cityscroll_er_wasm.wasm");
    }
    const res = await fetchFn(urlObj);
    if (!res.ok) {
      throw new Error(`Failed to fetch cityscroll_er_wasm.wasm: HTTP ${res.status}`);
    }
    return createErWasmAdapter(await res.arrayBuffer());
  })();

  if (!opts.wasmUrl) {
    cachedDefaultPromise = loader.catch((err) => {
      cachedDefaultPromise = null;
      throw err;
    });
  }
  return loader;
}

/**
 * Strangler Fig orchestrator for candidate generation + conventional_v2 scoring.
 * Supports `engine = "js" | "shadow" | "wasm"` with automatic JS fallback on
 * WASM errors.
 */
export async function runErEngine(records = [], opts = {}) {
  const engine = normalizeErEngine(opts.engine ?? resolveErEngine(), "js");
  const includeFeatures = Boolean(opts.includeFeatures);
  const onTelemetry = typeof opts.onTelemetry === "function" ? opts.onTelemetry : null;

  const runJs = () => {
    const cands = generateCandidatesJs(records, opts);
    return cands.map((cand) => {
      const features = extractFeaturesJs(cand.left, cand.right, opts);
      const score = scorePairJs(cand.left, cand.right, features, opts);
      const out = {
        left: cand.left,
        right: cand.right,
        shared_keys: cand.shared_keys,
        blocker: cand.blocker,
        score,
      };
      if (includeFeatures) out.features = features;
      return out;
    });
  };

  if (engine === "js") {
    return runJs();
  }

  let adapter;
  try {
    adapter = opts.adapter || await loadDefaultErWasm(opts);
  } catch (err) {
    onTelemetry?.({
      event: "er_wasm_fallback",
      engine,
      stage: "load",
      error: err?.message || String(err),
    });
    return runJs();
  }

  if (engine === "wasm") {
    try {
      const rows = adapter.blockAndScore(records, opts);
      onTelemetry?.({
        event: "er_wasm",
        engine: "wasm",
        records: Array.isArray(records) ? records.length : 0,
        pairs: rows.length,
      });
      return rows;
    } catch (err) {
      onTelemetry?.({
        event: "er_wasm_fallback",
        engine: "wasm",
        stage: "exec",
        error: err?.message || String(err),
      });
      return runJs();
    }
  }

  // engine === "shadow": JS remains authoritative; compare against WASM output.
  const jsRows = runJs();
  try {
    const wasmRows = adapter.blockAndScore(records, opts);
    const sameLen = jsRows.length === wasmRows.length;
    let mismatches = 0;
    if (sameLen) {
      for (let i = 0; i < jsRows.length; i++) {
        const a = jsRows[i];
        const b = wasmRows[i];
        if (
          a.left !== b.left ||
          a.right !== b.right ||
          a.score.decision !== b.score.decision ||
          a.score.confidence !== b.score.confidence ||
          a.score.method !== b.score.method ||
          a.shared_keys.length !== b.shared_keys.length ||
          a.shared_keys.some((k, idx) => k !== b.shared_keys[idx])
        ) {
          mismatches += 1;
        }
      }
    }
    onTelemetry?.({
      event: "er_shadow",
      engine: "shadow",
      match: sameLen && mismatches === 0,
      js_pairs: jsRows.length,
      wasm_pairs: wasmRows.length,
      mismatches,
    });
  } catch (err) {
    onTelemetry?.({
      event: "er_shadow_error",
      engine: "shadow",
      error: err?.message || String(err),
    });
  }
  return jsRows;
}

export function compareVendorStemsWithWasm(adapter, names = []) {
  const js = names.map((n) => vendorStemJs(n));
  const wasm = adapter.vendorStemBatch(names);
  const diffs = [];
  for (let i = 0; i < names.length; i++) {
    if (js[i] !== wasm[i]) {
      diffs.push({ index: i, input: names[i], js: js[i], wasm: wasm[i] });
    }
  }
  return { total: names.length, diffs };
}

export function compareSha256WithWasm(adapter, inputs = []) {
  const diffs = [];
  for (let i = 0; i < inputs.length; i++) {
    const js = sha256HexJs(inputs[i]);
    const wasm = adapter.sha256Hex(inputs[i]);
    if (js !== wasm) diffs.push({ index: i, input: inputs[i], js, wasm });
  }
  return { total: inputs.length, diffs };
}
