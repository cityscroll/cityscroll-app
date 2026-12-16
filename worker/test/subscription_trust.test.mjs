import { fixtureRecipient } from "./helpers/mail_recipient.mjs";
// Recipient-level delivery trust: provider suppression reconciliation (dry-run/apply,
// idempotent, all-or-nothing) and the one-welcome-per-recipient D1 claim ledger.
// The exhaustive authority matrix and bounded event-order replay live in
// recipient_trust_invariants.test.mjs.
//
//   node --test test/subscription_trust.test.mjs   (from worker/)
//
// All provider interaction is a stubbed fetch or a fixture page source; no real
// network and no real recipient appears here.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { handleSubscribe as realHandleSubscribe } from "../src/subscribe.mjs";
const handleSubscribe = (req, env) => realHandleSubscribe(req, env, { verifyTurnstile: async () => ({ ok: true }) });
import { processOneSub } from "../src/alerts.mjs";
import {
  recipientHash,
  reconcileRecipientSuppressions,
  suppressionForRecipient,
  deliveryHoldForRecipient,
  evaluateSuppressionFreshness,
  fetchProviderSuppressionPages,
  providerSuppressionAuthority,
  runProviderSuppressionReconcile,
} from "../src/lib/recipient_suppression.mjs";
import { operatorQuarantineForRecipient } from "../src/lib/operator_quarantine.mjs";
import { emitRecipientSuppressionFreshnessAlert } from "../src/reliability_watchdogs.mjs";
import {
  claimWelcomeDelivery,
  completeWelcomeDelivery,
  migrateExistingRosterWelcomeClaims,
  welcomeIdempotencyKey,
} from "../src/lib/welcome_outbox.mjs";

const MIGRATION = [
  "../migrations/0036_recipient_delivery_trust.sql",
  "../migrations/0038_operator_recipient_holds.sql",
  "../migrations/0039_enrollment_instrumentation.sql",
].map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");
const SECRET = "subscription-trust-tests-token-secret-32b";
const DAY_MS = 24 * 60 * 60 * 1000;

// Seed an operator hold exactly as the production operator applied it: the
// operator_recipient_holds table, reason fixed to presumptive-spam-quarantine,
// with original date and provenance. The worker only reads this table.
function seedOperatorHold(sqlite, hash, { heldAt = "2026-03-01T00:00:00Z", provenance = "incident-manifest-a", lifted = null } = {}) {
  sqlite.prepare(`INSERT INTO operator_recipient_holds
    (recipient_hash, reason, provenance, held_at, lifted_at)
    VALUES (?, 'presumptive-spam-quarantine', ?, ?, ?)`)
    .run(hash, provenance, heldAt, lifted);
}

// ---- in-memory D1 over the real migration ------------------------------------------------

function d1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  const prepare = (sql) => {
    const statement = sqlite.prepare(sql);
    return {
      bind(...params) {
        return {
          async run() {
            const result = statement.run(...params);
            return { meta: { changes: Number(result.changes || 0) } };
          },
          async first() { return statement.get(...params) || null; },
          async all() { return { results: statement.all(...params) }; },
        };
      },
    };
  };
  return {
    sqlite,
    DB: {
      prepare,
      async batch(statements) {
        sqlite.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
}

class KV {
  constructor() { this.data = new Map(); }
  async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
  async put(key, value) { this.data.set(key, String(value)); }
  async delete(key) { this.data.delete(key); }
  async list({ prefix = "" } = {}) {
    return {
      keys: [...this.data.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    };
  }
}

function env(DB) {
  return {
    TOKEN_SECRET: SECRET,
    RESEND_API_KEY: "resend-key",
    SUBS: new KV(),
    ALERT_STATE: new KV(),
    CONFIRM_BASE: "https://api.cityscroll.org",
    DB,
  };
}

// ---- fixture provider --------------------------------------------------------

async function* pageSource(pages, { failAt = -1 } = {}) {
  for (let i = 0; i < pages.length; i += 1) {
    if (i === failAt) throw new Error("provider page fetch failed");
    yield pages[i];
  }
}

function stubProvider(respond) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).includes("api.resend.com")) throw new Error("unexpected fetch: " + url);
    calls.push({ headers: { ...options.headers }, body: JSON.parse(options.body) });
    return respond(calls.length);
  };
  return { calls, restore() { globalThis.fetch = original; } };
}

const ok200 = () => new Response(JSON.stringify({ id: "msg_ok" }), { status: 200 });

async function signup(environment, email) {
  return handleSubscribe(new Request("https://api.cityscroll.org/subscribe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://cityscroll.org",
      "CF-Connecting-IP": "198.51.100.99",
    },
    body: JSON.stringify({ email, lens: "money", filter: {} }),
  }), environment);
}

// ---- G1: suppression reconciliation -----------------------------------------

