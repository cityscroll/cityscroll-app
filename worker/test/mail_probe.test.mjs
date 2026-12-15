import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/worker.mjs";
import { readMailProbes } from "../src/lib/mail_probe_state.mjs";
import { createMailSink } from "./helpers/mail_sink.mjs";
import { mailWatchdogSnapshot } from "../src/reliability_watchdogs.mjs";

const ADDRESS = "mail-probe@cityscroll.org";
const START = Date.parse("2026-12-01T13:00:00.000Z");
const DAY = 86_400_000;

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const sink = createMailSink({ migrations: [new URL("../migrations/0043_mail_probes.sql", import.meta.url)] });
  t.after(sink.close);
  const receipts = [];
  let subscriptionReads = 0;
  t.after(() => assert.equal(subscriptionReads, 0));
  const env = {
    DB: sink.env.DB, MAIL_PROBE_ADDRESS: ADDRESS, ALERTS_LIVE: "true",
    ALERTS_FROM: "alerts@cityscroll.org", RESEND_API_KEY: "fixture",
    ALERT_STATE: { async put(key, value) { receipts.push([key, JSON.parse(value)]); } },
    get SUBS() { subscriptionReads++; assert.fail("probes must never access subscriptions"); },
  };
  const sent = [];
  const provider = t.mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ id: "accepted" });
  });
  // Stub the separate subscriber and acquisition jobs. Exercise
  // the real scheduled dispatch, transport, email handler, parser and SQL.
  t.mock.method(worker, "runScheduled", async () => {});
  async function invoke(handler, input) {
    const pending = [];
    await handler(input, env, { waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending);
  }
  return {
    env, sent, receipts, provider,
    schedule: (overrides = {}) => invoke(worker.scheduled, {
      cron: "0 13 * * *", scheduledTime: START, ...overrides,
    }),
    receive: (message) => invoke(worker.email, message),
    read: () => readMailProbes(env),
    snapshot: () => mailWatchdogSnapshot(env),
  };
}

function inbound(message, checks = "spf=pass smtp.mailfrom=example.org; DKIM=pass; dmarc=pass") {
  const raw = [
    `Subject: ${message.subject}`,
    `X-Mail-Probe-Id: ${message.headers["X-Mail-Probe-Id"]}`,
    "Authentication-Results: receiver.example;",
    `  ${checks}`,
    "Authentication-Results: previous.example; spf=fail; dkim=fail; dmarc=fail",
    "Content-Type: text/html; charset=utf-8",
    "", message.html,
  ].join("\r\n");
  return { to: ADDRESS, headers: new Headers(message.headers), raw: new Response(raw).body };
}

test("before the first delivery, an unrouted mailbox is informational", async () => {
  const snapshot = await mailWatchdogSnapshot({
    MAIL_PROBE_ADDRESS: ADDRESS, ALERTS_LIVE: "true",
    DB: { prepare: () => ({ all: async () => ({ results: [] }) }) },
  }, { now: new Date(START) });
  assert.equal(snapshot.delivery?.status, "not routed yet");
  assert.deepEqual(snapshot.findings, []);
});

test("only the live delivery window sends one welcome and one fixed notice, even on replay", async (t) => {
  const { env, schedule, sent, provider } = fixture(t);
  for (const cron of ["0 8 * * *", "0 10 * * *", "0 12 * * *"]) await schedule({ cron });
  await schedule({ costProbe: true });
  for (const flag of [undefined, "false", "TRUE", true]) {
    env.ALERTS_LIVE = flag;
    await schedule();
  }
  env.ALERTS_LIVE = "true";
  for (const address of [undefined, "", "probe@cityscroll.org.example.net"]) {
    env.MAIL_PROBE_ADDRESS = address;
    await schedule();
  }
  assert.equal(provider.mock.callCount(), 0);
  env.MAIL_PROBE_ADDRESS = ADDRESS;
  await Promise.all([schedule(), schedule()]);
  assert.equal(provider.mock.callCount(), 2);
  const ids = new Set();
  for (const message of sent) {
    assert.equal(message.to, ADDRESS);
    assert.equal(message.from, env.ALERTS_FROM);
    assert.match(message.subject, /^\[probe\]/);
    const id = message.headers["X-Mail-Probe-Id"];
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.ok(message.html.includes(id));
    ids.add(id);
  }
  assert.equal(ids.size, 2);
  assert.match(sent[0].html, /Your watch is active/);
  assert.match(sent[1].html, /Sample library renovation/);
  assert.equal(sent[1].html.match(/data-digest-item="1"/g).length, 1);
});

test("a rejected welcome cannot cancel the digest or trigger a duplicate on replay", async (t) => {
  const { provider, schedule, sent, receive, snapshot } = fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  provider.mock.mockImplementationOnce(async () => new Response("rejected", { status: 403 }));
  await schedule();
  await schedule();
  assert.equal(provider.mock.callCount(), 2);
  assert.equal(sent.length, 1);
  assert.match(sent[0].html, /Sample library renovation/);
  assert.equal(errors.mock.callCount(), 1);
  assert.match(errors.mock.calls[0].arguments.join(" "), /failed for welcome/);
  await receive(inbound(sent[0]));
  t.mock.timers.setTime(START + DAY);
  assert.equal((await snapshot()).delivery.welcome.status, "late");
});

