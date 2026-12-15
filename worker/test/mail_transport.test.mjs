import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { deliverMail } from "../src/lib/mail_transport.mjs";
import worker from "../src/worker.mjs";
import { createMailSink } from "./helpers/mail_sink.mjs";

test("only the mail transport names the provider API host", () => {
  const src = new URL("../src/", import.meta.url);
  const sources = readdirSync(src, { recursive: true }).filter((path) => /\.[cm]?js$/.test(path));
  const matching = sources.filter((path) => readFileSync(new URL(path, src), "utf8").includes("api.resend.com"));
  assert.deepEqual(matching.sort(), ["lib/mail_transport.mjs"]);
});

test("the sink retains the newest 200 messages and serves JSON and rendered previews", async (t) => {
  const sink = createMailSink();
  t.after(sink.close);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network request"); });
  const env = sink.env;
  const read = (path, settings = env) => worker.fetch(new Request(`http://localhost:8787${path}`), settings);
  const message = {
    from: "sender@example.invalid",
    to: ["watch@example.invalid", "other@example.invalid"],
    reply_to: "reply@example.invalid",
    subject: "First",
    html: "<p>Captured preview</p>",
    text: "Captured preview",
    headers: { "X-Example": "fixture" },
  };
  const first = await (await deliverMail(env, message, { kind: "welcome", idempotencyKey: "fixture-key" })).json();
  const replay = await (await deliverMail(env, message, { kind: "welcome", idempotencyKey: "fixture-key" })).json();
  assert.deepEqual(replay, first);
  assert.equal(sink.inbox().length, 1);
  const detail = await read(`/__mail/${first.id}`);
  assert.equal(detail.headers.get("cache-control"), "private, no-store");
  const { created_at: createdAt, ...captured } = await detail.json();
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  assert.deepEqual(captured, { ...message, id: first.id, kind: "welcome", idempotency_key: "fixture-key" });

  const preview = await read(`/__mail/${first.id}?format=html`);
  assert.match(preview.headers.get("content-type"), /^text\/html/);
  assert.match(preview.headers.get("content-security-policy"), /\bsandbox\b/);
  assert.equal(await preview.text(), message.html);
  assert.equal((await read("/__mail", { MAIL_TRANSPORT: "provider" })).status, 404);

  for (let index = 1; index <= 201; index++) {
    await deliverMail(env, { ...message, subject: `Message ${index}` }, { kind: "digest" });
  }
  const inbox = await (await read("/__mail")).json();
  assert.equal(inbox.length, 200);
  assert.equal(sink.inbox().length, 200);
  assert.equal(inbox[0].subject, "Message 201");
  assert.equal(inbox.at(-1).subject, "Message 2");
  assert.equal((await read(`/__mail/${first.id}`)).status, 404);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a production sink setting emits one finding, falls back to the provider, and hides both reads", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "accepted" }));
  const warn = t.mock.method(console, "warn", () => {});
  const production = (marker) => ({
    ANALYTICS_ENVIRONMENT: marker,
    MAIL_TRANSPORT: "sink",
    RESEND_API_KEY: "provider-fixture",
    get DB() { assert.fail("production must not access the mail sink DB"); },
  });
  const message = { from: "sender@example.invalid", to: "watch@example.invalid", subject: "Welcome", html: "<p>Welcome</p>" };
  const options = { kind: "welcome", idempotencyKey: "fixture-key" };
  const api = new Request("https://api.cityscroll.org/subscribe");
  for (const [settings, request] of [[production(), api], [production("production"), undefined]]) {
    assert.deepEqual(await (await deliverMail(settings, message, { ...options, request })).json(), { id: "accepted" });
  }
  const expected = ["https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer provider-fixture",
      "Idempotency-Key": "fixture-key",
    },
    body: JSON.stringify(message),
  }];
  assert.deepEqual(fetch.mock.calls.map((call) => call.arguments), [expected, expected]);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ["mail_transport: MAIL_TRANSPORT=sink ignored on a production surface"],
  ]);

  for (const [origin, settings] of [["https://api.cityscroll.org", production()], ["https://cityscroll.org", production("production")]]) {
    for (const path of ["/__mail", "/__mail/aaaaaaaa-0000-0000-0000-000000000000?format=html"]) {
      assert.equal((await worker.fetch(new Request(origin + path), settings)).status, 404);
    }
  }
});
