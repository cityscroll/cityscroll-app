import assert from "node:assert/strict";
import test from "node:test";

import { withPinnedClock } from "../../test/helpers/test_clock.mjs";
import { runAlerts } from "../src/alerts.mjs";
import { handleSubscribe } from "../src/subscribe.mjs";
import worker from "../src/worker.mjs";
import { createMailSink, linksIn } from "./helpers/mail_sink.mjs";
import { fixtureRecipient } from "./helpers/mail_recipient.mjs";

function memoryKV() {
  const values = new Map();
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix = "" } = {}) {
      return {
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

test("a new watch receives a welcome and one matching digest before unsubscribing", async (t) => {
  const sink = createMailSink({
    migrations: [
      "0018_digest_outbox",
      "0030_digest_outbox_query_revision",
      "0036_recipient_delivery_trust",
      "0038_operator_recipient_holds",
      "0039_enrollment_instrumentation",
    ].map((name) => new URL(`../migrations/${name}.sql`, import.meta.url)),
  });
  t.after(sink.close);
  const email = fixtureRecipient("watch");
  const base = "http://localhost:8787";
  const agency = "Department of Transportation";
  const notice = {
    request_id: "20260804001",
    start_date: "2026-08-04T00:00:00.000",
    agency_name: agency,
    short_title: "Commercial curb-use rule",
    section_name: "Agency Rules",
    additional_description_1: "Proposed curb-use requirements.",
  };
  let unexpectedFetches = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (new URL(url).hostname === "data.cityofnewyork.us") return Response.json([notice]);
    unexpectedFetches++;
    throw new Error("Unexpected network request");
  });
  const env = {
    ...sink.env,
    ALERTS_LIVE: "true",
    ALERT_STATE: memoryKV(),
    SUBS: memoryKV(),
    ALERTS_FROM: "CityScroll <sender@example.test>",
    CONFIRM_BASE: base,
    TOKEN_SECRET: "mail-scenario-signing-fixture",
  };

  await withPinnedClock("2026-08-03T13:00:00Z", async () => {
    const response = await handleSubscribe(new Request(`${base}/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, lens: "rules", filter: { agency }, freq: "daily" }),
    }), env, { verifyTurnstile: async () => ({ ok: true }) });
    const enrolled = await response.json();
    assert.equal(response.status, 200, JSON.stringify(enrolled));
    assert.ok(await env.SUBS.get(enrolled.key));

    const welcome = sink.last(email);
    assert.deepEqual(sink.inbox(email).map((mail) => mail.kind), ["welcome"]);
    assert.match(welcome.html, /Department of Transportation/);
    assert.match(welcome.html, /rules/i);
    assert.match(welcome.idempotency_key, /^welcome:/);
    const links = linksIn(welcome);
    const manage = links.find((link) => link.pathname === "/prefs");
    const unsubscribe = links.find((link) => link.pathname === "/unsubscribe");
    assert.ok(manage?.searchParams.has("token"));
    assert.ok(unsubscribe?.searchParams.has("token"));
    const preferences = await worker.fetch(new Request(manage), env);
    assert.equal(preferences.status, 200);
    assert.match(await preferences.text(), /Department of Transportation/);

    const now = "2026-08-04T13:00:00Z";
    const options = {
      now,
      skipForecastingPipelines: true,
      persist: false,
      shadowHoldState: { delivery_policy: "ALL_DIGESTS_ELIGIBLE" },
    };
    const first = await runAlerts(env, [], options);
    assert.equal(first.sentThisRun, 1, JSON.stringify(first.results));
    const digest = sink.last(email);
    assert.deepEqual(sink.inbox(email).map((mail) => mail.kind), ["welcome", "digest"]);
    assert.equal(digest.html.split(notice.short_title).length - 1, 1);

    const removed = await worker.fetch(new Request(unsubscribe), env);
    assert.equal(removed.status, 200);
    assert.equal(await env.SUBS.get(enrolled.key), null);
    const next = await runAlerts(env, [], { ...options, now: "2026-08-05T13:00:00Z" });
    assert.equal(next.sentThisRun, 0);
    assert.deepEqual(sink.inbox(email).map((mail) => mail.kind), ["welcome", "digest"]);
    assert.equal(unexpectedFetches, 0);
  });
});
