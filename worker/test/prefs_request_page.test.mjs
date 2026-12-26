// /prefs and /prefs/ without a working link: one "Your alerts" page with one
// email field, the same answer for a known and an unknown address, and the same
// page (with one sentence) for an expired link. Clock pinned for the expiry case.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { signToken } from "optin-token";
import { withPinnedClock } from "../../test/helpers/test_clock.mjs";
import worker from "../src/worker.mjs";
import { handlePrefsRoute as handlePrefs } from "../src/prefs_request.mjs";
import { prefsPayload } from "../src/lib/prefs.mjs";
import { PREFS_REQUEST_COPY, renderPrefsRequestPage } from "../src/lib/prefs_request_page.mjs";

const SECRET = "t".repeat(32);
const KNOWN = ["watcher", "example.com"].join("@");
const UNKNOWN = ["nobody", "example.com"].join("@");
const PINNED = "2026-12-26T15:00:00.000Z";

function kv(map = {}) {
  return {
    get: async (k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null),
    put: async (k, v) => { map[k] = String(v); },
    delete: async (k) => { delete map[k]; },
    list: async ({ prefix = "" } = {}) => ({
      keys: Object.keys(map).filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

function makeEnv() {
  return {
    TOKEN_SECRET: SECRET,
    RESEND_API_KEY: "test-key",
    SUBS: kv({
      "sub:w1": JSON.stringify({
        email: KNOWN, lens: "money", filter: { keywords: ["schools"] }, freq: "daily",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    }),
  };
}

function h1s(html) {
  return [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => m[1].trim());
}
function emailFields(html) {
  return [...html.matchAll(/<input\b[^>]*type="email"[^>]*>/g)].length;
}
function mainText(html) {
  return html.match(/<main\b[\s\S]*?<\/main>/)?.[0] || "";
}

function assertRequestPage(html) {
  const headings = h1s(html);
  assert.equal(headings.length, 1, "one h1");
  assert.match(headings[0], /alerts/i, "the h1 names alerts");
  assert.equal(emailFields(html), 1, "exactly one email field");
  assert.match(html, /class="document-mast/, "standard hub header");
  assert.match(html, /<footer class="node-footer/, "standard hub footer");
  assert.match(html, />Send link</);
  assert.match(html, /Enter the email you used and we will send a link to change or stop your alerts\./);
  assert.match(html, /The link in any CityScroll email also opens this page\./);
  assert.doesNotMatch(html, /What's near you|What's happening in your city/);
}

for (const path of ["/prefs", "/prefs/"]) {
  test(`${path} with no token renders the Your alerts page through the Worker`, async () => {
    const res = await worker.fetch(new Request(`https://cityscroll.org${path}`), makeEnv(), { waitUntil() {} });
    assert.equal(res.status, 200);
    const html = await res.text();
    assertRequestPage(html);
    assert.doesNotMatch(html, /has expired/);
    assert.doesNotMatch(html, new RegExp(KNOWN));
  });
}

test("an expired manage token renders the same page with one sentence, not a bare error", async () => {
  let token;
  await withPinnedClock(PINNED, async () => {
    token = await signToken(SECRET, prefsPayload(KNOWN), { ttlSeconds: 3600 });
  });
  await withPinnedClock("2026-12-26T17:00:00.000Z", async () => {
    const res = await handlePrefs(new Request(`https://cityscroll.org/prefs?token=${encodeURIComponent(token)}`), makeEnv());
    assert.equal(res.status, 200);
    const html = await res.text();
    assertRequestPage(html);
    assert.equal([...html.matchAll(/This link has expired\./g)].length, 1);
    assert.doesNotMatch(html, /schools/);
  });
  const garbled = await handlePrefs(new Request("https://cityscroll.org/prefs?token=not-a-token"), makeEnv());
  assert.equal(garbled.status, 200);
  assert.match(await garbled.text(), /This link has expired\./);
});

async function sendLinkFor(email, sent) {
  const body = new URLSearchParams({ action: "send_link", email, "cf-turnstile-response": "proof" });
  const req = new Request("https://cityscroll.org/prefs", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const res = await handlePrefs(req, makeEnv(), {
    verifyTurnstile: async () => ({ ok: true }),
    sendLink: async (_env, to, url) => { sent.push({ to, url }); },
  });
  return { status: res.status, headers: [...res.headers.entries()], html: await res.text() };
}

test("Send link answers identically for a known and an unknown address and mails only the known one", async () => {
  await withPinnedClock(PINNED, async () => {
    const sent = [];
    const known = await sendLinkFor(KNOWN, sent);
    const unknown = await sendLinkFor(UNKNOWN, sent);
    assert.equal(known.status, 200);
    assert.deepEqual(unknown, known, "status, headers and body are byte-identical");
    assertRequestPage(known.html);
    assert.match(mainText(known.html), /If this address has CityScroll alerts, we sent it a link\./);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, KNOWN);
    const link = new URL(sent[0].url);
    assert.equal(link.origin + link.pathname, "https://cityscroll.org/prefs");
    assert.ok(link.searchParams.get("token"));
  });
});

test("Send link keeps the existing bot check and per-address limit", async () => {
  const sent = [];
  const failed = await handlePrefs(new Request("https://cityscroll.org/prefs", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ action: "send_link", email: KNOWN }),
  }), makeEnv(), {
    verifyTurnstile: async () => ({ ok: false, reason: "bot-check", status: 403 }),
    sendLink: async () => { sent.push(1); },
  });
  assert.equal(failed.status, 403);
  assertRequestPage(await failed.text());
  assert.equal(sent.length, 0);

  const env = makeEnv();
  const opts = { verifyTurnstile: async () => ({ ok: true }), sendLink: async () => { sent.push(1); } };
  const pages = new Set();
  for (let i = 0; i < 7; i++) {
    const res = await handlePrefs(new Request("https://cityscroll.org/prefs", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action: "send_link", email: KNOWN }),
    }), env, opts);
    pages.add(`${res.status}:${await res.text()}`);
  }
  assert.equal(sent.length, 5, "the sixth and later requests for one address send nothing");
  assert.equal(pages.size, 1, "the limited answer looks the same as the sent answer");
});

test("a valid token still opens the watch manager", async () => {
  const token = await signToken(SECRET, prefsPayload(KNOWN), { ttlSeconds: 3600 });
  const res = await worker.fetch(new Request(`https://cityscroll.org/prefs/?token=${encodeURIComponent(token)}`), makeEnv(), { waitUntil() {} });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /schools/);
  assert.doesNotMatch(html, /Send link/);
});

test("the page's English fallback text equals the site dictionary in every language file", () => {
  const html = renderPrefsRequestPage({ notice: "expired" });
  for (const [key, english] of Object.entries(PREFS_REQUEST_COPY)) {
    const en = readFileSync(new URL("../../site/i18n.js", import.meta.url), "utf8");
    assert.ok(en.includes(`${key}: ${JSON.stringify(english)},`), `site/i18n.js has ${key}`);
    for (const lang of ["ar", "bn", "es", "fr", "ht", "ko", "pl", "ru", "ur", "zh-Hans"]) {
      const dict = readFileSync(new URL(`../../site/i18n/lang/${lang}.js`, import.meta.url), "utf8");
      const m = dict.match(new RegExp(`\\b${key}: ("(?:[^"\\\\]|\\\\.)*")`));
      assert.ok(m, `${lang} has ${key}`);
      assert.notEqual(JSON.parse(m[1]), english, `${lang} translates ${key}`);
    }
  }
  assert.match(html, /data-i18n="prefs_request_expired">This link has expired\.</);
});
