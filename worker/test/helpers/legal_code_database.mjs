import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = readFileSync(new URL("../../migrations/0048_legal_code_search.sql", import.meta.url), "utf8");

/** Load one Administrative Code family into the tables its migration creates. */
export function loadLegalCode(sqlite, family) {
  sqlite.exec(SCHEMA);
  sqlite.exec("BEGIN");
  sqlite.prepare("INSERT INTO legal_code_search_families VALUES ('legal_code', ?, ?, ?)").run(family.source, family.as_of, family.documents.length);
  const document = sqlite.prepare("INSERT INTO legal_code_search_documents VALUES (?, 'legal_code', ?, ?)");
  const text = sqlite.prepare("INSERT INTO legal_code_search_fts (rowid, document_id, search_text) VALUES (?, ?, ?)");
  // The publisher inserts in key order, so rowids do not follow the code's order.
  const order = family.documents.map((row, ordinal) => ({ row, ordinal }))
    .sort((left, right) => (left.row.object_ref < right.row.object_ref ? -1 : 1));
  for (const { row, ordinal } of order) {
    const { lastInsertRowid } = document.run(row.object_ref, ordinal, JSON.stringify(row));
    text.run(lastInsertRowid, row.object_ref, row.search_text);
  }
  sqlite.exec("COMMIT");
  return sqlite;
}

export function legalCodeDatabase(family) {
  const sqlite = loadLegalCode(new DatabaseSync(":memory:"), family);
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { DB: { prepare: (sql) => statement(sql) }, sqlite, close: () => sqlite.close() };
}
