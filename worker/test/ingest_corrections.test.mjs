import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ingestNotices } from "../src/ingest.mjs";
import { toRecord } from "../src/lib/notices.mjs";
import { workerNoticeGet } from "../src/notice.mjs";
import { publicSearchResult } from "../src/search.mjs";
import { withPinnedClock } from "../../test/helpers/test_clock.mjs";

function openDb() {
  const db = new DatabaseSync(":memory:");
  for (const migration of ["0001_notices.sql", "0008_source_records.sql", "0009_entity_link.sql", "0010_notice_facts.sql"]) {
    db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
  }
  const bound = (sql, args) => ({
    async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
  });
  return {
    db,
    DB: {
      prepare: (sql) => ({ bind: (...args) => bound(sql, args), ...bound(sql, []) }),
      async batch(statements) { const out = []; for (const statement of statements) out.push(await statement.run()); return out; },
    },
  };
}

/** The publisher's table, answering the two requests one run makes. */
function publisher(rows) {
  const requests = [];
  return {
    rows,
    requests,
    async fetch(url) {
      const params = new URL(url).searchParams;
      const where = params.get("$where");
      requests.push(where);
      const from = where.match(/start_date >= '([\d-]+)T/)[1];
      let found = rows.filter((row) => row.start_date.slice(0, 10) >= from);
      const after = where.match(/:updated_at > '([^']+)' OR \(:updated_at = '[^']+' AND request_id > (\d+)\)/);
      if (after) {
        found = found
          .filter((row) => row[":updated_at"] > after[1] || (row[":updated_at"] === after[1] && Number(row.request_id) > Number(after[2])))
          .sort((left, right) => left[":updated_at"].localeCompare(right[":updated_at"]) || left.request_id - right.request_id);
      } else {
        found = found.map(({ ":updated_at": _at, ...row }) => row);
      }
      const offset = Number(params.get("$offset") || 0);
      return Response.json(found.slice(offset, offset + Number(params.get("$limit"))));
    },
  };
}

const row = (id, start, updated, extra = {}) => ({
  request_id: id, start_date: `${start}T00:00:00.000`, short_title: `Notice ${id}`, ":updated_at": updated, ...extra,
});
const runAt = (at, env, source, options = {}) => withPinnedClock(at, () => ingestNotices(env, { fetchFn: (url) => source.fetch(url), ...options }));
const lastSuccess = (db) => db.prepare("SELECT v FROM ingest_state WHERE k = 'ingest_last_success_at'").get()?.v ?? null;
const title = (db, id) => db.prepare("SELECT short_title FROM notices WHERE request_id = ?").get(id)?.short_title;

test("a correction made after a notice's start date has passed still arrives", async () => {
  const { db, DB } = openDb();
  const source = publisher([
    row("1000001", "2026-12-16", "2026-12-16T13:33:43.587Z"),
    row("1000002", "2026-12-24", "2026-12-24T13:31:25.770Z"),
  ]);
  await runAt("2026-12-24T14:00:00.000Z", { DB }, source);
  assert.equal(title(db, "1000001"), "Notice 1000001");

  // The publisher corrects the December 16 notice, and adds one it had left out.
  Object.assign(source.rows[0], { short_title: "Corrected title", ":updated_at": "2026-12-25T13:29:21.678Z" });
  source.rows.push(row("1000003", "2026-12-17", "2026-12-25T13:29:21.678Z"));
  const result = await runAt("2026-12-26T14:00:00.000Z", { DB }, source);

  assert.equal(title(db, "1000001"), "Corrected title");
  assert.equal(title(db, "1000003"), "Notice 1000003");
  assert.deepEqual(result.corrections, { read: 2, changed: 2, complete: true });
  assert.ok(result.noticeRequestIds.includes("1000001"), "the served page of a corrected notice is rebuilt");
  assert.equal(JSON.parse(db.prepare("SELECT raw FROM notices WHERE request_id = '1000001'").get().raw)[":updated_at"], undefined);
});

