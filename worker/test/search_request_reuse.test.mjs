// A search must not repeat work an earlier search already paid for: the served
// data files are reused while their release is unchanged, and the keyword
// families' metadata is one read per search, issued alongside the text queries.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { buildConsultationSearchDocuments } from "../../site/consultation_search_producer.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";
import { handleSearch, workerFederatedSearch } from "../src/search.mjs";
import legalCodeIndex from "../../test/fixtures/legal_code/search.fixture.json" with { type: "json" };

const LEGAL = "data/legal_code/search.json";
const PROCUREMENT = "data/procurement_documents.json";
const OPEN = "data/money_open_solicitations.json";
const FAMILY_IDS = [
  "people", "vendors", "parcels", "community_boards", "agencies", "committees",
  "procurements", "land", "meetings", "exams", "consultations",
];
const SCHEMAS = [
  "0001_notices.sql", "0010_notice_facts.sql", "0016_notice_fts.sql", "0025_search_and_ocp_read_models.sql",
].map((name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));

// The data plane memoizes its channel manifest for 30 seconds per process, so
// each test starts on its own day.
let nextDay = Date.parse("2026-12-01T00:00:00Z");
function useClock(t) {
  nextDay += 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: nextDay });
  return (ms) => t.mock.timers.tick(ms);
}

function dataPlane(initial) {
  const reads = [];
  const objects = new Map();
  const routes = {};
  const missing = new Set();
  const publish = (path, value) => {
    const body = JSON.stringify(value);
    const sha256 = createHash("sha256").update(body).digest("hex");
    objects.set(`objects/${sha256}`, { path, body });
    routes[path] = {
      dataset_id: path, release_id: sha256.slice(0, 8), object_key: `objects/${sha256}`,
      sha256, bytes: Buffer.byteLength(body), content_type: "application/json",
    };
  };
  for (const [path, value] of Object.entries(initial)) publish(path, value);
  return {
    publish,
    missing,
    fileReads: (path) => reads.filter((read) => read === path).length,
    bucket: {
      async get(key) {
        if (key === "channels/production.json") {
          const text = JSON.stringify({ schema: CHANNEL_SCHEMA, channel: "production", routes });
          return { body: text, json: async () => JSON.parse(text) };
        }
        const object = objects.get(key);
        if (!object) return null;
        reads.push(object.path);
        if (missing.has(object.path)) return null;
        return { body: object.body, json: async () => JSON.parse(object.body) };
      },
    },
  };
}

function searchDatabase({ failOn = () => false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const schema of SCHEMAS) sqlite.exec(schema);
  const documents = buildConsultationSearchDocuments().documents;
  const addFamily = sqlite.prepare("INSERT INTO keyword_search_families (family_id, source, as_of, source_row_count, indexed_count, coverage_json) VALUES (?, ?, ?, ?, ?, '[]')");
  for (const id of FAMILY_IDS) {
    const count = id === "consultations" ? documents.length : 0;
    addFamily.run(id, `${id} source`, "2026-12-01T00:00:00Z", count, count);
  }
  const addDocument = sqlite.prepare("INSERT INTO keyword_search_documents (document_id, family_id, ordinal, object_ref, source_observation_refs_json, document_json, search_text) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const addText = sqlite.prepare("INSERT INTO keyword_search_fts (document_id, family_id, search_text) VALUES (?, ?, ?)");
  documents.forEach((document, ordinal) => {
    const id = `consultations:${ordinal}`;
    const text = [document.title, document.summary, document.search_text].filter(Boolean).join(" ");
    addDocument.run(id, "consultations", ordinal, document.object_ref, JSON.stringify(document.source_observation_refs || []), JSON.stringify(document), text);
    addText.run(id, "consultations", text);
  });
  const log = [];
  const run = async (sql, args, method) => {
    log.push({ event: "start", sql });
    // Settle on a later turn, as a remote database does.
    await new Promise((resolve) => setImmediate(resolve));
    log.push({ event: "end", sql });
    if (failOn(sql, args)) throw new Error("simulated database failure");
    return sqlite.prepare(sql)[method](...args);
  };
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => (await run(sql, args, "get")) ?? null,
    all: async () => ({ results: await run(sql, args, "all") }),
  });
  return {
    DB: { prepare: (sql) => statement(sql) },
    log,
    close: () => sqlite.close(),
  };
}

const isMetadata = ({ sql }) => /FROM keyword_search_families/i.test(sql);
const isFamilyText = ({ sql }) => /keyword_search_fts MATCH/i.test(sql);

async function search(env, query) {
  const response = await handleSearch(new Request(`https://api.cityscroll.org/search?q=${encodeURIComponent(query)}`), env);
  assert.equal(response.status, 200);
  return response.json();
}

async function legalRefs(env, query) {
  const result = await workerFederatedSearch(env).execute({ query, limit: 10 });
  return result.results.map((row) => row.object_ref);
}

const files = () => ({
  [LEGAL]: legalCodeIndex,
  [PROCUREMENT]: { subject_digests: { "notice:20261201001": { rfp_id: "38912", estimated_value_usd: 750_000 } } },
  [OPEN]: { notices: [{ request_id: "20261201001", selection_method_description: "Competitive Sealed Bids" }] },
});

