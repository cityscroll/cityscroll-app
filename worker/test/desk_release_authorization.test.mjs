// Owner-only review, inbox test and release decisions, proved against the local mail sink.
//
// Every key, subject, inbox, recipient and edition here is generated for this test process.
// Nothing reaches a provider, a deployed route or a production store.
//   node --test test/desk_release_authorization.test.mjs   (from worker/)
import assert from "node:assert/strict";
import test from "node:test";

import {
  ASSERTION_TYPE, DESK_RELEASE_ROUTES, OWNER_POLICY_SCHEMA, REVIEW_TTL_MS,
  handleDeskReleaseOwnerRoute, parseOwnerPolicy, verifyAuditChain,
} from "../src/lib/desk_release_authorization.mjs";
import { handleAdminDeskReleaseSummary, handleAdminDigestSendTest } from "../src/admin.mjs";
import { deliverMail } from "../src/lib/mail_transport.mjs";
import { recipientHash } from "../src/lib/recipient_suppression.mjs";
import worker from "../src/worker.mjs";
import { fixtureRecipient } from "./helpers/mail_recipient.mjs";
import { createMailSink } from "./helpers/mail_sink.mjs";

const BASE = "http://localhost:8787";
const START = Date.parse("2026-06-15T12:00:00.000Z");
const ISSUER = "desk.fixture.invalid";
const AUDIENCE = "app.fixture.invalid";
const OWNER = "fixture-owner-subject";
const TEAMMATE = "fixture-team-subject";
const OWNER_INBOX = fixtureRecipient("owner-inbox");
const SUBSCRIBERS = ["reader-a", "reader-b", "reader-c"].map(fixtureRecipient);
const HELD = fixtureRecipient("reader-held");
const MIGRATION = new URL("../migrations/0045_desk_release_authorization.sql", import.meta.url);
const PATHS = Object.fromEntries(Object.entries(DESK_RELEASE_ROUTES).map(([path, route]) => [route.action, path]));
const encoder = new TextEncoder();

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const sha256 = async (text) => Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(text))).toString("hex");

async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, jwk: { kty, crv, x, y } };
}

const desk = await keyPair();
const rogue = await keyPair();
const POLICY = JSON.stringify({
  schema: OWNER_POLICY_SCHEMA, issuer: ISSUER, audience: AUDIENCE, owner_subject: OWNER,
  owner_inbox: OWNER_INBOX, keys: [{ kid: "desk-1", jwk: desk.jwk }],
});

