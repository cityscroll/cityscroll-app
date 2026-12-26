import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { BROWSE_GROUPS } from "../site/browse_view.mjs";
import { primaryDocumentOutputs } from "../tools/build_primary_documents.mjs";

// Data Hub routes open on records. These checks read the exact documents the
// build emits (no browser), so they also guard the no-JS first paint.
const HUB_ROUTES = ["/now/", "/browse/", "/browse/contracts/", "/browse/rules/", "/browse/meetings/", "/browse/exams/", "/browse/documents/"];

const outputs = new Map(primaryDocumentOutputs().map(([path, body]) => [path.replace(/\\/g, "/"), body]));
function documentFor(route) {
  const key = [...outputs.keys()].find((path) => path.endsWith(`/site${route}index.html`));
  assert.ok(key, `${route} is a build output`);
  return outputs.get(key);
}

test("every Data Hub route renders without an empty traversal bar", () => {
  for (const route of HUB_ROUTES) {
    const html = documentFor(route);
    assert.doesNotMatch(html, /traversal-path-head/, `${route} has no hops, so no bar`);
    assert.doesNotMatch(html, /data-traversal-hop-count="0"/, `${route} has no zero-hop trail`);
  }
});

test("every Data Hub route opens on its records under the shared header, without the homepage shell", () => {
  for (const route of HUB_ROUTES) {
    const html = documentFor(route);
    assert.match(html, /<body[^>]*data-primary-context="(?:browse|now)"/, `${route} carries a hub context`);
    assert.match(html, /<header class="document-mast hub-mast">/, `${route} carries the shared header`);
    assert.ok(/<base href="\/"/.test(html) && html.includes('href="brand.css"'), `${route} loads the sheet that styles it`);
    assert.doesNotMatch(html, /class="(?:masthead|home-local-entry|home-topic-entry|now-entry-row|cr-tagline)"/, `${route} leaves the homepage shell behind`);
    assert.equal((html.match(/<h1\b/g) || []).length, 1, `${route} keeps one page heading`);
    assert.ok(html.indexOf('id="langNotice"') > html.indexOf('<main id="main"'), `${route} keeps the translation notice`);
    assert.ok(html.indexOf('id="sessionBanner"') > html.indexOf('<main id="main"'), `${route} keeps the signed-in banner`);
    assert.equal(html.includes('id="browse-child-nav"'), route !== "/now/", `${route} record-type tabs`);
    if (route !== "/now/") assert.match(html, /<section class="wrap hub-tabs" aria-label="Browse by type"[^>]*><div class="browse-child-nav"/, `${route} names the region its tabs sit in`);
  }
});

test("a language picked before the application starts is still bound beside the footer select", () => {
  for (const route of HUB_ROUTES) {
    const html = documentFor(route);
    const footer = html.slice(html.lastIndexOf("<footer"), html.lastIndexOf("</footer>"));
    assert.match(footer, /<\/select><script data-lang-select-early-bind="true">/, route);
    assert.equal((html.match(/data-lang-select-early-bind/g) || []).length, 1, route);
  }
});

test("the homepage keeps its own hero, and no slim-masthead rules are left over for hub routes", () => {
  const shell = readFileSync("site/app-shell.css", "utf8");
  assert.doesNotMatch(shell, /\[data-primary-context="(?:browse|now)"\]\) \.masthead/);
  assert.match(readFileSync("site/index.html", "utf8"), /<section class="home-local-entry"/);
});

test("Browse record-type cards ask plain-English questions and name sources without pipeline arrows", () => {
  const html = documentFor("/browse/");
  assert.equal((html.match(/class="browse-source-card"/g) || []).length, BROWSE_GROUPS.length);
  for (const group of BROWSE_GROUPS) {
    assert.match(group.description, /\?$/, `${group.label} subtitle is a question`);
    assert.doesNotMatch(`${group.description} ${group.sources}`, /parcel joins|property observations|Award census|solicitation snapshot|BBL|constellation|committee graph|person hub|→|->/);
  }
  assert.doesNotMatch(html, /browse-source-trail-join/);
  assert.doesNotMatch(html, /→<\/span><span class="browse-source-pill"/);
});
