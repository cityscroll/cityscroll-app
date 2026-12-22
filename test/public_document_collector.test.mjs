/**
 * Public document routes must ship the first-party collector. Module scripts
 * load without blocking first paint, and the collector keeps its own privacy
 * rules and production switch.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { renderCapabilityPageShell } from "../site/capability_ui_shell.mjs";
import { parseContractsQuery, renderContractsCapabilityPage } from "../site/contracts_capability_page.mjs";
import { parseLandQuery, renderLandCapabilityPage } from "../site/land_capability_page.mjs";
import edgeWorker, { renderNoticeDocument } from "../site/pages_edge.mjs";
import { buildSearchDocument } from "../site/primary_document_view.mjs";

const COLLECTOR = '<script type="module" src="/analytics.js?v=1.4.0"></script>';

function assertCollector(html, route) {
  const matches = html.match(/<script\b[^>]*analytics\.js[^>]*>/g) || [];
  assert.equal(matches.length, 1, `${route} must include the collector once`);
  assert.match(html, /type="module"/);
  assert.ok(html.includes(COLLECTOR), route);
}

test("each public document route family includes the collector", () => {
  const contracts = renderContractsCapabilityPage(
    { results: [], availability: "unavailable", total_matches: 0 },
    { state: parseContractsQuery(""), options: { agencies: [] } },
  );
  const zoning = renderLandCapabilityPage(
    { results: [], availability: "unavailable", total_matches: 0 },
    { state: parseLandQuery("") },
  );
  const notice = renderNoticeDocument({
    title: "Sample notice",
    canonical: "https://cityscroll.org/notices/sample",
    id: "sample",
    bodyHtml: "<p>Public record</p>",
  });
  assertCollector(contracts, "/browse/contracts/");
  assertCollector(zoning, "/browse/zoning/");
  assertCollector(notice, "/notices/sample");
  assert.match(contracts, /data-route="\/browse\/contracts\/"/);
  assert.match(zoning, /data-route="\/browse\/zoning\/"/);
});

test("the agency directory response includes the collector when the static file does not", async () => {
  const response = await edgeWorker.fetch(new Request("https://cityscroll.org/agencies/"), {
    ASSETS: {
      fetch(request) {
        const url = new URL(request.url);
        assert.equal(url.pathname, "/agencies/");
        return new Response("<!doctype html><html><body><main>Agencies</main></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
  });
  assert.equal(response.status, 200);
  assertCollector(await response.text(), "/agencies/");
});

test("browse, property, and vendor shells stay free of the collector", () => {
  for (const route of ["/browse/", "/browse/property/", "/vendors/"]) {
    const html = renderCapabilityPageShell({ route, title: "Directory", bodyHtml: "" });
    assert.equal(html.includes("<script"), false, route);
  }
});

test("a document that already loads the collector does not load it twice", () => {
  const search = buildSearchDocument();
  assertCollector(search, "/search/");
  const shell = renderCapabilityPageShell({
    route: "/browse/contracts/",
    title: "Contracts",
    extraHeadHtml: '\n  <script type="module" src="/analytics.js?v=1.4.0"></script>',
    bodyHtml: "",
  });
  assertCollector(shell, "shell with existing collector");
});