test("reconciliation folds a complete multi-page export, normalizes, and preserves other provenance", async () => {
  const { sqlite, DB } = d1();
  // An operator-recorded suppression from another provenance must survive reconciliation.
  const operatorHash = await recipientHash("operator-flagged@example.com");
  sqlite.prepare(`INSERT INTO recipient_suppressions
    (recipient_hash, reason, provenance, suppressed_at, first_seen_at, reconciliation_id)
    VALUES (?, 'desk review', 'operator-desk', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'recon:manual')`)
    .run(operatorHash);

  const pages = [
    { entries: [
      { email: "Reader@Example.com", reason: "bounce", suppressed_at: "2026-02-01T00:00:00Z" },
      { email: " second@example.com ", reason: "complaint", created_at: "2026-02-02T00:00:00Z" },
    ] },
    { entries: [
      { email: "reader@example.COM", reason: "bounce", suppressed_at: "2026-02-01T00:00:00Z" }, // duplicate of page 1 after normalization
      { email: "not-an-address" },
      { email: "third@example.com", reason: "bounce" },
    ] },
    { entries: [] },
  ];
  const authority = "2026-02-10T00:00:00Z";

  const dryRun = await reconcileRecipientSuppressions(DB, pageSource(pages), { authority, now: new Date("2026-02-10T01:00:00Z") });
  assert.equal(dryRun.status, "ok");
  assert.equal(dryRun.mode, "dry-run");
  assert.equal(dryRun.applied, false);
  assert.equal(dryRun.pages_read, 3);
  assert.equal(dryRun.fetched, 5);
  assert.equal(dryRun.invalid, 1);
  assert.equal(dryRun.added, 3);
  assert.equal(dryRun.preserved, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions").get().n, 1,
    "a dry run writes nothing");

  const applied = await reconcileRecipientSuppressions(DB, pageSource(pages), { authority, mode: "apply", now: new Date("2026-02-10T01:00:00Z") });
  assert.equal(applied.status, "ok");
  assert.equal(applied.applied, true);
  assert.equal(applied.reconciliation_id, dryRun.reconciliation_id,
    "the receipt is deterministic for the same snapshot");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions").get().n, 4);

  // Normalization: every casing resolves to the same suppressed recipient.
  for (const variant of ["reader@example.com", "READER@example.com", " reader@example.com "]) {
    const row = await suppressionForRecipient(DB, variant);
    assert.equal(row?.reason, "bounce");
    assert.equal(row?.suppressed_at, "2026-02-01T00:00:00.000Z");
    assert.equal(row?.provenance, "provider-suppression-list");
  }
  // The operator row is preserved untouched.
  const operatorRow = sqlite.prepare("SELECT * FROM recipient_suppressions WHERE recipient_hash = ?").get(operatorHash);
  assert.equal(operatorRow.reconciliation_id, "recon:manual");
  assert.equal(operatorRow.lifted_at, null);
});

test("active and lifted provenance collisions require review without writes", async () => {
  for (const liftedAt of [null, "2026-01-15T00:00:00Z"]) {
    const { sqlite, DB } = d1();
    const email = "operator-flagged@example.com";
    const hash = await recipientHash(email);
    sqlite.prepare(`INSERT INTO recipient_suppressions
      (recipient_hash, reason, provenance, suppressed_at, first_seen_at, lifted_at, reconciliation_id)
      VALUES (?, 'desk review', 'operator-desk', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, 'recon:manual')`)
      .run(hash, liftedAt);
    await reconcileRecipientSuppressions(DB, [{ entries: [] }], {
      authority: "2026-02-01T00:00:00Z", mode: "apply",
    });
    const pages = [{ entries: [{
      email, reason: "bounce", suppressed_at: "2026-02-02T00:00:00Z",
    }] }];
    for (const options of [
      { authority: "2026-02-10T00:00:00Z" },
      { authority: "2026-02-10T00:00:00Z", mode: "apply" },
      { authority: "2026-02-10T00:00:00Z", mode: "apply", automatic: true },
    ]) {
      const receipt = await reconcileRecipientSuppressions(DB, pageSource(pages), options);
      assert.equal(receipt.status, "review-required");
      assert.equal(receipt.applied, false);
    }
    const row = sqlite.prepare(`SELECT reason, provenance, lifted_at, reconciliation_id
      FROM recipient_suppressions WHERE recipient_hash = ?`).get(hash);
    assert.equal(row.reason, "desk review");
    assert.equal(row.provenance, "operator-desk");
    assert.equal(row.lifted_at, liftedAt);
    assert.equal(row.reconciliation_id, "recon:manual");
    assert.equal(sqlite.prepare("SELECT last_authority FROM recipient_suppression_state").get().last_authority,
      "2026-02-01T00:00:00Z");
    sqlite.close();
  }
});

test("a partial provider failure applies nothing and reports the failure", async () => {
  const { sqlite, DB } = d1();
  const pages = [
    { entries: [{ email: "reader@example.com", reason: "bounce" }] },
    { entries: [{ email: "second@example.com", reason: "bounce" }] },
  ];
  const receipt = await reconcileRecipientSuppressions(DB, pageSource(pages, { failAt: 1 }), {
    authority: "2026-02-10T00:00:00Z",
    mode: "apply",
  });
  assert.equal(receipt.status, "provider-error");
  assert.equal(receipt.applied, false);
  assert.equal(receipt.pages_read, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions").get().n, 0,
    "all-or-nothing: a partial export never lands");
});

test("stale authority is refused and the same authority cannot carry different content", async () => {
  const { sqlite, DB } = d1();
  const pages = [{ entries: [{ email: "reader@example.com", reason: "bounce" }] }];
  const first = await reconcileRecipientSuppressions(DB, pageSource(pages), {
    authority: "2026-02-10T00:00:00Z", mode: "apply",
  });
  assert.equal(first.status, "ok");

  const stale = await reconcileRecipientSuppressions(DB, pageSource([{ entries: [] }]), {
    authority: "2026-02-09T00:00:00Z", mode: "apply",
  });
  assert.equal(stale.status, "stale-authority");
  assert.equal(stale.applied, false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions WHERE lifted_at IS NULL").get().n, 1,
    "a stale export must not lift current suppressions");

  const conflict = await reconcileRecipientSuppressions(DB, pageSource([{ entries: [] }]), {
    authority: "2026-02-10T00:00:00Z", mode: "apply",
  });
  assert.equal(conflict.status, "authority-conflict",
    "the same epoch carrying different content is a provider bug, not a lift");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions WHERE lifted_at IS NULL").get().n, 1);

  for (const changed of [
    { email: "reader@example.com", reason: "complaint" },
    { email: "reader@example.com", reason: "bounce", suppressed_at: "2026-02-02T00:00:00Z" },
  ]) {
    const metadataConflict = await reconcileRecipientSuppressions(DB, pageSource([{ entries: [changed] }]), {
      authority: "2026-02-10T00:00:00Z", mode: "apply",
    });
    assert.equal(metadataConflict.status, "authority-conflict");
  }
  const unchanged = sqlite.prepare(`SELECT reason, suppressed_at FROM recipient_suppressions
    WHERE recipient_hash = ?`).get(await recipientHash("reader@example.com"));
  assert.equal(unchanged.reason, "bounce");
  assert.equal(unchanged.suppressed_at, null);
});

