import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { BROWSE_GROUPS } from "../site/browse_view.mjs";
import { primaryDocumentOutputs } from "../tools/build_primary_documents.mjs";

// Data Hub routes open on records. These checks read the exact documents the
// build emits (no browser), so they also guard the no-JS first paint.
const HUB_ROUTES = ["/now/", "/browse/", "/browse/contracts/", "/browse/rules/", "/browse/meetings/", "/browse/exams/", "/browse/documents/"];
const HUB_CONTEXT = ':is([data-primary-context="browse"],[data-primary-context="now"])';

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

test("every Data Hub route is in a context the slim masthead selects", () => {
  const appCss = readFileSync("site/app-shell.css", "utf8");
  assert.ok(appCss.includes(`${HUB_CONTEXT} .masthead .home-local-entry`), "app-shell.css ships the slim masthead rules");
  for (const route of HUB_ROUTES) {
    const html = documentFor(route);
    assert.match(html, /<body[^>]*data-primary-context="(?:browse|now)"/, `${route} carries a hub context`);
    assert.ok(
      html.includes('href="/app-shell.css"') || html.includes(`${HUB_CONTEXT} .masthead .home-local-entry`),
      `${route} ships the slim masthead rules`,
    );
  }
});

test("the slim masthead replaces the homepage address card and wrapped pills on hub routes", () => {
  const shell = readFileSync("site/app-shell.css", "utf8");
  const hidden = shell.slice(shell.indexOf(`${HUB_CONTEXT} .masthead .home-local-entry`));
  const selectorList = hidden.slice(0, hidden.indexOf("{display:none}"));
  for (const part of [".home-local-entry", ".cr-rule--mid", ".cr-tagline", ".browse-facet-label", ".now-entry span"]) {
    assert.ok(selectorList.includes(`.masthead ${part}`), `${part} is hidden on hub routes`);
  }
  // The primary links stay as one compact row instead of being hidden or wrapped into ovals.
  assert.match(shell, new RegExp(`${HUB_CONTEXT.replace(/[()[\]]/g, "\\$&")} \\.masthead \\.now-entry-row\\{display:flex;flex-wrap:wrap;justify-content:center`));
  // The old route-by-route override is gone: the slim treatment is the hub default.
  assert.doesNotMatch(shell, /body:has\(#tab-money\.active\) \.now-entry-row/);
  // The homepage keeps its own hero: the markup is still in the shell and no rule hides it for home.
  assert.match(readFileSync("site/index.html", "utf8"), /<section class="home-local-entry"/);
  assert.doesNotMatch(selectorList, /data-primary-context="home"/);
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
