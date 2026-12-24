// Rendered preference page for a watch that carries company answers, at phone and desktop width.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { handlePrefs } from "../../worker/src/prefs.mjs";
import { prefsPayload } from "../../worker/src/lib/prefs.mjs";

const { signToken } = await import(pathToFileURL(createRequire(new URL("../../worker/package.json", import.meta.url)).resolve("optin-token")).href);

const SECRET = "t".repeat(32);
const EMAIL = "watcher@example.com";

function kv(map) {
  return {
    get: async (key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null),
    put: async (key, value) => { map[key] = String(value); },
    delete: async (key) => { delete map[key]; },
    list: async (options = {}) => {
      const prefix = options.prefix || "";
      return {
        keys: Object.keys(map).filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

test("company answers on the manage page fit phone and desktop widths", async () => {
  const token = await signToken(SECRET, prefsPayload(EMAIL), { ttlSeconds: 3600 });
  const env = {
    TOKEN_SECRET: SECRET,
    SUBS: kv({
      "sub:w1": JSON.stringify({
        email: EMAIL,
        lens: "money",
        watch_id: "watch-kept",
        filter: {
          keywords: ["schools"],
          judge: {
            floor: "possible",
            profile: {
              work: "roofing",
              places: ["Queens"],
              days: 14,
              priorities: { work: 40, response: 25, location: 20, mwbe: 15 },
              certification: null,
              categories: [],
            },
          },
        },
        freq: "daily",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    }),
    ALERT_STATE: kv({}),
  };
  const response = await handlePrefs(new Request(`https://cityscroll.org/prefs?token=${token}`), env);
  assert.equal(response.status, 200);
  const html = await response.text();
  const dir = mkdtempSync(join(tmpdir(), "prefs-company-answers-"));
  const pagePath = join(dir, "page.html");
  writeFileSync(pagePath, html);
  const script = `
from playwright.sync_api import sync_playwright
import json, sys
path = sys.argv[1]
report = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    for name, width in (("phone", 390), ("desktop", 1280)):
        page = browser.new_page(viewport={"width": width, "height": 800})
        page.goto(path)
        text = page.locator("[data-company-answers='stored']").inner_text()
        overflow = page.evaluate("() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1")
        report.append({"name": name, "width": width, "text": text, "fits": overflow})
        page.close()
    browser.close()
print(json.dumps(report))
`;
  const raw = execFileSync("python3", ["-c", script, `file://${pagePath}`], { encoding: "utf8" });
  const report = JSON.parse(raw.trim().split("\n").at(-1));
  assert.equal(report.length, 2);
  for (const view of report) {
    assert.equal(view.fits, true, `${view.name} overflows`);
    assert.match(view.text, /Sends Possible fits and Strong fits/);
    assert.match(view.text, /roofing/);
    assert.match(view.text, /Queens/);
    assert.match(view.text, /Response days/);
    assert.match(view.text, /Save company answers/);
    assert.match(view.text, /Send all search matches/);
  }
});
