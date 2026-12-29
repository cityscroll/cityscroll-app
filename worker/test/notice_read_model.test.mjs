import test from "node:test";
import assert from "node:assert/strict";
import { handleNotice, prewarmNotices, workerNoticeGet } from "../src/notice.mjs";
import { executeNoticeGet } from "../../capabilities/notice_get.mjs";
import { handleMcp, mcpNoticeGetInput } from "../src/mcp.mjs";
import worker from "../src/worker.mjs";
import { NOTICE_SUBJECT_BUCKET_SCHEMA, noticeSubjectBucketPath } from "../../capabilities/procurement_lifecycle_spine_read.mjs";
import { answeredRecords } from "./remote_mcp_fixture.mjs";

const notice = {
  request_id: "20260807001",
  agency_name: "Department of Test",
  type_of_notice_description: "Solicitation",
  short_title: "Materialized notice",
  start_date: "2026-08-07T00:00:00.000",
  due_date: "2026-08-20T00:00:00.000",
};
const FIXTURE_NOW = Date.parse("2026-08-07T12:00:00.000Z");

class MockKV {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.get(key) ?? null; }
  async put(key, value) { this.store.set(key, String(value)); }
}

function dbFor(record, events = []) {
  return {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            first: async () => record,
            all: async () => ({
              results: sql.includes("civic_time_events")
                ? events.filter((event) => event.subject_ref === params[0])
                : [],
            }),
          };
        },
      };
    },
  };
}

function d1Record(overrides = {}) {
  return {
    request_id: notice.request_id,
    raw: JSON.stringify(notice),
    ingested_at: "2026-08-07T11:00:00.000Z",
    section: "Procurement",
    agency: notice.agency_name,
    type_of_notice: notice.type_of_notice_description,
    short_title: notice.short_title,
    ...overrides,
  };
}

function mcpGetPost(arguments_) {
  return new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.21" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_notice", arguments: arguments_ },
    }),
  });
}

test("notice endpoint serves the materialized raw row without an upstream fetch", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("unexpected upstream fetch"); };
  try {
    const response = await handleNotice(
      new Request("https://api.cityscroll.org/notice?id=20260807001"),
      { DB: dbFor(d1Record()) },
      { nowMs: FIXTURE_NOW },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.source, "materialized");
    assert.equal(body.row.short_title, notice.short_title);
    assert.equal(body.stale, false);
    assert.equal(body.citation.publisher, "NYC City Record");
    assert.equal(body.citation.request_id, notice.request_id);
    assert.equal(body.citation.publication_date, "2026-08-07");
    assert.equal(body.citation.cityscroll_url, "https://cityscroll.org/notices/20260807001/");
    assert.equal(body.citation.official_url, "https://a856-cityrecord.nyc.gov/RequestDetail/20260807001");
    assert.match(response.headers.get("Cache-Control"), /s-maxage=86400/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the public Worker route dispatches to the notice read model", async () => {
  const response = await worker.fetch(
    new Request("https://api.cityscroll.org/notice?id=20260807001"),
    { DB: dbFor(d1Record()) },
    {},
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).source, "materialized");
});

test("notice.get HTTP and MCP adapters preserve one direct provider result", async () => {
  const env = { DB: dbFor(d1Record()) };
  const input = { requestId: notice.request_id };
  const direct = await executeNoticeGet(workerNoticeGet(env), input);

  const mcpResponse = await handleMcp(mcpGetPost({ request_id: notice.request_id }), {
    ...env,
    SUBS: new MockKV(),
    NL_METER: new MockKV(),
  });
  const mcpBody = await mcpResponse.json();
  const { extracted, ...published } = answeredRecords(mcpBody.result.structuredContent);
  assert.deepEqual(published, direct);
  assert.deepEqual(extracted, (await executeNoticeGet(workerNoticeGet(env, { includeExtracted: true }), input)).extracted);

  const httpResponse = await handleNotice(
    new Request(`https://api.cityscroll.org/notice?id=${notice.request_id}`, {
      headers: { Accept: "application/json" },
    }),
    env,
    { skipCache: true },
  );
  const httpBody = await httpResponse.json();
  assert.equal(httpBody.ok, true);
  assert.deepEqual(httpBody.row, direct.notice);
  assert.equal(httpBody.source, direct.source);
  assert.equal(httpBody.generated_at, direct.generated_at);
  assert.equal(httpBody.stale, direct.stale);
  assert.deepEqual(httpBody.citation, direct.citation);
  assert.deepEqual(mcpNoticeGetInput({ request_id: notice.request_id }), input);
});

