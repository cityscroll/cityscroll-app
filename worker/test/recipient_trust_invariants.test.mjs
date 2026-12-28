// Independent recipient-delivery authorities and welcome-claim idempotency.
//
//   node --require ./tools/test_network.cjs --test worker/test/recipient_trust_invariants.test.mjs
//
// The oracle is the written delivery rule: refuse a send while either the
// operator hold or the provider suppression is visible, fail closed on a
// production read or config error, and keep one provider idempotency key for
// a logical welcome. Expected rows are computed from that rule, not copied
// out of the function under test.
//
// External provider assumptions this suite does not establish:
// - The provider is assumed to collapse repeats of one Idempotency-Key into
//   one delivery for about 24 hours. The mail stub records every HTTP attempt
//   and does not simulate that collapse.
// - A lost acknowledgement (network failure, HTTP 408 or 409, HTTP 5xx, or an
//   unparseable success body) means the provider may already have accepted the
//   message. It is ledger state "indeterminate", not "rejected" and not
//   "accepted".
// - A confirmed unsent is a non-409 4xx. It may be retried inside the local
//   window with the same key, and it stays a different state from indeterminate.
// - Provider-side atomicity, multi-region acceptance, and behavior after the
//   provider's own key window are untested.
// - Outside production, a storage error drops only the authority that failed
//   open. Production throws and does not send.
// - A partial provider export is an error page, not an HTTP 200 that omits rows.
// - Restart is an expired in-flight claim between claim and completion. It is
//   not a killed operating-system process.
// - Sequential legal orders plus one parallel pair are the explored schedule.
//   The fake D1 binding is one in-memory connection, not a multi-writer database.
// - Fixtures use reserved .invalid addresses and a stub fetch. No live mail
//   and no real recipient identifier is used.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { fixtureRecipient } from "./helpers/mail_recipient.mjs";
import { deliverWelcomeOnce } from "../src/subscribe.mjs";
import {
  deliveryHoldForRecipient,
  deliveryHoldForSend,
  recipientHash,
  reconcileRecipientSuppressions,
} from "../src/lib/recipient_suppression.mjs";
import {
  claimWelcomeDelivery,
  completeWelcomeDelivery,
  markWelcomeSuppressed,
  welcomeIdempotencyKey,
} from "../src/lib/welcome_outbox.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const MIGRATION = [
  "../migrations/0036_recipient_delivery_trust.sql",
  "../migrations/0038_operator_recipient_holds.sql",
].map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");

const LIB_FILES = [
  "recipient_suppression.mjs",
  "operator_quarantine.mjs",
  "welcome_outbox.mjs",
  "transactional_mail.mjs",
  "email_shell.mjs",
  "i18n.mjs",
  "mail_transport.mjs",
  "signup_turnstile.mjs",
  "cors.mjs",
  "subscriptions.mjs",
  "watch_row_judge.mjs",
];

const EVENTS = Object.freeze([
  "provider-refresh",
  "provider-lift",
  "provider-error",
  "signup-a",
  "signup-b",
  "restart",
  "lost-ack",
]);
const LEGAL_TRACE_COUNT = 720;
const REFRESH_AUTHORITY = "2026-06-02T00:00:00Z";
const LIFT_AUTHORITY = "2026-06-03T00:00:00Z";
const STALE_AUTHORITY = "2026-06-01T00:00:00Z";

const PROVIDER_ASSUMPTIONS = Object.freeze([
  "same Idempotency-Key is assumed to be one provider delivery for about 24 hours; the stub counts HTTP attempts",
  "lost acknowledgement is indeterminate and is not a confirmed unsent or an accepted delivery",
  "confirmed unsent is a non-409 4xx and remains a distinct ledger state",
  "provider atomicity after the local retry window is outside this suite",
  "non-production storage errors fail open per authority; production fails closed",
]);

