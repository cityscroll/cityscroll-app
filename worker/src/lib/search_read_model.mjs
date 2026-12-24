import {
  matchKeywordDocument,
  resolveKeywordQuery,
  searchKeywordDocuments,
} from "../../../site/keyword_matcher.mjs";
import {
  nameRecallFoldedResolved,
  searchNameRecallFamily,
} from "../../../capabilities/name_recall.mjs";
import { runKeywordMatcherStrangler } from "./keyword_matcher_wasm.mjs";
import { normalizeSearchIndexEngine } from "./search_index_wasm.mjs";
import {
  searchKeywordFamilyFromWasmR2,
  normalizeSearchDocument,
} from "./search_index_r2.mjs";
export { formatSearchSummaryCurrency } from "./search_index_r2.mjs";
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

function parseDocument(row) {
  try {
    return normalizeSearchDocument(JSON.parse(row.document_json));
  } catch {
    return null;
  }
}

const FAMILY_META_SQL = "SELECT family_id, source, as_of, source_row_count, indexed_count, coverage_json FROM keyword_search_families";

function parseFamilyMeta(row) {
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

async function readFamilyMeta(db, familyId) {
  return parseFamilyMeta(await db.prepare(`${FAMILY_META_SQL} WHERE family_id = ?`).bind(familyId).first());
}

/**
 * A view of `env` for one search whose lenses read the family metadata in one
 * statement. Create it per search; never keep it for another request. If the
 * shared read fails, each family reads its own row so a lens still fails alone.
 */
export function withSharedFamilyMeta(env) {
  const db = env?.DB;
  if (!db) return env;
  let rows = null;
  return {
    ...env,
    keywordFamilyMeta: async (familyId) => {
      rows ??= db.prepare(FAMILY_META_SQL).all().then(
        (result) => new Map((result?.results || []).map((row) => [row.family_id, row])),
        () => null,
      );
      const shared = await rows;
      return shared ? parseFamilyMeta(shared.get(familyId)) : readFamilyMeta(db, familyId);
    },
  };
}

async function searchFamilyText(db, familyId, query, candidateLimit) {
  return db.prepare(`
    SELECT d.document_json
    FROM keyword_search_fts f
    JOIN keyword_search_documents d ON d.document_id = f.document_id
    WHERE f.family_id = ? AND keyword_search_fts MATCH ?
    ORDER BY bm25(keyword_search_fts) ASC, d.ordinal ASC, d.document_id ASC
    LIMIT ?
  `).bind(familyId, query, candidateLimit).all();
}

async function searchKeywordFamilyViaD1Only(db, familyId, resolved, { candidateLimit, env, ctx }) {
  const query = ftsQuery(resolved);
  // Neither read needs the other's answer, so they share one round trip.
  const [family, result] = await Promise.all([
    env?.keywordFamilyMeta ? env.keywordFamilyMeta(familyId) : readFamilyMeta(db, familyId),
    query ? searchFamilyText(db, familyId, query, candidateLimit) : null,
  ]);
  if (!family) return { family: null, matches: [] };
  if (!result) return { family, matches: [] };
  const documents = (result.results || []).map(parseDocument).filter(Boolean);
  const searchEngine = (candidateDocuments, resolvedQuery) => runKeywordMatcherStrangler({
    documents: candidateDocuments,
    resolved: resolvedQuery,
    limit: candidateLimit,
    familyId,
    env,
    ctx,
    jsSearch: searchKeywordDocuments,
  });
  const matches = await searchNameRecallFamily(documents, resolved, {
    search: searchEngine,
    foldedResolved: nameRecallFoldedResolved(resolved, resolveKeywordQuery),
    limit: candidateLimit,
  });
  return { family, matches };
}

/**
 * Query FTS candidates, then run the canonical exact-token matcher over only
 * those rows. Supports Pilot D (`SEARCH_INDEX_ENGINE=d1_fts5|wasm_idx`) using
 * the R2-backed compact WASM inverted index (`env.DATA_PLANE`) with automatic
 * D1 fallback and Pilot E (`ENGINE_TELEMETRY_ENABLED=true`) Analytics Engine
 * telemetry. The default is the bounded D1 FTS5 path; the retired shadow mode
 * token normalizes to D1 and no longer performs duplicate R2/WASM work. A D1
 * error is intentionally thrown when D1 is the active or fallback path so
 * callers publish the existing unknown state instead of falling back to a
 * corpus import.
 */
export async function searchKeywordFamilyFromD1(
  db,
  familyId,
  resolved,
  { limit = FAMILY_LIMIT, env = null, ctx = null } = {},
) {
  const candidateLimit = Math.min(FAMILY_LIMIT, Math.max(Number(limit) || FAMILY_LIMIT, 1));
  const indexMode = normalizeSearchIndexEngine(env, "d1_fts5");

  // Opt-in equivalent replacement (`wasm_idx`) with automatic try/catch fallback to D1.
  if (indexMode === "wasm_idx" && env?.DATA_PLANE) {
    const t0 = performance.now();
    try {
      const wasmRes = await searchKeywordFamilyFromWasmR2(env, familyId, resolved, { limit: candidateLimit });
      if (!wasmRes) throw new Error("search index bundle unavailable");
      if (!wasmRes.family) return { family: null, matches: [] };
      const searchEngine = (candidateDocuments, resolvedQuery) => runKeywordMatcherStrangler({
        documents: candidateDocuments,
        resolved: resolvedQuery,
        limit: candidateLimit,
        familyId,
        env,
        ctx,
        jsSearch: searchKeywordDocuments,
      });
      const matches = await searchNameRecallFamily(
        wasmRes.documents.map(normalizeSearchDocument),
        resolved,
        {
          search: searchEngine,
          foldedResolved: nameRecallFoldedResolved(resolved, resolveKeywordQuery),
          limit: candidateLimit,
        },
      );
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