test("a second search reuses the served data files and answers the same", async (t) => {
  const advance = useClock(t);
  const plane = dataPlane(files());
  const database = searchDatabase();
  const env = { DB: database.DB, DATA_PLANE: plane.bucket, DATA_PLANE_ENABLED: "true" };
  try {
    const first = await search(env, "receptacles");
    advance(5_000);
    await search(env, "library");
    advance(5_000);
    assert.deepEqual(await search(env, "receptacles"), first);
    for (const path of [LEGAL, PROCUREMENT, OPEN]) assert.equal(plane.fileReads(path), 1, path);
  } finally {
    database.close();
  }
});

test("an unchanged release is confirmed without downloading it, and a new release replaces it", async (t) => {
  const advance = useClock(t);
  const plane = dataPlane(files());
  const env = { DATA_PLANE: plane.bucket, DATA_PLANE_ENABLED: "true" };
  assert.ok((await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
  advance(10 * 60_000);
  assert.ok((await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
  assert.equal(plane.fileReads(LEGAL), 1);

  plane.publish(LEGAL, {
    ...legalCodeIndex,
    documents: legalCodeIndex.documents.filter((row) => row.object_ref !== "nyc-administrative-code:16-120"),
  });
  advance(10 * 60_000);
  assert.ok(!(await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
  assert.equal(plane.fileReads(LEGAL), 2);
});

test("a slower read of an older release does not replace a newer release already stored", async (t) => {
  const advance = useClock(t);
  const plane = dataPlane(files());
  const env = { DATA_PLANE: plane.bucket, DATA_PLANE_ENABLED: "true" };
  assert.ok((await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
  advance(10 * 60_000);

  let releaseSlowRead;
  const slowRead = new Promise((resolve) => {
    releaseSlowRead = resolve;
  });
  let markStarted;
  const readStarted = new Promise((resolve) => {
    markStarted = resolve;
  });
  const originalGet = plane.bucket.get.bind(plane.bucket);
  let holdManifest = true;
  plane.bucket.get = async (key) => {
    if (holdManifest && key === "channels/production.json") {
      holdManifest = false;
      const snapshot = await originalGet(key);
      markStarted();
      await slowRead;
      return snapshot;
    }
    return originalGet(key);
  };

  const slowSearch = legalRefs(env, "receptacles");
  try {
    await readStarted;
    plane.publish(LEGAL, {
      ...legalCodeIndex,
      documents: legalCodeIndex.documents.filter((row) => row.object_ref !== "nyc-administrative-code:16-120"),
    });
    assert.ok(!(await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
    releaseSlowRead();
    await slowSearch;
    assert.ok(!(await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
  } finally {
    releaseSlowRead();
  }
});

test("a file that could not be read is asked for again by the next search", async (t) => {
  useClock(t);
  const plane = dataPlane(files());
  const env = { DATA_PLANE: plane.bucket, DATA_PLANE_ENABLED: "true" };
  plane.missing.add(LEGAL);
  assert.deepEqual(await legalRefs(env, "receptacles"), []);
  plane.missing.clear();
  assert.ok((await legalRefs(env, "receptacles")).includes("nyc-administrative-code:16-120"));
});

test("one search reads family metadata once and does not hold the text queries back for it", async () => {
  const database = searchDatabase();
  try {
    const payload = await search({ DB: database.DB }, "library");
    assert.ok(payload.results.some((row) => row.object_ref === "consultation:bloomingdale-library-and-housing"));
    const starts = database.log.filter(({ event }) => event === "start");
    assert.equal(starts.filter(isMetadata).length, 1);
    assert.equal(starts.filter(isFamilyText).length, FAMILY_IDS.length);
    const metadataAnswered = database.log.findIndex((entry) => entry.event === "end" && isMetadata(entry));
    const lastTextQuerySent = database.log.findLastIndex((entry) => entry.event === "start" && isFamilyText(entry));
    assert.ok(lastTextQuerySent < metadataAnswered, "text queries waited for metadata");
  } finally {
    database.close();
  }
});

test("each search sees current family metadata, even through one reused provider", async () => {
  const database = searchDatabase();
  try {
    const provider = workerFederatedSearch({ DB: database.DB });
    for (let run = 0; run < 2; run += 1) await provider.execute({ query: "library", limit: 10 });
    assert.equal(database.log.filter((entry) => entry.event === "start" && isMetadata(entry)).length, 2);
  } finally {
    database.close();
  }
});

test("a failed shared metadata read does not take every lens down with it", async () => {
  let failures = 0;
  const database = searchDatabase({
    failOn: (sql) => isMetadata({ sql }) && (failures += 1) === 1,
  });
  try {
    const result = await workerFederatedSearch({ DB: database.DB }).execute({ query: "library", limit: 10 });
    assert.ok(result.results.some((row) => row.object_ref === "consultation:bloomingdale-library-and-housing"));
    assert.equal(result.coverage.by_lens.consultations.state, "matched");
    assert.equal(result.coverage.by_lens.people.state, "empty");
  } finally {
    database.close();
  }
});
