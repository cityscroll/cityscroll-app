// Every capability route, the Browse directory, and the retired application-shell
// fallbacks, held without a browser.

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import edgeWorker, { edgeRequestKind, RETIRED_FALLBACK_FAMILIES, retiredFallbackResponse } from "../site/pages_edge.mjs";
import { BROWSE_FACETS, BROWSE_GROUPS } from "../site/browse_view.mjs";
import {
  BROWSE_DIRECTORY_COUNTED,
  BROWSE_STARTER_SEARCHES,
  loadBrowseDirectory,
  renderBrowseCapabilityPage,
  renderBrowseCapabilityXml,
} from "../site/browse_capability_page.mjs";
import {
  APPLICATION_SHELL_SENTINEL,
  BROWSE_DIRECTORY_MAX_BYTES,
  RETAINED_LEGACY_ROUTES,
  verifyAllCapabilityRoutes,
} from "../tools/capability_ui_route_matrix.mjs";
import { auditCapabilityHtml, DEFAULT_MAX_HTML_BYTES, RECORD_CARD_LIST_MAX_HTML_BYTES } from "../tools/verify_capability_ui_tier1.mjs";
import { loadSharedMeetingReadModelFromAssets } from "../site/shared_meeting_edge_load.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SITE = resolve(ROOT, "site");

function siteAssets({ missing = [] } = {}) {
  return {
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (missing.includes(pathname)) return new Response("missing", { status: 404 });
      const file = resolve(SITE, `.${pathname}`);
      if (file.startsWith(`${SITE}${sep}`) && existsSync(file) && statSync(file).isFile()) return new Response(readFileSync(file), { status: 200 });
      if (pathname.startsWith("/data/")) return new Response("missing", { status: 404 });
      return new Response(`<!doctype html><title>CityScroll</title>${APPLICATION_SHELL_SENTINEL}`, { status: 200 });
    },
  };
}

const visible = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("every capability route renders through the edge within budget and matches its capability payload and XML 1:1", async () => {
  const report = await verifyAllCapabilityRoutes();
  const failures = report.routes.flatMap((route) => route.failures);
  assert.deepEqual(failures, []);
  assert.equal(report.ok, true);
  const rendered = report.routes.filter((route) => route.status === 200);
  assert.ok(rendered.length >= 12, `${rendered.length} rendered routes`);
  assert.ok(report.routes.length >= 16, `${report.routes.length} routes in the matrix`);
  for (const route of ["/browse/", "/browse/contracts/", "/browse/meetings/", "/browse/property/", "/browse/rules/", "/browse/exams/", "/vendors/"]) {
    assert.ok(rendered.some((entry) => entry.route === route), `no rendered route ${route}`);
  }
  for (const family of ["/notices/", "/procurements/", "/vendors/"]) {
    assert.ok(rendered.some((entry) => entry.route.startsWith(family) && entry.route !== family), `no rendered record under ${family}`);
  }
  // Record-card lists carry their own ceiling; every other route keeps the 35 KB default.
  const cardLists = new Set(["/browse/contracts/", "/browse/contracts/?mode=award", "/browse/meetings/", "/browse/meetings/?when=past", "/browse/rules/", "/browse/rules/?stage=adoption", "/browse/exams/"]);
  for (const route of rendered) {
    const budget = cardLists.has(route.route) ? RECORD_CARD_LIST_MAX_HTML_BYTES : DEFAULT_MAX_HTML_BYTES;
    assert.ok(route.max_bytes <= budget, `${route.route} audits against ${route.max_bytes} bytes`);
    assert.ok(route.bytes <= budget, `${route.route} is ${route.bytes} bytes`);
  }
  assert.ok(rendered.find((route) => route.route === "/browse/").bytes <= BROWSE_DIRECTORY_MAX_BYTES);
});

test("routes that keep their earlier document are declared with the reason", () => {
  const now = RETAINED_LEGACY_ROUTES.find((entry) => entry.route === "/now/");
  assert.ok(now, "/now/ is listed");
  assert.match(now.reason, /no capability/);
  for (const entry of RETAINED_LEGACY_ROUTES) assert.ok(entry.reason.length > 40, entry.route);
});

