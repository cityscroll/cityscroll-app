// A pending recovery marker refuses delivery. An owner assertion clears it and writes
// a ledger row. A release without one leaves the marker.
//   node --test worker/test/digest_recovery_hold_release.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { runAlerts } from "../src/alerts.mjs";
import { DARK_HOLD_PENDING_KEY } from "../src/digest_shadow_hold.mjs";
import { ASSERTION_TYPE, OWNER_POLICY_SCHEMA } from "../src/lib/desk_release_authorization.mjs";
import {
  RECOVERY_HOLD_RELEASE_ACTION, RECOVERY_HOLD_RELEASE_ROUTE, handleRecoveryHoldRelease,
} from "../src/lib/digest_recovery_hold_release.mjs";
import { readFileSync } from "node:fs";
import { createMailSink } from "./helpers/mail_sink.mjs";

const START = Date.parse("2026-08-03T15:00:00.000Z");
const DECISION_ID = "2026-08-03:HOLD_ALL_DARK_PERIOD";
const ISSUER = "desk.fixture.invalid";
const AUDIENCE = "app.fixture.invalid";
const OWNER = "fixture-owner-subject";
const encoder = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const sha256 = async (text) => Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(text))).toString("hex");

const OUTBOX = new URL("../migrations/0018_digest_outbox.sql", import.meta.url);
const LEDGER = new URL("../migrations/0045_desk_release_authorization.sql", import.meta.url);
const RELEASE = new URL("../migrations/0047_digest_recovery_hold_release.sql", import.meta.url);

class MemoryKv {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.has(key) ? this.store.get(key) : null; }
  async put(key, value) { this.store.set(key, String(value)); }
  async delete(key) { this.store.delete(key); }
}

async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, jwk: { kty, crv, x, y } };
}

const desk = await keyPair();
const POLICY = JSON.stringify({
  schema: OWNER_POLICY_SCHEMA, issuer: ISSUER, audience: AUDIENCE, owner_subject: OWNER,
  owner_inbox: "owner@fixture.invalid", keys: [{ kid: "desk-1", jwk: desk.jwk }],
});

async function sign(claims) {
  const head = b64url(JSON.stringify({ alg: "ES256", typ: ASSERTION_TYPE, kid: "desk-1" }));
  const payload = b64url(JSON.stringify(claims));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, desk.privateKey, encoder.encode(`${head}.${payload}`));
  return `${head}.${payload}.${b64url(new Uint8Array(signature))}`;
}

function pendingMarker() {
  return JSON.stringify({
    contract: "digest-shadow-degraded-decision.v1",
    decision_id: DECISION_ID,
    run_day: "2026-08-03",
    catch_up_required: true,
    decision: "HOLD_ALL_DARK_PERIOD",
  });
}

function harness(t) {
  const sink = createMailSink({ migrations: [OUTBOX, LEDGER, RELEASE] });
  t.after(() => sink.close?.());
  const kv = new MemoryKv();
  const env = { ...sink.env, ALERT_STATE: kv, DESK_OWNER_POLICY: POLICY, ALERTS_LIVE: "true" };
  let serial = 0;
  async function request(body, { authorize = true } = {}) {
    const raw = JSON.stringify(body);
    const requestId = `fixture-request-${String(serial += 1).padStart(4, "0")}`;
    const iat = Math.floor(START / 1000);
    const headers = { "content-type": "application/json", "x-desk-request-id": requestId };
    if (authorize) {
      const token = await sign({
        iss: ISSUER, aud: AUDIENCE, sub: OWNER, iat, exp: iat + 60, jti: `fixture-jti-${serial}`,
        act: RECOVERY_HOLD_RELEASE_ACTION, htm: "POST", htu: RECOVERY_HOLD_RELEASE_ROUTE,
        bod: await sha256(raw), rid: requestId,
      });
      headers.authorization = `DeskAssertion ${token}`;
    }
    return new Request(`http://localhost:8787${RECOVERY_HOLD_RELEASE_ROUTE}`, { method: "POST", headers, body: raw });
  }
  const owed = {
    subscriberIds: ["account:fixture-reader"],
    firstOwedAtFrom: "2026-08-01T00:00:00.000Z",
    reviewed_matched: 1,
  };
  return { sink, env, kv, request, owed };
}

