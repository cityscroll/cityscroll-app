import { SITE_SOURCE } from "./helpers/site_source.mjs";
// Characterization: client inv merge helpers + anonymous localStorage path
// stay available when there is no recognized session (no server write).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = SITE_SOURCE;
const I18N = fs.readFileSync(path.join(ROOT, "site/i18n.js"), "utf8");
const SHIPPING_LANGS = ["ar", "bn", "es", "fr", "ht", "ko", "pl", "ru", "ur", "zh-Hans"];

test("index.html defines inv merge + session boot (magic-link recognition)", () => {
  assert.match(INDEX, /function invMergeStores/);
  assert.match(INDEX, /function sessionBoot/);
  assert.match(INDEX, /sessionStripUrlToken/);
  assert.match(INDEX, /history\.replaceState/);
  assert.match(INDEX, /id="sessionBanner"/);
  assert.match(INDEX, /session_not_you/);
  assert.match(INDEX, /credentials\s*=\s*"include"/);
  assert.match(INDEX, /\/pins/);
});

test("anonymous invSave still writes localStorage only (server push gated)", () => {
  // invSave always localStorage; invScheduleServerSave only when invSessionRecognized.
  assert.match(INDEX, /function invSave\(s\)\{\s*try\{ localStorage\.setItem\(INVKEY/);
  assert.match(INDEX, /if\(invSessionRecognized\) invScheduleServerSave\(s\)/);
});

test("credentialed account calls never fail over to a host that cannot share the session", () => {
  assert.match(INDEX, /if\(needsCreds\) return attempt\(API\)/);
});

test("session recognition starts after the first Money paint", () => {
  const firstPaint = INDEX.indexOf("if(!applyHash()){");
  const sessionInit = INDEX.indexOf("(function initSessionUi()");
  assert.ok(firstPaint >= 0, "initial Money search is missing");
  assert.ok(sessionInit > firstPaint, `session init ${sessionInit} must follow first paint ${firstPaint}`);
});

test("session banner is dismissible and has a not-you affordance", () => {
  assert.match(INDEX, /id="sessionNotYou"/);
  assert.match(INDEX, /id="sessionDismiss"/);
  assert.match(INDEX, /id="sessionManage"/);
  assert.match(INDEX, /role="status"/);
  assert.match(INDEX, /sessionLogout/);
  assert.match(INDEX, /t\("session_signed_in",\s*\{\s*email:/);
  assert.match(INDEX, /session\.prefsUrl/);
});

test("session identity and watch-management copy ships in every locale", () => {
  assert.match(I18N, /session_signed_in:\s*"[^"]*\{email\}/);
  assert.match(I18N, /session_manage_watches:/);
  for (const lang of SHIPPING_LANGS) {
    const dict = fs.readFileSync(path.join(ROOT, `site/i18n/lang/${lang}.js`), "utf8");
    assert.match(dict, /session_signed_in:\s*"[^"]*\{email\}/, `${lang} names the account`);
    assert.match(dict, /session_manage_watches:/, `${lang} translates Manage watches`);
  }
});
