/**
 * Latin diacritic name recall shared by the keyword search index producers and
 * the Worker query path.
 *
 * Index side: `nameRecallSecondaryKeys` and `nameRecallIndexKeys` derive folded
 * Latin secondary keys from admitted SearchDocument fields without changing the
 * stored document, label or canonical identity.
 *
 * Query side: `matchNameRecallDocument` keeps the exact matcher first and only
 * falls back to the folded Latin spelling when the exact token sequence is
 * absent. The folded evidence keeps the original field passage and records the
 * `latin_diacritic_fold_v1` receipt. `searchNameRecallFamily` unions exact and
 * fallback candidates by object reference within the existing result limit.
 *
 * This module imports nothing from `site/` or `worker/`. The old keyword-index
 * path `site/keyword_search_index_shards.mjs` re-exports the reusable helpers
 * unchanged and holds no duplicate fold logic.
 */

export const NAME_RECALL_SCHEMA = "cityscroll.name_recall.v1";
export const NAME_RECALL_RECEIPT = "latin_diacritic_fold_v1";
export const NAME_RECALL_FIELDS = Object.freeze(["title", "summary", "search_text"]);
export const NAME_RECALL_SEMANTICS = Object.freeze({
  schema: NAME_RECALL_SCHEMA,
  mode: "exact_then_latin_diacritic_fold",
  receipt: NAME_RECALL_RECEIPT,
  exact_priority: true,
  union_by: "object_ref",
  canonical_identity: "unchanged",
  non_latin_scripts: "preserved",
});

const MAX_FIELD_LENGTH = 8_000;
const SNIPPET_RADIUS = 90;
const LATIN_MARK_CLUSTER = /(\p{Script=Latin})\p{M}*/gu;
const LATIN_DIACRITIC_HINT = /[\u00C0-\u024F\u1E00-\u1EFF]|[\u0300-\u036f]/;
const RESULT_TOKEN = /[\p{L}\p{N}]+/gu;

function cleanRecallText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FIELD_LENGTH);
}

/**
 * Fold Latin diacritics to their base letters. Composed and decomposed Latin
 * forms fold to the same text. Non-Latin scripts and all other characters stay
 * untouched, and no stored label or canonical identity is rewritten.
 */
export function foldLatinDiacritics(value) {
  const text = String(value ?? "");
  if (!text || !LATIN_DIACRITIC_HINT.test(text)) return text;
  // Fresh regex so a reused global lastIndex cannot skip a later name.
  return text.replace(/(\p{Script=Latin})\p{M}*/gu, (base) => base.normalize("NFD").replace(/\p{M}+/gu, ""));
}

/**
 * Folded Latin keys for one SearchDocument. `fields` are the fold-ready text
 * values; `keys` carries only the fields whose folded key differs from the
 * original. When no Latin diacritic is present `changed` is false.
 */
export function nameRecallSecondaryKeys(document = {}) {
  const cleanTitle = cleanRecallText(document?.title);
  const cleanSummary = cleanRecallText(document?.summary);
  const cleanSearchText = cleanRecallText(document?.search_text);
  const foldedTitle = foldLatinDiacritics(cleanTitle);
  const foldedSummary = foldLatinDiacritics(cleanSummary);
  const foldedSearchText = foldLatinDiacritics(cleanSearchText);
  const changed = foldedTitle !== cleanTitle
    || foldedSummary !== cleanSummary
    || foldedSearchText !== cleanSearchText;
  const keys = {};
  if (foldedTitle !== cleanTitle) keys.title = foldedTitle;
  if (foldedSummary !== cleanSummary) keys.summary = foldedSummary;
  if (foldedSearchText !== cleanSearchText) keys.search_text = foldedSearchText;
  return Object.freeze({
    schema: NAME_RECALL_SCHEMA,
    receipt: NAME_RECALL_RECEIPT,
    changed,
    fields: Object.freeze({
      title: foldedTitle,
      summary: foldedSummary,
      search_text: foldedSearchText,
    }),
    keys: Object.freeze(keys),
  });
}

function nameRecallIndexKeysRecursive(entries, familyIndex, output) {
  if (familyIndex >= entries.length) return;
  const { familyId, family } = entries[familyIndex];
  const documents = Array.isArray(family?.documents) ? family.documents : [];
  const rows = [];
  const collect = (documentIndex) => {
    if (documentIndex >= documents.length) {
      output[familyId] = Object.freeze(rows);
      nameRecallIndexKeysRecursive(entries, familyIndex + 1, output);
      return;
    }
    const document = documents[documentIndex];
    const secondary = nameRecallSecondaryKeys(document);
    if (secondary.changed) {
      rows.push(Object.freeze({
        object_ref: document?.object_ref ?? null,
        keys: secondary.keys,
      }));
    }
    collect(documentIndex + 1);
  };
  collect(0);
}

