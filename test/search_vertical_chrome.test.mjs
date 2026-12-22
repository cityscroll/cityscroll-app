import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { buildSearchDocument } from "../site/primary_document_view.mjs";

const html = readFileSync(new URL("../site/search/index.html", import.meta.url), "utf8");

test("search document stays the generated page and keeps the mark", () => {
  assert.equal(html, buildSearchDocument());
  assert.match(html, /<svg class="brand-mark"/);
  assert.match(html, /class="document-mast civic-object-mast"/);
  assert.match(html, /<span>CityScroll<\/span>/);
  assert.doesNotMatch(html, /class="brand-mark"[^>]*>\s*CityScroll/);
});

test("search chrome removes the empty place pill and inlines the scope control", () => {
  assert.match(html, /\.topic-search-context\[hidden\]\{display:none !important\}/);
  assert.match(html, /\.topic-search-form-row > \.topic-search-scopebar\{display:inline-flex/);
  assert.match(html, /function placeScope\(\)/);
  assert.match(html, /row\.append\(bar\)/);
});

test("search page starts the housing requests before the document module", () => {
  const preload = html.indexOf('rel="modulepreload" href="/search_document.mjs"');
  const entry = html.indexOf('src="/search_entry.mjs"');
  assert.ok(preload > 0 && preload < entry);
  assert.match(html, /rel="preconnect" href="https:\/\/api\.cityscroll\.org"/);
  assert.match(html, /\/search\/candidates\?q=/);
  assert.match(html, /\/search\?q=/);
  assert.match(html, /fonts\.googleapis\.com\/css2\?family=Noto\+Sans[^"]*" rel="stylesheet" media="print" onload="this\.media='all'"/);
  assert.doesNotMatch(html, /font\.media = "print"/);
});

function runChrome(query, recentQueries) {
  const script = html.match(/<script>\n([\s\S]*?)<\/script>/)[1];
  const recent = {
    hidden: false,
    querySelectorAll(selector) {
      assert.equal(selector, ".topic-search-recent-query");
      return recentQueries.map((text) => ({ textContent: text }));
    },
  };
  const bar = { parentElement: null };
  const row = { append(node) { node.parentElement = row; } };
  const document = {
    readyState: "complete",
    querySelector(selector) {
      if (selector.includes("fonts.googleapis.com")) return null;
      if (selector === ".topic-search-form-row") return row;
      if (selector === "[data-search-scope]") return bar;
      if (selector === "[data-search-recent]") return recent;
      return null;
    },
    documentElement: {},
    addEventListener() {},
  };
  const context = {
    location: { search: query ? `?q=${encodeURIComponent(query)}` : "" },
    URLSearchParams,
    Map,
    document,
    window: {},
    encodeURIComponent,
  };
  context.window.fetch = () => Promise.resolve({ clone() { return this; } });
  context.window.MutationObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() {}
  };
  vm.runInNewContext(script, context);
  return { recent, bar, row };
}

test("a recent list whose only entry is the current query stays hidden", () => {
  const only = runChrome("Housing", ["  housing "]);
  assert.equal(only.recent.hidden, true);
  assert.equal(only.bar.parentElement, only.row);
  const extra = runChrome("housing", ["housing", "rats"]);
  assert.equal(extra.recent.hidden, false);
  const other = runChrome("housing", ["rats"]);
  assert.equal(other.recent.hidden, false);
});
