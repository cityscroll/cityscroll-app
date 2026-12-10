import { matchKeywordDocument, searchKeywordDocuments } from "../../../site/keyword_matcher.mjs";
import { runKeywordMatcherStrangler } from "./keyword_matcher_wasm.mjs";
import { normalizeSearchIndexEngine } from "./search_index_wasm.mjs";
import { searchKeywordFamilyFromWasmR2 } from "./search_index_r2.mjs";
import { emitEngineTelemetry } from "./engine_telemetry.mjs";

// Keep the D1 payload bounded even when callers ask for a larger family
// snapshot. The public search route returns at most 100 results, and the FTS
// rank is the only useful ordering for choosing those candidates.
const FAMILY_LIMIT = 100;

function ftsToken(value) {
  const token = String(value || "").replace(/[^\p{L}\p{N}_-]/gu, "");
  return token ? `"${token.replaceAll('"', '""')}"` : null;
}

function pluralVariants(token) {
  const value = String(token || "");
  const variants = [value];
  if (value.length > 3 && !/(ss|us|is)$/.test(value)) {
    variants.push(value.endsWith("s") ? value.slice(0, -1) : `${value}s`);
  }
  return [...new Set(variants)];
}

function ftsQuery(resolved) {
  const groups = resolved?.retrieval_groups?.length
    ? resolved.retrieval_groups
    : (resolved?.canonical_tokens || []).map((token) => [token]);
  const clauses = groups.map((group) => {
    const variants = group.flatMap(pluralVariants).map(ftsToken).filter(Boolean);
    return variants.length > 1 ? `(${variants.join(" OR ")})` : variants[0];
  }).filter(Boolean);
  return clauses.join(" AND ");
}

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

function parseDocument(row) {
  try {
    const doc = JSON.parse(row.document_json);
    if (doc && typeof doc.summary === "string") {
      doc.summary = formatSearchSummaryCurrency(doc.summary, doc);
    }
    return doc;
  } catch {
    return null;
  }
}

function matchIdentityKey(match) {
  const doc = match?.document || match;
  return String(doc?.object_ref || doc?.id || doc?.title || "");
}

async function familyMeta(db, familyId) {
  const row = await db.prepare(
    "SELECT source, as_of, source_row_count, indexed_count, coverage_json FROM keyword_search_families WHERE family_id = ?",
  ).bind(familyId).first();
  if (!row) return null;
  let coverage = [];
  try { coverage = JSON.parse(row.coverage_json || "[]"); } catch { coverage = []; }
  return {
    source: row.source || null,
    as_of: row.as_of || null,
    source_row_count: Number(row.source_row_count) || 0,
    indexed_count: Number(row.indexed_count) || 0,
    coverage,
    documents: [],
  };
}

async function searchKeywordFamilyViaD1Only(db, familyId, resolved, { candidateLimit, env, ctx }) {
  const family = await familyMeta(db, familyId);
  if (!family) return { family: null, matches: [] };
  const query = ftsQuery(resolved);
  if (!query) return { family, matches: [] };
  const result = await db.prepare(`
    SELECT d.document_json
    FROM keyword_search_fts f
    JOIN keyword_search_documents d ON d.document_id = f.document_id
    WHERE f.family_id = ? AND keyword_search_fts MATCH ?
    ORDER BY bm25(keyword_search_fts) ASC, d.ordinal ASC, d.document_id ASC
    LIMIT ?
  `).bind(familyId, query, candidateLimit).all();
  const documents = (result?.results || []).map(parseDocument).filter(Boolean);
  const matches = await runKeywordMatcherStrangler({
    documents,
    resolved,
    limit: candidateLimit,
    familyId,
    env,
    ctx,
    jsSearch: searchKeywordDocuments,
  });
  return { family, matches };
}

/**
 * Query FTS candidates, then run the canonical exact-token matcher over only
 * those rows. Supports Pilot D (`SEARCH_INDEX_ENGINE=d1_fts5|shadow_wasm_idx|wasm_idx`)
 * using the R2-backed compact WASM inverted index (`env.DATA_PLANE`) with automatic
 * D1 fallback and Pilot E (`ENGINE_TELEMETRY_ENABLED=true`) Analytics Engine telemetry.
 * A D1 error is intentionally thrown when D1 is the active or fallback path so callers
 * publish the existing unknown state instead of falling back to a corpus import.
 */