/**
 * Build the secondary Latin diacritic key view over a keyword search index
 * (the logical index shape produced by the family shards). The source
 * documents are never mutated and the stored shard bytes do not change.
 */
export function nameRecallIndexKeys(index = {}) {
  const families = index?.families && typeof index.families === "object"
    ? Object.keys(index.families)
    : [];
  const entries = families.map((familyId) => ({
    familyId,
    family: index.families[familyId] || {},
  }));
  const output = {};
  nameRecallIndexKeysRecursive(entries, 0, output);
  return Object.freeze({
    schema: NAME_RECALL_SCHEMA,
    receipt: NAME_RECALL_RECEIPT,
    families: Object.freeze(output),
  });
}

/** Folded fallback query resolution from an existing resolved keyword query. */
export function nameRecallFoldedResolved(resolved, resolveKeywordQuery) {
  if (!resolved || typeof resolved !== "object") return null;
  if (typeof resolveKeywordQuery !== "function") {
    throw new TypeError("name recall requires resolveKeywordQuery");
  }
  const raw = String(resolved.raw_query ?? "");
  if (!raw) return null;
  const folded = foldLatinDiacritics(raw);
  return folded === raw ? resolved : resolveKeywordQuery(folded);
}

function originalTokenSpan(text, tokenOffsets) {
  const [startToken, endToken] = Array.isArray(tokenOffsets) ? tokenOffsets : [];
  if (!Number.isInteger(startToken) || !Number.isInteger(endToken) || endToken <= startToken) return null;
  let tokenIndex = 0;
  let charStart = null;
  let charEnd = null;
  for (const match of text.matchAll(RESULT_TOKEN)) {
    if (tokenIndex === startToken) charStart = match.index;
    if (tokenIndex === endToken - 1) {
      charEnd = match.index + match[0].length;
      break;
    }
    tokenIndex += 1;
  }
  return Number.isInteger(charStart) && Number.isInteger(charEnd) ? [charStart, charEnd] : null;
}

function originalCharacterSpan(text, foldedText, evidence) {
  const [start, end] = Array.isArray(evidence?.character_offsets) ? evidence.character_offsets : [];
  if (
    foldedText.length === text.length
    && Number.isInteger(start)
    && Number.isInteger(end)
    && start >= 0
    && end <= text.length
    && end > start
  ) {
    return [start, end];
  }
  return originalTokenSpan(text, evidence?.token_offsets);
}

function passageFor(text, charStart, charEnd) {
  const snippetStart = Math.max(0, charStart - SNIPPET_RADIUS);
  const snippetEnd = Math.min(text.length, charEnd + SNIPPET_RADIUS);
  const prefix = snippetStart > 0 ? "…" : "";
  const suffix = snippetEnd < text.length ? "…" : "";
  const passage = `${prefix}${text.slice(snippetStart, snippetEnd)}${suffix}`;
  return Object.freeze({
    text: passage,
    mark_start: prefix.length + charStart - snippetStart,
    mark_end: prefix.length + charEnd - snippetStart,
  });
}

/**
 * Re-anchor folded evidence on the original published field text so labels,
 * snippets and marks keep the source accents while the receipt names the fold.
 */
export function remapNameRecallEvidence(evidence, document = {}) {
  if (!evidence || typeof evidence !== "object" || typeof evidence.field !== "string") return null;
  const originalText = cleanRecallText(document?.[evidence.field]);
  if (!originalText) return null;
  const foldedText = foldLatinDiacritics(originalText);
  const span = originalCharacterSpan(originalText, foldedText, evidence);
  if (!span) return null;
  const [charStart, charEnd] = span;
  const originalTerm = originalText.slice(charStart, charEnd);
  return Object.freeze({
    field: evidence.field,
    token_offsets: evidence.token_offsets,
    character_offsets: Object.freeze([charStart, charEnd]),
    matched_normalized_term: evidence.matched_normalized_term,
    source_identifier: evidence.source_identifier,
    snippet: passageFor(originalText, charStart, charEnd),
    matched_original_term: originalTerm,
    recall: Object.freeze({
      schema: NAME_RECALL_SCHEMA,
      receipt: NAME_RECALL_RECEIPT,
      folded_term: evidence.matched_normalized_term,
      original_term: originalTerm,
    }),
  });
}

