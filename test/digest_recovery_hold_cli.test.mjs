import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { test } from "node:test";

import {
  OWNER_POLICY_SCHEMA,
  parseOwnerPolicy,
  verifyOwnerAssertion,
} from "../worker/src/lib/desk_release_authorization.mjs";
import {
  RELEASE_ACTION,
  RELEASE_ROUTE,
  runRecoveryHoldCli,
  signDeskAssertion,
} from "../tools/digest_recovery_hold.mjs";

const NOW = new Date("2026-12-22T19:45:00.000Z");
const ISSUER = "https://desk.example.invalid";
const AUDIENCE = "https://api.example.invalid";
const OWNER = "owner:fixture";
const KID = "desk-fixture-1";
const DECISION_ID = "2026-12-02:HOLD_ALL_DARK_PERIOD";

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

async function makeKeyFixture() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const privateJwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  const fullPub = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const publicJwk = { kty: fullPub.kty, crv: fullPub.crv, x: fullPub.x, y: fullPub.y };
  const policyDoc = {
    schema: OWNER_POLICY_SCHEMA,
    issuer: ISSUER,
    audience: AUDIENCE,
    owner_subject: OWNER,
    owner_inbox: "owner@example.invalid",
    keys: [{ kid: KID, jwk: publicJwk }],
  };
  return { signingKeyDoc: { kid: KID, jwk: privateJwk }, policyDoc };
}

function jsonResp(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("signDeskAssertion produces an ES256 JWS verified by worker verifyOwnerAssertion", async () => {
  const { signingKeyDoc, policyDoc } = await makeKeyFixture();
  const rawBody = JSON.stringify({ decision_id: DECISION_ID, choice: "no_catch_up" });
  const requestId = "desk-rel-test-0001";
  const token = await signDeskAssertion({
    privateJwk: signingKeyDoc.jwk,
    kid: KID,
    issuer: ISSUER,
    audience: AUDIENCE,
    ownerSubject: OWNER,
    action: RELEASE_ACTION,
    method: "POST",
    path: RELEASE_ROUTE,
    rawBody,
    requestId,
    now: NOW,
  });
  const parsedPolicy = parseOwnerPolicy(policyDoc);
  assert.ok(parsedPolicy);
  const verdict = await verifyOwnerAssertion({
    token,
    policy: parsedPolicy,
    now: NOW,
    expect: {
      action: RELEASE_ACTION,
      method: "POST",
      path: RELEASE_ROUTE,
      bodyDigest: sha256(rawBody),
      requestId,
    },
  });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.subject, OWNER);
});

test("dry-run returns no_pending_hold cleanly with zero POST calls", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method || "GET" });
    return jsonResp(200, {
      hold: { pending_catch_up_status: "absent", delivery_policy: "ALL_DIGESTS_ELIGIBLE", source_status: "READY" },
    });
  };
  const res = await runRecoveryHoldCli({
    apiOrigin: AUDIENCE,
    adminKey: "fixture-admin-key",
    fetchImpl,
    now: () => NOW,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "no_pending_hold");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});

test("dry-run isolates genuine rows from quarantined spam and makes zero mutating calls", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url.endsWith("/admin/digest-shadow")) {
      return jsonResp(503, {
        hold: {
          pending_catch_up_status: "pending",
          recovery_of: { decision_id: DECISION_ID },
        },
      });
    }
    if (url.endsWith("/admin/owed-backlog")) {
      return jsonResp(200, {
        hold_metadata_available: true,
        subscribers: [
          { subscriber_id: "subscriber:gen-1", subscriber_label: "g1@example.com", owed_count: 5, oldest_owed_at: "2026-10-05T13:00:00.000Z", quarantined: false },
          { subscriber_id: "subscriber:spam-1", subscriber_label: "spam@example.com", owed_count: 200, oldest_owed_at: "2026-09-01T00:00:00.000Z", quarantined: true },
        ],
      });
    }
    if (url.endsWith("/admin/owed-cancel")) {
      assert.equal(body.dryRun, true);
      assert.deepEqual(body.subscriberIds, ["subscriber:gen-1"]);
      return jsonResp(200, { matched: 5, cancelled: 0 });
    }
    throw new Error(`unexpected call ${method} ${url}`);
  };

  const res = await runRecoveryHoldCli({
    apiOrigin: AUDIENCE,
    adminKey: "fixture-admin-key",
    fetchImpl,
    now: () => NOW,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "dry_run");
  assert.equal(res.eligible_owed_subscribers, 1);
  assert.equal(res.eligible_owed_matched, 5);
  assert.equal(res.quarantined_subscribers_excluded, 1);
  assert.equal(res.quarantined_owed_excluded, 200);
  assert.equal(res.first_owed_at_from, "2026-10-05T13:00:00.000Z");
  assert.equal(calls.some((c) => c.url.endsWith(RELEASE_ROUTE)), false);
});

