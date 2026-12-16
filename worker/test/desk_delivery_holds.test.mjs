// Desk read of the send-boundary hold facts. Synthetic .invalid recipients only.
//   node --test test/desk_delivery_holds.test.mjs   (from worker/)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fixtureRecipient } from "./helpers/mail_recipient.mjs";
import { handleAdminDeliveryHolds } from "../src/admin.mjs";
import { recipientHash } from "../src/lib/recipient_suppression.mjs";

const MIGRATION = [
  "../migrations/0036_recipient_delivery_trust.sql",
  "../migrations/0038_operator_recipient_holds.sql",
].map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");

const NOW = new Date("2026-06-15T12:00:00.000Z");
const FRESH = "2026-06-14T12:00:00.000Z";
const STALE = "2026-05-01T12:00:00.000Z";

function d1({ fail = null, state = FRESH } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  sqlite.prepare(`INSERT INTO recipient_suppression_state
    (id, last_authority, last_reconciliation_id, applied_at)
    VALUES (1, 'authority-a', 'recon-a', ?)`).run(state);
  let writes = 0;
  const DB = {
    prepare(sql) {
      if (/^\s*(insert|update|delete)/i.test(sql)) writes += 1;
      if (fail && sql.includes(fail)) throw new Error("authority-missing");
      const statement = sqlite.prepare(sql);
      return {
        bind(...params) {
          return {
            async run() { writes += 1; return statement.run(...params); },
            async first() { return statement.get(...params) || null; },
            async all() { return { results: statement.all(...params) }; },
          };
        },
      };
    },
  };
  return { sqlite, DB, writes: () => writes };
}

function seedProvider(sqlite, hash, { lifted = null } = {}) {
  sqlite.prepare(`INSERT INTO recipient_suppressions
    (recipient_hash, reason, provenance, suppressed_at, first_seen_at, lifted_at, reconciliation_id)
    VALUES (?, 'bounce', 'provider-suppression-list', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', ?, 'recon-a')`)
    .run(hash, lifted);
}

function seedOperator(sqlite, hash, { lifted = null } = {}) {
  sqlite.prepare(`INSERT INTO operator_recipient_holds
    (recipient_hash, reason, provenance, held_at, lifted_at)
    VALUES (?, 'presumptive-spam-quarantine', 'incident-manifest-a', '2026-03-01T00:00:00.000Z', ?)`)
    .run(hash, lifted);
}

function subs(records) {
  const names = Object.keys(records);
  const calls = { put: 0, delete: 0 };
  return {
    calls,
    async get(name) { return records[name] ? JSON.stringify(records[name]) : null; },
    async put() { calls.put += 1; },
    async delete() { calls.delete += 1; },
    async list({ cursor, limit, prefix } = {}) {
      const filtered = names.filter((name) => !prefix || name.startsWith(prefix));
      const start = cursor ? Number(cursor) : 0;
      const size = limit || filtered.length;
      const page = filtered.slice(start, start + size);
      const next = start + page.length;
      return { keys: page.map((name) => ({ name })), list_complete: next >= filtered.length, cursor: String(next) };
    },
  };
}

function record(email, extra = {}) {
  return {
    email,
    lens: "money",
    filter: { q: "synthetic" },
    freq: "daily",
    subscriber_id: "subr-" + email.length,
    watch_id: "watch-" + email.length,
    createdAt: "2026-01-02T00:00:00.000Z",
    ...extra,
  };
}

async function read(env, search = "") {
  const response = await handleAdminDeliveryHolds(
    new Request("https://worker.test/admin/delivery-holds" + search),
    env,
    { now: NOW },
  );
  return { response, body: await response.json() };
}