/**
 * Exact match first, then the folded Latin fallback. Returns the exact evidence
 * unchanged for exact hits; fallback hits carry the remapped original passage
 * and the receipt. Non-Latin text never folds, so its result is unchanged.
 */
export function matchNameRecallDocument(document, resolved, {
  matchDocument,
  foldedResolved = null,
} = {}) {
  if (typeof matchDocument !== "function") {
    throw new TypeError("name recall requires the exact document matcher");
  }
  const exact = matchDocument(document, resolved);
  if (exact) return Object.freeze({ evidence: exact, matched_by: "exact", recall: null });
  if (!foldedResolved) return Object.freeze({ evidence: null, matched_by: null, recall: null });
  const secondary = nameRecallSecondaryKeys(document);
  const queryChanged = foldedResolved !== resolved;
  if (!queryChanged && !secondary.changed) {
    return Object.freeze({ evidence: null, matched_by: null, recall: null });
  }
  const foldedDocument = {
    title: secondary.fields.title,
    summary: secondary.fields.summary,
    search_text: secondary.fields.search_text,
    source_observation_refs: document?.source_observation_refs,
  };
  const fallback = matchDocument(foldedDocument, foldedResolved);
  if (!fallback) return Object.freeze({ evidence: null, matched_by: null, recall: null });
  const evidence = remapNameRecallEvidence(fallback, document);
  if (!evidence) return Object.freeze({ evidence: null, matched_by: null, recall: null });
  return Object.freeze({
    evidence,
    matched_by: "latin_diacritic_fold",
    recall: evidence.recall,
  });
}

/** Union exact and fallback matches by object reference, exact candidates first. */
export function unionNameRecallMatches(exactMatches = [], fallbackMatches = [], { limit = Number.POSITIVE_INFINITY } = {}) {
  const cap = Math.max(0, Number(limit));
  const lists = [
    Array.isArray(exactMatches) ? exactMatches : [],
    Array.isArray(fallbackMatches) ? fallbackMatches : [],
  ];
  const seen = Object.create(null);
  const output = [];
  const take = (listIndex, itemIndex) => {
    if (output.length >= cap || listIndex >= lists.length) return;
    const list = lists[listIndex];
    if (itemIndex >= list.length) {
      take(listIndex + 1, 0);
      return;
    }
    const document = list[itemIndex];
    if (document) {
      const key = String(document.object_ref ?? document);
      if (!seen[key]) {
        seen[key] = true;
        output.push(document);
      }
    }
    take(listIndex, itemIndex + 1);
  };
  take(0, 0);
  return Object.freeze(output);
}

/**
 * Run the exact search first, then a folded Latin fallback over the same
 * in-memory candidate batch, unioning by object reference within `limit`.
 * No extra read, shard or round trip is issued.
 */
export async function searchNameRecallFamily(documents = [], resolved, {
  search,
  foldedResolved = null,
  limit = 8,
} = {}) {
  if (typeof search !== "function") throw new TypeError("name recall requires a search callback");
  const list = Array.isArray(documents) ? documents : [];
  const cap = Math.max(0, Number(limit) || 0);
  const exact = await search(list, resolved);
  if (!list.length || !resolved?.canonical_tokens?.length || cap === 0) return exact;
  if (Array.isArray(exact) && exact.length >= cap) return exact;
  const queryChanged = Boolean(foldedResolved) && foldedResolved !== resolved;
  if (!queryChanged && !foldedResolved) return exact;
  const foldedDocuments = [];
  const originals = [];
  const collect = (index) => {
    if (index >= list.length) return;
    const document = list[index];
    const secondary = nameRecallSecondaryKeys(document);
    if (queryChanged || secondary.changed) {
      foldedDocuments.push({
        title: secondary.fields.title,
        summary: secondary.fields.summary,
        search_text: secondary.fields.search_text,
        source_observation_refs: document?.source_observation_refs,
        object_ref: document?.object_ref,
        __name_recall_index: originals.length,
      });
      originals.push(document);
    }
    collect(index + 1);
  };
  collect(0);
  if (!foldedDocuments.length) return exact;
  const rawFallback = await search(foldedDocuments, foldedResolved || resolved);
  const fallback = [];
  const remap = (index) => {
    if (index >= rawFallback.length) return;
    const match = rawFallback[index];
    const original = originals[match?.__name_recall_index];
    if (original) {
      const evidence = remapNameRecallEvidence(match?.match_evidence, original);
      if (evidence) fallback.push(Object.freeze({ ...original, match_evidence: evidence }));
    }
    remap(index + 1);
  };
  remap(0);
  return unionNameRecallMatches(exact, fallback, { limit: cap });
}
