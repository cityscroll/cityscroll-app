import { adminCodeQuery } from "../../../site/admin_code_search.mjs";

// FTS5 folds accents and ignores punctuation, so it can return rows the exact
// rule rejects. Enough of them are read for the rule to choose from.
const CANDIDATE_LIMIT = 100;
const WORD = /[\p{L}\p{N}]/u;

const FAMILY_SQL = "SELECT source, as_of, indexed_count FROM legal_code_search_families WHERE family_id = 'legal_code'";
const CITATION_SQL = "SELECT document_id, ordinal, document_json FROM legal_code_search_documents WHERE document_id = ?";

function candidateStatement(db, terms) {
  const words = terms.filter((term) => WORD.test(term));
  if (!words.length) return null;
  // A term such as "16-120" is a phrase to FTS5, which also matches "16 120".
  // Requiring the literal text keeps those rows from filling the limit.
  // SQLite lowercases only ASCII, so a term with other letters is left out.
  const literals = words.filter((term) => /[^\p{L}\p{N}]/u.test(term) && !/\p{L}/u.test(term.replace(/[\x00-\x7f]/g, "")));
  return db.prepare(`
    SELECT d.document_id, d.ordinal, d.document_json
    FROM legal_code_search_fts f
    JOIN legal_code_search_documents d ON d.rowid = f.rowid
    WHERE legal_code_search_fts MATCH ?
      ${literals.map(() => "AND instr(lower(f.search_text), ?) > 0").join(" ")}
    ORDER BY d.ordinal
    LIMIT ${CANDIDATE_LIMIT}
  `).bind(words.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND "), ...literals);
}

/**
 * Administrative Code provisions for a query, in the order of the code. A
 * blank query returns only the family's coverage. An unpublished index throws,
 * so the lens reports itself unavailable instead of empty.
 */
export async function searchLegalCodeFromD1(env, query, { limit }) {
  const db = env?.DB;
  if (!db) throw new Error("legal code search: database unavailable");
  const resolved = adminCodeQuery(query);
  const candidates = resolved && candidateStatement(db, resolved.terms);
  const [family, found, cited] = await Promise.all([
    db.prepare(FAMILY_SQL).first(),
    candidates?.all(),
    resolved?.provisionId ? db.prepare(CITATION_SQL).bind(resolved.provisionId).first() : null,
  ]);
  if (!family) throw new Error("legal code search: index is not published");
  const rows = new Map([...(found?.results || []), ...(cited ? [cited] : [])].map((row) => [row.document_id, row]));
  const documents = [];
  for (const row of [...rows.values()].sort((left, right) => left.ordinal - right.ordinal)) {
    if (documents.length >= limit) break;
    const document = JSON.parse(row.document_json);
    if (resolved.matches(document)) documents.push(document);
  }
  return { family, documents };
}
