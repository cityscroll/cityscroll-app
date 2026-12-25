/**
 * Passage search over the page index of one verified Documents release.
 *
 * The index is a D1 FTS5 table with one row per page and text source: the
 * text a file carries natively and the text read from a scanned image are
 * indexed separately, so every match states which one it came from. A row is
 * one page, so a phrase can only match inside a page.
 *
 * A request is answered only when the index names the release the Worker is
 * serving. Filters are applied in the same statement as the match, before any
 * cap. Each returned match is then checked against the page text itself: the
 * row's text must hash to its published digest and every phrase and term must
 * occur at a stated character span. Rows that fail are dropped and counted.
 *
 * Page text from this index is search evidence only. Nothing here feeds
 * alerts, published totals or identity joins.
 */
import { createDocumentCorpusReader, textSha256 } from "./document_corpus.mjs";

export const DOCUMENT_PAGE_SEARCH_SCHEMA = "cityscroll.document_page_search.v1";
export const DOCUMENT_PAGE_SEARCH_METHOD = "d1_fts5_page_index_v1";
export const DOCUMENT_PAGE_SEARCH_PRODUCER = "document_page_search_v1";
export const DOCUMENT_PAGE_SEARCH_SOURCE = "Verified Documents release page index";
export const DOCUMENT_PAGE_TEXT_METHODS = Object.freeze(["native", "ocr"]);

/** What page text may be used for. Search evidence only. */
export const DOCUMENT_PAGE_TEXT_USES = Object.freeze({
  search_evidence: true,
  alerts: false,
  totals: false,
  structured_joins: false,
});

/** Every request is bounded in statements, rows read, returned pages and time. */
export const DOCUMENT_PAGE_SEARCH_LIMITS = Object.freeze({
  max_query_length: 240,
  max_clauses: 8,
  max_phrase_tokens: 16,
  default_page_size: 20,
  max_page_size: 50,
  rows_per_page: DOCUMENT_PAGE_TEXT_METHODS.length,
  max_count_rows: 1000,
  max_statements_per_request: 3,
  max_excerpt_chars: 280,
  max_links_per_document: 100,
  federated_time_budget_ms: 1500,
});

/**
 * The index tables. Rows are written in citation order (document, page, text
 * source), so `row_id` is the paging key and FTS5 can stop at the cap.
 */
