/**
 * Authenticated PIN-family verify desk (schema-only contract reader).
 * verify: node --test worker/test/pin_family_verify.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { handleAdminPinFamilyVerify } from "../src/admin.mjs";
import {
  PIN_FAMILY_VERIFY_VERSION,
  appendPinFamilyVerdict,
  findReviewPair,
  pinFamilyReviewPayload,
  pinFamilyVerdictInput,
  readPinFamilyVerdicts,
  renderPinFamilyVerifyPage,
} from "../src/lib/pin_family_verify.mjs";

function d1(sqlite) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...args) {
          return {
            async all() { return { results: statement.all(...args) }; },
            async run() { return statement.run(...args); },
          };
        },
      };
    },
  };
}

function fixtureEnv() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0024_pin_family_verify.sql", import.meta.url), "utf8"));
  return { sqlite, env: { ADMIN_KEY: "secret", DB: d1(sqlite) } };
}

const SAMPLE_REVIEW = {
  version: PIN_FAMILY_VERIFY_VERSION,
  metrics: {
    pin_family_id_mismatches: 2,
    auto_related_instrument: 1,
    needs_review: 1,
  },
  pairs: [
    {
      pair_id: "pf:CT1-850-20250001::CT1-850-20250002",
      identity_class: "needs_review",
      rule: "different_contract_id_shared_pin",
      rationale: "Distinct contract IDs on shared PIN family.",
      evidence: {
        pin: "85025B0001",
        join_method: "pin_epin_exact",
        vendor_same: false,
        amount_ratio: 0.45,
        term_gap_days: 12,
        checkbook: { contract_id: "CT1-850-20250001", vendor: "DTN LLC", agency: "DDC", current: 100000 },
        passport: { contract_id: "CT1-850-20250002", vendor: "OTHER VENDOR INC", agency: "DDC", current: 45000 },
      },
    },
    {
      pair_id: "pf:MMA1-850-20250010::CT1-850-20250011",
      identity_class: "related_instrument",
      rule: "master_and_task_order",
      rationale: "Master agreement and task order.",
      evidence: {
        pin: "85025B0010",
        join_method: "pin_epin_exact",
        vendor_same: true,
        amount_ratio: 0.1,
        term_gap_days: 0,
        checkbook: { contract_id: "MMA1-850-20250010", vendor: "WSP USA INC", agency: "DDC", current: 1000000 },
        passport: { contract_id: "CT1-850-20250011", vendor: "WSP USA INC", agency: "DDC", current: 100000 },
      },
    },
  ],
};

const jsonRequest = (url, method = "GET", body) => new Request(url, {
  method,
  headers: { accept: "application/json", "content-type": "application/json" },
  body: body ? JSON.stringify(body) : undefined,
});

test("verdict input accepts one-click aliases and rejects unknown decisions", () => {
  assert.equal(pinFamilyVerdictInput({
    pair_id: "pf:a::b", actor: "captain", decision: "same",
  }).decision, "same_contract");
  assert.equal(pinFamilyVerdictInput({
    pair_id: "pf:a::b", actor: "captain", decision: "related",
  }).decision, "related_instrument");
  assert.equal(pinFamilyVerdictInput({
    pair_id: "pf:a::b", actor: "captain", decision: "merge",
  }).error, "invalid-decision");
});

test("GET /admin/pin-family-verify enforces auth and returns valid empty schema by default", async () => {
  const { env } = fixtureEnv();
  assert.equal(
    (await handleAdminPinFamilyVerify(jsonRequest("https://w/admin/pin-family-verify"), {})).status,
    404,
  );
  assert.equal(
    (await handleAdminPinFamilyVerify(jsonRequest("https://w/admin/pin-family-verify?key=nope"), env)).status,
    401,
  );
  const res = await handleAdminPinFamilyVerify(
    jsonRequest("https://w/admin/pin-family-verify?key=secret"),
    env,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.version, PIN_FAMILY_VERIFY_VERSION);
  assert.equal(body.count, 0);
  assert.deepEqual(body.pairs, []);
});

test("review contract filters ambiguous pairs, appends verdicts, and renders desk HTML", async () => {
  const { env } = fixtureEnv();
  const payload = pinFamilyReviewPayload(SAMPLE_REVIEW, []);
  assert.equal(payload.count, 1);
  assert.equal(payload.pairs[0].identity_class, "needs_review");

  const pair = findReviewPair(SAMPLE_REVIEW, payload.pairs[0].pair_id);
  assert.ok(pair);
  const saved = await appendPinFamilyVerdict(env.DB, pair, {
    pair_id: pair.pair_id,
    actor: "captain",
    decision: "related_instrument",
    note: "Distinct vendors; shared PIN is a sibling or collision.",
  });
  assert.equal(saved.pair_id, pair.pair_id);
  assert.equal(saved.decision, "related_instrument");

  const verdicts = await readPinFamilyVerdicts(env.DB, [pair.pair_id]);
  assert.equal(verdicts.length, 1);

  const page = renderPinFamilyVerifyPage(SAMPLE_REVIEW, { [pair.pair_id]: verdicts });
  assert.match(page, /PIN-family contract verify/);
  assert.match(page, /Same contract/);
  assert.match(page, /Related instrument/);
  assert.match(page, /DTN LLC/);
  assert.doesNotMatch(page, /WSP USA INC/);
});
