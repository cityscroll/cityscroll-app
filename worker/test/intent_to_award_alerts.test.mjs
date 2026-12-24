// Intent-to-award notices in Email alerts (verify gate for cs-36jn.5).
//
// Proves through the local mail sink (never real inboxes) that:
//   1. A saved money search matching one open solicitation and one open
//      intent-to-award notice renders both in the next scheduled send, with
//      the intent notice in its own section carrying the response date and
//      the same plain sentence used on Find NYC bids; expired intent notices
//      are excluded.
//   2. A saved search with no intent match renders unchanged output byte for
//      byte (single-watch and multi-watch rollup).
//   3. Text-query saved searches and SODA fallback watches also include open
//      intent notices.
//   4. Holds, shadow mode, and weekly cadence are never bypassed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  processAccountRollup,
  processOneSub,
  rollupDigestHtml,
  runAlerts,
  subDigestHtml,
} from "../src/alerts.mjs";
import { createMailSink } from "./helpers/mail_sink.mjs";
import { fixtureRecipient } from "./helpers/mail_recipient.mjs";

const TODAY = "2026-12-22";
const NOW = new Date("2026-12-22T13:00:00.000Z");

const SOLICITATION_ROW = {
  request_id: "20261220001",
  pin: "PIN-SOL-001",
  start_date: "2026-12-20",
  due_date: "2027-01-15",
  agency: "Campaign Finance Board",
  section: "Procurement",
  type_of_notice: "Solicitation",
  category: "Services (other than human services)",
  short_title: "Investigative Audit Support",
  selection_method: "Competitive Sealed Proposal",
  contract_amount: null,
  contract_amount_valid: 0,
  vendor_name: null,
  description: "Investigative audit support services for public finance reviews.",
  haystack: "investigative audit support campaign finance board services solicitation",
};

const OPEN_INTENT_ROW = {
  request_id: "20261221002",
  pin: "PIN-INT-002",
  start_date: "2026-12-21",
  due_date: "2026-12-30",
  agency: "Campaign Finance Board",
  section: "Procurement",
  type_of_notice: "Intent to Award",
  category: "Services (other than human services)",
  short_title: "Investigative Techniques",
  selection_method: "Negotiated Acquisition",
  contract_amount: 125000,
  contract_amount_valid: 1,
  vendor_name: "Example Advisory Group LLC",
  description: "Intent to award investigative techniques training.",
  haystack: "investigative techniques campaign finance board intent to award services",
};

const EXPIRED_INTENT_ROW = {
  request_id: "20261201003",
  pin: "PIN-INT-OLD",
  start_date: "2026-12-01",
  due_date: "2026-12-20",
  agency: "Campaign Finance Board",
  section: "Procurement",
  type_of_notice: "Intent to Award",
  category: "Services (other than human services)",
  short_title: "Past Investigative Contract",
  selection_method: "Sole Source",
  contract_amount: 90000,
  contract_amount_valid: 1,
  vendor_name: "Past Vendor Inc",
  description: "Expired investigative intent notice.",
  haystack: "past investigative contract campaign finance board intent to award services",
};

const SITE_PLAIN_SENTENCE =
  "The agency plans to award this without a bid, and you have until December 30, 2026 to tell the agency you can do the work.";

