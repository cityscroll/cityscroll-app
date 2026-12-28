import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { readKeywordSearchIndexFromShards } from "../../site/keyword_search_index_shards.mjs";

const MIGRATIONS = [
  "0001_notices.sql",
  "0016_notice_fts.sql",
  "0025_search_and_ocp_read_models.sql",
];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function stableJson(value) {
  return JSON.stringify(canonical(value));
}

function documentKey(familyId, document) {
  const objectRef = String(document?.object_ref ?? "").trim();
  if (objectRef) return `${familyId}:${objectRef}`;
  const hash = createHash("sha256").update(stableJson(document)).digest("hex").slice(0, 24);
  return `${familyId}:h:${hash}`;
}

/**
 * Populate an in-memory SQLite D1 test double from the committed keyword search
 * shards, with an optional `prepared` counter for round-trip assertions.
 */
export function committedKeywordSearchDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../../worker/migrations/${migration}`, import.meta.url), "utf8"));
  }
  const index = readKeywordSearchIndexFromShards(new URL(
    "../../worker/src/data/keyword_search_index_shards/manifest.json",
    import.meta.url,
  ));
  const insertFamily = sqlite.prepare(
    "INSERT OR REPLACE INTO keyword_search_families (family_id, source, as_of, source_row_count, indexed_count, coverage_json) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertDocument = sqlite.prepare(
    "INSERT OR REPLACE INTO keyword_search_documents (document_id, family_id, ordinal, object_ref, source_observation_refs_json, document_json, search_text) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertFts = sqlite.prepare(
    "INSERT INTO keyword_search_fts (rowid, document_id, family_id, search_text) VALUES ((SELECT rowid FROM keyword_search_documents WHERE document_id = ?), ?, ?, ?)",
  );
  const seen = new Set();
  for (const familyId of Object.keys(index.families || {}).sort()) {
    const family = index.families[familyId] || {};
    insertFamily.run(
      familyId,
      family.source ?? null,
      family.as_of ?? null,
      Number(family.source_row_count) || 0,
      Number(family.indexed_count) || 0,
      stableJson(family.coverage || []),
    );
    for (const [ordinal, document] of (family.documents || []).entries()) {
      const documentId = documentKey(familyId, document);
      if (seen.has(documentId)) continue;
      seen.add(documentId);
      const searchText = [document.title, document.summary, document.search_text].filter(Boolean).join(" ");
      insertDocument.run(
        documentId,
        familyId,
        ordinal,
        document.object_ref ?? null,
        stableJson(Array.isArray(document.source_observation_refs) ? document.source_observation_refs : []),
        stableJson(document),
        searchText,
      );
      insertFts.run(documentId, documentId, familyId, searchText);
    }
  }
  const db = {
    prepared: 0,
    prepare(sql) {
      db.prepared += 1;
      const bind = (...params) => ({
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
      });
      return { bind, ...bind() };
    },
  };
  return db;
}