test("the Browse directory keeps every record family, its links and the search box, with no script of its own", async () => {
  const env = { ASSETS: siteAssets() };
  const response = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/"), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const html = await response.text();
  assert.ok(Buffer.byteLength(html) <= BROWSE_DIRECTORY_MAX_BYTES, `${Buffer.byteLength(html)} bytes`);
  assert.deepEqual(auditCapabilityHtml(html, { route: "/browse/", maxBytes: BROWSE_DIRECTORY_MAX_BYTES, requireShellMarker: true }).failures, []);
  assert.ok(!html.includes(APPLICATION_SHELL_SENTINEL));
  assert.doesNotMatch(html, /<script\b/);
  const main = html.match(/<main\b[\s\S]*?<\/main>/)[0];
  const footer = html.match(/<footer\b[\s\S]*?<\/footer>/)[0];
  assert.doesNotMatch(main, /Semantic XML|Use with AI|Structured view/);
  assert.match(footer, /For developers: <a href="\/browse\/\?format=xml">Semantic XML →<\/a> <a href="\/use-with-ai\/">Use with AI \(MCP\) →<\/a>/);
  const text = visible(html);
  for (const group of BROWSE_GROUPS) {
    assert.ok(text.includes(group.label), group.label);
    assert.ok(text.includes(group.description), group.description);
    for (const child of group.children) {
      const route = child.route || (child.facet ? BROWSE_FACETS[child.facet]?.route : null);
      if (route) assert.ok(html.includes(`href="${route}"`), `${group.id} links ${route}`);
      assert.ok(text.includes(child.linkLabel || child.label), `${group.id} names ${child.linkLabel || child.label}`);
    }
  }
  assert.match(html, /<form class="cap-directory-search" method="get" action="\/search\/" role="search" data-capability-ref="search\.federated@1">/);
  assert.match(html, /<input id="browse-search-q" name="q" type="search" value=""/);
  assert.match(html, /data-external-bridge-slot="browse-banner"/);
  assert.match(html, /href="\/guide\/reference\/sources-and-coverage\/"/);
  assert.doesNotMatch(html, /class="cap-directory-pill"/, "Browse directory renders no inert non-clickable child pills");
  assert.match(html, /href="\/vendors\/"/);
  assert.match(html, /href="\/browse\/people\/\?kind=committee"/);
  for (const groupId of Object.keys(BROWSE_DIRECTORY_COUNTED)) assert.match(html, new RegExp(`id="source-${groupId}"[^>]*data-capability-ref=`));
  // Starter searches inside the search form teach the query grammar with pure GET links.
  assert.match(html, /data-browse-starters/);
  for (const starter of BROWSE_STARTER_SEARCHES) {
    assert.ok(html.includes(`href="${starter.href}"`), `missing starter search ${starter.href}`);
  }
  // Live collection shortcuts have unique accessible names and never advertise a zero count.
  const shortcutLinks = [...html.matchAll(/<a class="cap-directory-shortcut" href="([^"]+)" data-browse-shortcut>([\s\S]*?)<\/a>/g)]
    .map(([, href, inner]) => ({ href, text: visible(inner).trim() }));
  assert.ok(shortcutLinks.length >= 8, `expected live shortcuts across collections, got ${shortcutLinks.length}`);
  assert.equal(new Set(shortcutLinks.map((entry) => entry.text.replace(/\s+\d[\d,]*$/, ""))).size, shortcutLinks.length, "shortcut labels stay distinct across collections");
  for (const entry of shortcutLinks) {
    assert.doesNotMatch(entry.text, /\s0$/, `zero-count shortcut advertised: ${entry.text}`);
  }
  // Records -> Leads bridge sits below the record types with 3 ready cross-record questions.
  assert.match(html, /data-browse-leads-bridge/);
  assert.ok(html.indexOf("data-browse-families") < html.indexOf("data-browse-leads-bridge"), "Leads bridge follows Record types");
  assert.match(html, /href="\/leads\/"/);
  assert.equal((html.match(/href="\/leads\/questions\/"/g) || []).length, 1);
  assert.equal((html.match(/class="cap-directory-question-link"/g) || []).length, 3);
});

test("a search handed off to Browse keeps its words, and the bare path redirects to the directory", async () => {
  const env = { ASSETS: siteAssets() };
  const handoff = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/?walk_source=search&walk_query=street+trees"), env);
  assert.equal(handoff.status, 200);
  assert.match(await handoff.text(), /name="q" type="search" value="street trees"/);
  const bare = await edgeWorker.fetch(new Request("https://cityscroll.org/browse?walk_source=near_you"), env);
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get("location"), "https://cityscroll.org/browse/?walk_source=near_you");
  const head = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/", { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("the directory's XML view carries the same families and counts as its HTML", async () => {
  const env = { ASSETS: siteAssets() };
  const xmlResponse = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/?format=xml"), env);
  assert.match(xmlResponse.headers.get("content-type"), /application\/xml/);
  const xml = await xmlResponse.text();
  assert.match(xml, /<cityscroll-view[^>]*capability="search\.federated@1"[^>]*route="\/browse\/"/);
  const readAsset = (path) => env.ASSETS.fetch(new Request(`https://cityscroll.org${path}`));
  const directory = await loadBrowseDirectory({ readAsset, clock: new Date("2026-12-02T12:00:00Z") });
  assert.equal(renderBrowseCapabilityXml(directory), renderBrowseCapabilityXml(directory));
  for (const item of directory.items) assert.ok(xml.includes(`<id>${item.id}</id>`), item.id);
  for (const starter of BROWSE_STARTER_SEARCHES) assert.ok(xml.includes(`<query>${starter.query}</query>`), starter.query);
  assert.ok(xml.includes("<cross_record_questions count=\"3\">"), "XML projects the 3 cross-record bridge questions");
});