test("apply refuses without matching --confirm decision_id", async () => {
  const fetchImpl = async () => jsonResp(503, {
    hold: { pending_catch_up_status: "pending", recovery_of: { decision_id: DECISION_ID } },
  });
  const missing = await runRecoveryHoldCli({
    apiOrigin: AUDIENCE, adminKey: "fixture-admin-key", apply: true, fetchImpl, now: () => NOW,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "missing_confirm");

  const mismatch = await runRecoveryHoldCli({
    apiOrigin: AUDIENCE, adminKey: "fixture-admin-key", apply: true, confirm: "wrong-id", fetchImpl, now: () => NOW,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "decision_mismatch");
});

test("apply chunks >50 eligible subscribers, signs DeskAssertion, clears marker, and verifies post-state", async () => {
  const { signingKeyDoc, policyDoc } = await makeKeyFixture();
  const parsedPolicy = parseOwnerPolicy(policyDoc);
  const subs = Array.from({ length: 55 }, (_, i) => ({
    subscriber_id: `subscriber:g-${String(i).padStart(2, "0")}`,
    subscriber_label: `g${i}@example.com`,
    owed_count: 2,
    oldest_owed_at: "2026-10-05T13:00:00.000Z",
    quarantined: false,
  }));
  let cleared = false;
  let cancelCalls = 0;
  let releaseVerified = false;

  const fetchImpl = async (url, init) => {
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url.endsWith("/admin/digest-shadow")) {
      return cleared
        ? jsonResp(200, { hold: { pending_catch_up_status: "absent", delivery_policy: "ALL_DIGESTS_ELIGIBLE" } })
        : jsonResp(503, { hold: { pending_catch_up_status: "pending", recovery_of: { decision_id: DECISION_ID } } });
    }
    if (url.endsWith("/admin/owed-backlog")) {
      return jsonResp(200, { hold_metadata_available: true, subscribers: subs });
    }
    if (url.endsWith("/admin/owed-cancel")) {
      assert.ok(body.subscriberIds.length <= 50);
      if (body.dryRun) {
        return jsonResp(200, { matched: body.subscriberIds.length * 2, cancelled: 0 });
      }
      cancelCalls += 1;
      return jsonResp(200, { matched: body.subscriberIds.length * 2, cancelled: body.subscriberIds.length * 2 });
    }
    if (url.endsWith(RELEASE_ROUTE)) {
      const auth = init.headers.Authorization || "";
      assert.ok(auth.startsWith("DeskAssertion "));
      const token = auth.slice("DeskAssertion ".length);
      const verdict = await verifyOwnerAssertion({
        token,
        policy: parsedPolicy,
        now: NOW,
        expect: {
          action: RELEASE_ACTION,
          method: "POST",
          path: RELEASE_ROUTE,
          bodyDigest: sha256(init.body),
          requestId: init.headers["X-Desk-Request-Id"],
        },
      });
      assert.equal(verdict.ok, true);
      assert.equal(body.decision_id, DECISION_ID);
      assert.equal(body.choice, "no_catch_up");
      assert.equal(body.owed_cancel.subscriberIds.length, 5);
      assert.equal(body.owed_cancel.reviewed_matched, 10);
      cleared = true;
      releaseVerified = true;
      return jsonResp(200, {
        marker: "cleared",
        owed_cancel: { matched: 10, cancelled: 10, receipt: "r".repeat(64) },
        audit_head: "a".repeat(64),
        request_id: init.headers["X-Desk-Request-Id"],
      });
    }
    if (url.endsWith("/admin/desk/release/summary")) {
      return jsonResp(200, { chain_intact: true, event_count: 2 });
    }
    throw new Error(`unexpected call ${method} ${url}`);
  };

  const res = await runRecoveryHoldCli({
    apiOrigin: AUDIENCE,
    adminKey: "fixture-admin-key",
    signingKeyDoc,
    policyDoc,
    choice: "no_catch_up",
    apply: true,
    confirm: DECISION_ID,
    fetchImpl,
    now: () => NOW,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.status, "released");
  assert.equal(cancelCalls, 1);
  assert.equal(res.pre_cancelled, 100);
  assert.equal(res.release_cancelled, 10);
  assert.equal(res.total_cancelled, 110);
  assert.equal(releaseVerified, true);
  assert.equal(res.audit_chain_intact, true);
  assert.equal(res.after_pending_status, "absent");
  assert.equal(JSON.stringify(res).includes(signingKeyDoc.jwk.d), false);
});