test("repeated reconciliation is an idempotent replay; a later snapshot lifts and reinstates", async () => {
  const { sqlite, DB } = d1();
  const pages = [{ entries: [
    { email: "reader@example.com", reason: "bounce", suppressed_at: "2026-02-01T00:00:00Z" },
    { email: "second@example.com", reason: "complaint", suppressed_at: "2026-02-01T00:00:00Z" },
  ] }];
  const authority = "2026-02-10T00:00:00Z";
  const first = await reconcileRecipientSuppressions(DB, pageSource(pages), { authority, mode: "apply" });
  const replay = await reconcileRecipientSuppressions(DB, pageSource(pages), { authority, mode: "apply" });
  assert.equal(replay.status, "ok");
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.reconciliation_id, first.reconciliation_id);
  assert.equal(replay.added + replay.updated + replay.reinstated + replay.lifted, 0);
  assert.equal(replay.unchanged, 2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions").get().n, 2,
    "an idempotent replay writes no new rows");

  // A later snapshot drops one address: it is lifted (preserved), not deleted.
  const later = await reconcileRecipientSuppressions(DB, pageSource([{ entries: [pages[0].entries[0]] }]), {
    authority: "2026-02-11T00:00:00Z", mode: "apply",
  });
  assert.equal(later.status, "ok");
  assert.equal(later.lifted, 1);
  assert.equal(await suppressionForRecipient(DB, "second@example.com"), null);
  const liftedRow = sqlite.prepare("SELECT * FROM recipient_suppressions WHERE recipient_hash = ?")
    .get(await recipientHash("second@example.com"));
  assert.ok(liftedRow.lifted_at, "the lifted record is preserved with its lift time");

  // And a still-later snapshot reinstates it.
  const reinstated = await reconcileRecipientSuppressions(DB, pageSource(pages), {
    authority: "2026-02-12T00:00:00Z", mode: "apply",
  });
  assert.equal(reinstated.reinstated, 1);
  assert.equal((await suppressionForRecipient(DB, "second@example.com"))?.reason, "complaint");
});

test("a clean unsuppressed control recipient keeps full delivery", async () => {
  const { DB } = d1();
  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [
    { email: "suppressed@example.com", reason: "bounce" },
  ] }]), { authority: "2026-02-10T00:00:00Z", mode: "apply" });

  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    const response = await signup(environment, "control@example.com");
    assert.equal(response.status, 200);
    assert.equal(provider.calls.length, 1, "the unsuppressed control still gets its welcome");
    assert.equal(provider.calls[0].body.to, "control@example.com");
  } finally { provider.restore(); }
});

// ---- G1/G2 boundary: suppressed recipients get no subscriber mail -----------

test("a suppressed recipient is enrolled but never sent a welcome, on first or repeated signup", async () => {
  const { sqlite, DB } = d1();
  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [
    { email: "suppressed@example.com", reason: "complaint", suppressed_at: "2026-02-01T00:00:00Z" },
  ] }]), { authority: "2026-02-10T00:00:00Z", mode: "apply" });

  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    const first = await signup(environment, "Suppressed@Example.com");
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.ok, true);
    assert.equal(provider.calls.length, 0, "no welcome attempt for a known-suppressed recipient");

    const row = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").get();
    assert.equal(row.state, "suppressed");
    assert.equal(row.attempt_count, 0);

    const repeat = await signup(environment, "suppressed@example.com");
    assert.equal(repeat.status, 200);
    assert.equal(provider.calls.length, 0, "repeated signup still sends nothing");
  } finally { provider.restore(); }
});

test("a suppressed recipient's queued digest is skipped at the send boundary", async () => {
  const { DB } = d1();
  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [
    { email: "reader@example.com", reason: "bounce" },
  ] }]), { authority: "2026-02-10T00:00:00Z", mode: "apply" });

  // Award-watch digest path: seed the precomputed match cache through a composite
  // DB that serves the suppression table from sqlite and the award cache inline.
  const cache = {
    "20250110001": {
      matches: JSON.stringify({ matches: [{ id: "C1", pin: "337474", vendor: "EXAMPLE VENDOR LLC", amount: 100, approved: "2025-03-01" }] }),
      computed_at: "2026-08-03T12:00:00.000Z",
    },
  };
  const compositeDB = {
    prepare(sql) {
      if (/FROM recipient_suppressions/.test(sql)) return DB.prepare(sql);
      return {
        bind(...args) {
          return {
            async first() {
              if (/FROM external_award_matches/.test(sql)) return cache[args[0]] || null;
              return null;
            },
            async run() { return { meta: { changes: 0 } }; },
            async all() { return { results: [] }; },
          };
        },
      };
    },
  };
  const environment = {
    DB: compositeDB,
    ALERT_STATE: new KV(),
    SUBS: new KV(),
    RESEND_API_KEY: "rk",
    TOKEN_SECRET: SECRET,
  };
  const provider = stubProvider(ok200);
  try {
    const watch = {
      key: "sub:award-watch-1", email: "reader@example.com", lens: "award",
      filter: { requestId: "20250110001", agency: "Housing Authority" },
      freq: "daily", channel: "email", lang: "en", createdAt: "2026-08-03",
    };
    const result = await processOneSub(environment, watch, {
      FROM: "CityScroll <alerts@cityscroll.org>", LIVE: true, heartbeatDays: 14,
      today: "2026-08-03", isMonday: true, nowMs: Date.parse("2026-08-03T12:00:00.000Z"),
      counts: () => ({ "per-run": 0, daily: 0 }), caps: { "per-run": 25, daily: 50 },
      onSent: async () => {},
    });
    assert.equal(result.error, undefined);
    assert.equal(result.sent, false);
    assert.equal(result.skipped, "recipient-suppressed");
    assert.equal(result.suppression?.reason, "bounce");
    assert.equal(provider.calls.length, 0, "the queued delivery is never attempted");
  } finally { provider.restore(); }
});