const deliveryOpts = {
  persist: false,
  skipSubscriptions: true,
  skipForecastingPipelines: true,
  shadowHoldState: { source_status: "READY" },
  now: "2026-08-03T15:00:00.000Z",
};

test("a pending marker refuses delivery until an owner release clears it", async (t) => {
  const { env, kv, request, owed, sink } = harness(t);
  await kv.put(DARK_HOLD_PENDING_KEY, pendingMarker());
  await sink.env.DB.prepare(`INSERT INTO digest_outbox_items
    (watch_id, subscriber_id, item_id, lens, item_kind, payload_json, source_observed_at,
     first_owed_at, owed_origin, status)
    VALUES (?, ?, ?, 'money', 'notice', '{}', ?, ?, 'fixture', 'owed')`)
    .bind("watch:fixture", "account:fixture-reader", "item-1", "2026-08-02T00:00:00.000Z", "2026-08-02T00:00:00.000Z").run();

  await assert.rejects(runAlerts(env, [], deliveryOpts), /digest recovery requires review before delivery/);
  assert.equal(await kv.get(DARK_HOLD_PENDING_KEY), pendingMarker());

  const refused = await handleRecoveryHoldRelease(await request({
    decision_id: DECISION_ID, choice: "no_catch_up", owed_cancel: owed,
  }, { authorize: false }), env, { now: () => new Date(START) });
  assert.equal(refused.status, 401);
  assert.equal(await kv.get(DARK_HOLD_PENDING_KEY), pendingMarker());
  const afterRefusal = (await sink.env.DB.prepare(
    "SELECT action, phase, outcome FROM desk_release_audit ORDER BY seq").all()).results;
  assert.ok(afterRefusal.every((row) => row.outcome !== "released"));

  const released = await handleRecoveryHoldRelease(await request({
    decision_id: DECISION_ID, choice: "no_catch_up", owed_cancel: owed,
  }), env, { now: () => new Date(START) });
  const body = await released.json();
  assert.equal(released.status, 200, JSON.stringify(body));
  assert.equal(body.marker, "cleared");
  assert.equal(body.choice, "no_catch_up");
  assert.equal(body.owed_cancel.cancelled, 1);
  assert.equal(await kv.get(DARK_HOLD_PENDING_KEY), null);

  const ledger = (await sink.env.DB.prepare(
    "SELECT action, phase, outcome, receipt FROM desk_release_audit ORDER BY seq").all()).results;
  const result = ledger.find((row) => row.action === "recovery-hold" && row.phase === "result" && row.outcome === "released");
  assert.ok(result);
  assert.equal(result.receipt, body.owed_cancel.receipt);
  const item = await sink.env.DB.prepare("SELECT status FROM digest_outbox_items WHERE item_id = ?").bind("item-1").first();
  assert.equal(item.status, "cancelled");

  const resumed = await runAlerts(env, [], deliveryOpts);
  assert.equal(resumed.skipped_reason === "digest recovery requires review before delivery", false);
  assert.ok(resumed);
});

test("a mismatched decision is refused and the worker dispatches the route", async (t) => {
  const { env, kv, request } = harness(t);
  await kv.put(DARK_HOLD_PENDING_KEY, pendingMarker());
  const res = await handleRecoveryHoldRelease(await request({
    decision_id: "2026-08-04:HOLD_ALL_DARK_PERIOD",
    choice: "short_edition",
    owed_cancel: {
      subscriberIds: ["account:fixture-reader"],
      firstOwedAtFrom: "2026-08-01T00:00:00.000Z",
      reviewed_matched: 0,
    },
  }), env, { now: () => new Date(START) });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "decision-mismatch");
  assert.equal(await kv.get(DARK_HOLD_PENDING_KEY), pendingMarker());
  const source = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
  assert.match(source, /RECOVERY_HOLD_RELEASE_ROUTE\) return handleRecoveryHoldRelease/);
});
