// The account sign-in shell must present a working bot-check: it renders the
// same managed Turnstile widget the civic signup surface uses, requests the
// exact action the login endpoint verifies, and keeps its Content-Security
// -Policy scoped to the same provider origin (no new third parties).
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import { handleAccountPage } from "../src/account-page.mjs";

const ENABLED = { CITYSCROLL_ACCOUNTS_ENABLED: "true" };

function get(pathname, env = ENABLED) {
  return handleAccountPage(new Request(`https://cityscroll.org${pathname}`), env, pathname);
}

test("every account page 404s while the flow is disabled", async () => {
  for (const p of ["/account", "/account/", "/account/confirm"]) {
    const res = await get(p, { CITYSCROLL_ACCOUNTS_ENABLED: "false" });
    assert.equal(res.status, 404, p);
  }
});

test("the sign-in shell renders the managed Turnstile widget with the login action", async () => {
  const res = await get("/account");
  assert.equal(res.status, 200);
  const html = await res.text();
  // Same loader and sitekey as the civic signup surface (site/signup_turnstile.mjs).
  assert.match(html, /challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit/);
  assert.match(html, /0x4AAAAAADtj-Mskk_RnVd5K/);
  // The account login endpoint verifies action "signup" (verifySignupTurnstile),
  // so the page must request a token with that action or production fails closed.
  assert.match(html, /action:\s*'signup'/);
  assert.match(html, /turnstile\.render\(/);
  assert.match(html, /turnstile\.execute\(/);
  // The token is sent only on an explicit click, never on load.
  assert.match(html, /turnstileToken:\s*token/);
  assert.ok(html.includes('id="account-bot-check"') && html.includes('id="email"') && html.includes('id="continue"'));
  // Browsers publish element ids as window properties. id="turnstile" would make
  // window.turnstile the holder div, and the loader would never fetch the API.
  assert.doesNotMatch(html, /id=["']turnstile["']/);
});

test("the account page requests the browser-check script when no API is present", async () => {
  const res = await get("/account");
  const html = await res.text();
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://cityscroll.org/account",
  });
  const { window } = dom;
  try {
    // An element id of "turnstile" would publish the holder as window.turnstile.
    assert.equal(window.turnstile instanceof window.Element, false);
    window.document.getElementById("email").value = "person@example.invalid";
    window.document.getElementById("continue").click();
    const requested = [...window.document.scripts].some((script) =>
      String(script.src).includes("https://challenges.cloudflare.com/turnstile/v0/api.js"));
    assert.equal(requested, true);
  } finally {
    window.close();
  }
});

test("the sign-in loader does not treat a DOM node as the Turnstile API", async () => {
  const res = await get("/account");
  const html = await res.text();
  // A truthy window.turnstile is not enough: the holder element, or any other
  // non-API value, must fall through to the script load.
  assert.match(html, /typeof\s+\w+\.render\s*===\s*['"]function['"]/);
  assert.doesNotMatch(html, /if\s*\(\s*window\.turnstile\s*\)\s*return/);
});

test("the sign-in shell CSP allows exactly the Turnstile provider origin", async () => {
  const res = await get("/account");
  const csp = res.headers.get("content-security-policy") || "";
  assert.match(csp, /script-src 'nonce-[^']+' https:\/\/challenges\.cloudflare\.com/);
  assert.match(csp, /connect-src https:\/\/api\.cityscroll\.org https:\/\/challenges\.cloudflare\.com/);
  assert.match(csp, /frame-src https:\/\/challenges\.cloudflare\.com/);
  // No wildcard or new third-party origin crept in.
  assert.doesNotMatch(csp, /script-src[^;]*\*/);
  assert.equal(csp.includes("'unsafe-eval'"), false);
});

test("the confirmation shell still renders without a widget and only sends on click", async () => {
  const res = await get("/account/confirm");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Finish signing in/);
  assert.match(html, /id="continue"/);
  // The confirm step never needs a bot-check; it must not load Turnstile.
  assert.doesNotMatch(html, /challenges\.cloudflare\.com/);
});

test("account pages honor validated same-origin return_to and bridge return labels without hardcoded product names", async () => {
  const envWithBridge = {
    ...ENABLED,
    EXTERNAL_BRIDGES_JSON: JSON.stringify({
      procurement: {
        id: "wincitywork",
        label: "WinCityWork",
        basePath: "/wincitywork/",
        returnFromParam: "wincitywork",
        returnLabel: "← Return to WinCityWork",
      },
    }),
  };

  // Plain open-core deployment mentions no hardcoded proprietary product name.
  const plainRes = await get("/account");
  const plainHtml = await plainRes.text();
  assert.doesNotMatch(plainHtml, /Waypoint|WinCityWork/);

  // Validated same-origin return_to renders return link and persists for confirm.
  const signRes = await handleAccountPage(
    new Request("https://cityscroll.org/account?return_to=%2Fwincitywork%2Flive%23alerts"),
    envWithBridge,
    "/account",
  );
  const signHtml = await signRes.text();
  assert.match(signHtml, /id="return-top" href="\/wincitywork\/live#alerts"/);
  assert.match(signHtml, /← Return to WinCityWork/);
  assert.match(signHtml, /across CityScroll and WinCityWork/);

  // External or protocol-relative return_to is rejected cleanly.
  const evilRes = await handleAccountPage(
    new Request("https://cityscroll.org/account?return_to=https%3A%2F%2Fevil.example%2Fphish"),
    envWithBridge,
    "/account",
  );
  const evilHtml = await evilRes.text();
  assert.doesNotMatch(evilHtml, /evil\.example/);
  assert.doesNotMatch(evilHtml, /id="return-top"/);

  // Confirm shell executes and reveals the return CTA pointing back to return_to after POST /confirm.
  const confRes = await handleAccountPage(
    new Request("https://cityscroll.org/account/confirm?return_to=%2Fwincitywork%2Flive"),
    envWithBridge,
    "/account/confirm",
  );
  const confHtml = await confRes.text();
  const dom = new JSDOM(confHtml, {
    runScripts: "dangerously",
    url: "https://cityscroll.org/account/confirm?return_to=%2Fwincitywork%2Flive#token=tok123",
  });
  const { window } = dom;
  try {
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
    window.document.getElementById("continue").click();
    await new Promise((r) => setTimeout(r, 20));
    const cta = window.document.getElementById("return-cta");
    assert.equal(cta.hidden, false);
    assert.equal(cta.getAttribute("href"), "/wincitywork/live");
    assert.equal(cta.textContent, "← Return to WinCityWork");
  } finally {
    window.close();
  }
});