export async function searchKeywordFamilyFromD1(
  db,
  familyId,
  resolved,
  { limit = FAMILY_LIMIT, env = null, ctx = null } = {},
) {
  const candidateLimit = Math.min(FAMILY_LIMIT, Math.max(Number(limit) || FAMILY_LIMIT, 1));
  const indexMode = normalizeSearchIndexEngine(env, "d1_fts5");

  // Authoritative Pilot D path (`wasm_idx`) with automatic try/catch fallback to D1
  if (indexMode === "wasm_idx" && env?.DATA_PLANE) {
    const t0 = performance.now();
    try {
      const wasmRes = await searchKeywordFamilyFromWasmR2(env, familyId, resolved, { limit: candidateLimit });
      if (wasmRes) {
        if (!wasmRes.family) return { family: null, matches: [] };
        const matches = await runKeywordMatcherStrangler({
          documents: wasmRes.documents,
          resolved,
          limit: candidateLimit,
          familyId,
          env,
          ctx,
          jsSearch: searchKeywordDocuments,
        });
        const durationMs = Number((performance.now() - t0).toFixed(2));
        console.log("search_index_wasm:", JSON.stringify({
          family: familyId,
          hits: matches.length,
          wasm_ms: wasmRes.stats.wasmMs,
          total_ms: durationMs,
          rangeCalls: wasmRes.stats.rangeCalls,
          bytes: wasmRes.stats.bytesRead,
        }));
        emitEngineTelemetry(env, {
          engine: "search_index_wasm",
          surface: "worker",
          family: familyId,
          mode: "wasm",
          outcome: "ok",
          durationMs,
          rows: matches.length,
          bytes: wasmRes.stats.bytesRead,
        });
        return { family: wasmRes.family, matches };
      }
    } catch (err) {
      const durationMs = Number((performance.now() - t0).toFixed(2));
      console.warn("search_index_wasm_fallback:", JSON.stringify({
        family: familyId,
        error: String(err?.message || err),
      }));
      emitEngineTelemetry(env, {
        engine: "search_index_wasm",
        surface: "worker",
        family: familyId,
        mode: "wasm",
        outcome: "fallback",
        durationMs,
        rows: 0,
        bytes: 0,
      });
    }
  }

  if (!db) throw new Error("keyword read model unavailable");
  const tD1 = performance.now();
  const d1Out = await searchKeywordFamilyViaD1Only(db, familyId, resolved, { candidateLimit, env, ctx });
  const d1Ms = Number((performance.now() - tD1).toFixed(2));

  if (indexMode === "shadow_wasm_idx" && env?.DATA_PLANE && d1Out.family) {
    const shadowJob = (async () => {
      const tW = performance.now();
      try {
        const wasmRes = await searchKeywordFamilyFromWasmR2(env, familyId, resolved, { limit: candidateLimit });
        if (!wasmRes?.family) return;
        const wasmMatches = await runKeywordMatcherStrangler({
          documents: wasmRes.documents,
          resolved,
          limit: candidateLimit,
          familyId,
          env,
          ctx: null,
          jsSearch: searchKeywordDocuments,
        });
        const d1Keys = new Set(d1Out.matches.map(matchIdentityKey));
        const wasmKeys = new Set(wasmMatches.map(matchIdentityKey));
        let overlap = 0;
        for (const k of d1Keys) {
          if (wasmKeys.has(k)) overlap += 1;
        }
        const recall = d1Keys.size === 0 ? 1 : Number((overlap / d1Keys.size).toFixed(4));
        const match = d1Keys.size === wasmKeys.size && overlap === d1Keys.size;
        const totalMs = Number((performance.now() - tW).toFixed(2));
        console.log("search_index_shadow:", JSON.stringify({
          family: familyId,
          match,
          recall,
          d1Hits: d1Keys.size,
          wasmHits: wasmKeys.size,
          d1_ms: d1Ms,
          wasm_ms: wasmRes.stats.wasmMs,
          total_ms: totalMs,
          rangeCalls: wasmRes.stats.rangeCalls,
          bytes: wasmRes.stats.bytesRead,
        }));
        emitEngineTelemetry(env, {
          engine: "search_index_wasm",
          surface: "worker",
          family: familyId,
          mode: "shadow",
          outcome: match ? "match" : (recall >= 0.99 ? "superset" : "mismatch"),
          durationMs: totalMs,
          rows: wasmKeys.size,
          bytes: wasmRes.stats.bytesRead,
        });
      } catch (err) {
        console.warn("search_index_shadow_error:", JSON.stringify({
          family: familyId,
          error: String(err?.message || err),
        }));
        emitEngineTelemetry(env, {
          engine: "search_index_wasm",
          surface: "worker",
          family: familyId,
          mode: "shadow",
          outcome: "error",
          durationMs: Number((performance.now() - tW).toFixed(2)),
          rows: 0,
          bytes: 0,
        });
      }
    })();
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(shadowJob);
    } else {
      await shadowJob;
    }
  } else {
    emitEngineTelemetry(env, {
      engine: "search_index_d1",
      surface: "worker",
      family: familyId,
      mode: "d1_fts5",
      outcome: "ok",
      durationMs: d1Ms,
      rows: d1Out.matches.length,
      bytes: 0,
    });
  }

  return d1Out;
}

export async function exactKeywordDocumentFromD1(db, familyId, objectRef, sourceRef) {
  if (!db) return null;
  const result = await db.prepare(
    "SELECT document_json, source_observation_refs_json FROM keyword_search_documents WHERE family_id = ? AND object_ref = ?",
  ).bind(familyId, objectRef).all();
  for (const row of result?.results || []) {
    let refs = [];
    try { refs = JSON.parse(row.source_observation_refs_json || "[]"); } catch { refs = []; }
    if (!refs.includes(sourceRef)) continue;
    try { return JSON.parse(row.document_json); } catch { return null; }
  }
  return null;
}

export function keywordDocumentMatches(document, resolved) {
  return matchKeywordDocument(document, resolved);
}