export const DOCUMENT_PAGE_SEARCH_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS document_page_search_index (
    release_id TEXT PRIMARY KEY,
    index_sha256 TEXT NOT NULL,
    census_input_digest TEXT NOT NULL,
    indexed_rows INTEGER NOT NULL,
    indexed_pages INTEGER NOT NULL,
    as_of TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS document_page_search_pages (
    row_id INTEGER PRIMARY KEY,
    release_id TEXT NOT NULL,
    document_key TEXT NOT NULL,
    page INTEGER NOT NULL,
    text_method TEXT NOT NULL CHECK (text_method IN ('native', 'ocr')),
    family TEXT NOT NULL,
    agency TEXT,
    source TEXT,
    document_type TEXT,
    document_date TEXT,
    superseded INTEGER NOT NULL DEFAULT 0,
    completeness TEXT NOT NULL DEFAULT 'complete' CHECK (completeness IN ('complete', 'partial')),
    text_sha256 TEXT NOT NULL,
    title TEXT,
    observations_json TEXT NOT NULL DEFAULT '[]',
    UNIQUE (release_id, document_key, page, text_method)
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS document_page_search_fts USING fts5(
    page_text,
    tokenize='unicode61 remove_diacritics 2'
  )`,
]);

const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,95}$/;
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DOCUMENT_KEY_RE = /^[a-f0-9]{16,64}$/;
const TOKEN_RUN = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;
const FILTER_COLUMNS = Object.freeze({
  family: "p.family",
  agency: "p.agency",
  source: "p.source",
  type: "p.document_type",
});
const FILTER_FIELDS = new Set([
  ...Object.keys(FILTER_COLUMNS), "date_from", "date_to", "method", "supersession", "completeness",
]);

/** A refusal carries a public reason code and nothing about storage or the publisher. */
export class DocumentPageSearchRefusal extends Error {
  constructor(reason, status = 400) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

const refuse = (reason, status) => { throw new DocumentPageSearchRefusal(reason, status); };

function fold(value) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("en-US");
}

/** Tokens the way the index reads them, each with its character span in the given text. */
export function tokenizePageText(value) {
  const text = String(value ?? "");
  const tokens = [];
  const runs = Array.from(text.matchAll(TOKEN_RUN));
  for (const run of runs) {
    const token = fold(run[0]);
    if (token) tokens.push({ start: run.index, end: run.index + run[0].length, token });
  }
  return tokens;
}

/**
 * Split resident text into exact phrases (quoted) and terms. A term with
 * punctuation inside it, such as a section number, is kept as a phrase of its
 * parts. A request with no searchable word is refused instead of scanned.
 */
export function parseDocumentPageQuery(value) {
  const raw = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (raw.length > DOCUMENT_PAGE_SEARCH_LIMITS.max_query_length) refuse("query_too_long");
  const clauses = [];
  const add = (kind, text) => {
    const tokens = tokenizePageText(text).map((span) => span.token);
    if (!tokens.length) return;
    if (tokens.length > DOCUMENT_PAGE_SEARCH_LIMITS.max_phrase_tokens) refuse("phrase_too_long");
    const key = tokens.join(" ");
    if (!clauses.some((clause) => clause.key === key)) {
      clauses.push({ kind: kind === "phrase" || tokens.length > 1 ? "phrase" : "term", tokens, key });
    }
  };
  const rest = raw.replace(/["“”]([^"“”]*)["“”]/g, (_all, phrase) => {
    add("phrase", phrase);
    return " ";
  });
  for (const word of rest.split(/\s+/)) add("term", word);
  if (!clauses.length) refuse("unbounded_scan");
  if (clauses.length > DOCUMENT_PAGE_SEARCH_LIMITS.max_clauses) refuse("too_many_terms");
  return Object.freeze({
    clauses: Object.freeze(clauses.map((clause) => Object.freeze({ ...clause, tokens: Object.freeze(clause.tokens) }))),
    phrases: Object.freeze(clauses.filter((clause) => clause.kind === "phrase").map((clause) => clause.key)),
    terms: Object.freeze(clauses.filter((clause) => clause.kind === "term").map((clause) => clause.key)),
    // Tokens hold only letters, digits and marks, so quoting each clause is a complete escape.
    match: clauses.map((clause) => `"${clause.key}"`).join(" AND "),
  });
}

/** Closed filter set. An unknown field or a malformed value is refused, never ignored. */
export function normalizeDocumentPageFilters(filters = {}) {
  const out = {};
  for (const [field, value] of Object.entries(filters ?? {})) {
    if (value == null || value === "") continue;
    if (!FILTER_FIELDS.has(field) || typeof value !== "string") refuse("invalid_filter");
    if (field in FILTER_COLUMNS) {
      if (!KEY_RE.test(value)) refuse("invalid_filter");
    } else if (field === "date_from" || field === "date_to") {
      if (!DATE_RE.test(value)) refuse("invalid_filter");
    } else if (field === "method") {
      if (!DOCUMENT_PAGE_TEXT_METHODS.includes(value)) refuse("invalid_filter");
    } else if (field === "supersession") {
      if (value !== "current" && value !== "superseded") refuse("invalid_filter");
    } else if (value !== "complete" && value !== "partial") {
      refuse("invalid_filter");
    }
    out[field] = value;
  }
  if (out.date_from && out.date_to && out.date_from > out.date_to) refuse("invalid_filter");
  return Object.freeze(Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1))));
}

function filterSql(filters) {
  const where = [];
  const args = [];
  for (const [field, column] of Object.entries(FILTER_COLUMNS)) {
    if (filters[field]) { where.push(`${column} = ?`); args.push(filters[field]); }
  }
  if (filters.date_from) { where.push("p.document_date >= ?"); args.push(filters.date_from); }
  if (filters.date_to) { where.push("p.document_date <= ?"); args.push(filters.date_to); }
  if (filters.method) { where.push("p.text_method = ?"); args.push(filters.method); }
  if (filters.supersession) { where.push("p.superseded = ?"); args.push(filters.supersession === "superseded" ? 1 : 0); }
  if (filters.completeness) { where.push("p.completeness = ?"); args.push(filters.completeness); }
  return { where: where.map((clause) => ` AND ${clause}`).join(""), args };
}

async function digest16(value) {
  return (await textSha256(value)).slice(0, 16);
}

function encodeCursor(cursor) {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value) {
  try {
    const parsed = JSON.parse(atob(String(value).replaceAll("-", "+").replaceAll("_", "/")));
    if (parsed?.v !== 1 || !RELEASE_ID_RE.test(String(parsed.r || "")) || !/^[a-f0-9]{16}$/.test(String(parsed.q || ""))
        || !Number.isSafeInteger(parsed.a) || parsed.a < 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Every clause located in this page's text, or null when any clause is absent. */
export function locatePageEvidence(pageText, clauses) {
  const tokens = tokenizePageText(pageText);
  const spans = [];
  for (const clause of clauses) {
    let found = null;
    for (let at = 0; at + clause.tokens.length <= tokens.length && !found; at += 1) {
      if (clause.tokens.every((token, offset) => tokens[at + offset].token === token)) {
        found = { clause: clause.key, start: tokens[at].start, end: tokens[at + clause.tokens.length - 1].end };
      }
    }
    if (!found) return null;
    spans.push(found);
  }
  return spans;
}

function excerptAround(pageText, span) {
  const max = DOCUMENT_PAGE_SEARCH_LIMITS.max_excerpt_chars;
  const from = Math.max(0, span.start - 90);
  const to = Math.min(pageText.length, Math.max(span.end, from + max));
  const body = pageText.slice(from, to).replace(/\s+/g, " ").trim().slice(0, max - 2);
  return `${from > 0 ? "…" : ""}${body}${to < pageText.length ? "…" : ""}`;
}

function publicLinks(json) {
  let rows;
  try { rows = JSON.parse(json || "[]"); } catch { rows = []; }
  const links = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const ref = typeof row?.ref === "string" ? row.ref.trim().slice(0, 240) : "";
    if (!ref) continue;
    const href = typeof row.href === "string" && (/^\/(?!\/)[^\s\\]*$/.test(row.href) || /^https:\/\/[^\s]+$/.test(row.href))
      ? row.href : null;
    links.push({
      ref,
      family: typeof row.family === "string" && KEY_RE.test(row.family) ? row.family : null,
      href,
      label: typeof row.label === "string" ? row.label.replace(/\s+/g, " ").trim().slice(0, 240) || null : null,
    });
  }
  return links;
}

function citationFor(releaseId, documentKey, page) {
  return {
    id: `documents:${releaseId}:${documentKey}:p${page}`,
    release_id: releaseId,
    document_key: documentKey,
    page,
    href: `/data/documents/releases/${releaseId}/pages/${documentKey}/${page}.json`,
  };
}

const defaultReader = createDocumentCorpusReader();

/**
 * The release being served and the index row that names it. A missing release
 * or index is `not_indexed`; an index for a different release, or one whose
 * digest differs from the release manifest, is `stale` and is not searched.
 */
export async function resolveDocumentPageIndex(env, { reader = defaultReader } = {}) {
  if (!env?.DB || !env?.DATA_PLANE) return { state: "not_indexed", reason: "documents_index_not_configured" };
  const serving = await reader.resolveState(env.DATA_PLANE);
  if (!serving.active) {
    return serving.unreadable
      ? { state: "provider_unavailable", reason: "documents_release_unreadable" }
      : { state: "not_indexed", reason: "documents_release_not_served" };
  }
  const manifest = serving.release.manifest;
  const found = await env.DB.prepare(
    "SELECT release_id, index_sha256, census_input_digest, indexed_rows, indexed_pages, as_of FROM document_page_search_index ORDER BY (release_id = ?) DESC LIMIT 1",
  ).bind(manifest.release_id).first();
  if (!found) return { state: "not_indexed", reason: "documents_index_not_published" };
  if (found.release_id !== manifest.release_id
      || found.index_sha256 !== manifest.index.sha256
      || found.census_input_digest !== manifest.census.input_digest) {
    return { state: "stale", reason: "documents_index_behind_release", as_of: found.as_of ?? null };
  }
  return {
    state: "ready",
    release_id: manifest.release_id,
    indexed_rows: found.indexed_rows,
    indexed_pages: found.indexed_pages,
    as_of: found.as_of ?? null,
    retained_prior: Boolean(serving.retained_prior),
  };
}

const UNAVAILABLE = Object.freeze({ not_indexed: "documents_not_indexed", stale: "stale_index", provider_unavailable: "documents_unavailable" });

/**
 * Search the served release's page index.
 *
 * Input: { query, filters, cursor, page_size }. Returns grouped matches in
 * citation order with counts and a cursor pinned to the release. Throws a
 * DocumentPageSearchRefusal for a request that cannot be answered honestly.
 */
export async function searchDocumentPages(env, input = {}, { reader = defaultReader, index = null } = {}) {
  const started = performance.now();
  const query = parseDocumentPageQuery(input.query);
  const filters = normalizeDocumentPageFilters(input.filters);
  const size = input.page_size ?? DOCUMENT_PAGE_SEARCH_LIMITS.default_page_size;
  if (!Number.isInteger(size) || size < 1 || size > DOCUMENT_PAGE_SEARCH_LIMITS.max_page_size) refuse("invalid_page_size");
  const ready = index ?? await resolveDocumentPageIndex(env, { reader });
  if (ready.state !== "ready") refuse(UNAVAILABLE[ready.state] || "documents_unavailable", 503);
  const releaseId = ready.release_id;
  const queryDigest = await digest16(JSON.stringify([query.match, filters]));
  let after = 0;
  if (input.cursor != null && input.cursor !== "") {
    const cursor = decodeCursor(input.cursor);
    if (!cursor) refuse("invalid_cursor");
    // A cursor is a position in one release. It is never carried into another.
    if (cursor.r !== releaseId) refuse("stale_cursor", 409);
    if (cursor.q !== queryDigest) refuse("invalid_cursor");
    after = cursor.a;
  }
  const filter = filterSql(filters);
  const from = "FROM document_page_search_fts f JOIN document_page_search_pages p ON p.row_id = f.rowid"
    + ` WHERE document_page_search_fts MATCH ? AND p.release_id = ?${filter.where}`;
  const args = [query.match, releaseId, ...filter.args];
  const window = size * DOCUMENT_PAGE_SEARCH_LIMITS.rows_per_page + DOCUMENT_PAGE_SEARCH_LIMITS.rows_per_page;
  const countCap = DOCUMENT_PAGE_SEARCH_LIMITS.max_count_rows;
  const [pageRows, countRows] = await Promise.all([
    env.DB.prepare(
      "SELECT p.row_id, p.document_key, p.page, p.text_method, p.family, p.agency, p.source, p.document_type,"
      + " p.document_date, p.superseded, p.completeness, p.text_sha256, p.title, p.observations_json, f.page_text "
      + `${from} AND p.row_id > ? ORDER BY p.row_id LIMIT ${window + 1}`,
    ).bind(...args, after).all(),
    env.DB.prepare(
      "SELECT family, document_key, COUNT(*) AS pages, SUM(n) AS source_rows, SUM(has_native) AS native_pages,"
      + " SUM(has_ocr) AS ocr_pages, SUM(has_native AND has_ocr) AS composite_pages FROM ("
      + "SELECT family, document_key, page, COUNT(*) AS n, MAX(text_method = 'native') AS has_native,"
      + " MAX(text_method = 'ocr') AS has_ocr FROM ("
      + `SELECT p.family, p.document_key, p.page, p.text_method ${from} ORDER BY p.row_id LIMIT ${countCap + 1}`
      + ") GROUP BY document_key, page) GROUP BY document_key ORDER BY document_key",
    ).bind(...args).all(),
  ]);

  const counts = { exact: true, pages: 0, documents: 0, source_rows: 0, by_family: {}, by_method: { native: 0, ocr: 0, composite: 0 } };
  for (const row of countRows.results || []) {
    counts.pages += row.pages;
    counts.documents += 1;
    counts.source_rows += row.source_rows;
    counts.by_method.native += row.native_pages;
    counts.by_method.ocr += row.ocr_pages;
    counts.by_method.composite += row.composite_pages;
    const family = (counts.by_family[row.family] ??= { pages: 0, documents: 0 });
    family.pages += row.pages;
    family.documents += 1;
  }
  // Past the cap the figures are a floor, and the response says so.
  if (counts.source_rows > countCap) counts.exact = false;

  const rows = pageRows.results || [];
  const more = rows.length > window;
  const pages = [];
  for (const row of rows.slice(0, window)) {
    const last = pages.at(-1);
    if (last && last.document_key === row.document_key && last.page === row.page) last.rows.push(row);
    else pages.push({ document_key: row.document_key, page: row.page, rows: [row] });
  }
  // A full window can end inside a page that has two text sources. That page starts the next window instead.
  if (more && pages.length > 1) pages.pop();
  const taken = pages.slice(0, size);
  const hasMore = more || pages.length > taken.length;
  let rejectedRows = 0;
  const groups = [];
  for (const entry of taken) {
    const evidence = [];
    for (const row of entry.rows) {
      const text = typeof row.page_text === "string" ? row.page_text : "";
      const spans = DOCUMENT_KEY_RE.test(String(row.document_key)) && (await textSha256(text)) === row.text_sha256
        ? locatePageEvidence(text, query.clauses)
        : null;
      if (!spans) { rejectedRows += 1; continue; }
      evidence.push({ method: row.text_method, text_sha256: row.text_sha256, spans, excerpt: excerptAround(text, spans[0]) });
    }
    if (!evidence.length) continue;
    const head = entry.rows[0];
    let group = groups.at(-1);
    if (!group || group.document_key !== head.document_key) {
      group = {
        document_key: head.document_key,
        title: typeof head.title === "string" && head.title.trim() ? head.title.replace(/\s+/g, " ").trim().slice(0, 300) : null,
        family: head.family,
        agency: head.agency ?? null,
        source: head.source ?? null,
        type: head.document_type ?? null,
        date: head.document_date ?? null,
        supersession: head.superseded ? "superseded" : "current",
        completeness: head.completeness,
        links: [],
        pages: [],
      };
      groups.push(group);
    }
    // One document seen in several places stays one group and keeps every link.
    for (const row of entry.rows) {
      for (const link of publicLinks(row.observations_json)) {
        if (group.links.length < DOCUMENT_PAGE_SEARCH_LIMITS.max_links_per_document
            && !group.links.some((known) => known.ref === link.ref)) group.links.push(link);
      }
    }
    group.pages.push({ page: entry.page, citation: citationFor(releaseId, entry.document_key, entry.page), evidence });
  }
  const lastRow = taken.at(-1)?.rows.at(-1);
  const readRows = [pageRows, countRows].map((result) => result?.meta?.rows_read);
  return {
    schema: DOCUMENT_PAGE_SEARCH_SCHEMA,
    release_id: releaseId,
    state: groups.length ? "matched" : "empty",
    query: { phrases: query.phrases, terms: query.terms },
    filters,
    counts,
    groups,
    page: {
      size,
      returned_pages: groups.reduce((sum, group) => sum + group.pages.length, 0),
      rejected_rows: rejectedRows,
      next_cursor: hasMore && lastRow ? encodeCursor({ v: 1, r: releaseId, q: queryDigest, a: lastRow.row_id }) : null,
    },
    coverage: {
      state: rejectedRows || !counts.exact ? "partial" : (groups.length ? "matched" : "empty"),
      reason: rejectedRows ? "unverified_rows_dropped" : (!counts.exact ? "count_cap_reached" : null),
      indexed_count: ready.indexed_pages,
      as_of: ready.as_of,
      source: DOCUMENT_PAGE_SEARCH_SOURCE,
      method: DOCUMENT_PAGE_SEARCH_METHOD,
      retained_prior: ready.retained_prior,
    },
    resource_use: {
      statements: DOCUMENT_PAGE_SEARCH_LIMITS.max_statements_per_request - (index ? 1 : 0),
      rows_read: readRows.every(Number.isFinite) ? readRows.reduce((sum, value) => sum + value, 0) : null,
      window_rows: rows.length,
      elapsed_ms: Math.round((performance.now() - started) * 1000) / 1000,
    },
  };
}

/**
 * One SearchDocument per matched document: its first matching page, with every
 * matched page cited. The `document_page` type and its release-pinned route are
 * admitted by the SearchDocument contract only once that contract lists them;
 * until then a federator drops these candidates and reports the lens partial.
 */
export function documentPageSearchCandidates(result, { limit = 8 } = {}) {
  return result.groups.slice(0, Math.max(0, limit)).map((group, index) => {
    const first = group.pages[0];
    const evidence = first.evidence[0];
    const refs = [...new Set([first.citation.id, ...group.links.map((link) => link.ref)])].slice(0, 100);
    return {
      local_score: index + 1,
      document: {
        schema: "cityscroll.search_document.v1",
        outcome: "indexed",
        object_ref: `document-page:${group.document_key}:${first.page}`,
        object_type: "document_page",
        domain: "documents",
        canonical_href: first.citation.href,
        title: `${group.title || "Document"}, page ${first.page}`,
        summary: evidence.excerpt,
        search_text: evidence.excerpt,
        source_family: group.family,
        source_observation_refs: refs,
        classification: {
          method: DOCUMENT_PAGE_SEARCH_METHOD,
          basis: "page text of the verified Documents release; each match states whether the text is native or read from a scan",
        },
        provenance: {
          producer: DOCUMENT_PAGE_SEARCH_PRODUCER,
          release_id: result.release_id,
          document_key: group.document_key,
          text_uses: DOCUMENT_PAGE_TEXT_USES,
          supersession: group.supersession,
          completeness: group.completeness,
          links: group.links,
          matched_pages: group.pages.map((page) => ({
            page: page.page,
            citation: page.citation.id,
            href: page.citation.href,
            methods: page.evidence.map((item) => item.method),
          })),
        },
      },
      match_fields: [{ field: "page_text", matched_term: evidence.spans[0].clause, source_observation_ref: first.citation.id }],
      match_evidence: {
        field: "page_text",
        matched_normalized_term: evidence.spans[0].clause,
        source_identifier: first.citation.id,
        status: "matched",
        page: first.page,
        text_method: evidence.method,
        span: { start: evidence.spans[0].start, end: evidence.spans[0].end },
      },
    };
  });
}

function emptyCoverage(state, reason, extra = {}) {
  return {
    candidates: [],
    coverage: { state, reason, indexed_count: null, as_of: null, source: DOCUMENT_PAGE_SEARCH_SOURCE, method: DOCUMENT_PAGE_SEARCH_METHOD, ...extra },
  };
}

/**
 * The Documents lens for federated search. It has its own index and its own
 * time budget, so it cannot reorder or delay another lens; when it cannot
 * answer it says why in coverage and returns no candidates.
 */
export function documentPageFederatedProvider(env, { reader = defaultReader, timeBudgetMs = DOCUMENT_PAGE_SEARCH_LIMITS.federated_time_budget_ms } = {}) {
  async function answer({ query, raw_query: rawQuery, limit }) {
    const ready = await resolveDocumentPageIndex(env, { reader });
    if (ready.state !== "ready") return emptyCoverage(ready.state, ready.reason, { as_of: ready.as_of ?? null });
    const pageSize = Math.max(1, Math.min(DOCUMENT_PAGE_SEARCH_LIMITS.max_page_size, Number(limit) || DOCUMENT_PAGE_SEARCH_LIMITS.default_page_size));
    const result = await searchDocumentPages(env, { query: rawQuery ?? query, page_size: pageSize }, { reader, index: ready });
    return {
      candidates: documentPageSearchCandidates(result, { limit: pageSize }),
      coverage: {
        ...result.coverage,
        details: { release_id: result.release_id, counts: result.counts, next_cursor: result.page.next_cursor },
      },
    };
  }
  return Object.freeze({
    async search(request) {
      let timer;
      try {
        return await Promise.race([
          answer(request),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(emptyCoverage("provider_unavailable", "documents_time_budget_exceeded")), timeBudgetMs);
          }),
        ]);
      } catch (error) {
        if (error instanceof DocumentPageSearchRefusal) {
          return error.status === 503
            ? emptyCoverage("provider_unavailable", error.reason)
            : emptyCoverage("empty", error.reason);
        }
        console.error("document page search failed:", String(error?.message || error));
        return emptyCoverage("provider_unavailable", "documents_search_failed");
      } finally {
        clearTimeout(timer);
      }
    },
  });
}

/** The filter and paging read: GET with q, the closed filter set, cursor and page_size. */
export async function handleDocumentPageSearch(request, env, { reader = defaultReader, headers = {} } = {}) {
  const reply = (body, status, cache = "no-store") => new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache, "X-Content-Type-Options": "nosniff" },
  });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, 405);
  const params = new URL(request.url).searchParams;
  const filters = {};
  for (const [name, value] of params) {
    if (name === "q" || name === "cursor" || name === "page_size") continue;
    if (name in filters) return reply({ ok: false, reason: "invalid_filter" }, 400);
    filters[name] = value;
  }
  try {
    const size = params.get("page_size");
    const result = await searchDocumentPages(env, {
      query: params.get("q"),
      filters,
      cursor: params.get("cursor"),
      ...(size == null ? {} : { page_size: /^\d{1,3}$/.test(size) ? Number(size) : -1 }),
    }, { reader });
    return reply(result, 200, "public, max-age=60, stale-while-revalidate=300");
  } catch (error) {
    if (error instanceof DocumentPageSearchRefusal) return reply({ ok: false, reason: error.reason }, error.status);
    console.error("document page search failed:", String(error?.message || error));
    return reply({ ok: false, reason: "documents_unavailable" }, 503);
  }
}
