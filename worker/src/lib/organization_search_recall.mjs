// Diacritic-folding recall wrapper for organization search.
// Keeps exact spelling first via searchOrganizations, then falls back to
// foldLatinDiacritics only when an accented Latin query misses or drops to
// close_spelling. Stored organization names and stems remain untouched.

import { foldLatinDiacritics } from "../../../capabilities/name_recall.mjs";
import { searchOrganizations } from "../../../site/organization_search.mjs";

const STRONG_REASONS = new Set(["identifier", "exact_name", "dba", "prefix", "tokens"]);

function hasStrongMatch(body) {
  return body?.status === "matched"
    && Array.isArray(body.results)
    && body.results.some((row) => STRONG_REASONS.has(row.match_reason));
}

export async function searchOrganizationsWithDiacriticFallback(opened, query, opts = {}) {
  const exact = await searchOrganizations(opened, query, opts);
  if (typeof query !== "string" || hasStrongMatch(exact)) return exact;
  if (exact.status !== "no_match" && exact.status !== "matched") return exact;
  const folded = foldLatinDiacritics(query);
  if (folded === query) return exact;
  const fallback = await searchOrganizations(opened, folded, opts);
  if (hasStrongMatch(fallback) || (exact.status === "no_match" && fallback.status === "matched")) {
    return fallback;
  }
  return exact;
}