// ---- G1b: operator quarantine as an independent delivery-hold fact ----------

test("an operator hold alone refuses delivery with no provider row present", async () => {
  const { sqlite, DB } = d1();
  seedOperatorHold(sqlite, await recipientHash(fixtureRecipient("held")));

  // No provider suppression exists for this recipient.
  assert.equal(await suppressionForRecipient(DB, fixtureRecipient("held")), null);
  const quarantine = await operatorQuarantineForRecipient(DB, fixtureRecipient("Held"));
  assert.equal(quarantine?.reason, "presumptive-spam-quarantine");
  const hold = await deliveryHoldForRecipient(DB, fixtureRecipient("held"));
  assert.ok(hold?.held);
  assert.deepEqual(hold.holds, ["operator-quarantine"]);
  assert.equal(hold.provider, null);

  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    const response = await signup(environment, fixtureRecipient("held"));
    assert.equal(response.status, 200, "the recipient is still enrolled");
    assert.equal(provider.calls.length, 0, "an operator-held recipient is never sent a welcome");
    const row = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").get();
    assert.equal(row.state, "suppressed");
    assert.equal(row.error_reason, "presumptive-spam-quarantine");
  } finally { provider.restore(); }
});

test("the operator hold survives a provider refresh then a provider lift (no send either way)", async () => {
  const { sqlite, DB } = d1();
  const email = fixtureRecipient("both");
  seedOperatorHold(sqlite, await recipientHash(email));
  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    // Refresh: the provider snapshot also suppresses the recipient. Both facts hold.
    await reconcileRecipientSuppressions(DB, pageSource([{ entries: [{ email, reason: "complaint" }] }]),
      { authority: "2026-11-20T00:00:00Z", mode: "apply" });
    let hold = await deliveryHoldForRecipient(DB, email);
    assert.deepEqual(hold.holds, ["operator-quarantine", "provider-suppression"]);
    assert.equal(hold.reason, "presumptive-spam-quarantine", "the operator fact is the primary reason when both hold");
    assert.equal((await signup(environment, email)).status, 200);
    assert.equal(provider.calls.length, 0, "no send while both hold");

    // Lift: a later provider snapshot drops the recipient. The provider fact lifts,
    // but the operator hold is untouched and still refuses delivery.
    await reconcileRecipientSuppressions(DB, pageSource([{ entries: [] }]),
      { authority: "2026-11-21T00:00:00Z", mode: "apply" });
    assert.equal(await suppressionForRecipient(DB, email), null, "provider fact lifted");
    hold = await deliveryHoldForRecipient(DB, email);
    assert.deepEqual(hold.holds, ["operator-quarantine"], "the operator hold persists the provider lift");
    assert.equal((await signup(environment, email)).status, 200);
    assert.equal(provider.calls.length, 0, "the operator hold alone still prevents the welcome after the provider lift");
  } finally { provider.restore(); }
});

test("the operator hold holds through a provider lift then a provider refresh", async () => {
  const { sqlite, DB } = d1();
  const email = fixtureRecipient("order2");
  seedOperatorHold(sqlite, await recipientHash(email));
  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    // Lift order first: a provider reconcile that does not include the recipient.
    await reconcileRecipientSuppressions(DB, pageSource([{ entries: [] }]),
      { authority: "2026-11-20T00:00:00Z", mode: "apply" });
    let hold = await deliveryHoldForRecipient(DB, email);
    assert.deepEqual(hold.holds, ["operator-quarantine"], "the operator fact alone holds before any provider row");
    assert.equal((await signup(environment, email)).status, 200);
    assert.equal(provider.calls.length, 0);

    // Then a refresh re-adds a provider suppression. Both hold; still no send.
    await reconcileRecipientSuppressions(DB, pageSource([{ entries: [{ email, reason: "bounce" }] }]),
      { authority: "2026-11-21T00:00:00Z", mode: "apply" });
    hold = await deliveryHoldForRecipient(DB, email);
    assert.deepEqual(hold.holds, ["operator-quarantine", "provider-suppression"]);
    assert.equal((await signup(environment, email)).status, 200);
    assert.equal(provider.calls.length, 0, "no unsolicited mail across the lift-then-refresh order");
  } finally { provider.restore(); }
});

test("a lifted operator hold stops holding, but an active provider suppression still refuses", async () => {
  const { sqlite, DB } = d1();
  const email = fixtureRecipient("lifted-op");
  seedOperatorHold(sqlite, await recipientHash(email), { lifted: "2026-11-15T00:00:00Z" });
  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [{ email, reason: "bounce" }] }]),
    { authority: "2026-11-20T00:00:00Z", mode: "apply" });

  assert.equal(await operatorQuarantineForRecipient(DB, email), null, "a lifted operator hold no longer holds");
  const hold = await deliveryHoldForRecipient(DB, email);
  assert.deepEqual(hold.holds, ["provider-suppression"], "the provider fact holds on its own");
  assert.equal(hold.reason, "bounce");

  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    assert.equal((await signup(environment, email)).status, 200);
    assert.equal(provider.calls.length, 0, "the provider suppression independently prevents the welcome");
  } finally { provider.restore(); }
});

test("a provider reconciliation never reads or writes the operator hold table", async () => {
  const { sqlite, DB } = d1();
  const email = fixtureRecipient("untouched");
  seedOperatorHold(sqlite, await recipientHash(email), { provenance: "incident-manifest-a", heldAt: "2026-03-01T00:00:00Z" });
  // A full reconcile that adds, updates, and lifts provider rows.
  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [{ email, reason: "complaint" }] }]),
    { authority: "2026-11-20T00:00:00Z", mode: "apply" });
  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [] }]),
    { authority: "2026-11-21T00:00:00Z", mode: "apply" });

  const row = sqlite.prepare("SELECT * FROM operator_recipient_holds WHERE recipient_hash = ?")
    .get(await recipientHash(email));
  assert.equal(row.reason, "presumptive-spam-quarantine");
  assert.equal(row.provenance, "incident-manifest-a", "the operator provenance is preserved verbatim");
  assert.equal(row.held_at, "2026-03-01T00:00:00Z", "the operator date is untouched by provider reconciliation");
  assert.equal(row.lifted_at, null, "the provider lift never lifted the operator hold");
});

