import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { handleMcp } from "../src/mcp.mjs";
import { researchResponseBytes, RESEARCH_RESPONSE_MAX_BYTES } from "../../capabilities/research_response_limits.mjs";

const SCHEMAS = ["0001_notices", "0010_notice_facts", "0016_notice_fts"]
  .map((name) => readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
const LONG_TEXT = "Published attachment wording. ".repeat(400);

// The notices were read on this day. Two days later an answer over them opens with an out-of-date line.
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T18:00:00Z") });

class MockKV {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.get(key) ?? null; }
  async put(key, value) { this.store.set(key, String(value)); }
}

const day = (month, number) => `2026-${String(month).padStart(2, "0")}-${String(number).padStart(2, "0")}`;

// Eleven awards by one agency inside November, its first and last days included,
// with every near miss a date, type or agency filter has to leave out.
function noticeRows() {
  const rows = [];
  const add = (row) => rows.push({ agency: "Environmental Protection", type: "Award", category: "Goods", ...row, id: `2026${String(rows.length + 1).padStart(7, "0")}` });
  for (const number of [1, 3, 4, 6, 10, 12, 13, 18, 20, 24, 30]) add({ date: day(11, number), title: `Pump station parts ${number}` });
  add({ date: day(10, 31), title: "Published the day before" });
  add({ date: day(12, 1), title: "Published the day after" });
  add({ date: day(12, 9), title: "Later award" });
  for (const number of [2, 9, 16]) add({ date: day(11, number), type: "Solicitation", title: `Notice of an award to come ${number}` });
  for (let index = 0; index < 140; index += 1) {
    add({ agency: "Parks and Recreation", date: day(11, (index % 30) + 1), type: index % 2 ? "Award" : "Notice", category: "Construction/Construction Services", title: `Playground ${index}` });
  }
  return rows;
}

function environment() {
  const sqlite = new DatabaseSync(":memory:");
  for (const schema of SCHEMAS) sqlite.exec(schema);
  const insert = sqlite.prepare(`INSERT INTO notices
    (request_id, section, agency, type_of_notice, category, short_title, description, start_date, haystack, document_urls, n_documents, structured_facts, ingested_at)
    VALUES (?, 'Procurement', ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, '2026-12-28T12:00:00Z')`);
  for (const row of noticeRows()) {
    insert.run(row.id, row.agency, row.type, row.category, row.title, `Description of ${row.title}.`, row.date,
      `${row.title} ${row.agency}`.toLowerCase(), JSON.stringify({ identifiers: [{ kind: "epin", value: row.id }], deadlines: [], parties: [] }));
  }
  const statements = [];
  const DB = {
    prepare(sql) {
      statements.push(sql);
      let args = [];
      if (/FROM notice_attachments/.test(sql)) {
        return {
          bind(...values) { args = values; return this; },
          async all() {
            return { results: args.map((id) => ({ request_id: id, document_id: `doc-${id}`, title: "Bid tabulation", url: `https://a856-cityrecord.nyc.gov/Search/GetFile?documentId=doc-${id}`, source: "portal", text_status: "ok", extracted_text: LONG_TEXT, text_chars: LONG_TEXT.length })) };
          },
        };
      }
      const prepared = sqlite.prepare(sql);
      const wrapper = {
        bind(...values) { args = values; return wrapper; },
        async all() { const results = prepared.all(...args); return { results, meta: { rows_read: results.length } }; },
        async first() { return prepared.get(...args) ?? null; },
      };
      return wrapper;
    },
  };
  return { env: { DB, SUBS: new MockKV(), NL_METER: new MockKV() }, statements, close: () => sqlite.close() };
}

async function call(env, name, args) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.90" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env);
  const body = await response.json();
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result;
}

const DEP_NOVEMBER_AWARDS = { agency: "Environmental Protection", notice_type: "Award", published_from: "2026-11-01", published_to: "2026-11-30" };

test("one call counts an agency's awards published in a month", async () => {
  const { env, close } = environment();
  try {
    const result = await call(env, "search_notices", { ...DEP_NOVEMBER_AWARDS, limit: 5 });
    assert.equal(result.isError, undefined);
    const body = result.structuredContent;
    assert.equal(body.total_matches, 11);
    assert.equal(body.results.length, 5);
    assert.ok(body.results.every((row) => row.notice_type === "Award" && row.date >= "2026-11-01" && row.date <= "2026-11-30"));
    assert.deepEqual(body.coverage, { published_from: "2026-10-31", published_to: "2026-12-09" });
    assert.match(result.content[0].text, /^11 notices match\. This page has 1 to 5\./);
  } finally { close(); }
});

test("the notice type is read whatever its case, and a word filter still works beside it", async () => {
  const { env, close } = environment();
  try {
    assert.equal((await call(env, "search_notices", { ...DEP_NOVEMBER_AWARDS, notice_type: "award" })).structuredContent.total_matches, 11);
    assert.equal((await call(env, "search_notices", { ...DEP_NOVEMBER_AWARDS, query: "pump" })).structuredContent.total_matches, 11);
    assert.equal((await call(env, "search_notices", { category: "Construction/Construction Services", published_to: "2026-11-15", limit: 3 })).structuredContent.total_matches, 75);
  } finally { close(); }
});