test("overlapping holds, expired holds, and several subscriptions", async () => {
  const both = fixtureRecipient("both");
  const operatorOnly = fixtureRecipient("operator");
  const expired = fixtureRecipient("expired");
  const providerOnly = fixtureRecipient("provider");
  const clear = fixtureRecipient("clear");
  const store = d1();
  seedOperator(store.sqlite, await recipientHash(both));
  seedProvider(store.sqlite, await recipientHash(both));
  seedOperator(store.sqlite, await recipientHash(operatorOnly));
  seedOperator(store.sqlite, await recipientHash(expired), { lifted: "2026-05-01T00:00:00.000Z" });
  seedProvider(store.sqlite, await recipientHash(providerOnly));
  const SUBS = subs({
    "sub:one": record(both),
    "sub:two": record(both, { lens: "land", watch_id: "watch-two" }),
    "sub:three": record(operatorOnly),
    "sub:four": record(expired),
    "sub:five": record(providerOnly),
    "sub:six": record(clear),
  });
  const before = store.sqlite.prepare("SELECT COUNT(*) AS n FROM operator_recipient_holds").get().n;
  const env = {
    ADMIN_KEY: "desk-key",
    DB: store.DB,
    SUBS,
    ALERT_STATE: {
      async get(name) {
        if (name === "lastsent:sub:one") return "2026-06-14";
        if (name === "digest:daylog:2026-06-14") {
          return JSON.stringify({
            day: "2026-06-14",
            entries: [{ id: "sub:one", action: "none", sent: false, noticeCount: 0, found: 1, email: both }],
          });
        }
        return null;
      },
    },
  };
  const { response, body } = await read(env, "?key=desk-key&day=2026-06-14");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const byEmail = Object.fromEntries(body.recipients.map((row) => [row.email, row]));
  assert.equal(byEmail[both].classification, "combined");
  assert.equal(byEmail[both].eligible, false);
  assert.equal(byEmail[both].hold_source, "operator-quarantine+provider-suppression");
  assert.equal(byEmail[both].subscriptions.length, 2);
  assert.equal(byEmail[both].subscriptions[0].last_sent, "2026-06-14");
  assert.equal(byEmail[operatorOnly].classification, "operator-hold");
  assert.equal(byEmail[expired].classification, "eligible");
  assert.equal(byEmail[providerOnly].classification, "provider-suppression");
  assert.equal(byEmail[clear].classification, "eligible");
  assert.equal(body.authority.last_reconciliation_id, "recon-a");
  assert.equal(body.send_history.length, 1);
  assert.equal(body.send_history[0].email, undefined);
  assert.equal(body.correctness.day, "2026-06-14");
  assert.equal(store.writes(), 0);
  assert.equal(SUBS.calls.put, 0);
  assert.equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM operator_recipient_holds").get().n, before);
});

test("stale and missing authority are not eligible", async () => {
  const quiet = fixtureRecipient("quiet");
  const staleProvider = fixtureRecipient("stale-provider");
  const store = d1({ state: STALE });
  seedProvider(store.sqlite, await recipientHash(staleProvider));
  const env = {
    ADMIN_KEY: "desk-key",
    DB: store.DB,
    SUBS: subs({ "sub:q": record(quiet), "sub:p": record(staleProvider) }),
  };
  const stale = await read(env, "?key=desk-key");
  const rows = Object.fromEntries(stale.body.recipients.map((row) => [row.email, row.classification]));
  assert.equal(rows[quiet], "stale");
  assert.equal(stale.body.recipients.every((row) => row.eligible === false), true);
  assert.equal(rows[staleProvider], "ambiguous");

  const missing = d1({ fail: "operator_recipient_holds" });
  const denied = await read({
    ADMIN_KEY: "desk-key",
    DB: missing.DB,
    SUBS: subs({ "sub:q": record(quiet) }),
  }, "?key=desk-key");
  assert.equal(denied.body.recipients[0].classification, "unavailable");
  assert.equal(denied.body.recipients[0].eligible, false);
});

test("access denial, summary export, pagination, and query rejection have no roster side effects", async () => {
  const one = fixtureRecipient("page-one");
  const two = fixtureRecipient("page-two");
  const store = d1();
  const SUBS = subs({ "sub:a": record(one), "sub:b": record(two) });
  const env = { ADMIN_KEY: "desk-key", DB: store.DB, SUBS };
  const unconfigured = await handleAdminDeliveryHolds(
    new Request("https://worker.test/admin/delivery-holds"),
    { DB: store.DB, SUBS },
    { now: NOW },
  );
  assert.equal(unconfigured.status, 404);
  assert.equal((await unconfigured.text()).includes(one), false);
  const hidden = await handleAdminDeliveryHolds(new Request("https://worker.test/admin/delivery-holds"), env, { now: NOW });
  assert.equal(hidden.status, 401);
  assert.equal((await hidden.text()).includes(one), false);
  const wrong = await handleAdminDeliveryHolds(new Request("https://worker.test/admin/delivery-holds?key=nope"), env, { now: NOW });
  assert.equal(wrong.status, 401);
  const rejected = await read(env, "?key=desk-key&email=" + encodeURIComponent(one));
  assert.equal(rejected.response.status, 400);
  assert.equal(JSON.stringify(rejected.body).includes(one), false);
  const summary = await read(env, "?key=desk-key&view=summary");
  assert.equal(summary.body.recipients, undefined);
  assert.equal(JSON.stringify(summary.body).includes(one), false);
  assert.equal(summary.body.counts.eligible, 2);
  const page = await read(env, "?key=desk-key&limit=1");
  assert.equal(page.body.recipients.length, 1);
  assert.equal(page.body.pagination.complete, false);
  const next = await read(env, "?key=desk-key&limit=1&cursor=" + page.body.pagination.next_cursor);
  assert.equal(next.body.recipients.length, 1);
  assert.notEqual(next.body.recipients[0].email, page.body.recipients[0].email);
  assert.equal(store.writes(), 0);
  assert.equal(SUBS.calls.put, 0);
  assert.equal(SUBS.calls.delete, 0);
});