// ---- G1c: provider-suppression reconciliation freshness ----------------------

test("freshness is not fresh until a reconciliation applies, then stales past the maximum", async () => {
  const { DB } = d1();
  const never = await evaluateSuppressionFreshness(DB, { now: new Date("2026-11-25T00:00:00Z") });
  assert.equal(never.status, "never-reconciled");
  assert.equal(never.fresh, false);

  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [{ email: fixtureRecipient("x"), reason: "bounce" }] }]),
    { authority: "2026-11-18T00:00:00Z", mode: "apply", now: new Date("2026-11-18T00:00:00Z") });

  const fresh = await evaluateSuppressionFreshness(DB, {
    now: new Date("2026-11-19T00:00:00Z"), maxAgeMs: 7 * DAY_MS,
  });
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.fresh, true);

  const stale = await evaluateSuppressionFreshness(DB, {
    now: new Date("2026-11-27T00:00:00Z"), maxAgeMs: 7 * DAY_MS,
  });
  assert.equal(stale.status, "stale");
  assert.equal(stale.fresh, false);
});

test("the freshness watchdog raises an ops alert when the authority is not fresh, and nothing when it is", async () => {
  const { DB } = d1();
  const environment = env(DB);

  const neverAlert = await emitRecipientSuppressionFreshnessAlert(environment, { now: new Date("2026-11-25T00:00:00Z") });
  assert.equal(neverAlert.freshness.fresh, false);
  assert.ok(neverAlert.alert, "a never-reconciled authority routes an alert");
  assert.equal(neverAlert.alert.signature !== undefined, true);

  await reconcileRecipientSuppressions(DB, pageSource([{ entries: [{ email: fixtureRecipient("x"), reason: "bounce" }] }]),
    { authority: "2026-11-25T00:00:00Z", mode: "apply", now: new Date("2026-11-25T00:00:00Z") });
  const freshResult = await emitRecipientSuppressionFreshnessAlert(environment, { now: new Date("2026-11-25T06:00:00Z") });
  assert.equal(freshResult.freshness.fresh, true);
  assert.equal(freshResult.alert, null, "a fresh authority raises no alert");
});

// ---- G2: one welcome per recipient -------------------------------------------

test("concurrent enrollments through the same channel claim exactly one welcome", async () => {
  const { sqlite, DB } = d1();
  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    const [a, b, c] = await Promise.all([
      signup(environment, "race@example.com"),
      signup(environment, "Race@Example.com"),
      signup(environment, "race@example.com"),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(c.status, 200);
    assert.equal(provider.calls.length, 1, "exactly one welcome delivery under contention");
    const rows = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "accepted");
    assert.equal(rows[0].attempt_count, 1);
    assert.equal(rows[0].provider_id, "msg_ok");
  } finally { provider.restore(); }
});

test("an indeterminate provider failure retries with the same provider key, then closes", async () => {
  const { sqlite, DB } = d1();
  const environment = env(DB);
  let failures = 1;
  const provider = stubProvider(() => {
    if (failures-- > 0) return new Response("upstream timeout", { status: 500 });
    return ok200();
  });
  try {
    const first = await signup(environment, "retry@example.com");
    assert.equal(first.status, 502, "the reader is told the welcome failed while enrolled");

    const retry = await signup(environment, "retry@example.com");
    assert.equal(retry.status, 200);
    assert.equal(provider.calls.length, 2, "one retry inside the provider dedupe window");
    const keys = provider.calls.map((call) => call.headers["Idempotency-Key"]);
    assert.equal(keys[0], await welcomeIdempotencyKey("retry@example.com"));
    assert.equal(keys[1], keys[0], "the retry reuses the stable per-recipient provider key");

    const row = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").get();
    assert.equal(row.state, "accepted");
    assert.equal(row.attempt_count, 2);

    const repeat = await signup(environment, "retry@example.com");
    assert.equal(repeat.status, 200);
    assert.equal(provider.calls.length, 2, "an accepted welcome never sends again");
  } finally { provider.restore(); }
});

test("a definitive rejection retries inside the window and stands closed after it expires", async () => {
  const { sqlite, DB } = d1();
  const email = "rejected@example.com";
  const first = new Date("2026-03-01T12:00:00Z");

  let owned = await claimWelcomeDelivery(DB, { email, now: first });
  assert.equal(owned.owned, true);
  await completeWelcomeDelivery(DB, {
    email, claimToken: owned.claimToken, state: "rejected",
    errorReason: "Resend 422: invalid address", now: first,
  });

  // A repeat enrollment inside the dedupe window re-claims with the same key.
  const withinWindow = new Date(first.getTime() + 60 * 60 * 1000);
  const retry = await claimWelcomeDelivery(DB, { email, now: withinWindow });
  assert.equal(retry.owned, true);
  assert.equal(retry.idempotencyKey, owned.idempotencyKey);
  await completeWelcomeDelivery(DB, {
    email, claimToken: retry.claimToken, state: "rejected",
    errorReason: "Resend 422: invalid address", now: withinWindow,
  });
  let row = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").get();
  assert.equal(row.state, "rejected");
  assert.equal(row.attempt_count, 2);
  assert.equal(row.first_attempted_at, first.toISOString(),
    "the retry window stays anchored to the first attempt");

  // After the window, the durable state is the truth and no further send is claimed.
  const afterWindow = new Date(first.getTime() + DAY_MS);
  const closed = await claimWelcomeDelivery(DB, { email, now: afterWindow });
  assert.equal(closed.owned, false);
  row = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").get();
  assert.equal(row.state, "rejected");
  assert.equal(row.attempt_count, 2, "no phantom retry after the provider dedupe window");
});