test("notice citations use source publication data and exact validated links", async () => {
  const specimen = {
    ...notice,
    request_id: "20260824035",
    start_date: "2026-08-28T00:00:00.000",
    short_title: "HWS2026R-PRIOR NOTICE SIDEWALKS, STATEN ISLAND",
    pin: "85027B0013",
  };
  const env = {
    DB: dbFor({
      ...d1Record(),
      request_id: specimen.request_id,
      raw: JSON.stringify(specimen),
    }),
  };
  const direct = await executeNoticeGet(workerNoticeGet(env), { requestId: specimen.request_id });
  assert.deepEqual(direct.citation, {
    schema: "cityscroll.notice_get.citation.v1",
    publisher: "NYC City Record",
    request_id: "20260824035",
    publication_date: "2026-08-28",
    cityscroll_url: "https://cityscroll.org/notices/20260824035/",
    official_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260824035",
  });

  const mcpBody = await (await handleMcp(mcpGetPost({ request_id: specimen.request_id }), {
    ...env,
    SUBS: new MockKV(),
    NL_METER: new MockKV(),
  })).json();
  assert.deepEqual(mcpBody.result.structuredContent.citation, direct.citation);
});

test("missing notices carry null citation data", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    const body = await (await handleMcp(mcpGetPost({ request_id: "20260824035" }), {
      DB: dbFor(null),
      SUBS: new MockKV(),
      NL_METER: new MockKV(),
    })).json();
    assert.equal(body.result.structuredContent.availability, "not_yet_public");
    assert.equal(body.result.structuredContent.citation, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("notice read model exposes exact civic-time history with source-null clocks", async () => {
  const response = await handleNotice(
    new Request("https://api.cityscroll.org/notice?id=20260807001"),
    {
      DB: dbFor(d1Record(), [
        {
          event_id: "cte-1",
          subject_ref: "notice:20260807001",
          event_kind: "procurement.notice_published",
          valid_at: null,
          valid_from: null,
          valid_to: null,
          published_at: "2026-08-07",
          observed_at: null,
          processed_at: "2026-08-08T01:00:00.000Z",
          written_at: null,
          status: "occurred",
        },
        {
          event_id: "cte-other",
          subject_ref: "notice:other",
          event_kind: "procurement.notice_published",
          valid_at: "2026-01-01",
          published_at: null,
          processed_at: "2026-01-02T00:00:00.000Z",
        },
      ]),
    },
  );
  const body = await response.json();
  assert.equal(body.civic_time.state, "ok");
  assert.equal(body.civic_time.events.length, 1);
  assert.equal(body.civic_time.events[0].subject_ref, "notice:20260807001");
  assert.equal(body.civic_time.events[0].valid_at, null);
  assert.equal(body.civic_time.events[0].processed_at, "2026-08-08T01:00:00.000Z");
});

test("an old D1 row remains the last-known-good response", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("refresh must not happen on a read"); };
  try {
    const response = await handleNotice(
      new Request("https://api.cityscroll.org/notice?id=20260807001"),
      { DB: dbFor(d1Record({ ingested_at: "2026-07-01T00:00:00.000Z" })) },
      { nowMs: FIXTURE_NOW },
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.source, "materialized");
    assert.equal(body.stale, true);
    assert.equal(body.row.request_id, notice.request_id);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a read-model miss uses the public source as an exceptional fallback", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /data\.cityofnewyork\.us\/resource\/dg92-zbpx\.json/);
    assert.equal(new URL(url).searchParams.get("$where"), "request_id=20260807001");
    return new Response(JSON.stringify([notice]), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const response = await handleNotice(
      new Request("https://api.cityscroll.org/notice?id=20260807001"),
      { DB: dbFor(null) },
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.source, "public-source-fallback");
    assert.equal(body.row.request_id, notice.request_id);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a source-invalid notice identifier is an honest missing read", async () => {
  let fetched = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetched = true;
    throw new Error("the numeric City Record source must not receive this identifier");
  };
  try {
    const result = await executeNoticeGet(
      workerNoticeGet({ DB: dbFor(null) }, { nowMs: FIXTURE_NOW }),
      { requestId: "cs10-canary-missing" },
    );
    assert.equal(fetched, false);
    assert.deepEqual(result, {
      capability_reference: "notice.get@1",
      availability: "not_yet_public",
      notice: null,
      source: "public-source",
      generated_at: null,
      stale: null,
      citation: null,
      error: "not-found",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prewarm is bounded and fails soft when the edge cache is unavailable", async () => {
  const result = await prewarmNotices({ DB: dbFor(d1Record()) }, [notice.request_id, notice.request_id]);
  assert.equal(result.requested, 1);
  assert.equal(result.warmed, 0);
  assert.equal(result.skipped, "no-edge-cache");
});

test("prewarm writes a materialized row to the edge cache", async () => {
  const previousCaches = globalThis.caches;
  const puts = [];
  globalThis.caches = {
    default: {
      match: async () => null,
      put: async (request, response) => puts.push({ request, response }),
    },
  };
  try {
    const result = await prewarmNotices({ DB: dbFor(d1Record()) }, [notice.request_id]);
    assert.deepEqual(result, { requested: 1, warmed: 1, failed: 0 });
    assert.equal(puts.length, 1);
    assert.equal((await puts[0].response.json()).source, "materialized");
  } finally {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
  }
});

test("read-only prewarm computes without writing the edge cache", async () => {
  const previousCaches = globalThis.caches;
  const puts = [];
  globalThis.caches = {
    default: {
      match: async () => null,
      put: async (request, response) => puts.push({ request, response }),
    },
  };
  try {
    const result = await prewarmNotices(
      { DB: dbFor(d1Record()) },
      [notice.request_id],
      { skipEdgeCacheWrite: true },
    );
    assert.deepEqual(result, { requested: 1, warmed: 1, failed: 0 });
    assert.equal(puts.length, 0);
  } finally {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
  }
});

test("notice endpoint adds the one accepted contract's lifecycle spine and nothing when there is none", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("unexpected upstream fetch"); };
  const stages = ["plan", "solicitation", "award", "registered_contract", "payments"].map((stage) => ({
    stage,
    status: stage === "award" ? "observed" : "not_observed",
    amount: null,
    date: null,
    source_ids: [],
    match_key: null,
    summary: stage === "award" ? "Award notice · City Record" : "Not observed",
  }));
  const procurementId = "procurement:contract:CT000";
  const manifest = {
    schema: "cityscroll.procurement_browse_capability_index.v1",
    detail_shards: [{
      path: "procurement_browse_capability/detail-000.json",
      first_procurement_id: procurementId,
      last_procurement_id: procurementId,
    }],
  };
  const shard = {
    schema: "cityscroll.procurement_browse_capability_detail_shard.v1",
    entries: [{ procurement_id: procurementId, lifecycle_stages: stages, value_delta: null, related_counts: { agency_contract_count: 3 } }],
  };
  const read = (lookup) => async (path) => {
    if (path.includes("notice_procurement_subjects")) {
      return path === `/data/${noticeSubjectBucketPath("20260807001")}`
        ? { schema: NOTICE_SUBJECT_BUCKET_SCHEMA, by_notice: lookup.by_notice }
        : { schema: NOTICE_SUBJECT_BUCKET_SCHEMA, by_notice: {} };
    }
    if (path === "/data/procurement_browse_capability.json") return manifest;
    if (path.endsWith("detail-000.json")) return shard;
    throw new Error(`unexpected read ${path}`);
  };
  try {
    const call = async (lookup) => {
      const response = await handleNotice(
        new Request("https://api.cityscroll.org/notice?id=20260807001"),
        { DB: dbFor(d1Record()), NOTICE_LIFECYCLE_READ: read(lookup) },
        { nowMs: FIXTURE_NOW, skipCache: true, skipEdgeCacheWrite: true },
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const joined = await call({ by_notice: { 20260807001: [{ procurement_id: procurementId }] } });
    assert.equal(joined.row.request_id, "20260807001", "the notice row is unchanged");
    assert.equal(joined.procurement_id, procurementId);
    assert.equal(joined.lifecycle_stages.length, 5);
    assert.equal(joined.lifecycle_stages[2].status, "observed");
    assert.equal(joined.value_delta, null);
    assert.equal(joined.related_counts.agency_contract_count, 3);

    for (const lookup of [{ by_notice: {} }, { by_notice: { 20260807001: [{ procurement_id: procurementId }, { procurement_id: "procurement:contract:CT111" }] } }]) {
      const plain = await call(lookup);
      assert.equal("lifecycle_stages" in plain, false);
      assert.equal("procurement_id" in plain, false);
      assert.equal(plain.row.request_id, "20260807001");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
