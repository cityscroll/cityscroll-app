// Administrative Code search reads the database. The committed index is the
// real published code, so it also serves as the frozen input for comparing the
// database reader with a scan of every provision.
import assert from "node:assert/strict";
import { after, test } from "node:test";

import { readKeywordSearchIndexFromShards } from "../../site/keyword_search_index_shards.mjs";
import { searchAdminCodeDocuments } from "../../site/admin_code_search.mjs";
import { searchLegalCodeFromD1 } from "../src/lib/legal_code_search.mjs";
import { workerFederatedSearch } from "../src/search.mjs";
import { legalCodeDatabase } from "./helpers/legal_code_database.mjs";

const family = readKeywordSearchIndexFromShards(
  new URL("../src/data/legal_code_search_index_shards", import.meta.url).pathname,
).families.legal_code;
const database = legalCodeDatabase(family);
after(() => database.close());

const env = { DB: database.DB };
const refs = (documents) => documents.map((document) => document.object_ref);
const read = async (query) => refs((await searchLegalCodeFromD1(env, query, { limit: 3 })).documents);
const scan = (query) => refs(searchAdminCodeDocuments(query, { limit: 3, index: family }));

test("the database returns the same provisions, in the same order, as a scan of the whole code", async () => {
  const queries = [
    "receptacles", "city of new york", "16-120", "16 120", "Administrative Code § 16-120", "NYC Admin Code 16-120",
    "housing-code", "(housing)", "\"quoted\"", "a AND b", "NOT water", "fire* code", "NEAR(a b)", "search_text:water",
    "café", "o'connor", "§§§§", "----", "3½", "not-a-real-code-term", "x".repeat(300),
  ];
  // Words, phrases and citations taken from provisions across the whole code.
  for (let index = 0; index < family.documents.length; index += 85) {
    const document = family.documents[index];
    const words = document.search_text.split(/\s+/);
    const at = (index * 31) % words.length;
    queries.push(document.object_ref.split(":")[1], words[at], words.slice(at, at + 3).join(" "));
  }
  // Search refuses a query of bare punctuation before it reaches this reader.
  for (const query of queries.filter((value) => /[\p{L}\p{N}]/u.test(value) || value.length > 3)) {
    assert.deepEqual(await read(query), scan(query), query);
  }
});

test("a full search returns a provision with its coverage and no data file read", async () => {
  const result = await workerFederatedSearch({
    ...env,
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE: { get: async (key) => { assert.doesNotMatch(key, /legal/); return null; } },
  }).execute({ query: "16-120", limit: 10 });
  assert.ok(refs(result.results).includes("nyc-administrative-code:16-120"));
});

test("a query too short to search still reports the size and date of the index", async () => {
  const { family: coverage, documents } = await searchLegalCodeFromD1(env, "", { limit: 3 });
  assert.deepEqual(documents, []);
  assert.equal(coverage.indexed_count, family.documents.length);
  assert.equal(coverage.as_of, family.as_of);
});

test("an unpublished index is an error, not an empty answer", async () => {
  const empty = legalCodeDatabase(family);
  try {
    empty.sqlite.exec("DELETE FROM legal_code_search_fts; DELETE FROM legal_code_search_documents; DELETE FROM legal_code_search_families");
    await assert.rejects(searchLegalCodeFromD1({ DB: empty.DB }, "receptacles", { limit: 3 }), /not published/);
  } finally {
    empty.close();
  }
});