test("a solicitation whose deadline the publisher extends is open in search, with the later date", async () => {
  const { db, DB } = openDb();
  const solicitation = (id, due, updated, extra = {}) => row(id, "2026-10-28", updated, {
    section_name: "Procurement", type_of_notice_description: "Solicitation", due_date: due, ...extra,
  });
  const source = publisher([
    solicitation("1000001", "2026-11-19T14:00:00.000", "2026-10-28T13:30:00.000Z", { short_title: "Example Moving Services" }),
    solicitation("1000002", "2026-11-20T14:00:00.000", "2026-10-28T13:30:00.000Z", { short_title: "Example Storage Services" }),
  ]);
  await runAt("2026-10-29T13:00:00.000Z", { DB }, source);
  // Newer notices move the start-date cursor past the day both were published.
  source.rows.push(row("1000003", "2026-12-10", "2026-12-10T13:30:00.000Z"));
  await runAt("2026-12-11T13:00:00.000Z", { DB }, source);

  const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
  const lifecycle = (id) => publicSearchResult(
    toRecord(db.prepare("SELECT * FROM notices WHERE request_id = ?").get(id)),
    { nowMs },
  ).provenance.lifecycle;
  assert.deepEqual(lifecycle("1000001"), { state: "closed", due_date: "2026-11-19 14:00:00" });

  // The publisher extends the first deadline in place; the second is never changed.
  Object.assign(source.rows[0], {
    short_title: "Correction: Example Moving Services",
    due_date: "2027-01-06T14:00:00.000",
    ":updated_at": "2026-12-12T13:55:00.000Z",
  });
  await runAt("2026-12-30T10:00:00.000Z", { DB }, source);

  assert.deepEqual(lifecycle("1000001"), { state: "open", due_date: "2027-01-06 14:00:00" });
  assert.deepEqual(lifecycle("1000002"), { state: "closed", due_date: "2026-11-20 14:00:00" });
});

test("a long list of changes sharing one update time continues where the last run stopped", async () => {
  const { db, DB } = openDb();
  const at = "2026-12-28T13:45:32.366Z";
  const source = publisher(Array.from({ length: 5200 }, (_unused, index) => row(String(1000000 + index), "2026-12-16", at)));
  db.prepare("INSERT INTO notices (request_id, start_date, raw) VALUES ('1', '2026-12-01', '{}')").run();
  db.prepare("INSERT INTO ingest_state (k, v) VALUES ('ingest_cursor', '2026-12-28')").run();
  const first = await runAt("2026-12-28T14:00:00.000Z", { DB }, source, { correctionPages: 4 });
  assert.deepEqual(first.corrections, { read: 4000, changed: 4000, complete: false });
  assert.equal(lastSuccess(db), null, "a run that stopped part way is not a complete read");
  const second = await runAt("2026-12-28T15:00:00.000Z", { DB }, source, { correctionPages: 4 });
  assert.deepEqual(second.corrections, { read: 1200, changed: 1200, complete: true });
  assert.equal(lastSuccess(db), "2026-12-28T15:00:00.000Z");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notices").get().n, 5201);
  const third = await runAt("2026-12-28T16:00:00.000Z", { DB }, source);
  assert.deepEqual(third.corrections, { read: 0, changed: 0, complete: true });
});

test("a December 16 notice is current while the City Record is being read, and behind once it has not been read for three days", async () => {
  const { DB } = openDb();
  const source = publisher([row("20261216001", "2026-12-16", "2026-12-16T13:33:43.587Z")]);
  await runAt("2026-12-16T14:00:00.000Z", { DB }, source);
  // Nothing new or changed: the row is not written again, but the source was read.
  await runAt("2026-12-28T13:00:00.000Z", { DB }, source);
  const read = (now) => workerNoticeGet({ DB }, { nowMs: Date.parse(now) }).execute({ requestId: "20261216001" });

  const healthy = await read("2026-12-28T20:00:00.000Z");
  assert.equal(healthy.stale, false);
  assert.equal(healthy.generated_at, "2026-12-28T13:00:00.000Z");
  assert.equal((await read("2026-12-31T13:00:01.000Z")).stale, true);
});

test("a run that could not read the changes keeps the new notices and does not count as a read", async () => {
  const { db, DB } = openDb();
  const source = publisher([row("1000001", "2026-12-16", "2026-12-16T13:33:43.587Z")]);
  await runAt("2026-12-16T14:00:00.000Z", { DB }, source);
  source.rows.push(row("1000002", "2026-12-17", "2026-12-17T13:33:58.926Z"));
  const fetchFn = async (url) => (url.includes("$select=") ? new Response("busy", { status: 503 }) : source.fetch(url));
  const result = await withPinnedClock("2026-12-17T14:00:00.000Z", () => ingestNotices({ DB }, { fetchFn }));
  assert.equal(title(db, "1000002"), "Notice 1000002");
  assert.match(result.corrections.error, /SODA 503/);
  assert.equal(lastSuccess(db), "2026-12-16T14:00:00.000Z");
});
