/**
 * Browse-mode semantics: teaching examples, active facet state, and watch recipes
 * must advertise their different consequences instead of sharing one chip idiom.
 *
 *   node --test test/browse_ux_chip_separation.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(ROOT, "site/app-shell.css"), "utf8");
const i18n = readFileSync(join(ROOT, "site/i18n.js"), "utf8");
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\{([^}]*)\\}`, "m"));
  assert.ok(match, `${selector} CSS rule is present`);
  return match[1].replace(/\s+/g, "");
}

test("natural-language suggestions identify themselves as teaching examples", () => {
  assert.match(i18n, /try_asking_label:\s*"Try asking:"/);
});

test("teaching examples use quiet control styling instead of active-facet pills", () => {
  const example = cssRule(".teaching-example");
  const facet = cssRule(".chip");

  assert.match(example, /border-radius:var\(--radius-sm\)/);
  assert.match(example, /background:transparent/);
  assert.doesNotMatch(example, /radius-pill|999px/);

  assert.match(facet, /border-radius:999px/);
  assert.match(css, /\.chip\.on\{background:var\(--ink\);color:#fff;border-color:var\(--ink\)\}/);
  assert.match(css, /\.chip \.ct\{/);
});

test("interpreted scope remains inert data, not another teaching control", () => {
  const scope = cssRule(".qchip");
  assert.match(scope, /cursor:default/);
  assert.doesNotMatch(scope, /radius-pill|999px/);
});

test("i18n carries watch-preset count wording", () => {
  assert.match(i18n, /watch_tpl_creates_watches:\s*"Creates \{n\} alerts"/);
});