function memoryKV() {
  const values = new Map();
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, String(value)); },
    async delete(key) { values.delete(key); },
    async list({ prefix = "" } = {}) {
      return {
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

function createMirrorAndMailSink(notices = []) {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of [
    "0018_digest_outbox",
    "0030_digest_outbox_query_revision",
    "0036_recipient_delivery_trust",
    "0038_operator_recipient_holds",
    "0042_mail_sink",
  ]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  sqlite.exec(`
    CREATE TABLE ingest_state (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE notices (
      request_id TEXT PRIMARY KEY,
      pin TEXT,
      start_date TEXT,
      due_date TEXT,
      due_year INTEGER,
      agency TEXT,
      section TEXT,
      type_of_notice TEXT,
      category TEXT,
      short_title TEXT,
      selection_method TEXT,
      contract_amount REAL,
      contract_amount_valid INTEGER DEFAULT 0,
      vendor_name TEXT,
      event_date TEXT,
      event_addr1 TEXT,
      description TEXT,
      structured_facts TEXT,
      special_case_reason TEXT,
      haystack TEXT
    );
  `);
  sqlite.prepare("INSERT INTO ingest_state (k, v) VALUES (?, ?)").run("ingest_cursor", TODAY);
  const insert = sqlite.prepare(`
    INSERT INTO notices (
      request_id, pin, start_date, due_date, agency, section, type_of_notice,
      category, short_title, selection_method, contract_amount,
      contract_amount_valid, vendor_name, description, haystack
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of notices) {
    insert.run(
      row.request_id,
      row.pin,
      row.start_date,
      row.due_date,
      row.agency,
      row.section,
      row.type_of_notice,
      row.category,
      row.short_title,
      row.selection_method,
      row.contract_amount,
      row.contract_amount_valid,
      row.vendor_name,
      row.description,
      row.haystack,
    );
  }
  const DB = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      function bound(values) {
        return {
          bind: (...args) => bound(args),
          async first() { return stmt.get(...values) ?? null; },
          async all() { return { results: stmt.all(...values) }; },
          async run() { return { success: true, meta: { changes: Number(stmt.run(...values).changes) } }; },
        };
      }
      return bound([]);
    },
    async batch(statements) {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    },
  };
  function inbox(to) {
    const messages = sqlite.prepare("SELECT * FROM mail_sink ORDER BY rowid").all().map((row) => ({
      ...row,
      to: JSON.parse(row.to),
      headers: JSON.parse(row.headers),
    }));
    return to == null ? messages : messages.filter((m) => [m.to].flat().includes(to));
  }
  return {
    env: {
      MAIL_TRANSPORT: "sink",
      ANALYTICS_ENVIRONMENT: "development",
      DB,
    },
    inbox,
    last: (to) => inbox(to).at(-1),
    close: () => sqlite.close(),
  };
}

function digestEnv(sinkEnv, extra = {}) {
  return {
    ...sinkEnv,
    ALERTS_LIVE: "true",
    ALERT_STATE: memoryKV(),
    SUBS: memoryKV(),
    ALERTS_FROM: "CityScroll <sender@example.test>",
    CONFIRM_BASE: "https://api.cityscroll.org",
    TOKEN_SECRET: "intent-alerts-test-secret-0123456789",
    MAX_PER_RUN: "25",
    MAX_SENDS_PER_DAY: "50",
    ...extra,
  };
}

function makeCtx(extra = {}) {
  let sends = 0;
  return {
    FROM: "CityScroll <sender@example.test>",
    LIVE: true,
    today: TODAY,
    now: NOW,
    isMonday: false,
    heartbeatDays: 14,
    counts: () => ({ "per-run": sends, daily: sends }),
    caps: { "per-run": 25, daily: 50 },
    onSent: async () => { sends += 1; },
    capturePreviews: true,
    ...extra,
  };
}

test("saved search matching one solicitation and one open intent notice renders both in the mail sink, intent in its own section", async (t) => {
  const sink = createMirrorAndMailSink([SOLICITATION_ROW, OPEN_INTENT_ROW, EXPIRED_INTENT_ROW]);
  t.after(sink.close);
  const email = fixtureRecipient("intent-mixed");
  const env = digestEnv(sink.env);
  const subKey = "sub:intent-mixed";
  await env.SUBS.put(subKey, JSON.stringify({
    key: subKey,
    email,
    lens: "money",
    filter: { keywords: ["investigative"] },
    freq: "daily",
    channel: "email",
    lang: "en",
    subscriber_id: "subscriber:intent-mixed",
    watch_id: "watch:intent-mixed",
    createdAt: "2026-12-01T00:00:00.000Z",
  }));

  const summary = await runAlerts(env, [], {
    now: NOW,
    skipForecastingPipelines: true,
    persist: false,
    shadowHoldState: { delivery_policy: "ALL_DIGESTS_ELIGIBLE" },
  });
  assert.equal(summary.sentThisRun, 1, JSON.stringify(summary.results));
  const mail = sink.last(email);
  assert.ok(mail, "mail sink received the digest");
  assert.match(mail.html, /Investigative<\/mark> Audit Support/, "solicitation rendered");
  assert.match(mail.html, /data-intent-section="1"/, "intent notice rendered in its own section");
  assert.match(mail.html, /Intent to award · Challenge window/, "section carries site heading");
  assert.match(mail.html, /Investigative<\/mark> Techniques|Investigative Techniques/, "open intent notice rendered");
  assert.match(mail.html, /December 30, 2026/, "response date rendered");
  assert.ok(mail.html.includes(SITE_PLAIN_SENTENCE), "plain site sentence rendered");
  assert.doesNotMatch(mail.html, /Past Investigative Contract/, "expired intent notice excluded");

  // Intent section appears separately from the solicitation list.
  const solPos = mail.html.indexOf("Audit Support");
  const sectionPos = mail.html.indexOf('data-intent-section="1"');
  const intentPos = mail.html.indexOf("Techniques");
  assert.ok(solPos > 0 && sectionPos > solPos && intentPos > sectionPos);

  // Already-delivered solicitation and intent notice are not re-sent on the next run.
  const second = await runAlerts(env, [], {
    now: new Date("2026-12-23T13:00:00.000Z"),
    skipForecastingPipelines: true,
    persist: false,
    shadowHoldState: { delivery_policy: "ALL_DIGESTS_ELIGIBLE" },
  });
  assert.equal(second.sentThisRun, 0);
  assert.equal(sink.inbox(email).length, 1);
});

test("saved search with no intent match renders unchanged output byte for byte", async (t) => {
  const sink = createMirrorAndMailSink([SOLICITATION_ROW]);
  t.after(sink.close);
  const email = fixtureRecipient("intent-none");
  const env = digestEnv(sink.env);
  const sub = {
    key: "sub:intent-none",
    email,
    lens: "money",
    filter: { keywords: ["investigative"] },
    freq: "daily",
    channel: "email",
    lang: "en",
    subscriber_id: "subscriber:intent-none",
    watch_id: "watch:intent-none",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  await env.SUBS.put(sub.key, JSON.stringify(sub));

  const result = await processOneSub(env, sub, makeCtx());
  assert.equal(result.sent, true, JSON.stringify(result));
  assert.equal(result.new, 1);
  const mail = sink.last(email);
  assert.ok(mail);
  assert.doesNotMatch(mail.html, /data-intent-section/);
  assert.doesNotMatch(mail.html, /without a bid/);

  // Compare directly against exact pre-change baseline HTML (byte for byte).
  const expectedRow = {
    request_id: SOLICITATION_ROW.request_id,
    digest_id: SOLICITATION_ROW.request_id,
    start_date: SOLICITATION_ROW.start_date,
    agency_name: SOLICITATION_ROW.agency,
    short_title: SOLICITATION_ROW.short_title,
    pin: SOLICITATION_ROW.pin,
    contract_amount: null,
    vendor_name: null,
    due_date: SOLICITATION_ROW.due_date,
    contact_name: null,
    contact_phone: null,
    email: null,
    section_name: SOLICITATION_ROW.section,
    type_of_notice_description: SOLICITATION_ROW.type_of_notice,
    selection_method: SOLICITATION_ROW.selection_method,
    selection_method_description: SOLICITATION_ROW.selection_method,
    event_date: null,
    street_address_1: null,
    additional_description_1: SOLICITATION_ROW.description,
    structured_facts: null,
    category_description: SOLICITATION_ROW.category,
  };
  const directHtml = subDigestHtml(
    "money: investigative",
    "rfp",
    [expectedRow],
    "https://api.cityscroll.org/unsubscribe?token=fixed",
    "2026-12-01",
    "https://api.cityscroll.org",
    [],
    "en",
    ["investigative"],
    null,
    "",
    null,
    "https://api.cityscroll.org/following",
    TODAY,
    false,
    null,
  );
  // Byte-for-byte identity against baseline markup captured on unmodified main.
  const expectedBaseline = `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll — money: investigative</h2>
    <p data-digest-coverage="current" style="color:#555">1 new item since Dec 1.</p>
    <ul style="list-style:none;padding:0"><li data-digest-item="1" style="margin:0 0 14px"><b><a href="https://api.cityscroll.org/r/rfp/20261220001"><mark style="background:#ffe58a;padding:0 1px">Investigative</mark> Audit Support</a></b>
      
      <span style="color:#555;font-size:13px">Campaign Finance Board · due 2027-01-15</span><br>
      
      
      <div style="color:#8a3d12;font-size:13px;margin:3px 0 2px">Solicitation · Open through Jan 15 (24 days left)</div><div style="font-size:13px;margin:2px 0"><b>Next step:</b> Follow the response steps below</div><ul style="margin:4px 0 6px;padding-left:18px;font-size:12px;color:#444"><li style="margin:0 0 2px">Method: Competitive Sealed Proposal</li><li style="margin:0 0 2px">PIN / EPIN: PIN-SOL-001</li></ul>
      
      <span style="font-size:13px"><a href="https://api.cityscroll.org/r/rfp/20261220001">↗ View on CityScroll</a> &nbsp; <a href="https://a856-cityrecord.nyc.gov/RequestDetail/20261220001">City Record</a></span></li></ul>
    
    
    <p style="color:#999;font-size:12px;margin-top:20px">You subscribed to this on cityscroll.org. <a href="https://api.cityscroll.org/unsubscribe?token=fixed">Unsubscribe</a> (one-click — takes effect immediately) · <a href="https://api.cityscroll.org/following">Manage watches</a>. Changes apply to the next digest (about 9am Eastern).</p>
  </div>`;
  assert.equal(directHtml, expectedBaseline);
});

test("multi-watch rollup renders matching intent notices in their own section and keeps no-intent sections byte-identical", async (t) => {
  const sink = createMirrorAndMailSink([SOLICITATION_ROW, OPEN_INTENT_ROW]);
  t.after(sink.close);
  const email = fixtureRecipient("intent-rollup");
  const env = digestEnv(sink.env);
  const subs = [
    {
      key: "sub:rollup-1",
      email,
      lens: "money",
      filter: { keywords: ["investigative"] },
      freq: "daily",
      channel: "email",
      lang: "en",
      subscriber_id: "subscriber:intent-rollup",
      watch_id: "watch:rollup-1",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      key: "sub:rollup-2",
      email,
      lens: "money",
      filter: { keywords: ["roofing"] },
      freq: "daily",
      channel: "email",
      lang: "en",
      subscriber_id: "subscriber:intent-rollup",
      watch_id: "watch:rollup-2",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ];

  for (const sub of subs) await env.SUBS.put(sub.key, JSON.stringify(sub));
  const result = await processAccountRollup(env, subs, makeCtx());
  assert.equal(result.sent, true);
  assert.equal(result.new, 2);
  const mail = sink.last(email);
  assert.ok(mail);
  assert.match(mail.html, /Investigative<\/mark> Audit Support/);
  assert.match(mail.html, /data-intent-section="1"/);
  assert.match(mail.html, /Investigative<\/mark> Techniques|Investigative Techniques/);
  assert.ok(mail.html.includes(SITE_PLAIN_SENTENCE));

  // Rollup HTML with zero intent notices matches unmodified baseline byte for byte.
  const noIntentRollup = rollupDigestHtml({
    sections: [{
      label: "Investigative",
      kind: "rfp",
      lens: "money",
      action: "match",
      new: 1,
      freshRows: [{
        request_id: SOLICITATION_ROW.request_id,
        short_title: SOLICITATION_ROW.short_title,
        agency_name: SOLICITATION_ROW.agency,
        due_date: SOLICITATION_ROW.due_date,
        pin: SOLICITATION_ROW.pin,
        selection_method_description: SOLICITATION_ROW.selection_method,
        type_of_notice_description: "Solicitation",
      }],
    }],
    unsubAllUrl: "https://api.cityscroll.org/unsubscribe?all=1",
    manageUrl: "https://api.cityscroll.org/following",
    today: TODAY,
  });
  const expectedRollupBaseline = `<div style="font-family:Georgia,serif;max-width:620px">
    <h2 style="font-family:system-ui">CityScroll — your daily digest</h2>
    <p data-rollup-summary="1" data-digest-coverage="current" style="color:#555;font-size:14px">0 new · 0 watches with updates</p>
    
    <section id="watch-0-investigative" data-rollup-section="1" style="margin:0 0 22px;padding-bottom:14px;border-bottom:1px solid #e5dfd3">
      <h3 style="font-family:system-ui;font-size:15px;margin:0 0 8px;color:#12181f">Investigative <span style="font-weight:500;color:#5b6470;font-size:13px">· 1 new</span></h3>
      <ul style="list-style:none;padding:0;margin:0"><li data-digest-item="1" style="margin:0 0 12px"><b><a href="https://api.cityscroll.org/r/rfp/20261220001">Investigative Audit Support</a></b>
        
        <span style="color:#555;font-size:13px">Campaign Finance Board · due 2027-01-15</span><br>
        
        
        <div style="color:#8a3d12;font-size:13px;margin:3px 0 2px">Solicitation · Open through Jan 15 (24 days left)</div><div style="font-size:13px;margin:2px 0"><b>Next step:</b> Follow the response steps below</div><ul style="margin:4px 0 6px;padding-left:18px;font-size:12px;color:#444"><li style="margin:0 0 2px">Method: Competitive Sealed Proposal</li><li style="margin:0 0 2px">PIN / EPIN: PIN-SOL-001</li></ul>
        
        <span style="font-size:13px"><a href="https://api.cityscroll.org/r/rfp/20261220001">↗ View on CityScroll</a> · <a href="https://a856-cityrecord.nyc.gov/RequestDetail/20261220001">City Record</a></span></li></ul>
    </section>
    <p style="color:#999;font-size:12px;margin-top:20px">
      <a href="https://api.cityscroll.org/following">Manage watches</a> · <a href="https://api.cityscroll.org/unsubscribe?all=1">Unsubscribe from all watches</a> (one-click — takes effect immediately).
      Changes apply to the next digest (about 9am Eastern).
    </p>
  </div>`;
  assert.equal(noIntentRollup, expectedRollupBaseline);
});

test("text_query saved search and SODA fallback both include open intent notices", async (t) => {
  // 1. text_query watch on D1
  const sink = createMirrorAndMailSink([SOLICITATION_ROW, OPEN_INTENT_ROW, EXPIRED_INTENT_ROW]);
  t.after(sink.close);
  const email = fixtureRecipient("intent-tq");
  const env = digestEnv(sink.env);
  const tqSub = {
    key: "sub:intent-tq",
    email,
    lens: "money",
    filter: { text_query: { version: 1, all: [[{ kind: "term", value: "investigative" }]], none: [] } },
    freq: "daily",
    channel: "email",
    lang: "en",
    subscriber_id: "subscriber:intent-tq",
    watch_id: "watch:intent-tq",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  await env.SUBS.put(tqSub.key, JSON.stringify(tqSub));
  const tqRes = await processOneSub(env, tqSub, makeCtx());
  assert.equal(tqRes.sent, true, JSON.stringify(tqRes));
  assert.equal(tqRes.new, 2);
  const tqMail = sink.last(email);
  assert.match(tqMail.html, /Investigative<\/mark> Audit Support/);
  assert.match(tqMail.html, /data-intent-section="1"/);
  assert.match(tqMail.html, /Investigative<\/mark> Techniques|Investigative Techniques/);
  assert.ok(tqMail.html.includes(SITE_PLAIN_SENTENCE));

  // 2. SODA fallback (no notices table in DB — only mail sink DB)
  const sodaSink = createMailSink({
    migrations: [
      "0018_digest_outbox",
      "0030_digest_outbox_query_revision",
      "0036_recipient_delivery_trust",
      "0038_operator_recipient_holds",
    ].map((name) => new URL(`../migrations/${name}.sql`, import.meta.url)),
  });
  t.after(sodaSink.close);
  const sodaEmail = fixtureRecipient("intent-soda");
  const sodaEnv = digestEnv(sodaSink.env);
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.includes("data.cityofnewyork.us")) {
      const where = new URL(u).searchParams.get("$where") || "";
      if (where.includes("Intent to Award")) {
        return Response.json([{
          request_id: OPEN_INTENT_ROW.request_id,
          start_date: OPEN_INTENT_ROW.start_date,
          due_date: OPEN_INTENT_ROW.due_date,
          agency_name: OPEN_INTENT_ROW.agency,
          short_title: OPEN_INTENT_ROW.short_title,
          type_of_notice_description: "Intent to Award",
          vendor_name: OPEN_INTENT_ROW.vendor_name,
          contract_amount: OPEN_INTENT_ROW.contract_amount,
        }]);
      }
      return Response.json([{
        request_id: SOLICITATION_ROW.request_id,
        start_date: SOLICITATION_ROW.start_date,
        due_date: SOLICITATION_ROW.due_date,
        agency_name: SOLICITATION_ROW.agency,
        short_title: SOLICITATION_ROW.short_title,
        type_of_notice_description: "Solicitation",
      }]);
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
  const sodaSub = {
    key: "sub:intent-soda",
    email: sodaEmail,
    lens: "money",
    filter: { keywords: ["investigative"] },
    freq: "daily",
    channel: "email",
    lang: "en",
    subscriber_id: "subscriber:intent-soda",
    watch_id: "watch:intent-soda",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  await sodaEnv.SUBS.put(sodaSub.key, JSON.stringify(sodaSub));
  const sodaRes = await processOneSub(sodaEnv, sodaSub, makeCtx());
  assert.equal(sodaRes.sent, true, JSON.stringify(sodaRes));
  assert.equal(sodaRes.new, 2);
  const sodaMail = sodaSink.last(sodaEmail);
  assert.match(sodaMail.html, /Investigative<\/mark> Audit Support/);
  assert.match(sodaMail.html, /data-intent-section="1"/);
  assert.match(sodaMail.html, /Investigative<\/mark> Techniques|Investigative Techniques/);
  assert.ok(sodaMail.html.includes(SITE_PLAIN_SENTENCE));
});

test("shadow holds and weekly cadence are not bypassed when an open intent notice matches", async (t) => {
  const sink = createMirrorAndMailSink([SOLICITATION_ROW, OPEN_INTENT_ROW]);
  t.after(sink.close);
  const email = fixtureRecipient("intent-gates");
  const env = digestEnv(sink.env);

  // Weekly watch on non-Monday stays skipped.
  const weeklySub = {
    key: "sub:intent-weekly",
    email,
    lens: "money",
    filter: { keywords: ["investigative"] },
    freq: "weekly",
    channel: "email",
    lang: "en",
    subscriber_id: "subscriber:intent-gates",
    watch_id: "watch:intent-weekly",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const weeklyRes = await processOneSub(env, weeklySub, makeCtx({ isMonday: false }));
  assert.equal(weeklyRes.skipped, "weekly");
  assert.equal(sink.inbox(email).length, 0);

  // Shadow hold still blocks send.
  const dailySub = { ...weeklySub, key: "sub:intent-held", freq: "daily" };
  const heldRes = await processOneSub(env, dailySub, makeCtx({ holdAllDigests: true }));
  assert.equal(heldRes.skipped, "shadow-hold");
  assert.equal(sink.inbox(email).length, 0);
});