async function sign(claims, { key = desk.privateKey, header = {} } = {}) {
  const head = b64url(JSON.stringify({ alg: "ES256", typ: ASSERTION_TYPE, kid: "desk-1", ...header }));
  const payload = b64url(JSON.stringify(claims));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${head}.${payload}`));
  return `${head}.${payload}.${b64url(new Uint8Array(signature))}`;
}

async function harness(t, { wrapDb = (db) => db } = {}) {
  const sink = createMailSink({ migrations: [MIGRATION] });
  t.after(sink.close);
  let providerCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { providerCalls += 1; throw new Error("no network in this test"); });

  const audience = await Promise.all(SUBSCRIBERS.map((to) => recipientHash(to)));
  const heldHash = await recipientHash(HELD);
  const state = {
    now: START,
    serial: 0,
    snapshot: {
      edition_ref: "weekly-2026-06-15",
      sender: "CityScroll <alerts@product.fixture.invalid>",
      subject: "Three open opportunities from your CityScroll searches",
      html: "<p>Fixture edition body</p>",
      text: "Fixture edition body",
      item_ids: ["20260600001", "20260600002", "20260600003"],
      cadence: "weekly",
      edition_time: "2026-06-15T13:00:00.000Z",
      audience,
      consent_hold: [
        ...audience.map((hash) => ({ recipient_hash: hash, consent: "confirmed", hold: "none" })),
        { recipient_hash: heldHash, consent: "confirmed", hold: "operator-hold" },
      ],
      outstanding: 0,
    },
  };
  const env = { ...sink.env, DB: wrapDb(sink.env.DB), DESK_OWNER_POLICY: POLICY, ADMIN_KEY: "fixture-team-key" };
  const deps = {
    loadEdition: async () => structuredClone(state.snapshot),
    sendTest: async (message, { idempotencyKey }) => {
      const res = await deliverMail(sink.env, message, { kind: "desk-owner-test", idempotencyKey });
      return { ok: res.ok, id: (await res.json()).id };
    },
    releaseEdition: async ({ snapshot }, { idempotencyKey }) => {
      for (const to of SUBSCRIBERS) {
        await deliverMail(sink.env, {
          from: snapshot.sender, to: [to], subject: snapshot.subject, html: snapshot.html, text: snapshot.text,
        }, { kind: "desk-release", idempotencyKey: `${idempotencyKey}:${await recipientHash(to)}` });
      }
      return { ok: true, id: `fixture-release-${idempotencyKey.slice(-8)}` };
    },
  };

  // Build a request the way the Desk service would: sign the method, path, body digest and
  // request id. `forge` lets a test break exactly one part of that.
  async function request(action, body, forge = {}) {
    const path = forge.path ?? PATHS[action];
    const method = forge.method ?? DESK_RELEASE_ROUTES[PATHS[action]].method;
    const raw = method === "GET" ? "" : JSON.stringify(body ?? {});
    const requestId = `fixture-request-${String(state.serial += 1).padStart(4, "0")}`;
    const iat = Math.floor(state.now / 1000);
    const claims = {
      iss: ISSUER, aud: AUDIENCE, sub: OWNER, iat, exp: iat + 60, jti: `fixture-jti-${state.serial}`,
      act: action, htm: method, htu: PATHS[action], bod: await sha256(raw), rid: requestId, ...forge.claims,
    };
    const token = forge.token !== undefined ? forge.token : await sign(claims, forge.sign);
    const headers = { "x-desk-request-id": requestId };
    if (method !== "GET") headers["content-type"] = "application/json";
    Object.assign(headers, forge.headers);
    if (token) headers.authorization = forge.authorization ?? `DeskAssertion ${token}`;
    for (const name of forge.drop || []) delete headers[name];
    return new Request(`${BASE}${path}${forge.query || ""}`, {
      method, headers, body: method === "GET" ? undefined : (forge.sentBody ?? raw),
    });
  }

  async function call(action, body, forge = {}, options = {}) {
    const res = await handleDeskReleaseOwnerRoute(await request(action, body, forge), forge.env ?? env, {
      now: () => new Date(state.now), deps: forge.deps ?? deps, timeoutMs: 50, ...options,
    });
    return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
  }

  const rows = async (table) => (await sink.env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()).results;
  const confirmOf = (tested) => ({
    confirm: { version: tested.version_digest, receipt: tested.test_receipt, audience_count: tested.audience_count },
  });
  async function reviewed() {
    const review = await call("review", { edition_ref: state.snapshot.edition_ref });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    return review.body;
  }
  async function tested() {
    const review = await reviewed();
    const result = await call("test", { review_id: review.review_id, review_token: review.review_token });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    state.now += 1000;
    return result.body;
  }
  return {
    sink, env, deps, state, request, call, rows, confirmOf, reviewed, tested, providerCalls: () => providerCalls,
  };
}

test("no owner policy means no route, no store access and no audit row", async (t) => {
  const h = await harness(t);
  for (const policy of [
    undefined, "", "not json", "{}",
    JSON.stringify({ ...JSON.parse(POLICY), owner_subject: [OWNER, TEAMMATE] }),
    JSON.stringify({ ...JSON.parse(POLICY), keys: [] }),
    JSON.stringify({ ...JSON.parse(POLICY), keys: [{ kid: "desk-1", jwk: { ...desk.jwk, d: "private" } }] }),
    JSON.stringify({ ...JSON.parse(POLICY), owner_inbox: "not an address" }),
  ]) {
    assert.equal(parseOwnerPolicy(policy), null);
    const res = await h.call("review", { edition_ref: h.state.snapshot.edition_ref }, {
      env: { ...h.env, DESK_OWNER_POLICY: policy },
    });
    assert.equal(res.status, 404);
  }
  assert.equal((await h.rows("desk_release_audit")).length, 0);
  assert.equal(h.sink.inbox().length, 0);
});

test("anonymous, shared-key, header-identity and forged assertions are refused and recorded without an actor", async (t) => {
  const h = await harness(t);
  const body = { edition_ref: h.state.snapshot.edition_ref };
  const now = Math.floor(START / 1000);
  const hmacKey = await crypto.subtle.importKey("raw", encoder.encode("fixture-team-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const unsigned = async (alg) => {
    const head = b64url(JSON.stringify({ alg, typ: ASSERTION_TYPE, kid: "desk-1" }));
    const payload = b64url(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: OWNER, iat: now, exp: now + 60, jti: "forged", act: "review" }));
    const mac = alg === "none" ? new Uint8Array(0) : new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(`${head}.${payload}`)));
    return `${head}.${payload}.${b64url(mac)}`;
  };
  const valid = await sign({ iss: ISSUER, aud: AUDIENCE, sub: OWNER, iat: now, exp: now + 60, jti: "tamper", act: "review" });
  const [head, , signature] = valid.split(".");
  const tampered = `${head}.${b64url(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: OWNER, iat: now, exp: now + 90, jti: "tamper", act: "review" }))}.${signature}`;

  const cases = [
    ["anonymous", { token: "" }, "assertion-missing"],
    ["shared team key as bearer", { token: "x", authorization: "Bearer fixture-team-key" }, "assertion-missing"],
    ["shared team key as assertion", { token: "fixture-team-key" }, "assertion-malformed"],
    ["identity headers", { token: "", headers: {
      "cf-access-authenticated-user-email": OWNER_INBOX, "x-forwarded-user": OWNER, "x-forwarded-email": OWNER_INBOX,
      "x-auth-request-user": OWNER, "x-desk-owner": "true", from: OWNER_INBOX,
    } }, "assertion-missing"],
    ["unsigned", { token: await unsigned("none") }, "assertion-malformed"],
    ["unsigned with a padded signature", { token: `${(await unsigned("none"))}${"A".repeat(86)}` }, "assertion-algorithm"],
    ["shared-secret signature", { token: await unsigned("HS256") }, "assertion-algorithm"],
    ["another key under the trusted key id", { sign: { key: rogue.privateKey } }, "assertion-signature"],
    ["unknown key id", { sign: { key: rogue.privateKey, header: { kid: "desk-2" } } }, "assertion-key-unknown"],
    ["payload edited after signing", { token: tampered }, "assertion-signature"],
    ["wrong issuer", { claims: { iss: "elsewhere.invalid" } }, "assertion-issuer"],
    ["wrong audience", { claims: { aud: "elsewhere.invalid" } }, "assertion-audience"],
    ["expired", { claims: { iat: now - 300, exp: now - 240 } }, "assertion-expired"],
    ["issued in the future", { claims: { iat: now + 600, exp: now + 660 } }, "assertion-not-yet-valid"],
    ["long-lived", { claims: { exp: now + 3600 } }, "assertion-lifetime"],
  ];
  for (const [label, forge, reason] of cases) {
    const res = await h.call("review", body, forge);
    assert.equal(res.status, 401, label);
    assert.equal(res.body.error, reason, label);
  }
  const audit = await h.rows("desk_release_audit");
  assert.equal(audit.length, cases.length);
  assert.ok(audit.every((row) => row.phase === "denial" && row.actor_subject === null && row.action === "review"));
  assert.equal((await h.rows("desk_release_reviews")).length, 0);
  assert.equal(h.sink.inbox().length, 0);
  assert.equal(h.providerCalls(), 0);
});

test("a verified teammate is authenticated but cannot review, test, release or read the private log", async (t) => {
  const h = await harness(t);
  const tested = await h.tested();
  const before = (await h.rows("desk_release_audit")).length;
  const asTeam = { claims: { sub: TEAMMATE } };
  const attempts = [
    ["review", { edition_ref: h.state.snapshot.edition_ref }, asTeam],
    ["test", { review_id: tested.review_id, review_token: "anything" }, asTeam],
    ["release", { review_id: tested.review_id }, { claims: { sub: TEAMMATE, ...h.confirmOf(tested) } }],
    ["audit-read", null, asTeam],
  ];
  for (const [action, body, forge] of attempts) {
    const res = await h.call(action, body, forge);
    assert.equal(res.status, 403, action);
    assert.equal(res.body.error, "not-owner", action);
  }
  const denials = (await h.rows("desk_release_audit")).slice(before);
  assert.deepEqual(denials.map((row) => [row.phase, row.outcome, row.actor_subject]),
    attempts.map(() => ["denial", "not-owner", TEAMMATE]));
  assert.equal(h.sink.inbox().length, 1, "only the owner's own test was delivered");
  assert.equal((await h.rows("desk_release_reviews"))[0].state, "tested");
});

test("cross-site, ambient-credential and re-bound requests are refused", async (t) => {
  const h = await harness(t);
  const body = { edition_ref: h.state.snapshot.edition_ref };
  const cases = [
    [{ headers: { origin: "https://elsewhere.invalid" } }, 403, "cross-site-request"],
    [{ headers: { cookie: "session=fixture" } }, 403, "cross-site-request"],
    [{ headers: { "sec-fetch-site": "cross-site" } }, 403, "cross-site-request"],
    [{ query: "?key=fixture-team-key" }, 403, "cross-site-request"],
    [{ headers: { "content-type": "text/plain" } }, 415, "content-type"],
    [{ drop: ["x-desk-request-id"] }, 400, "request-id"],
    [{ method: "GET" }, 405, "method-not-allowed"],
    // Signed for one body, sent with another.
    [{ sentBody: JSON.stringify({ edition_ref: "weekly-2026-06-22" }) }, 401, "assertion-binding"],
    // Signed for one request id, presented under another.
    [{ headers: { "x-desk-request-id": "fixture-request-other" } }, 401, "assertion-binding"],
    // A review assertion presented to the release route.
    [{ path: PATHS.release }, 401, "assertion-action"],
    [{ claims: { htu: PATHS.test } }, 401, "assertion-binding"],
  ];
  for (const [forge, status, reason] of cases) {
    const res = await h.call("review", body, forge);
    assert.equal(res.status, status, reason);
    assert.equal(res.body.error, reason);
  }
  assert.equal((await h.rows("desk_release_reviews")).length, 0);
  assert.equal(h.sink.inbox().length, 0);
});

test("review, owner-inbox test and confirmed release against the sink leave a verifiable private trail", async (t) => {
  const h = await harness(t);
  const review = await h.reviewed();
  assert.equal(review.audience_count, SUBSCRIBERS.length);
  assert.equal(Date.parse(review.expires_at) - START, REVIEW_TTL_MS);

  // The request may try to name a recipient; only the configured inbox receives.
  const result = await h.call("test", {
    review_id: review.review_id, review_token: review.review_token, to: SUBSCRIBERS[0], email: SUBSCRIBERS[0],
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.outcome, "tested");
  assert.equal(result.body.authorizes_release, false);
  assert.equal(result.cache, "private, no-store");
  const [testMail] = h.sink.inbox();
  assert.equal(h.sink.inbox().length, 1);
  assert.deepEqual(testMail.to, [OWNER_INBOX]);
  assert.equal(testMail.from, h.state.snapshot.sender, "the product sends; the owner only receives");
  assert.equal(testMail.subject, h.state.snapshot.subject);
  assert.equal(testMail.html, h.state.snapshot.html);
  assert.equal(testMail.text, h.state.snapshot.text);

  h.state.now += 1000;
  // A test receipt is not an authorization: the release needs its own signed confirmation.
  const refusals = [
    [{}, "confirmation-mismatch"],
    [{ claims: { confirm: { version: review.version_digest, receipt: result.body.test_receipt, audience_count: 2 } } }, "confirmation-mismatch"],
    [{ claims: { confirm: { version: review.version_digest, receipt: "0".repeat(64), audience_count: 3 } } }, "confirmation-mismatch"],
    [{ claims: { ...h.confirmOf(result.body), iat: Math.floor(START / 1000) - 5, exp: Math.floor(START / 1000) + 55 } }, "confirmation-stale"],
  ];
  for (const [forge, reason] of refusals) {
    const refused = await h.call("release", { review_id: review.review_id }, forge);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, reason);
  }
  assert.equal(h.sink.inbox().length, 1);

  const released = await h.call("release", { review_id: review.review_id }, { claims: h.confirmOf(result.body) });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.outcome, "released");
  assert.deepEqual(h.sink.inbox().slice(1).map((mail) => mail.to[0]).sort(), [...SUBSCRIBERS].sort());
  assert.equal(h.sink.inbox(HELD).length, 0);

  // A second release of the same proof, and a fresh review of the edition, are both refused.
  const again = await h.call("release", { review_id: review.review_id }, { claims: h.confirmOf(result.body) });
  assert.equal(again.body.error, "already-released");
  assert.equal((await h.call("review", { edition_ref: h.state.snapshot.edition_ref })).body.error, "already-released");
  assert.equal(h.sink.inbox().length, 1 + SUBSCRIBERS.length);

  const log = await h.call("audit-read");
  assert.equal(log.status, 200);
  assert.equal(log.body.chain.ok, true);
  const allowed = log.body.events.filter((event) => event.phase !== "denial").map((event) => [event.action, event.phase, event.outcome]);
  assert.deepEqual(allowed, [
    ["review", "intent", "requested"], ["review", "result", "issued"],
    ["test", "intent", "requested"], ["test", "result", "tested"],
    ["release", "intent", "requested"], ["release", "result", "released"],
    ["audit-read", "result", "read"],
  ]);
  for (const event of log.body.events) {
    assert.equal(event.actor_subject, OWNER);
    assert.match(event.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.match(event.request_id, /^fixture-request-\d{4}$/);
    if (event.action !== "audit-read") {
      assert.equal(event.version_digest, review.version_digest);
      assert.equal(event.audience_count, SUBSCRIBERS.length);
    }
  }
  assert.equal(log.body.events.find((e) => e.outcome === "tested").receipt, result.body.test_receipt);
  assert.equal(log.body.events.find((e) => e.outcome === "released").receipt, released.body.release_receipt);

  // Nothing private is stored: no address, content, token or assertion in any table.
  const stored = JSON.stringify([await h.rows("desk_release_audit"), await h.rows("desk_release_reviews"), await h.rows("desk_assertion_nonces")]);
  for (const secret of [OWNER_INBOX, ...SUBSCRIBERS, HELD, OWNER_INBOX.split("@")[1], h.state.snapshot.subject,
    h.state.snapshot.html, h.state.snapshot.sender, review.review_token, "eyJ"]) {
    assert.equal(stored.includes(secret), false);
  }
  assert.equal(h.providerCalls(), 0);
});

test("a replayed assertion, a retried token and a concurrent claim each deliver at most once", async (t) => {
  const h = await harness(t);
  const review = await h.reviewed();
  const body = { review_id: review.review_id, review_token: review.review_token };

  const wrong = await h.call("test", { ...body, review_token: "not-the-token" });
  assert.equal(wrong.body.error, "review-token");

  // Two distinct, valid owner assertions race for the same review.
  const race = await Promise.all([h.call("test", body), h.call("test", body)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  assert.equal(race.find((r) => r.status === 409).body.error, "review-claimed");
  assert.equal(h.sink.inbox().length, 1);

  // A retry of the consumed token is a replay, and the same signed request cannot be sent twice.
  assert.equal((await h.call("test", body)).body.error, "review-claimed");
  const once = await h.request("test", body);
  const twice = once.clone();
  const options = { now: () => new Date(h.state.now), deps: h.deps };
  assert.equal((await (await handleDeskReleaseOwnerRoute(once, h.env, options)).json()).error, "review-claimed");
  const replay = await handleDeskReleaseOwnerRoute(twice, h.env, options);
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).error, "assertion-replayed");
  assert.equal(h.sink.inbox().length, 1);

  h.state.now += 1000;
  const tested = race.find((r) => r.status === 200).body;
  const releases = await Promise.all([1, 2].map(() => h.call("release", { review_id: review.review_id }, { claims: h.confirmOf(tested) })));
  assert.deepEqual(releases.map((r) => r.status).sort(), [200, 409]);
  assert.equal(h.sink.inbox().length, 1 + SUBSCRIBERS.length);
});

test("an expired review authorizes nothing", async (t) => {
  const h = await harness(t);
  const open = await h.reviewed();
  h.state.now += REVIEW_TTL_MS;
  assert.equal((await h.call("test", { review_id: open.review_id, review_token: open.review_token })).body.error, "review-expired");

  const tested = await h.tested();
  h.state.now += REVIEW_TTL_MS;
  assert.equal((await h.call("release", { review_id: tested.review_id }, { claims: h.confirmOf(tested) })).body.error, "review-expired");
  assert.equal((await h.call("release", { review_id: "unknown-review" }, { claims: h.confirmOf(tested) })).body.error, "review-unknown");
  assert.equal(h.sink.inbox().length, 1);
});

test("message, audience, consent, hold and outstanding-delivery drift each stop the test and the release", async (t) => {
  const extra = await recipientHash(fixtureRecipient("reader-late"));
  const drifts = [
    ["message-changed", (s) => { s.subject += " (edited)"; }],
    ["message-changed", (s) => { s.html += "<p>more</p>"; }],
    ["message-changed", (s) => { s.text += " more"; }],
    ["message-changed", (s) => { s.sender = "Other <other@product.fixture.invalid>"; }],
    ["message-changed", (s) => { s.item_ids.pop(); }],
    ["message-changed", (s) => { s.cadence = "daily"; }],
    ["message-changed", (s) => { s.edition_time = "2026-06-16T13:00:00.000Z"; }],
    ["audience-changed", (s) => { s.audience.push(extra); s.consent_hold.push({ recipient_hash: extra, consent: "confirmed", hold: "none" }); }],
    ["audience-changed", (s) => { s.audience.pop(); }],
    ["suppression-drift", (s) => { s.consent_hold.at(-1).hold = "none"; }],
    ["audience-ineligible", (s) => { s.consent_hold[0].hold = "provider-suppression"; }],
    ["audience-ineligible", (s) => { s.consent_hold[0].consent = "withdrawn"; }],
    ["audience-ineligible", (s) => { s.consent_hold.shift(); }],
    ["outstanding-delivery", (s) => { s.outstanding = 1; }],
    ["outstanding-delivery", (s) => { delete s.outstanding; }],
  ];
  for (const [reason, mutate] of drifts) {
    const beforeTest = await harness(t);
    const review = await beforeTest.reviewed();
    mutate(beforeTest.state.snapshot);
    const test1 = await beforeTest.call("test", { review_id: review.review_id, review_token: review.review_token });
    assert.equal(test1.status, 409, reason);
    assert.equal(test1.body.error, reason);
    assert.equal(beforeTest.sink.inbox().length, 0, reason);

    const beforeRelease = await harness(t);
    const tested = await beforeRelease.tested();
    mutate(beforeRelease.state.snapshot);
    const release = await beforeRelease.call("release", { review_id: tested.review_id }, { claims: beforeRelease.confirmOf(tested) });
    assert.equal(release.status, 409, reason);
    assert.equal(release.body.error, reason);
    assert.equal(beforeRelease.sink.inbox().length, 1, reason);
    assert.equal((await beforeRelease.rows("desk_release_reviews"))[0].state, "tested", reason);
  }
});

test("a test that times out, fails or is never proved cannot authorize a release", async (t) => {
  for (const [sendTest, state] of [
    [() => new Promise(() => {}), "test_uncertain"],
    [async () => { throw new Error("connection reset"); }, "test_uncertain"],
    [async () => ({ ok: false }), "test_failed"],
    [async () => ({ ok: true }), "test_failed"],
  ]) {
    const h = await harness(t);
    const review = await h.reviewed();
    const result = await h.call("test", { review_id: review.review_id, review_token: review.review_token }, {
      deps: { ...h.deps, sendTest },
    }, { timeoutMs: 10 });
    assert.equal(result.status, 200);
    assert.equal(result.body.outcome, state);
    assert.equal(result.body.test_receipt, null);
    const release = await h.call("release", { review_id: review.review_id }, {
      claims: { confirm: { version: review.version_digest, receipt: null, audience_count: review.audience_count } },
    });
    assert.equal(release.body.error, "test-not-successful");
    assert.equal(h.sink.inbox().length, 0);
  }

  const h = await harness(t);
  const untested = await h.reviewed();
  const skipped = await h.call("release", { review_id: untested.review_id }, {
    claims: { confirm: { version: untested.version_digest, receipt: "", audience_count: untested.audience_count } },
  });
  assert.equal(skipped.body.error, "test-required");

  // An uncertain subscriber delivery is outstanding: no retry and no second review.
  const tested = await h.tested();
  const hung = await h.call("release", { review_id: tested.review_id }, {
    claims: h.confirmOf(tested), deps: { ...h.deps, releaseEdition: () => new Promise(() => {}) },
  }, { timeoutMs: 10 });
  assert.equal(hung.body.outcome, "release_uncertain");
  assert.equal((await h.call("release", { review_id: tested.review_id }, { claims: h.confirmOf(tested) })).body.error, "outstanding-delivery");
  h.state.now += REVIEW_TTL_MS * 4;
  assert.equal((await h.call("review", { edition_ref: h.state.snapshot.edition_ref })).body.error, "outstanding-delivery");
  assert.equal(h.sink.inbox().length, 1);
});

// Fail the statements that match, the way a stopped process or an unavailable store would.
function failing(match) {
  const control = { armed: true, hits: 0 };
  const wrapDb = (db) => ({
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!match(sql)) return statement;
      const guard = (inner) => ({
        bind: (...args) => guard(inner.bind(...args)),
        first: () => inner.first(),
        all: () => inner.all(),
        async run() {
          control.hits += 1;
          if (control.armed === true || control.armed === control.hits) throw new Error("store stopped");
          return inner.run();
        },
      });
      return guard(statement);
    },
  });
  return { control, wrapDb };
}

test("a crash between the claim and the recorded result leaves the review claimed and unreleasable", async (t) => {
  const { control, wrapDb } = failing((sql) => /SET state = \?, (test_receipt|release_receipt)/.test(sql));
  const h = await harness(t, { wrapDb });
  const review = await h.reviewed();
  const crashed = await h.call("test", { review_id: review.review_id, review_token: review.review_token });
  assert.equal(crashed.status, 503);
  assert.equal((await h.rows("desk_release_reviews"))[0].state, "testing");
  assert.equal((await h.call("test", { review_id: review.review_id, review_token: review.review_token })).body.error, "review-claimed");
  assert.equal((await h.call("release", { review_id: review.review_id }, {
    claims: { confirm: { version: review.version_digest, receipt: "", audience_count: 3 } },
  })).body.error, "test-not-successful");
  assert.equal((await h.call("review", { edition_ref: h.state.snapshot.edition_ref })).body.error, "outstanding-delivery");
  assert.equal(h.sink.inbox().length, 1, "the interrupted test is never repeated");

  // Once the dead review has expired the owner may start over; a crashed release never frees.
  h.state.now += REVIEW_TTL_MS;
  control.armed = false;
  const tested = await h.tested();
  control.armed = true;
  const release = await h.call("release", { review_id: tested.review_id }, { claims: h.confirmOf(tested) });
  assert.equal(release.status, 503);
  assert.equal((await h.rows("desk_release_reviews")).find((r) => r.review_id === tested.review_id).state, "releasing");
  control.armed = false;
  assert.equal((await h.call("release", { review_id: tested.review_id }, { claims: h.confirmOf(tested) })).body.error, "outstanding-delivery");
  h.state.now += REVIEW_TTL_MS * 4;
  assert.equal((await h.call("review", { edition_ref: h.state.snapshot.edition_ref })).body.error, "outstanding-delivery");
  assert.equal(h.sink.inbox().length, 2 + SUBSCRIBERS.length, "no second release copy");
});

test("no audit event, no action", async (t) => {
  const { control, wrapDb } = failing((sql) => sql.includes("INSERT INTO desk_release_audit"));
  const h = await harness(t, { wrapDb });
  const body = { edition_ref: h.state.snapshot.edition_ref };
  assert.equal((await h.call("review", body)).status, 503);
  assert.equal((await h.call("review", body, { token: "" })).status, 503, "an unrecordable denial is still a refusal");
  assert.equal((await h.rows("desk_release_reviews")).length, 0);

  control.armed = false;
  const review = await h.reviewed();
  control.armed = true;
  assert.equal((await h.call("test", { review_id: review.review_id, review_token: review.review_token })).status, 503);
  assert.equal(h.sink.inbox().length, 0, "the intent could not be recorded, so nothing was sent");
  assert.equal((await h.rows("desk_release_reviews"))[0].state, "open");

  // The intent is recorded but the result is not: the test proves nothing.
  control.armed = control.hits + 2;
  assert.equal((await h.call("test", { review_id: review.review_id, review_token: review.review_token })).status, 503);
  assert.equal(h.sink.inbox().length, 1);
  const stuck = (await h.rows("desk_release_reviews"))[0];
  assert.equal(stuck.state, "test_uncertain");
  assert.equal(stuck.test_receipt, null);
  control.armed = false;
  assert.equal((await h.call("release", { review_id: review.review_id }, {
    claims: { confirm: { version: review.version_digest, receipt: "", audience_count: 3 } },
  })).body.error, "test-not-successful");
  assert.equal(h.sink.inbox().length, 1);
});

test("the audit trail is append-only and an edit is detected", async (t) => {
  const h = await harness(t);
  await h.tested();
  const db = h.sink.env.DB;
  await assert.rejects(db.prepare("UPDATE desk_release_audit SET outcome = 'released' WHERE seq = 1").run(), /append-only/);
  await assert.rejects(db.prepare("DELETE FROM desk_release_audit WHERE seq = 1").run(), /append-only/);
  assert.equal((await verifyAuditChain(db)).ok, true);

  // Someone with direct store access removes the guard and rewrites history.
  await db.prepare("DROP TRIGGER desk_release_audit_no_update").run();
  await db.prepare("UPDATE desk_release_audit SET audience_count = 1 WHERE seq = 3").run();
  assert.deepEqual(await verifyAuditChain(db), { ok: false, count: 4, head: null, broken_at: 3 });
  const summary = await (await handleAdminDeskReleaseSummary(
    new Request(`${BASE}/admin/desk/release/summary`, { headers: { authorization: "Bearer fixture-team-key" } }), h.env,
  )).json();
  assert.equal(summary.chain_intact, false);
});

test("teammates read counts only; the private log needs the owner", async (t) => {
  const h = await harness(t);
  const tested = await h.tested();
  await h.call("release", { review_id: tested.review_id }, { claims: { sub: TEAMMATE, ...h.confirmOf(tested) } });
  const summaryRequest = (headers = {}, init = {}) => new Request(`${BASE}/admin/desk/release/summary`, { headers, ...init });
  const team = { authorization: "Bearer fixture-team-key" };

  assert.equal((await handleAdminDeskReleaseSummary(summaryRequest(), h.env)).status, 401);
  assert.equal((await handleAdminDeskReleaseSummary(summaryRequest(team), { ...h.env, ADMIN_KEY: "" })).status, 404);
  assert.equal((await handleAdminDeskReleaseSummary(summaryRequest(team, { method: "POST" }), h.env)).status, 405);
  const res = await handleAdminDeskReleaseSummary(summaryRequest(team), h.env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  const text = await res.text();
  const summary = JSON.parse(text);
  assert.equal(summary.view, "team-summary");
  assert.equal(summary.chain_intact, true);
  assert.deepEqual(summary.reviews, [{ state: "tested", count: 1 }]);
  assert.ok(summary.decisions.some((d) => d.action === "release" && d.phase === "denial" && d.outcome === "not-owner" && d.count === 1));
  for (const row of await h.rows("desk_release_audit")) {
    for (const value of [row.actor_subject, row.request_id, row.receipt, row.version_digest, row.review_id, row.event_hash]) {
      if (value) assert.equal(text.includes(value), false);
    }
  }
  assert.equal(await h.rows("desk_release_audit").then((r) => r.length), summary.event_count, "reading the summary writes nothing");

  // The shared key opens the summary and nothing else.
  for (const forge of [{ token: "x", authorization: "Bearer fixture-team-key" }, { token: "" }]) {
    assert.equal((await h.call("audit-read", null, forge)).status, 401);
  }
});

test("the deployed routes verify the owner and still refuse to act", async (t) => {
  const h = await harness(t);
  const direct = async (action, body, forge) => {
    const res = await worker.fetch(await h.request(action, body, forge), h.env, { waitUntil() {} });
    return { status: res.status, body: await res.json() };
  };
  // Assertions are minted at the real clock here because the route owns its own time.
  h.state.now = Date.now();
  const review = await h.reviewed();
  const attempts = [
    ["review", { edition_ref: h.state.snapshot.edition_ref }],
    ["test", { review_id: review.review_id, review_token: review.review_token }],
    ["release", { review_id: review.review_id }],
  ];
  for (const [action, body] of attempts) {
    const res = await direct(action, body);
    assert.equal(res.status, 409, action);
    assert.equal(res.body.error, "not-activated", action);
    assert.equal((await direct(action, body, { token: "" })).status, 401, action);
    assert.equal((await direct(action, body, { claims: { sub: TEAMMATE } })).status, 403, action);
  }
  assert.equal((await direct("audit-read")).status, 200);
  assert.equal((await direct("review", attempts[0][1], { env: null, query: "?key=fixture-team-key" })).status, 403);

  const summary = await worker.fetch(new Request(`${BASE}/admin/desk/release/summary`, {
    headers: { authorization: "Bearer fixture-team-key" },
  }), h.env, { waitUntil() {} });
  assert.equal(summary.status, 200);
  assert.equal((await h.rows("desk_release_reviews"))[0].state, "open");
  assert.equal(h.sink.inbox().length, 0);
  assert.equal(h.providerCalls(), 0);
});

test("the legacy test route cannot deliver on a shared key", async (t) => {
  const h = await harness(t);
  const legacy = (body, key = "fixture-team-key") => handleAdminDigestSendTest(new Request(`${BASE}/admin/digest-send-test?key=${key}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), { ...h.env, ANALYTICS_DEV_KEY: "fixture-probe-key" });
  for (const key of ["fixture-team-key", "fixture-probe-key"]) {
    const res = await legacy({ email: OWNER_INBOX, live: true }, key);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "owner-authorization-required");
  }
  assert.equal((await legacy({ email: OWNER_INBOX, live: true }, "wrong")).status, 401);
  const audit = await h.rows("desk_release_audit");
  assert.deepEqual(audit.map((row) => [row.action, row.phase, row.outcome, row.actor_subject]), [
    ["legacy-test", "denial", "owner-authorization-required", null],
    ["legacy-test", "denial", "owner-authorization-required", null],
  ]);
  assert.equal(JSON.stringify(audit).includes(OWNER_INBOX), false);
  assert.equal(h.sink.inbox().length, 0);
  assert.equal(h.providerCalls(), 0);
});
