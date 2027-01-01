// One shell for the welcome, digest, quiet-week and rollup emails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { welcomeEmailHtml } from "../src/lib/confirm_email.mjs";
import { quietHtml, rollupDigestHtml, subDigestHtml } from "../src/alerts.mjs";
import { emailPlainText } from "../src/lib/email_shell.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const TODAY = "2026-12-25";
const ISO_DATE = /\d{4}-\d{2}-\d{2}/;

const notice = {
  request_id: "20261201001",
  short_title: "Hoist maintenance",
  agency_name: "Department of Buildings",
  type_of_notice_description: "Solicitation",
  due_date: "2026-12-29T00:00:00.000",
  additional_description_1: "Citywide elevator inspection.",
};

const messages = {
  welcome: welcomeEmailHtml({
    manageUrl: "https://cityscroll.org/following/?token=manage",
    unsubscribeUrl: "https://api.cityscroll.org/unsubscribe?token=remove",
    lens: "money",
    filter: { keywords: ["elevator"] },
    freq: "weekly",
  }),
  digest: subDigestHtml(
    "elevator watch", "rfp", [notice],
    "https://api.cityscroll.org/unsubscribe?token=remove",
    "2026-12-18", "https://api.cityscroll.org", [], "en", ["elevator"],
    null, "", null, "https://cityscroll.org/following/", TODAY,
  ),
  quiet: quietHtml(
    "elevator watch", "weekly-empty", "2026-12-18",
    "https://api.cityscroll.org/unsubscribe?token=remove", "en", "",
    "https://cityscroll.org/following/",
    null, [], TODAY,
  ),
  rollup: rollupDigestHtml({
    sections: [{ label: "elevator watch", kind: "rfp", new: 1, freshRows: [notice], keywords: ["elevator"] }],
    unsubAllUrl: "https://api.cityscroll.org/unsubscribe?token=all",
    manageUrl: "https://cityscroll.org/following/",
    today: TODAY,
    since: "2026-12-18",
    totalNew: 1,
    wantingCount: 1,
    watchCount: 1,
  }),
};

function channel(hex) {
  const value = parseInt(hex.slice(1), 16);
  const part = (shift) => {
    const c = ((value >> shift) & 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * part(16) + 0.7152 * part(8) + 0.0722 * part(0);
}

function contrast(fore, back) {
  const lighter = Math.max(channel(fore), channel(back));
  const darker = Math.min(channel(fore), channel(back));
  return (lighter + 0.05) / (darker + 0.05);
}

test("welcome, digest, quiet week and rollup share one shell", () => {
  const alerts = readFileSync(join(root, "../src/alerts.mjs"), "utf8");
  const welcome = readFileSync(join(root, "../src/lib/confirm_email.mjs"), "utf8");
  const shell = readFileSync(join(root, "../src/lib/email_shell.mjs"), "utf8");
  for (const name of ["subDigestHtml", "quietHtml", "rollupDigestHtml"]) {
    const body = alerts.slice(alerts.indexOf(`function ${name}`), alerts.indexOf("\nexport ", alerts.indexOf(`function ${name}`) + 10));
    assert.match(body, /renderEmailShell\(/, name);
    assert.doesNotMatch(body, /font-family:\s*Georgia|max-width:\s*620px|<td class="email-brand"/, `${name} builds its own outer markup`);
  }
  const welcomeBody = welcome.slice(welcome.indexOf("function welcomeEmailHtml"));
  assert.match(welcomeBody, /renderEmailShell\(/);
  assert.doesNotMatch(welcomeBody, /max-width:\s*560px|email-brand/);
  assert.equal((shell.match(/max-width:600px/g) || []).length, 1);
  for (const [name, html] of Object.entries(messages)) {
    assert.equal((html.match(/data-email-shell="1"/g) || []).length, 1, name);
    assert.equal((html.match(/data-email-preview="1"/g) || []).length, 1, name);
    assert.match(html, /max-width:600px/, name);
    assert.match(html, /Change or pause/, name);
    assert.match(html, /Unsubscribe/, name);
    assert.doesNotMatch(html, ISO_DATE, name);
    const text = emailPlainText(html);
    assert.ok(text.length > 40, `${name} plain text`);
    assert.match(text, /Change or pause/, name);
    const fixture = readFileSync(join(root, "fixtures/email-shell", `${name}.html`), "utf8");
    assert.equal(html, fixture, name);
  }
});

test("digest and rollup items use the record card in a table", () => {
  for (const name of ["digest", "rollup"]) {
    assert.match(messages[name], /data-record-card="bid"/);
    assert.match(messages[name], /<table role="presentation"/);
    assert.match(messages[name], /Hoist maintenance/);
    assert.match(messages[name], /Due Tue, Dec 29/);
    assert.match(messages[name], /Department of Buildings/);
    assert.match(messages[name], />Read the notice</);
  }
});

test("light and dark shell colors stay at least 4.5:1", () => {
  // Measured from the colors declared on the shell (light inline, dark media query).
  const pairs = [
    ["#12181f", "#ffffff", 17.85],
    ["#5b6470", "#ffffff", 6.00],
    ["#5b6470", "#f3f5f8", 5.49],
    ["#f4f7fb", "#1c2736", 14.03],
    ["#c5ced8", "#1c2736", 9.47],
  ];
  for (const [fore, back, expected] of pairs) {
    const ratio = contrast(fore, back);
    assert.ok(ratio >= 4.5, `${fore} on ${back} is ${ratio.toFixed(2)}`);
    assert.ok(Math.abs(ratio - expected) < 0.05, `${fore} on ${back} measured ${ratio.toFixed(2)}`);
  }
  const shell = readFileSync(join(root, "../src/lib/email_shell.mjs"), "utf8");
  assert.match(messages.digest, /color:#5b6470;font-size:13\.5px/);
  assert.match(shell, /prefers-color-scheme:\s*dark/);
  assert.match(shell, /#c5ced8/);
  assert.match(shell, /#f4f7fb/);
});