test("a family whose capability cannot be read keeps its card and links and prints no count", async () => {
  const assets = siteAssets({ missing: ["/data/rules_domain_observations.json", "/data/lead_questions.json"] });
  const readAsset = (path) => assets.fetch(new Request(`https://cityscroll.org${path}`));
  const env = { ASSETS: assets };
  const loadMeetingsModel = () => loadSharedMeetingReadModelFromAssets((binding, request, path) => binding.ASSETS.fetch(new Request(`https://cityscroll.org${path}`)), env, new Request("https://cityscroll.org/"));
  const directory = await loadBrowseDirectory({ readAsset, clock: new Date("2026-12-02T12:00:00Z"), loadMeetingsModel });
  assert.equal(directory.items.find((item) => item.id === "meetings-decisions").availability, "complete");
  const rules = directory.items.find((item) => item.id === "rules-mandates");
  assert.equal(rules.availability, "unavailable");
  assert.equal(rules.total_count, null);
  assert.deepEqual(rules.shortcuts, []);
  assert.deepEqual(directory.cross_record_questions, []);
  assert.equal(directory.availability, "partial");
  const html = renderBrowseCapabilityPage(directory);
  assert.match(visible(html), /Counts for Rules could not be read just now/);
  assert.match(html, /href="\/browse\/rules\/"/);
  const rulesCard = html.slice(html.indexOf('id="source-rules-mandates"'), html.indexOf('id="source-meetings-decisions"'));
  assert.doesNotMatch(rulesCard, /cap-directory-count/);
  assert.doesNotMatch(rulesCard, /data-browse-shortcuts/);
  // Missing lead_questions.json degrades cleanly while keeping the Leads bridge links.
  assert.match(html, /data-browse-leads-bridge/);
  assert.doesNotMatch(html, /class="cap-directory-question-link"/);
  assert.equal((html.match(/href="\/leads\/questions\/"/g) || []).length, 1);
});

test("a path in a retired family that no handler answers is a redirect or a plain not-found page, never the application shell", async () => {
  const env = { ASSETS: siteAssets() };
  for (const family of RETIRED_FALLBACK_FAMILIES) {
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org${family.prefix}nothing/here/`), env);
    assert.equal(response.status, 404, family.prefix);
    const body = await response.text();
    assert.ok(!body.includes(APPLICATION_SHELL_SENTINEL), family.prefix);
    assert.match(body, new RegExp(`href="${family.href.replaceAll("/", "\\/")}"`));
    assert.ok(Buffer.byteLength(body) < 1024);
  }
  const index = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/index.html?when=past"), env);
  assert.equal(index.status, 301);
  assert.equal(index.headers.get("location"), "https://cityscroll.org/browse/meetings/?when=past");
  assert.equal(retiredFallbackResponse(new Request("https://cityscroll.org/agencies/x/y/"), new URL("https://cityscroll.org/agencies/x/y/")), null);
  // The local built-site server routes by request kind, as production routes these families to the worker.
  assert.equal(edgeRequestKind("https://cityscroll.org/browse/"), "browse");
  assert.equal(edgeRequestKind("https://cityscroll.org/procurements/"), "retired-fallback");
  assert.equal(edgeRequestKind("https://cityscroll.org/now/"), "asset");
  const head = retiredFallbackResponse(new Request("https://cityscroll.org/notices/", { method: "HEAD" }), new URL("https://cityscroll.org/notices/"));
  assert.equal(head.status, 404);
  assert.equal(await head.text(), "");
});

test("the Tier 1 verifier and its route matrix start no browser and make no network read", () => {
  for (const path of ["tools/verify_capability_ui_tier1.mjs", "tools/capability_ui_route_matrix.mjs"]) {
    const source = readFileSync(resolve(ROOT, path), "utf8");
    assert.doesNotMatch(source, /from\s+["'](?:playwright|puppeteer|@playwright\/test)|require\(["'](?:playwright|puppeteer)|child_process|chromium\.launch/, path);
  }
});