function permutations(items) {
  const out = [];
  const arr = items.slice();
  const c = new Array(arr.length).fill(0);
  out.push(arr.slice());
  let i = 0;
  while (i < arr.length) {
    if (c[i] < i) {
      const swap = i % 2 === 0 ? 0 : c[i];
      [arr[swap], arr[i]] = [arr[i], arr[swap]];
      out.push(arr.slice());
      c[i] += 1;
      i = 0;
    } else {
      c[i] = 0;
      i += 1;
    }
  }
  return out;
}

function legalTrace(trace) {
  if (trace.indexOf("provider-lift") < trace.indexOf("provider-refresh")) return false;
  const prev = trace[trace.indexOf("restart") - 1];
  return prev === "signup-a" || prev === "signup-b";
}

function openDb() {
  // Node 22's DatabaseSync has no serialize/deserialize. Apply the same
  // migration text on each fresh connection so every cell starts empty.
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
  const DB = {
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
  };
  return { sqlite, DB };
}

function faultingDb(DB, fault) {
  if (fault === "none") return DB;
  return {
    prepare(sql) {
      const operator = /operator_recipient_holds/.test(sql) && (fault === "operator" || fault === "both");
      const provider = /recipient_suppressions/.test(sql) && (fault === "provider" || fault === "both");
      if (operator || provider) {
        return {
          bind() {
            return {
              async run() { throw new Error("storage-down"); },
              async first() { throw new Error("storage-down"); },
              async all() { throw new Error("storage-down"); },
            };
          },
        };
      }
      return DB.prepare(sql);
    },
  };
}

function seedOperator(sqlite, hash, lifted) {
  sqlite.prepare(`INSERT INTO operator_recipient_holds
    (recipient_hash, reason, provenance, held_at, lifted_at)
    VALUES (?, 'presumptive-spam-quarantine', 'incident-manifest-a', '2026-03-01T00:00:00Z', ?)`)
    .run(hash, lifted);
}

async function* pagesOf(entries, { fail = false } = {}) {
  if (fail) throw new Error("provider page fetch failed");
  yield { entries };
}

function installFetch() {
  const calls = [];
  const mode = { lose: false, reject: false };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.includes("api.resend.com")) throw new Error("unexpected fetch: " + href);
    const headers = { ...(options.headers || {}) };
    calls.push({ headers, body: options.body ? JSON.parse(options.body) : null });
    if (mode.lose) {
      mode.lose = false;
      return new Response("upstream timeout", { status: 500 });
    }
    if (mode.reject) {
      mode.reject = false;
      return new Response("invalid address", { status: 422 });
    }
    return new Response(JSON.stringify({ id: "msg_fixture" }), { status: 200 });
  };
  return {
    calls,
    mode,
    restore() { globalThis.fetch = original; },
  };
}

function mailEnv(DB, { production = true } = {}) {
  return {
    DB,
    WRANGLER_ENV: production ? "production" : "development",
    RESEND_API_KEY: "rk_fixture",
    ALERTS_FROM: "CityScroll <alerts@cityscroll.org>",
    TOKEN_SECRET: "recipient-trust-invariant-secret-32b",
  };
}

const WELCOME = Object.freeze({
  manageUrl: "https://cityscroll.org/prefs",
  unsubscribeUrl: "https://cityscroll.org/unsubscribe",
  lens: "money",
  filter: {},
  freq: "weekly",
  lang: "en",
});

function providerActive(kind) {
  return kind === "active"
    || kind === "stale-keeps-active"
    || kind === "error-keeps-active"
    || kind === "conflict-keeps-active";
}