test("an abandoned in-flight claim is re-claimed once with the same provider key", async () => {
  const { sqlite, DB } = d1();
  const email = "crash@example.com";
  const hash = await recipientHash(email);
  // Simulated worker death after the provider call: in-flight, claim expired.
  sqlite.prepare(`INSERT INTO ops_welcome_deliveries
    (recipient_hash, idempotency_key, state, claim_token, claim_expires_at,
     first_attempted_at, last_attempted_at, retry_until, attempt_count)
    VALUES (?, ?, 'in-flight', 'dead-claim', '2026-03-01T12:00:00Z',
            '2026-03-01T11:59:00Z', '2026-03-01T11:59:00Z', '2026-03-02T11:44:00Z', 1)`)
    .run(hash, await welcomeIdempotencyKey(email));

  const claim = await claimWelcomeDelivery(DB, { email, now: new Date("2026-03-01T12:05:00Z") });
  assert.equal(claim.owned, true, "an expired abandoned claim is stealable inside the window");
  assert.equal(claim.idempotencyKey, `welcome:${hash}`, "the retried send keeps the stable key");

  // A concurrent second stealer loses the compare-and-swap.
  const loser = await claimWelcomeDelivery(DB, { email, now: new Date("2026-03-01T12:05:01Z") });
  assert.equal(loser.owned, false);

  await completeWelcomeDelivery(DB, {
    email, claimToken: claim.claimToken, state: "accepted", providerId: "msg_after_crash",
    now: new Date("2026-03-01T12:05:02Z"),
  });
  const row = sqlite.prepare("SELECT * FROM ops_welcome_deliveries").get();
  assert.equal(row.state, "accepted");
  assert.equal(row.attempt_count, 2);
  assert.equal(row.provider_id, "msg_after_crash");
});

test("the existing roster migration records preexisting claims and sends no welcomes", async () => {
  const { DB } = d1();
  const roster = ["legacy-one@example.com", "Legacy-Two@Example.com", "legacy-two@example.com"];

  const dryRun = await migrateExistingRosterWelcomeClaims(DB, roster);
  assert.equal(dryRun.applied, false);
  assert.equal(dryRun.considered, 3);

  const applied = await migrateExistingRosterWelcomeClaims(DB, roster, { mode: "apply" });
  assert.equal(applied.applied, true);
  assert.equal(applied.recorded, 2, "the roster normalizes before recording");
  assert.equal(applied.already_recorded, 1);

  // Re-running the migration is a no-op.
  const rerun = await migrateExistingRosterWelcomeClaims(DB, roster, { mode: "apply" });
  assert.equal(rerun.recorded, 0);
  assert.equal(rerun.already_recorded, 3);

  // A migrated subscriber who signs up again is enrolled but gets no welcome.
  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    const response = await signup(environment, "legacy-one@example.com");
    assert.equal(response.status, 200);
    assert.equal(provider.calls.length, 0, "roster migration must not welcome existing subscribers");
  } finally { provider.restore(); }
});

test("repeated enrollment after acceptance sends nothing through any repeat", async () => {
  const { DB } = d1();
  const environment = env(DB);
  const provider = stubProvider(ok200);
  try {
    assert.equal((await signup(environment, "steady@example.com")).status, 200);
    assert.equal(provider.calls.length, 1);
    for (let i = 0; i < 3; i += 1) {
      const repeat = await signup(environment, "steady@example.com");
      assert.equal(repeat.status, 200);
      const body = await repeat.json();
      assert.equal(body.ok, true);
    }
    assert.equal(provider.calls.length, 1, "repeats create no duplicate delivery");
  } finally { provider.restore(); }
});

// ---- production reconcile path (provider fetch + operator runner) ------------

function resendListResponse(rows, { has_more = false } = {}) {
  return new Response(JSON.stringify({ object: "list", has_more, data: rows }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("fetchProviderSuppressionPages pages the Resend export and maps origin to reason", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes("after=page1-last")) {
      return resendListResponse([
        { id: "b", email: "two@example.com", origin: "bounce", created_at: "2026-02-02T00:00:00Z" },
      ], { has_more: false });
    }
    return resendListResponse([
      { id: "page1-last", email: "one@example.com", origin: "complaint", created_at: "2026-02-01T00:00:00Z" },
    ], { has_more: true });
  };
  const pages = [];
  for await (const page of fetchProviderSuppressionPages(
    { RESEND_API_KEY: "rk_test" },
    { fetchImpl, now: new Date("2026-02-10T00:00:00Z") },
  )) {
    pages.push(page);
  }
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].entries, [{
    email: "one@example.com",
    reason: "complaint",
    suppressed_at: "2026-02-01T00:00:00Z",
  }]);
  assert.deepEqual(pages[1].entries, [{
    email: "two@example.com",
    reason: "bounce",
    suppressed_at: "2026-02-02T00:00:00Z",
  }]);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /limit=100/);
  assert.match(calls[1], /after=page1-last/);
});

test("fetchProviderSuppressionPages accepts complete exports over one hundred pages", async () => {
  let page = 0;
  const fetchImpl = async () => {
    page += 1;
    return resendListResponse([{
      id: `page-${page}`,
      email: `reader-${page}@example.com`,
      origin: "bounce",
      created_at: "2026-02-01T00:00:00Z",
    }], { has_more: page < 101 });
  };
  let entries = 0;
  for await (const batch of fetchProviderSuppressionPages({ RESEND_API_KEY: "rk_test" }, { fetchImpl })) {
    entries += batch.entries.length;
  }
  assert.equal(page, 101);
  assert.equal(entries, 101);
});