test("a cursor walks every match once, with the same total on every page", async () => {
  const { env, close } = environment();
  try {
    for (const filters of [{ agency: "Parks" }, { agency: "Parks", query: "playground" }]) {
      const seen = new Set();
      let cursor;
      do {
        const { structuredContent: page } = await call(env, "search_notices", { ...filters, limit: 100, ...(cursor ? { cursor } : {}) });
        assert.equal(page.total_matches, 140);
        assert.equal(page.pagination.returned, page.results.length);
        for (const row of page.results) { assert.ok(!seen.has(row.request_id)); seen.add(row.request_id); }
        cursor = page.pagination.next_cursor;
      } while (cursor);
      assert.equal(seen.size, 140);
    }
    const first = await call(env, "search_notices", { agency: "Parks", limit: 10 });
    const changed = await call(env, "search_notices", { agency: "Environmental", limit: 10, cursor: first.structuredContent.pagination.next_cursor });
    assert.equal(changed.isError, true);
    assert.match(changed.content[0].text, /cursor/);
  } finally { close(); }
});

test("count_by returns counts by month, agency or type and no rows", async () => {
  const { env, close } = environment();
  try {
    const byMonth = (await call(env, "search_notices", { agency: "Environmental Protection", notice_type: "Award", count_by: "month" })).structuredContent;
    assert.equal(byMonth.total_matches, 14);
    assert.deepEqual(byMonth.results, []);
    assert.deepEqual(byMonth.counts, { by: "month", groups: [{ label: "2026-10", count: 1 }, { label: "2026-11", count: 11 }, { label: "2026-12", count: 2 }], groups_total: 3 });
    const byType = await call(env, "search_notices", { agency: "Environmental Protection", published_from: "2026-11-01", published_to: "2026-11-30", count_by: "type" });
    assert.deepEqual(byType.structuredContent.counts.groups, [{ label: "Award", count: 11 }, { label: "Solicitation", count: 3 }]);
    assert.match(byType.content[0].text, /14 notices match/);
    assert.match(byType.content[0].text, /Award: 11/);
    const byAgency = (await call(env, "search_notices", { query: "playground pump", count_by: "agency" })).structuredContent;
    assert.deepEqual(byAgency.counts.groups, [{ label: "Parks and Recreation", count: 140 }, { label: "Environmental Protection", count: 11 }]);
  } finally { close(); }
});

test("list rows leave attachment text out and get_notice returns it", async () => {
  const { env, close } = environment();
  try {
    const { structuredContent: page } = await call(env, "search_notices", { ...DEP_NOVEMBER_AWARDS, limit: 100 });
    assert.equal(page.results.length, 11);
    for (const row of page.results) for (const field of ["attachments", "attachment_text", "attachment_tables_text", "structured_facts"]) assert.equal(Object.hasOwn(row, field), false, field);
    const notice = await call(env, "get_notice", { request_id: page.results[0].request_id });
    assert.equal(notice.isError, undefined);
    const { extracted } = notice.structuredContent;
    assert.match(extracted.attachment_text, /Published attachment wording/);
    assert.equal(extracted.attachments.length, 1);
    assert.equal(extracted.structured_facts.identifiers[0].value, page.results[0].request_id);
  } finally { close(); }
});

test("every limit returns rows inside the size budget", async () => {
  const { env, close } = environment();
  try {
    for (let limit = 1; limit <= 100; limit += 1) {
      const result = await call(env, "search_notices", { agency: "Parks", limit });
      assert.equal(result.isError, undefined, `limit ${limit}`);
      assert.ok(result.structuredContent.results.length >= 1);
      assert.ok(researchResponseBytes(result) <= RESEARCH_RESPONSE_MAX_BYTES);
    }
  } finally { close(); }
});

test("a filter the tool does not have, or a date that is not one, is refused by name", async () => {
  const { env, close } = environment();
  try {
    const unknown = await call(env, "search_notices", { type: "Award" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /does not accept field: type/);
    for (const args of [{ published_from: "November 2026" }, { published_from: "2026-12-01", published_to: "2026-11-01" }]) {
      const result = await call(env, "search_notices", args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /published_/);
    }
  } finally { close(); }
});

test("a search that does not ask for a total runs no counting query", async () => {
  const { env, statements, close } = environment();
  try {
    const { executeNoticeSearch } = await import("../../capabilities/notice_search.mjs");
    const { workerD1NoticeSearch } = await import("../src/lib/notices.mjs");
    const { noticeSearchInputFromKeywordResolution } = await import("../src/search.mjs");
    const result = await executeNoticeSearch(workerD1NoticeSearch(env.DB), noticeSearchInputFromKeywordResolution({ retrieval_groups: [["playground"]], structured_filters: { agency: null } }));
    assert.equal(result.results.length, 100);
    assert.equal(result.total_matches, null);
    assert.ok(statements.every((sql) => !/COUNT\(/i.test(sql)));
  } finally { close(); }
});

test("a notice that nearly fills a response keeps its own text and names what was cut", async () => {
  const { env, close } = environment();
  try {
    const id = "20260000001";
    assert.deepEqual((await call(env, "get_notice", { request_id: id })).structuredContent.extracted.truncated_fields, []);
    const wording = "Long published wording. ".repeat(2200);
    const raw = JSON.stringify({ request_id: id, start_date: "2026-11-01T00:00:00.000", additional_description_1: wording });
    await env.DB.prepare("UPDATE notices SET raw = ? WHERE request_id = ?").bind(raw, id).all();
    const long = await call(env, "get_notice", { request_id: id });
    assert.equal(long.isError, undefined);
    assert.equal(long.structuredContent.notice.additional_description_1, wording);
    assert.deepEqual(long.structuredContent.extracted.truncated_fields, ["attachment_text"]);
    assert.ok(researchResponseBytes(long) <= RESEARCH_RESPONSE_MAX_BYTES);
  } finally { close(); }
});