// Independent of deliveryHoldForRecipient: visibility follows the production
// fail-closed rule and the non-production per-authority degrade.
function expectedRead(operatorKind, providerKind, fault, required) {
  if (required && fault !== "none") return { kind: "throw" };
  const operatorVisible = operatorKind === "active" && fault !== "operator" && fault !== "both";
  const providerVisible = providerActive(providerKind) && fault !== "provider" && fault !== "both";
  if (!operatorVisible && !providerVisible) return { kind: "clear", holds: [] };
  const holds = [];
  if (operatorVisible) holds.push("operator-quarantine");
  if (providerVisible) holds.push("provider-suppression");
  return {
    kind: "hold",
    holds,
    reason: operatorVisible ? "presumptive-spam-quarantine" : "bounce",
  };
}

function claimBlocksSend(row) {
  if (!row) return false;
  if (row.state === "accepted" || row.state === "suppressed" || row.state === "preexisting") return true;
  if (row.state !== "in-flight") return false;
  const expiry = Date.parse(row.claim_expires_at || "");
  const attempted = Date.parse(row.last_attempted_at || "");
  return Number.isFinite(expiry) && Number.isFinite(attempted) && expiry > attempted;
}

describe("recipient trust invariants", { concurrency: false }, () => {
  test("provider acknowledgement boundaries stay explicit", () => {
    assert.equal(PROVIDER_ASSUMPTIONS.length, 5);
    assert.match(PROVIDER_ASSUMPTIONS[1], /indeterminate/);
    assert.match(PROVIDER_ASSUMPTIONS[2], /distinct ledger state/);
    const email = fixtureRecipient("boundary");
    assert.match(email, /\.invalid$/);
  });

  test("independent-authority truth table and production fail-closed reads", async () => {
    const email = fixtureRecipient("table");
    const hash = await recipientHash(email);
    const net = installFetch();
    const operators = ["none", "active", "lifted"];
    const providers = ["none", "active", "lifted", "stale-keeps-active", "error-keeps-active", "conflict-keeps-active"];
    const faults = ["none", "operator", "provider", "both"];
    let cells = 0;
    let clearSends = 0;
    try {
      for (const operatorKind of operators) {
        for (const providerKind of providers) {
          for (const fault of faults) {
            for (const required of [false, true]) {
              cells += 1;
              const { sqlite, DB } = openDb();
              try {
                if (operatorKind !== "none") {
                  seedOperator(sqlite, hash, operatorKind === "lifted" ? "2026-05-01T00:00:00Z" : null);
                }
                if (providerKind !== "none") {
                  const added = await reconcileRecipientSuppressions(DB, pagesOf([
                    { email, reason: "bounce", suppressed_at: "2026-06-02T00:00:00Z" },
                  ]), { authority: REFRESH_AUTHORITY, mode: "apply", now: new Date(REFRESH_AUTHORITY) });
                  assert.equal(added.status, "ok", providerKind);
                  assert.equal(added.applied, true);
                }
                if (providerKind === "lifted") {
                  const lifted = await reconcileRecipientSuppressions(DB, pagesOf([]), {
                    authority: LIFT_AUTHORITY, mode: "apply", now: new Date(LIFT_AUTHORITY),
                  });
                  assert.equal(lifted.status, "ok");
                  assert.equal(lifted.lifted, 1);
                }
                if (providerKind === "stale-keeps-active") {
                  const stale = await reconcileRecipientSuppressions(DB, pagesOf([]), {
                    authority: STALE_AUTHORITY, mode: "apply", now: new Date(STALE_AUTHORITY),
                  });
                  assert.equal(stale.status, "stale-authority");
                  assert.equal(stale.applied, false);
                }
                if (providerKind === "error-keeps-active") {
                  const failed = await reconcileRecipientSuppressions(DB, pagesOf([], { fail: true }), {
                    authority: LIFT_AUTHORITY, mode: "apply", now: new Date(LIFT_AUTHORITY),
                  });
                  assert.equal(failed.status, "provider-error");
                  assert.equal(failed.applied, false);
                }
                if (providerKind === "conflict-keeps-active") {
                  const conflict = await reconcileRecipientSuppressions(DB, pagesOf([
                    { email: fixtureRecipient("other"), reason: "complaint" },
                  ]), { authority: REFRESH_AUTHORITY, mode: "apply", now: new Date(REFRESH_AUTHORITY) });
                  assert.equal(conflict.status, "authority-conflict");
                  assert.equal(conflict.applied, false);
                }
                const operatorRow = sqlite.prepare(
                  "SELECT reason, provenance, held_at, lifted_at FROM operator_recipient_holds WHERE recipient_hash = ?",
                ).get(hash);
                if (operatorKind === "none") assert.equal(operatorRow, undefined);
                if (operatorKind === "active") {
                  assert.equal(operatorRow.lifted_at, null);
                  assert.equal(operatorRow.reason, "presumptive-spam-quarantine");
                  assert.equal(operatorRow.provenance, "incident-manifest-a");
                  assert.equal(operatorRow.held_at, "2026-03-01T00:00:00Z");
                }
                if (operatorKind === "lifted") assert.equal(operatorRow.lifted_at, "2026-05-01T00:00:00Z");

                const expected = expectedRead(operatorKind, providerKind, fault, required);
                const label = `${operatorKind}/${providerKind}/${fault}/required=${required}`;
                const readDb = faultingDb(DB, fault);
                const env = mailEnv(readDb, { production: required });
                const before = net.calls.length;
                let sent = false;
                let threw = false;
                try {
                  const hold = await deliveryHoldForSend(env, email.toUpperCase());
                  if (expected.kind === "throw") {
                    assert.fail(label + " expected the production read to throw");
                  }
                  if (expected.kind === "clear") {
                    assert.equal(hold, null, label);
                  } else {
                    assert.deepEqual(hold.holds, expected.holds, label);
                    assert.equal(hold.reason, expected.reason, label);
                  }
                  const direct = await deliveryHoldForRecipient(readDb, email.toUpperCase(), required);
                  if (expected.kind === "clear") assert.equal(direct, null, label);
                  else assert.deepEqual(direct.holds, expected.holds, label);
                  const welcome = await deliverWelcomeOnce(env, email.toUpperCase(), WELCOME);
                  sent = welcome.status === "sent";
                  if (expected.kind === "hold") {
                    assert.equal(welcome.status, "suppressed", label);
                    assert.equal(net.calls.length, before, label);
                  } else {
                    assert.equal(welcome.status, "sent", label);
                    assert.equal(net.calls.length, before + 1, label);
                    clearSends += 1;
                  }
                } catch (error) {
                  threw = true;
                  assert.equal(expected.kind, "throw", label + " " + error.message);
                  assert.equal(error.message, "Delivery hold lookup unavailable", label);
                  assert.equal(net.calls.length, before, label);
                  await assert.rejects(
                    () => deliverWelcomeOnce(env, email, WELCOME),
                    /Delivery hold lookup unavailable/,
                  );
                  assert.equal(net.calls.length, before, label);
                }
                assert.equal(threw, expected.kind === "throw", label);
                assert.equal(sent, expected.kind === "clear", label);
              } finally {
                sqlite.close();
              }
            }
          }
        }
      }

      for (const required of [false, true]) {
        cells += 1;
        const env = mailEnv(undefined, { production: required });
        const before = net.calls.length;
        if (required) {
          await assert.rejects(() => deliveryHoldForSend(env, email), /Delivery hold lookup unavailable/);
          await assert.rejects(() => deliverWelcomeOnce(env, email, WELCOME), /Delivery hold lookup unavailable/);
          assert.equal(net.calls.length, before);
        } else {
          assert.equal(await deliveryHoldForSend(env, email), null);
          const welcome = await deliverWelcomeOnce(env, email, WELCOME);
          assert.equal(welcome.status, "sent");
          assert.equal(welcome.authority, "none");
          assert.equal(net.calls.length, before + 1);
          clearSends += 1;
        }
      }
    } finally {
      net.restore();
    }
    assert.equal(cells, 3 * 6 * 4 * 2 + 2);
    assert.ok(clearSends > 0, "a clean unsuppressed recipient must remain eligible");
  });

  test("bounded event orders keep holds, claim keys, and lost acknowledgements", async () => {
    const traces = permutations(EVENTS).filter(legalTrace);
    assert.equal(traces.length, LEGAL_TRACE_COUNT);
    const positive = ["provider-error", "provider-refresh", "provider-lift", "signup-b", "signup-a", "restart", "lost-ack"];
    assert.equal(legalTrace(positive), true);
    assert.ok(traces.some((trace) => trace.join(",") === positive.join(",")));

    const email = fixtureRecipient("replay");
    assert.match(email, /\.invalid$/);
    const hash = await recipientHash(email);
    const stableKey = await welcomeIdempotencyKey(email);
    const net = installFetch();
    const started = performance.now();
    let replayed = 0;
    let positiveSends = 0;
    try {
      for (const operatorOn of [false, true]) {
        for (const trace of traces) {
          replayed += 1;
          const { sqlite, DB } = openDb();
          const env = mailEnv(DB, { production: true });
          let provider = "absent";
          let loseArmed = false;
          const before = net.calls.length;
          try {
            if (operatorOn) seedOperator(sqlite, hash, null);
            for (let index = 0; index < trace.length; index += 1) {
              const event = trace[index];
              const where = trace.join(">") + (operatorOn ? " operator" : " clear");
              if (event === "provider-refresh" || event === "provider-lift" || event === "provider-error") {
                const failing = event === "provider-error";
                const entries = event === "provider-refresh"
                  ? [{ email, reason: "bounce", suppressed_at: REFRESH_AUTHORITY }]
                  : [];
                const authority = event === "provider-lift" ? LIFT_AUTHORITY : REFRESH_AUTHORITY;
                const receipt = await reconcileRecipientSuppressions(
                  DB,
                  pagesOf(entries, { fail: failing }),
                  { authority, mode: "apply", now: new Date(authority) },
                );
                if (failing) {
                  assert.equal(receipt.status, "provider-error", where);
                  assert.equal(receipt.applied, false, where);
                } else {
                  assert.equal(receipt.status, "ok", where);
                  assert.equal(receipt.applied, true, where);
                  provider = event === "provider-refresh" ? "active" : (provider === "active" ? "lifted" : provider);
                }
                const operatorRow = sqlite.prepare(
                  "SELECT lifted_at, reason FROM operator_recipient_holds WHERE recipient_hash = ?",
                ).get(hash);
                if (operatorOn) {
                  assert.equal(operatorRow.lifted_at, null, where);
                  assert.equal(operatorRow.reason, "presumptive-spam-quarantine", where);
                } else {
                  assert.equal(operatorRow, undefined, where);
                }
                const visible = await deliveryHoldForRecipient(DB, email, true);
                const expectProvider = provider === "active";
                if (!operatorOn && !expectProvider) assert.equal(visible, null, where);
                else {
                  assert.equal(visible.holds.includes("operator-quarantine"), operatorOn, where);
                  assert.equal(visible.holds.includes("provider-suppression"), expectProvider, where);
                }
                continue;
              }
              if (event === "lost-ack") {
                loseArmed = true;
                continue;
              }
              if (event === "restart") {
                sqlite.prepare(
                  "UPDATE ops_welcome_deliveries SET claim_expires_at = '2000-01-01T00:00:00.000Z' WHERE state = 'in-flight'",
                ).run();
                continue;
              }
              const crash = trace[index + 1] === "restart";
              const row = sqlite.prepare("SELECT state, claim_expires_at, last_attempted_at FROM ops_welcome_deliveries").get();
              const held = operatorOn || provider === "active";
              const maySend = !held && !claimBlocksSend(row);
              const callsBefore = net.calls.length;
              if (crash) {
                const hold = await deliveryHoldForSend(env, email);
                if (hold) {
                  await markWelcomeSuppressed(DB, { email, reason: hold.reason, provenance: hold.provenance });
                } else {
                  // Default clock: the claim stays live for its 60s TTL until restart expires it.
                  await claimWelcomeDelivery(DB, { email });
                }
                assert.equal(net.calls.length, callsBefore, where);
                continue;
              }
              const loseThis = loseArmed && maySend;
              if (loseThis) {
                net.mode.lose = true;
                loseArmed = false;
              }
              try {
                const welcome = await deliverWelcomeOnce(env, email, WELCOME);
                if (maySend) assert.equal(welcome.status, "sent", where);
                else assert.notEqual(welcome.status, "sent", where);
              } catch (error) {
                assert.equal(loseThis, true, where + " " + error.message);
                assert.equal(error.deliveryStatus, "indeterminate", where);
              }
              assert.equal(net.calls.length, callsBefore + (maySend ? 1 : 0), where);
              if (loseThis) {
                const recorded = sqlite.prepare("SELECT state FROM ops_welcome_deliveries").get();
                assert.equal(recorded.state, "indeterminate", where);
                assert.notEqual(recorded.state, "rejected", where);
                assert.notEqual(recorded.state, "accepted", where);
              }
            }
            const keys = net.calls.slice(before).map((call) => call.headers["Idempotency-Key"]);
            assert.ok(keys.every((key) => key === stableKey), trace.join(">"));
            if (!operatorOn && trace.join(",") === positive.join(",")) {
              assert.equal(net.calls.length - before, 1);
              positiveSends += 1;
            }
            if (operatorOn && trace.join(",") === positive.join(",")) {
              assert.equal(net.calls.length - before, 0);
            }
          } finally {
            sqlite.close();
          }
        }
      }
    } finally {
      net.restore();
    }
    const elapsedMs = performance.now() - started;
    assert.equal(replayed, LEGAL_TRACE_COUNT * 2);
    assert.equal(positiveSends, 1);
    assert.ok(elapsedMs < 120000, `event replay took ${Math.round(elapsedMs)}ms`);
    console.log(`event-order domain ${replayed} traces in ${Math.round(elapsedMs)}ms`);
  });

  test("uncertain acknowledgement stays distinct from a confirmed unsent and reuses one key", async () => {
    const net = installFetch();
    try {
      for (const [label, flag] of [["lost", "lose"], ["rejected", "reject"]]) {
        const email = fixtureRecipient(label);
        const key = await welcomeIdempotencyKey(email);
        const { sqlite, DB } = openDb();
        const env = mailEnv(DB);
        try {
          net.mode[flag] = true;
          await assert.rejects(() => deliverWelcomeOnce(env, email, WELCOME));
          const first = sqlite.prepare("SELECT state, idempotency_key, attempt_count FROM ops_welcome_deliveries").get();
          assert.equal(first.state, label === "lost" ? "indeterminate" : "rejected");
          assert.equal(first.idempotency_key, key);
          assert.equal(net.calls[net.calls.length - 1].headers["Idempotency-Key"], key);
          const retry = await deliverWelcomeOnce(env, email, WELCOME);
          assert.equal(retry.status, "sent");
          assert.equal(retry.idempotencyKey, key);
          assert.equal(net.calls[net.calls.length - 1].headers["Idempotency-Key"], key);
          const done = sqlite.prepare("SELECT state, attempt_count FROM ops_welcome_deliveries").get();
          assert.equal(done.state, "accepted");
          assert.equal(done.attempt_count, 2);
          const again = await deliverWelcomeOnce(env, email, WELCOME);
          assert.equal(again.status, "skipped");
        } finally {
          sqlite.close();
        }
      }
      const distinct = new Set(net.calls.map((call) => call.headers["Idempotency-Key"]));
      assert.equal(distinct.size, 2, "each logical welcome has its own key and no third key");
    } finally {
      net.restore();
    }
  });

  test("two request actors in parallel send one welcome", async () => {
    const email = fixtureRecipient("parallel");
    const { sqlite, DB } = openDb();
    const env = mailEnv(DB);
    const net = installFetch();
    try {
      const [a, b] = await Promise.all([
        deliverWelcomeOnce(env, email, WELCOME),
        deliverWelcomeOnce(env, email.toUpperCase(), WELCOME),
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, ["sent", "skipped"]);
      assert.equal(net.calls.length, 1);
      assert.equal(net.calls[0].headers["Idempotency-Key"], await welcomeIdempotencyKey(email));
      const rows = sqlite.prepare("SELECT state FROM ops_welcome_deliveries").all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].state, "accepted");
    } finally {
      net.restore();
      sqlite.close();
    }
  });

  test("disposable copies fail closed when one guard is removed, then the real modules pass", () => {
    const sourceRoot = join(HERE, "..", "src", "lib");
    const before = LIB_FILES.map((name) => createHash("sha256").update(readFileSync(join(sourceRoot, name))).digest("hex"));
    const scratch = mkdtempSync(join(tmpdir(), "recipient-trust-"));
    const cases = [
      {
        probe: "operator",
        file: "recipient_suppression.mjs",
        from: "operatorQuarantineForRecipient(db, email, required)",
        to: "Promise.resolve(null)",
        message: "operator hold must block the send",
      },
      {
        probe: "provider",
        file: "recipient_suppression.mjs",
        from: "suppressionForRecipient(db, email, required)",
        to: "Promise.resolve(null)",
        message: "provider suppression must block the send",
      },
      {
        probe: "idempotency",
        file: "welcome_outbox.mjs",
        from: "const idempotencyKey = `welcome:${hash}`;",
        to: "const idempotencyKey = `welcome:${hash}:${token()}`;",
        message: "welcome retries must reuse the idempotency key",
      },
    ];
    try {
      mkdirSync(join(scratch, "lib"));
      for (const name of LIB_FILES) cpSync(join(sourceRoot, name), join(scratch, "lib", name));
      writeFileSync(join(scratch, "migration.sql"), MIGRATION);
      writeFileSync(join(scratch, "probe.test.mjs"), PROBE);
      const network = join(REPO, "tools", "test_network.cjs");
      const childEnv = { ...process.env };
      for (const key of Object.keys(childEnv)) {
        if (key.startsWith("NODE_TEST") || key === "NODE_CHANNEL_FD") delete childEnv[key];
      }
      for (const mutation of cases) {
        const target = join(scratch, "lib", mutation.file);
        const original = readFileSync(target, "utf8");
        assert.equal(original.includes(mutation.from), true, mutation.probe);
        writeFileSync(target, original.replace(mutation.from, mutation.to));
        const failed = spawnSync(process.execPath, ["--require", network, "--test", join(scratch, "probe.test.mjs")], {
          env: { ...childEnv, TRUST_LIB_ROOT: pathToFileURL(join(scratch, "lib") + "/").href, TRUST_PROBE: mutation.probe },
          encoding: "utf8",
        });
        const output = `${failed.stdout || ""}\n${failed.stderr || ""}`;
        assert.notEqual(failed.status, 0, output);
        assert.equal(output.includes("SyntaxError"), false, output);
        assert.equal(output.includes("ERR_MODULE_NOT_FOUND"), false, output);
        assert.match(output, new RegExp(mutation.message));
        writeFileSync(target, original);
      }
      const restored = spawnSync(process.execPath, ["--require", network, "--test", join(scratch, "probe.test.mjs")], {
        env: { ...childEnv, TRUST_LIB_ROOT: pathToFileURL(sourceRoot + "/").href, TRUST_PROBE: "all" },
        encoding: "utf8",
      });
      assert.equal(restored.status, 0, `${restored.stdout || ""}\n${restored.stderr || ""}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const after = LIB_FILES.map((name) => createHash("sha256").update(readFileSync(join(sourceRoot, name))).digest("hex"));
    assert.deepEqual(after, before);
  });
});

const PROBE = `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const root = process.env.TRUST_LIB_ROOT;
const which = process.env.TRUST_PROBE || "all";
const migration = readFileSync(new URL("./migration.sql", import.meta.url), "utf8");

function db() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  return {
    sqlite,
    DB: {
      prepare(sql) {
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
      },
    },
  };
}

const email = "recipient@" + "fixture.invalid";

test("disposable recipient-trust probe", async () => {
  const suppression = await import(new URL("recipient_suppression.mjs", root));
  const welcome = await import(new URL("welcome_outbox.mjs", root));
  const mail = await import(new URL("transactional_mail.mjs", root));
  const hash = await suppression.recipientHash(email);
  if (which === "operator" || which === "all") {
    const { sqlite, DB } = db();
    sqlite.prepare("INSERT INTO operator_recipient_holds (recipient_hash, reason, provenance, held_at, lifted_at) VALUES (?, 'presumptive-spam-quarantine', 'incident-manifest-a', '2026-03-01T00:00:00Z', NULL)").run(hash);
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async () => { calls.push(1); return new Response(JSON.stringify({ id: "msg" }), { status: 200 }); };
    try {
      const env = { DB, WRANGLER_ENV: "production", RESEND_API_KEY: "rk", ALERTS_FROM: "CityScroll <alerts@cityscroll.org>" };
      const hold = await suppression.deliveryHoldForSend(env, email);
      if (!hold) {
        await mail.sendTransactionalEmail(env, { to: email, subject: "Hello", html: "<p>Hello</p>", idempotencyKey: "welcome:probe" });
      }
      assert.equal(calls.length, 0, "operator hold must block the send");
    } finally {
      globalThis.fetch = original;
      sqlite.close();
    }
  }
  if (which === "provider" || which === "all") {
    const { sqlite, DB } = db();
    sqlite.prepare("INSERT INTO recipient_suppressions (recipient_hash, reason, provenance, suppressed_at, first_seen_at, lifted_at, reconciliation_id) VALUES (?, 'bounce', 'provider-suppression-list', '2026-06-02T00:00:00Z', '2026-06-02T00:00:00Z', NULL, 'recon:probe')").run(hash);
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async () => { calls.push(1); return new Response(JSON.stringify({ id: "msg" }), { status: 200 }); };
    try {
      const env = { DB, WRANGLER_ENV: "production", RESEND_API_KEY: "rk", ALERTS_FROM: "CityScroll <alerts@cityscroll.org>" };
      const hold = await suppression.deliveryHoldForSend(env, email);
      if (!hold) {
        await mail.sendTransactionalEmail(env, { to: email, subject: "Hello", html: "<p>Hello</p>", idempotencyKey: "welcome:probe" });
      }
      assert.equal(calls.length, 0, "provider suppression must block the send");
    } finally {
      globalThis.fetch = original;
      sqlite.close();
    }
  }
  if (which === "idempotency" || which === "all") {
    const { sqlite, DB } = db();
    try {
      const first = await welcome.claimWelcomeDelivery(DB, { email, now: new Date("2026-12-16T12:00:00Z") });
      assert.equal(first.owned, true);
      await welcome.completeWelcomeDelivery(DB, {
        email, claimToken: first.claimToken, state: "indeterminate", now: new Date("2026-12-16T12:00:01Z"),
      });
      const second = await welcome.claimWelcomeDelivery(DB, { email, now: new Date("2026-12-16T12:05:00Z") });
      assert.equal(second.owned, true);
      assert.equal(second.idempotencyKey, first.idempotencyKey, "welcome retries must reuse the idempotency key");
    } finally {
      sqlite.close();
    }
  }
});
`;