test("runProviderSuppressionReconcile dry-run then apply is idempotent", async () => {
  const { DB, sqlite } = d1();
  const rows = [
    { id: "1", email: "a@example.com", origin: "manual", created_at: "2026-02-01T00:00:00Z" },
    { id: "2", email: "b@example.com", origin: "bounce", created_at: "2026-02-02T00:00:00Z" },
  ];
  const fetchImpl = async () => resendListResponse(rows, { has_more: false });
  const environment = { RESEND_API_KEY: "rk_test", DB };
  const now = new Date("2026-02-10T12:00:00Z");
  const dryBody = await runProviderSuppressionReconcile(environment, {
    mode: "dry-run",
    authority: "2026-02-10T12:00:00Z",
    fetchImpl,
    now,
  });
  assert.equal(dryBody.mode, "dry-run");
  assert.equal(dryBody.status, "ok");
  assert.equal(dryBody.fetched, 2);
  assert.equal(dryBody.added, 2);
  assert.equal(dryBody.applied, false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions").get().n, 0,
    "dry-run must not write");

  const applyBody = await runProviderSuppressionReconcile(environment, {
    mode: "apply",
    authority: "2026-02-10T12:00:00Z",
    fetchImpl,
    now,
  });
  assert.equal(applyBody.mode, "apply");
  assert.equal(applyBody.applied, true);
  assert.equal(applyBody.added, 2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions WHERE lifted_at IS NULL").get().n, 2);

  const replayBody = await runProviderSuppressionReconcile(environment, {
    mode: "apply",
    authority: "2026-02-10T12:00:00Z",
    fetchImpl,
    now,
  });
  assert.equal(replayBody.idempotent_replay, true);
  assert.equal(replayBody.unchanged, 2);
  assert.equal(replayBody.added, 0);
});

test("runProviderSuppressionReconcile reports missing Resend configuration", async () => {
  const { DB } = d1();
  const receipt = await runProviderSuppressionReconcile({ DB }, { mode: "dry-run" });
  assert.equal(receipt.status, "resend-not-configured");
  assert.equal(receipt.applied, false);
});

test("local reconciliation command applies through its SQLite D1 adapter", () => {
  const directory = mkdtempSync(join(tmpdir(), "recipient-suppression-cli-"));
  const input = join(directory, "export.json");
  const database = join(directory, "local.sqlite");
  writeFileSync(input, JSON.stringify({
    authority: "2026-02-10T12:00:00Z",
    entries: [{
      email: "cli-reader@example.com",
      reason: "bounce",
      suppressed_at: "2026-02-01T00:00:00Z",
    }],
  }));
  try {
    const command = spawnSync(process.execPath, [
      fileURLToPath(new URL("../../tools/reconcile_recipient_suppressions.mjs", import.meta.url)),
      "--input", input, "--db", database, "--apply",
    ], { encoding: "utf8" });
    assert.equal(command.status, 0, command.stderr || command.stdout);
    const receipt = JSON.parse(command.stdout);
    assert.equal(receipt.applied, true);
    const sqlite = new DatabaseSync(database);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM recipient_suppressions").get().n, 1);
    assert.equal(sqlite.prepare("SELECT last_authority FROM recipient_suppression_state").get().last_authority,
      "2026-02-10T12:00:00Z");
    sqlite.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("providerSuppressionAuthority strips milliseconds", () => {
  assert.equal(
    providerSuppressionAuthority(new Date("2026-02-10T12:34:56.789Z")),
    "2026-02-10T12:34:56Z",
  );
});

test("daily provider refresh advances only complete, non-lifting exports", async () => {
  const { refreshProviderSuppressions } = await import("../src/lib/recipient_suppression.mjs");
  const { DB, sqlite } = d1();
  const env = { DB, RESEND_API_KEY: "fixture", ANALYTICS_ENVIRONMENT: "production" };
  const row = { id: "1", email: fixtureRecipient("held"), origin: "bounce", created_at: "2026-02-01T00:00:00Z" };
  seedOperatorHold(sqlite, await recipientHash(row.email));
  const legacyHash = await recipientHash(fixtureRecipient("legacy-hold"));
  sqlite.prepare(`INSERT INTO recipient_suppressions
    (recipient_hash, reason, provenance, suppressed_at, first_seen_at, reconciliation_id)
    VALUES (?, 'desk review', 'operator-desk', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'recon:manual')`)
    .run(legacyHash);
  const refresh = (body, day = 10) => refreshProviderSuppressions(env, {
    now: new Date("2026-02-" + day + "T08:00:00Z"),
    fetchImpl: async () => Response.json(body),
  });
  await assert.rejects(refresh({ data: [row], has_more: false }), /authority-unavailable/);
  await reconcileRecipientSuppressions(DB, [{entries:[]}], {
    authority: "2026-02-01T08:00:00Z", mode: "apply", now: new Date("2026-02-01T08:00:00Z"),
  });
  assert.equal((await refresh({ data: [row], has_more: false })).added, 1);
  assert.equal(sqlite.prepare("SELECT lifted_at FROM recipient_suppressions WHERE recipient_hash = ?").get(legacyHash).lifted_at, null);
  const at = () => sqlite.prepare("SELECT applied_at FROM recipient_suppression_state").get().applied_at;
  const initial = at();
  for (const body of [
    {}, {data:[row]}, {data:[],has_more:true}, {data:[],has_more:false},
    {data:[row,{}],has_more:false}, {data:[row,row],has_more:false},
    {data:[{...row,id:undefined}],has_more:false},
    {data:[{...row,origin:undefined}],has_more:false},
    {data:[{...row,origin:undefined,reason:"bounce"}],has_more:false},
    {data:[{...row,origin:"other"}],has_more:false},
    {data:[{...row,created_at:"2026-02-01"}],has_more:false},
    {data:[{...row,created_at:"2026-02-31T00:00:00Z"}],has_more:false},
    {data:[{...row,created_at:undefined}],has_more:false},
    {data:[{...row,created_at:"not-a-date"}],has_more:false},
    {data:[{...row,email:fixtureRecipient("other")}],has_more:false},
    {data:[row],has_more:true},
  ]) {
    await assert.rejects(refresh(body, 11), /provider refresh refused/);
    assert.equal(at(), initial);
    assert.equal((await deliveryHoldForRecipient(DB, row.email, true)).holds.length, 2);
  }
  assert.equal((await refresh({data:[row],has_more:false},12)).unchanged,1);
  assert.notEqual(at(),initial);
  const providerClock = { ...row, created_at: "2026-02-01 15:12:31.723+00" };
  assert.equal((await refresh({data:[providerClock],has_more:false},13)).updated,1);
  assert.equal((await refreshProviderSuppressions({...env, ANALYTICS_ENVIRONMENT:"preview"})).status,"disabled");
  sqlite.close();
});

test("automatic refresh loses an authority race without leaving row writes", async () => {
  const { refreshProviderSuppressions } = await import("../src/lib/recipient_suppression.mjs");
  const { DB, sqlite } = d1();
  await reconcileRecipientSuppressions(DB, [{ entries: [] }], {
    authority: "2026-02-01T08:00:00Z", mode: "apply", now: new Date("2026-02-01T08:00:00Z"),
  });
  const automaticRow = {
    id: "automatic", email: fixtureRecipient("automatic"), origin: "bounce",
    created_at: "2026-02-01T00:00:00Z",
  };
  const operatorRow = {
    email: fixtureRecipient("operator"), reason: "complaint", suppressed_at: "2026-02-02T00:00:00Z",
  };
  const originalBatch = DB.batch.bind(DB);
  let raced = false;
  DB.batch = async (statements) => {
    if (!raced) {
      raced = true;
      const operator = await reconcileRecipientSuppressions(DB, [{ entries: [operatorRow] }], {
        authority: "2026-02-11T08:00:00Z", mode: "apply", now: new Date("2026-02-11T08:00:00Z"),
      });
      assert.equal(operator.applied, true);
    }
    return originalBatch(statements);
  };
  await assert.rejects(refreshProviderSuppressions({
    DB, RESEND_API_KEY: "fixture", ANALYTICS_ENVIRONMENT: "production",
  }, {
    now: new Date("2026-02-10T08:00:00Z"),
    fetchImpl: async () => Response.json({ data: [automaticRow], has_more: false }),
  }), /authority-conflict/);
  assert.equal(await suppressionForRecipient(DB, automaticRow.email), null);
  assert.equal((await suppressionForRecipient(DB, operatorRow.email))?.reason, "complaint");
  assert.equal(sqlite.prepare("SELECT last_authority FROM recipient_suppression_state").get().last_authority,
    "2026-02-11T08:00:00Z");
  sqlite.close();
});

test("automatic refresh loses a same-authority metadata race", async () => {
  const { refreshProviderSuppressions } = await import("../src/lib/recipient_suppression.mjs");
  const { DB, sqlite } = d1();
  await reconcileRecipientSuppressions(DB, [{ entries: [] }], {
    authority: "2026-02-01T08:00:00Z", mode: "apply", now: new Date("2026-02-01T08:00:00Z"),
  });
  const email = fixtureRecipient("metadata-race");
  const originalBatch = DB.batch.bind(DB);
  let raced = false;
  DB.batch = async (statements) => {
    if (!raced) {
      raced = true;
      const operator = await reconcileRecipientSuppressions(DB, [{ entries: [{
        email, reason: "complaint", suppressed_at: "2026-02-02T00:00:00Z",
      }] }], {
        authority: "2026-02-10T08:00:00Z", mode: "apply", now: new Date("2026-02-10T08:00:00Z"),
      });
      assert.equal(operator.applied, true);
    }
    return originalBatch(statements);
  };
  await assert.rejects(refreshProviderSuppressions({
    DB, RESEND_API_KEY: "fixture", ANALYTICS_ENVIRONMENT: "production",
  }, {
    now: new Date("2026-02-10T08:00:00Z"),
    fetchImpl: async () => Response.json({ data: [{
      id: "automatic", email, origin: "bounce", created_at: "2026-02-02T00:00:00Z",
    }], has_more: false }),
  }), /authority-conflict/);
  assert.equal((await suppressionForRecipient(DB, email))?.reason, "complaint");
  sqlite.close();
});

test("only the production morning dispatch reads the complete suppression export", async (t) => {
  const { default: worker } = await import("../src/worker.mjs");
  const { DB, sqlite } = d1();
  t.after(() => sqlite.close());
  const env = { DB, RESEND_API_KEY: "test", ANALYTICS_ENVIRONMENT: "production" };
  const seed = await reconcileRecipientSuppressions(DB, [{ entries: [] }], {
    authority: "2026-02-01T00:00:00Z", mode: "apply", now: new Date("2026-02-01T00:00:00Z"),
  });
  assert.equal(seed.applied, true);
  const rows = Array.from({ length: 410 }, (_, i) => ({
    id: String(i), email: fixtureRecipient("suppression-" + i),
    origin: "bounce", created_at: "2026-02-01 00:00:00.123+00",
  }));
  let consumed = 0;
  t.mock.method(worker, "runScheduled", async () => {});
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const request = new URL(url);
    assert.equal(request.pathname, "/suppressions");
    assert.equal(options.method || "GET", "GET");
    assert.equal(request.searchParams.get("after"), consumed ? String(consumed - 1) : null);
    const data = rows.slice(consumed, consumed + Number(request.searchParams.get("limit")));
    consumed += data.length;
    return Response.json({ data, has_more: consumed < rows.length });
  });
  async function tick(event, bindings = env) {
    const pending = [];
    await worker.scheduled({ cron: "0 8 * * *", scheduledTime: Date.now(), ...event }, bindings,
      { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
  }
  await tick({ costProbe: true });
  await tick({ cron: "0 10 * * *" });
  await tick({}, { ...env, ANALYTICS_ENVIRONMENT: "preview" });
  assert.equal(consumed, 0);
  await tick({});
  assert.equal(consumed, rows.length);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM recipient_suppressions").get().n, rows.length);
});
