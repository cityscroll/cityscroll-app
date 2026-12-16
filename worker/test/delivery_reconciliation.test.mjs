import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

import {
  ATTEMPT_STATES,
  DELIVERY_RECONCILIATION_SCHEMA,
  REASON_CODES,
  buildAccountDiagnostics,
  classifyScheduledAttempt,
  deliveryLedgerWindowQuery,
  diagnoseDeliveryReservations,
  projectAutomationSummary,
  readDeliveryLedgerWindow,
} from "../src/lib/delivery_reconciliation.mjs";

const MODULE_URL = new URL("../src/lib/delivery_reconciliation.mjs", import.meta.url);
const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/delivery-reconciliation/synthetic_ledger.v1.json", import.meta.url), "utf8",
));
const migration = readFileSync(new URL("../migrations/0018_digest_outbox.sql", import.meta.url), "utf8");
const DAY = "2026-03-03";

function seededLedger() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  const insert = sqlite.prepare(`INSERT INTO digest_outbox_deliveries
    (subscriber_id, scheduled_day, delivery_id, status, reserved_at, sent_at,
     provider_message_id, eligible_count, delivered_count, error_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of fixture.deliveries) {
    insert.run(row.subscriber_id, row.scheduled_day, row.delivery_id, row.status, row.reserved_at,
      row.sent_at, row.provider_message_id, row.eligible_count, row.delivered_count, row.error_json);
  }
  // An owed item proves the diagnostic leaves the owed set untouched too.
  sqlite.prepare(`INSERT INTO digest_outbox_items
    (watch_id, subscriber_id, item_id, lens, item_kind, payload_json, source_observed_at, first_owed_at, owed_origin)
    VALUES ('synthetic-watch', 'synthetic-subscriber-a', 'synthetic-item', 'rules', 'notice', '{}',
            '2026-03-03T12:00:00.000Z', '2026-03-03T12:00:00.000Z', 'test')`).run();
  return sqlite;
}

function snapshot(sqlite) {
  return JSON.stringify({
    deliveries: sqlite.prepare("SELECT * FROM digest_outbox_deliveries ORDER BY subscriber_id, scheduled_day").all(),
    items: sqlite.prepare("SELECT * FROM digest_outbox_items ORDER BY watch_id, item_id").all(),
  });
}

// A D1-shaped facade that records every statement and counts each write-capable call.
function recordingD1(sqlite) {
  const log = { sql: [], writes: 0 };
  const statement = (sql, params = []) => ({
    bind: (...next) => statement(sql, next),
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    run: async () => { log.writes += 1; return sqlite.prepare(sql).run(...params); },
  });
  return {
    log,
    prepare(sql) { log.sql.push(sql); return statement(sql); },
    batch: async () => { log.writes += 1; throw new Error("batch is a write path"); },
    exec: async () => { log.writes += 1; throw new Error("exec is a write path"); },
  };
}

function delivery(overrides = {}) {
  return {
    subscriber_id: "synthetic-subscriber-x",
    scheduled_day: DAY,
    delivery_id: "synthetic-delivery-x",
    status: "reserved",
    reserved_at: `${DAY}T13:00:00.000Z`,
    sent_at: null,
    provider_message_id: null,
    error_json: null,
    ...overrides,
  };
}

const sent = (overrides = {}) => delivery({
  status: "sent", sent_at: `${DAY}T13:00:05.000Z`, provider_message_id: "synthetic-provider-x", ...overrides,
});
const failed = (message) => delivery({ status: "failed", error_json: message == null ? null : JSON.stringify({ message }) });
const event = (outcome, overrides = {}) => ({
  provider_message_id: "synthetic-provider-x", idempotency_key: "synthetic-delivery-x", outcome, ...overrides,
});
const evidence = (...events) => ({ status: "available", events });
const UNAVAILABLE = { status: "unavailable", events: [] };

// Every transition the diagnostic can make: one ledger fact, one provider-evidence fact and one
// day observation in, exactly one state and reason code out.
const TRANSITIONS = [
  // Accepted needs a receipt or positive provider evidence.
  ["sent, identifier, provider confirms", { delivery: sent(), providerEvidence: evidence(event("accepted")) }, "accepted", "provider-confirmed"],
  ["sent, identifier, provider delivered", { delivery: sent(), providerEvidence: evidence(event("delivered")) }, "accepted", "provider-confirmed"],
  ["partial_error, identifier, provider confirms", { delivery: sent({ status: "partial_error" }), providerEvidence: evidence(event("accepted")) }, "accepted", "provider-confirmed"],
  ["sent, identifier, evidence unavailable", { delivery: sent(), providerEvidence: UNAVAILABLE }, "accepted", "ledger-receipt-with-provider-identifier"],
  ["sent, identifier, evidence has no record", { delivery: sent(), providerEvidence: evidence() }, "accepted", "ledger-receipt-with-provider-identifier"],
  ["reserved, provider accepted under the reservation key", { delivery: delivery(), providerEvidence: evidence(event("accepted")) }, "accepted", "provider-evidence-ledger-receipt-missing"],
  ["sent without identifier, provider accepted under the reservation key", { delivery: sent({ provider_message_id: null }), providerEvidence: evidence(event("accepted")) }, "accepted", "provider-evidence-ledger-receipt-missing"],

  // Bounced is its own state on every ledger status.
  ["sent, provider bounced", { delivery: sent(), providerEvidence: evidence(event("accepted"), event("bounced")) }, "bounced", "provider-bounced"],
  ["reserved, provider bounced", { delivery: delivery(), providerEvidence: evidence(event("bounced")) }, "bounced", "provider-bounced"],
  ["failed, provider bounced", { delivery: failed("Resend request timed out"), providerEvidence: evidence(event("bounced")) }, "bounced", "provider-bounced"],

  // Uncertain: every one of these is blocked.
  ["reserved, no receipt, evidence unavailable", { delivery: delivery(), providerEvidence: UNAVAILABLE }, "uncertain", "reservation-without-receipt"],
  ["reserved, no receipt, evidence has no record", { delivery: delivery(), providerEvidence: evidence() }, "uncertain", "reservation-without-receipt"],
  ["reserved, no receipt, watermark past the day", { delivery: delivery(), providerEvidence: UNAVAILABLE, watermarkDay: "2026-03-09" }, "uncertain", "reservation-without-receipt"],
  ["sent without a provider identifier", { delivery: sent({ provider_message_id: null }), providerEvidence: UNAVAILABLE }, "uncertain", "missing-provider-identifier"],
  ["sent without a sent time", { delivery: sent({ sent_at: null }), providerEvidence: UNAVAILABLE }, "uncertain", "missing-receipt"],
  ["failed with an indeterminate transport error", { delivery: failed("Resend request timed out"), providerEvidence: UNAVAILABLE }, "uncertain", "failure-indeterminate"],
  ["failed with a provider 5xx", { delivery: failed("Resend 503: synthetic outage"), providerEvidence: UNAVAILABLE }, "uncertain", "failure-indeterminate"],
  ["failed with a provider 409", { delivery: failed("Resend 409: synthetic conflict"), providerEvidence: UNAVAILABLE }, "uncertain", "failure-indeterminate"],
  ["failed with no recorded error", { delivery: failed(null), providerEvidence: UNAVAILABLE }, "uncertain", "failure-indeterminate"],
  ["failed but provider accepted", { delivery: failed("Resend 422: synthetic"), providerEvidence: evidence(event("accepted")) }, "uncertain", "ledger-failed-provider-accepted"],
  ["two provider messages for one reservation", { delivery: delivery(), providerEvidence: evidence(event("accepted"), event("accepted", { provider_message_id: "synthetic-provider-y" })) }, "uncertain", "provider-evidence-conflict"],
  ["provider identifier disagrees with the ledger", { delivery: sent(), providerEvidence: evidence(event("accepted", { provider_message_id: "synthetic-provider-y" })) }, "uncertain", "provider-evidence-conflict"],
  ["unknown ledger status", { delivery: delivery({ status: "synthetic-unknown" }), providerEvidence: UNAVAILABLE }, "uncertain", "unknown-ledger-status"],
  ["no ledger row, watermark on the day", { delivery: null, watermarkDay: DAY }, "uncertain", "watermark-without-receipt"],
  ["no ledger row, watermark past the day", { delivery: null, watermarkDay: "2026-03-09" }, "uncertain", "watermark-without-receipt"],
  ["no ledger row, hold lookup unavailable", { delivery: null, observation: { holds: null, hold_lookup: "unavailable" } }, "uncertain", "hold-authority-unavailable"],

  // Missed needs a definite refusal or no attempt at all.
  ["failed with a definite provider rejection", { delivery: failed("Resend 422: synthetic"), providerEvidence: UNAVAILABLE }, "missed", "provider-rejected"],
  ["no ledger row, eligible that day", { delivery: null, observation: { evaluation: "eligible" } }, "missed", "eligible-without-reservation"],
  ["no ledger row, nothing recorded", { delivery: null }, "missed", "no-attempt-recorded"],
  ["no ledger row, watermark before the day", { delivery: null, watermarkDay: "2026-03-01" }, "missed", "no-attempt-recorded"],

  // Subscriber intent and both hold authorities explain an absent attempt.
  ["no ledger row, paused", { delivery: null, observation: { paused: true } }, "paused", "subscriber-paused"],
  ["paused outranks a hold and a watermark", { delivery: null, watermarkDay: DAY, observation: { paused: true, holds: ["operator-quarantine"] } }, "paused", "subscriber-paused"],
  ["no ledger row, operator hold", { delivery: null, observation: { holds: ["operator-quarantine"] } }, "held", "operator-quarantine"],
  ["no ledger row, provider hold", { delivery: null, observation: { holds: ["provider-suppression"] } }, "held", "provider-suppression"],
  ["no ledger row, both holds", { delivery: null, observation: { holds: ["provider-suppression", "operator-quarantine"] } }, "held", "operator-quarantine-and-provider-suppression"],
  ["a hold outranks a watermark", { delivery: null, watermarkDay: DAY, observation: { holds: ["operator-quarantine"] } }, "held", "operator-quarantine"],
  ["no ledger row, quiet", { delivery: null, observation: { evaluation: "quiet" } }, "quiet", "nothing-eligible"],
  ["quiet outranks a watermark", { delivery: null, watermarkDay: DAY, observation: { evaluation: "quiet" } }, "quiet", "nothing-eligible"],

  // The ledger outranks an observation: a reservation exists, so the attempt is not explained away.
  ["reserved while paused stays blocked", { delivery: delivery(), providerEvidence: UNAVAILABLE, observation: { paused: true } }, "uncertain", "reservation-without-receipt"],
  ["reserved while quiet stays blocked", { delivery: delivery(), providerEvidence: UNAVAILABLE, observation: { evaluation: "quiet" } }, "uncertain", "reservation-without-receipt"],
];

test("every scheduled-attempt transition resolves to one state and one reason code", () => {
  const reached = new Set();
  for (const [name, input, state, reason] of TRANSITIONS) {
    const result = classifyScheduledAttempt({ scheduledDay: DAY, ...input });
    assert.equal(result.state, state, name);
    assert.equal(result.reason_code, reason, name);
    assert.equal(result.blocked, state === "uncertain", `${name}: only uncertain attempts are blocked`);
    assert.ok(ATTEMPT_STATES.includes(result.state), name);
    reached.add(result.reason_code);
  }
  assert.deepEqual([...reached].sort(), [...REASON_CODES].sort(), "every reason code has a transition test");
});

test("a watermark never yields acceptance, with or without a ledger row", () => {
  const ledgerRows = [null, delivery(), sent({ provider_message_id: null }), sent({ sent_at: null }),
    failed("Resend request timed out"), failed("Resend 422: synthetic")];
  for (const row of ledgerRows) {
    for (const watermarkDay of [DAY, "2026-03-09", "2099-01-01"]) {
      const withMark = classifyScheduledAttempt({ scheduledDay: DAY, delivery: row, providerEvidence: UNAVAILABLE, watermarkDay });
      assert.notEqual(withMark.state, "accepted", `watermark ${watermarkDay} must not accept ${row?.status || "no row"}`);
      if (row) {
        // With a ledger row the watermark changes nothing at all.
        const without = classifyScheduledAttempt({ scheduledDay: DAY, delivery: row, providerEvidence: UNAVAILABLE });
        assert.deepEqual(withMark, without);
      }
    }
  }
});

test("missing receipt, missing provider identifier, bounced, paused and quiet stay separate", () => {
  const cases = {
    missingReceipt: classifyScheduledAttempt({ scheduledDay: DAY, delivery: delivery(), providerEvidence: UNAVAILABLE }),
    missingIdentifier: classifyScheduledAttempt({ scheduledDay: DAY, delivery: sent({ provider_message_id: null }), providerEvidence: UNAVAILABLE }),
    bounced: classifyScheduledAttempt({ scheduledDay: DAY, delivery: sent(), providerEvidence: evidence(event("bounced")) }),
    paused: classifyScheduledAttempt({ scheduledDay: DAY, delivery: null, observation: { paused: true } }),
    quiet: classifyScheduledAttempt({ scheduledDay: DAY, delivery: null, observation: { evaluation: "quiet" } }),
  };
  const reasons = Object.values(cases).map((item) => item.reason_code);
  assert.equal(new Set(reasons).size, reasons.length);
  assert.deepEqual(Object.values(cases).map((item) => item.state), ["uncertain", "uncertain", "bounced", "paused", "quiet"]);
  assert.equal(cases.missingReceipt.provider_identifier, "missing");
  assert.equal(cases.bounced.provider_identifier, "present");
  assert.equal(cases.paused.provider_identifier, "not-applicable");
});

test("the synthetic ledger reconciles per account from a read-only database", async () => {
  const sqlite = seededLedger();
  const before = snapshot(sqlite);
  // The engine itself now refuses any write the diagnostic might attempt.
  sqlite.exec("PRAGMA query_only = ON");
  const db = recordingD1(sqlite);

  const diagnostic = await diagnoseDeliveryReservations({
    db, days: fixture.days, accounts: fixture.accounts, providerEvidence: fixture.provider_evidence,
  });

  assert.equal(diagnostic.schema, DELIVERY_RECONCILIATION_SCHEMA);
  const byAccount = Object.fromEntries(diagnostic.accounts.map((account) => [
    account.subscriber_id,
    account.attempts.map((attempt) => `${attempt.scheduled_day} ${attempt.state} ${attempt.reason_code}`),
  ]));
  assert.deepEqual(byAccount, {
    "synthetic-subscriber-a": [
      "2026-03-02 accepted provider-confirmed",
      "2026-03-03 uncertain reservation-without-receipt",
      "2026-03-04 missed provider-rejected",
    ],
    "synthetic-subscriber-b": [
      "2026-03-02 uncertain missing-provider-identifier",
      "2026-03-03 bounced provider-bounced",
      "2026-03-04 uncertain failure-indeterminate",
    ],
    "synthetic-subscriber-c": [
      "2026-03-02 paused subscriber-paused",
      "2026-03-03 quiet nothing-eligible",
      "2026-03-04 missed eligible-without-reservation",
    ],
    "synthetic-subscriber-d": [
      "2026-03-02 held operator-quarantine",
      "2026-03-03 held provider-suppression",
      "2026-03-04 held operator-quarantine-and-provider-suppression",
    ],
    "synthetic-subscriber-e": [
      "2026-03-02 accepted provider-evidence-ledger-receipt-missing",
      "2026-03-03 uncertain reservation-without-receipt",
      "2026-03-04 accepted provider-confirmed",
    ],
    "synthetic-subscriber-f": [
      "2026-03-02 uncertain watermark-without-receipt",
      "2026-03-03 uncertain watermark-without-receipt",
      "2026-03-04 missed no-attempt-recorded",
    ],
  });
  assert.deepEqual(
    diagnostic.accounts.filter((account) => account.blocked).map((account) => account.subscriber_id),
    ["synthetic-subscriber-a", "synthetic-subscriber-b", "synthetic-subscriber-e", "synthetic-subscriber-f"],
  );

  // Zero writes: no write-capable call, only SELECT text, and byte-identical tables afterwards.
  assert.equal(db.log.writes, 0);
  assert.ok(db.log.sql.length > 0);
  for (const sql of db.log.sql) {
    assert.match(sql.trim(), /^SELECT\b/i);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|ATTACH)\b/i);
  }
  sqlite.exec("PRAGMA query_only = OFF");
  assert.equal(snapshot(sqlite), before);
});

test("the ledger read is one bounded SELECT and rejects malformed or oversized windows", async () => {
  assert.match(deliveryLedgerWindowQuery(3), /^\s*SELECT[\s\S]+FROM digest_outbox_deliveries[\s\S]+scheduled_day IN \(\?, \?, \?\)/);
  const sqlite = seededLedger();
  const db = recordingD1(sqlite);
  const rows = await readDeliveryLedgerWindow(db, ["2026-03-02"]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.scheduled_day === "2026-03-02"));
  await assert.rejects(readDeliveryLedgerWindow(db, []), /scheduled day/);
  await assert.rejects(readDeliveryLedgerWindow(db, ["2026-3-2"]), /scheduled day/);
  await assert.rejects(readDeliveryLedgerWindow(db, ["2026-03-02'; DROP TABLE x; --"]), /scheduled day/);
  await assert.rejects(
    readDeliveryLedgerWindow(db, Array.from({ length: 91 }, (_, index) => `2026-01-${String((index % 28) + 1).padStart(2, "0")}`)),
    /scheduled day/,
  );
  await assert.rejects(readDeliveryLedgerWindow(null, ["2026-03-02"]), /database/);
  assert.equal(db.log.writes, 0);
});

test("a ledger account with no supplied context is still diagnosed", () => {
  const diagnostic = buildAccountDiagnostics({
    days: [DAY], accounts: [], deliveries: [delivery()], providerEvidence: UNAVAILABLE,
  });
  assert.equal(diagnostic.accounts.length, 1);
  assert.equal(diagnostic.accounts[0].attempts[0].reason_code, "reservation-without-receipt");
  assert.equal(diagnostic.accounts[0].blocked, true);
});

test("automation receives only counts and reason codes", async () => {
  const sqlite = seededLedger();
  const diagnostic = await diagnoseDeliveryReservations({
    db: recordingD1(sqlite), days: fixture.days, accounts: fixture.accounts, providerEvidence: fixture.provider_evidence,
  });
  const summary = projectAutomationSummary(diagnostic);

  assert.deepEqual(summary, {
    schema: DELIVERY_RECONCILIATION_SCHEMA,
    scheduled_days: 3,
    provider_evidence: "available",
    accounts: { total: 6, blocked: 4 },
    attempts: {
      total: 18,
      blocked: 6,
      by_state: { accepted: 3, uncertain: 6, missed: 3, bounced: 1, paused: 1, held: 3, quiet: 1 },
      by_reason: {
        "eligible-without-reservation": 1,
        "failure-indeterminate": 1,
        "missing-provider-identifier": 1,
        "no-attempt-recorded": 1,
        "nothing-eligible": 1,
        "operator-quarantine": 1,
        "operator-quarantine-and-provider-suppression": 1,
        "provider-bounced": 1,
        "provider-confirmed": 2,
        "provider-evidence-ledger-receipt-missing": 1,
        "provider-rejected": 1,
        "provider-suppression": 1,
        "reservation-without-receipt": 2,
        "subscriber-paused": 1,
        "watermark-without-receipt": 2,
      },
    },
  });

  // Structural proof: every leaf is a count or a fixed vocabulary word, every key is fixed vocabulary.
  const vocabulary = new Set([...ATTEMPT_STATES, ...REASON_CODES, DELIVERY_RECONCILIATION_SCHEMA,
    "available", "unavailable", "schema", "scheduled_days", "provider_evidence", "accounts", "attempts",
    "total", "blocked", "by_state", "by_reason"]);
  (function walk(value) {
    if (typeof value === "number") return assert.ok(Number.isInteger(value) && value >= 0);
    if (typeof value === "string") return assert.ok(vocabulary.has(value), `unexpected string: ${value}`);
    assert.equal(typeof value, "object");
    for (const [key, child] of Object.entries(value)) {
      assert.ok(vocabulary.has(key), `unexpected key: ${key}`);
      walk(child);
    }
  })(summary);
  const serialized = JSON.stringify(summary);
  for (const row of fixture.deliveries) {
    for (const secret of [row.subscriber_id, row.delivery_id, row.provider_message_id]) {
      if (secret) assert.ok(!serialized.includes(secret));
    }
  }
  assert.doesNotMatch(serialized, /synthetic|@|\d{4}-\d{2}-\d{2}/);
});

test("the per-account diagnostic carries no provider or delivery identifiers", async () => {
  const diagnostic = await diagnoseDeliveryReservations({
    db: recordingD1(seededLedger()), days: fixture.days, accounts: fixture.accounts, providerEvidence: fixture.provider_evidence,
  });
  const serialized = JSON.stringify(diagnostic);
  assert.doesNotMatch(serialized, /synthetic-provider-|synthetic-delivery-/);
});

test("the diagnostic performs zero provider writes and zero network calls", async (t) => {
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { fetchCalls += 1; throw new Error("network is forbidden"); });
  const sqlite = seededLedger();
  sqlite.exec("PRAGMA query_only = ON");
  const db = recordingD1(sqlite);
  // Provider evidence is inert data. A getter-only frozen object would throw if the module wrote to it.
  const providerEvidence = Object.freeze({
    status: "available",
    events: Object.freeze(fixture.provider_evidence.events.map((item) => Object.freeze({ ...item }))),
  });
  const accounts = Object.freeze(fixture.accounts.map((account) => Object.freeze({
    ...account, observations: Object.freeze({ ...account.observations }),
  })));
  await diagnoseDeliveryReservations({ db, days: fixture.days, accounts, providerEvidence });
  assert.equal(fetchCalls, 0);
  assert.equal(db.log.writes, 0);
  // A function offered as provider evidence is refused rather than called.
  let called = 0;
  const callable = Object.assign(() => { called += 1; }, { status: "available", events: [] });
  assert.throws(() => buildAccountDiagnostics({ days: [DAY], accounts: [], deliveries: [], providerEvidence: callable }), /provider evidence/);
  assert.equal(called, 0);
});

test("the module has no transport, no storage write and no live caller", () => {
  const source = readFileSync(MODULE_URL, "utf8");
  assert.doesNotMatch(source, /^\s*import\s/m, "the diagnostic imports nothing, so it cannot reach a transport");
  assert.doesNotMatch(source, /\bfetch\s*\(|\.run\s*\(|\.batch\s*\(|\.exec\s*\(|\.put\s*\(|\.delete\s*\(|RESEND|deliverMail|sendEmail/);
  assert.doesNotMatch(source, /\b(INSERT|UPDATE|DELETE|REPLACE)\s+(INTO|FROM|OR)\b|\bUPDATE\s+\w+\s+SET\b/i);

  // Live activation stays off: no Worker source imports the diagnostic.
  const srcDir = new URL("../src/", import.meta.url);
  const sources = readdirSync(srcDir, { recursive: true })
    .filter((name) => String(name).endsWith(".mjs") && !String(name).endsWith("delivery_reconciliation.mjs"));
  assert.ok(sources.length > 50);
  for (const name of sources) {
    assert.doesNotMatch(readFileSync(new URL(String(name), srcDir), "utf8"), /delivery_reconciliation/, String(name));
  }
  assert.doesNotMatch(readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8"), /delivery_reconciliation|delivery-reconciliation/);
});