test("only the issued mailbox and a single unexpired id permit parsing", async (t) => {
  const { schedule, sent, receive, receipts, read, snapshot } = fixture(t);
  await schedule();
  let bodyReads = 0;
  const unparsed = (to, id) => ({
    to, headers: new Headers({ "X-Mail-Probe-Id": id }),
    get raw() { bodyReads++; assert.fail("unmatched mail must keep its body private"); },
  });
  const id = sent[0].headers["X-Mail-Probe-Id"];
  await receive(unparsed("subscribe@cityscroll.org", id));
  await receive(unparsed(ADDRESS, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
  t.mock.timers.setTime(START + 2 * DAY + 1);
  await receive(unparsed(ADDRESS, id));
  assert.deepEqual(await read(), []);
  assert.equal(bodyReads, 0);
  assert.equal(receipts.length, 3);
  for (const [key, value] of receipts) {
    assert.equal(key, "ops:mail:inbound:latest");
    assert.equal(value.disposition, "retired");
  }
  const never = await snapshot();
  assert.equal(never.delivery.status, "not routed yet");
  assert.deepEqual(never.findings, []);
});

test("received mail keeps the delivered subject, HTML and first hop checks private", async (t) => {
  const { schedule, sent, receive, read, receipts, snapshot } = fixture(t);
  await schedule();
  t.mock.timers.setTime(START + 7500);
  const message = { ...sent[0], subject: "Delivered welcome", html: "<b>Received copy</b>\n" };
  await receive(inbound(message));
  await receive(inbound({ ...message, html: "duplicate" }));
  assert.equal(receipts.length, 1);
  assert.deepEqual((await read()).map((row) => ({ ...row })), [{
    probe_id: message.headers["X-Mail-Probe-Id"], kind: "welcome",
    sent_at: "2026-12-01T13:00:00.000Z", received_at: "2026-12-01T13:00:07.500Z",
    transit_seconds: 7.5, spf: "pass", dkim: "pass", dmarc: "pass",
    subject: message.subject, html: message.html,
  }]);
  await receive(inbound(sent[1]));
  const fresh = await snapshot();
  assert.equal(fresh.ok, true);
  assert.equal(fresh.delivery.welcome.status, "fresh");
  assert.equal(fresh.delivery.welcome.last_received.transit_seconds, 7.5);
  assert.equal(fresh.delivery.digest.last_received.dkim, "pass");
  assert.doesNotMatch(JSON.stringify(fresh), /Delivered welcome|Received copy|Sample library/);
});

test("a newer pending pair cannot conceal a missing delivery or failed sender checks", async (t) => {
  const { schedule, sent, receive, snapshot } = fixture(t);
  await schedule();
  await receive(inbound(sent[0], "spf=softfail; dkim=fail; dmarc=fail"));
  const failed = await snapshot();
  assert.equal(failed.ok, false);
  assert.equal(failed.delivery.welcome.status, "failed check");
  assert.equal(failed.delivery.digest.status, "pending");
  assert.match(failed.findings.join(" "), /welcome failed spf, dkim, dmarc/);
  t.mock.timers.setTime(START + DAY);
  await schedule({ scheduledTime: START + DAY });
  const late = await snapshot();
  assert.equal(late.delivery.digest.status, "late");
  assert.match(late.findings.join(" "), /digest missed/);
  assert.equal(late.findings.length, 2);
  t.mock.timers.setTime(START + DAY + 1000);
  await receive(inbound(sent[1]));
  assert.equal((await snapshot()).delivery.digest.status, "late");
  await receive(inbound(sent[2]));
  await receive(inbound(sent[3], "spf=pass; dkim=pass"));
  const recovered = await snapshot();
  assert.equal(recovered.delivery.digest.last_received.dmarc, null);
  assert.deepEqual(recovered.findings, []);
});

test("the inbox retains exactly the newest 30 arrivals across both kinds", async (t) => {
  const { env, schedule, sent, receive, read } = fixture(t);
  for (let day = 0; day < 16; day++) {
    const scheduledTime = START + day * DAY;
    t.mock.timers.setTime(scheduledTime);
    await schedule({ scheduledTime });
    await receive(inbound(sent.at(-2)));
    await receive(inbound(sent.at(-1)));
  }
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM mail_probes").first()).n, 30);
  assert.deepEqual((await read()).map((row) => row.probe_id),
    sent.slice(2).reverse().map((message) => message.headers["X-Mail-Probe-Id"]));
});

test("an unavailable probe store preserves the other mail observations", async () => {
  const snapshot = await mailWatchdogSnapshot({
    MAIL_PROBE_ADDRESS: ADDRESS,
    DB: { prepare() { throw new Error("unavailable"); } },
    ALERT_STATE: { async get(key) { return key === "ops:mail:outbound:latest" ? '{"accepted":true}' : null; } },
  }, { now: new Date(START) });
  assert.equal(snapshot.delivery.status, "unavailable");
  assert.equal(snapshot.outbound_ops.accepted, true);
  assert.deepEqual(snapshot.findings, ["mail probe storage unavailable"]);
});
