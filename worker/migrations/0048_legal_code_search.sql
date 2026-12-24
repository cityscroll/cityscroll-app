-- Search index for the NYC Administrative Code. It has its own tables because
-- FTS5 ranks each match against every row in the table: adding these sections
-- to keyword_search_fts would reorder the other search families.
-- Rows are published from worker/src/data/legal_code_search_index_shards.

CREATE TABLE IF NOT EXISTS legal_code_search_families (
  family_id TEXT PRIMARY KEY,
  source TEXT,
  as_of TEXT,
  indexed_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS legal_code_search_documents (
  document_id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES legal_code_search_families(family_id),
  ordinal INTEGER NOT NULL,
  document_json TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS legal_code_search_fts USING fts5(
  document_id UNINDEXED,
  search_text,
  tokenize='unicode61 remove_diacritics 2'
);
