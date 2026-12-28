import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import edgeWorker, { edgeRequestKind, isVendorDirectoryPath } from "../site/pages_edge.mjs";
import {
  VENDOR_DIRECTORY_PAGE_SIZE,
  buildVendorDirectoryView,
  renderVendorCapabilityPage,
  renderVendorDirectoryPage,
  vendorDirectoryXmlPayload,
  vendorPageXmlPayload,
} from "../site/vendor_capability_page.mjs";
import { buildVendorDocumentView } from "../site/vendor_document.mjs";
import { assertCapabilityParity, auditCapabilityHtml } from "../tools/verify_capability_ui_tier1.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/vendor_directory/${name}`, import.meta.url), "utf8"));
const vendors = fixture("vendors.json");
const agencies = fixture("agencies.json");
const registered = fixture("registered.json");
const contracts = JSON.parse(readFileSync(new URL("./fixtures/vendor_document/abm_contracts_browse.json", import.meta.url), "utf8"));

const reads = { vendors, agencies, registered };
const DIRECTORY_BUDGET = 30 * 1024;
const PAGE_BUDGET = 25 * 1024;

function visibleText(html) {
  return html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

test("the directory projects organizations.browse@1 into ranked vendor rows linked to /vendors/<name>/", () => {
  const view = buildVendorDirectoryView({}, reads);
  assert.equal(view.state, "available");
  assert.equal(view.total_count, vendors.results.length);
  assert.equal(view.items.length, VENDOR_DIRECTORY_PAGE_SIZE);
  const counts = view.items.map((item) => item.award_count);
  assert.deepEqual(counts, [...counts].sort((left, right) => right - left));
  for (const item of view.items) assert.match(item.href, /^\/vendors\/[^/]+\/$/);
  assert.ok(view.registered.length > 0 && view.registered.length <= 10);
  assert.ok(view.agencies.length > 1);
});

test("the directory page leads with a Vendors heading, a search form, an agency filter and real vendor links", () => {
  const view = buildVendorDirectoryView({}, reads);
  const html = renderVendorDirectoryPage(view, { currentHref: "https://cityscroll.org/vendors/" });
  assert.match(html, /<h1>Vendors<\/h1>/);
  assert.match(html, /<form[^>]*method="get"[^>]*action="\/vendors\/"/);
  assert.match(html, /<input type="search" name="q"/);
  assert.match(html, /<select name="agency">/);
  assert.match(html, /<h2 id="vendor-awards">Most matched awards<\/h2>/);
  assert.match(html, new RegExp(`${view.total_count.toLocaleString("en-US")} vendors with matched award notices`));
  assert.match(html, /<button type="submit" class="cap-button">Search<\/button>/);
  assert.doesNotMatch(html, /<button(?![^>]*class=)/);
  assert.match(html, /<h2 id="vendor-registered">Largest registered value<\/h2>/);
  assert.equal((html.match(/data-record-card="record"/g) || []).length, VENDOR_DIRECTORY_PAGE_SIZE + view.registered.length);
  assert.match(html, /awards we could match to this vendor/);
  assert.doesNotMatch(html, /linked award/);
  assert.match(html, /href="\/vendors\/[^"]+\/">/);
  assert.match(html, /rel="alternate" type="application\/xml"[^>]*href="\/vendors\/\?format=xml"/);
  assert.ok(Buffer.byteLength(html) <= DIRECTORY_BUDGET, `directory is ${Buffer.byteLength(html)} bytes`);
  assert.doesNotMatch(html, /<script/i);
});

test("the directory passes the Tier 1 audit and JSON, XML and HTML agree on every vendor", () => {
  const view = buildVendorDirectoryView({}, reads);
  const html = renderVendorDirectoryPage(view);
  const audit = auditCapabilityHtml(html, { route: "/vendors/", maxBytes: DIRECTORY_BUDGET, requireShellMarker: true });
  assert.deepEqual(audit.failures, []);
  const payload = vendorDirectoryXmlPayload(view);
  const parity = assertCapabilityParity({ route: "/vendors/", capabilityRef: "organizations.browse@1", capabilityPayload: payload, html });
  assert.deepEqual(parity.failures, []);
  assert.ok(parity.tokens.ids.length >= VENDOR_DIRECTORY_PAGE_SIZE);
});

test("an agency filter narrows the list to that agency's vendors and drops the citywide ranking", () => {
  const unfiltered = buildVendorDirectoryView({}, reads);
  const agency = unfiltered.agencies[0];
  const filtered = buildVendorDirectoryView({ agency: agency.id }, reads);
  assert.equal(filtered.agency, agency.id);
  assert.ok(filtered.total_count > 0 && filtered.total_count < unfiltered.total_count);
  const html = renderVendorDirectoryPage(filtered);
  assert.match(html, new RegExp(`<option value="${agency.id}" selected>`));
  assert.match(html, /<h2 id="vendor-awards">Matching vendors<\/h2>/);
  assert.match(html, /Clear filters/);
  // An unknown agency id is ignored rather than filtering everything away.
  assert.equal(buildVendorDirectoryView({ agency: "agency:id:not-real" }, reads).total_count, unfiltered.total_count);
});

test("pages are 25 vendors with previous and next links that keep the filters", () => {
  const second = buildVendorDirectoryView({ page: 2, query: "" }, reads);
  assert.equal(second.page, 2);
  const html = renderVendorDirectoryPage(second);
  assert.match(html, /href="\/vendors\/\?page=3" rel="next"/);
  assert.match(html, /href="\/vendors\/" rel="prev"/);
  assert.equal(buildVendorDirectoryView({ page: 999 }, reads).page, second.page_count);
});

test("the vendor name search is echoed into the field and the results heading", () => {
  const view = buildVendorDirectoryView({ query: "Wilson <b>" }, { ...reads, registered: null });
  const html = renderVendorDirectoryPage(view);
  assert.match(html, /value="Wilson &lt;b&gt;"/);
  assert.doesNotMatch(html, /<b>/);
  assert.doesNotMatch(html, /Largest registered value/);
});

test("a failed read is a plain retry state and an empty match says so", () => {
  const down = buildVendorDirectoryView({}, { vendors: null, agencies: null, registered: null });
  assert.equal(down.state, "unavailable");
  assert.match(renderVendorDirectoryPage(down), /could not be read/);
  const none = buildVendorDirectoryView({ query: "zzzz" }, { vendors: { ...vendors, results: [] }, agencies, registered: null });
  assert.equal(none.state, "empty");
  assert.match(renderVendorDirectoryPage(none), /No vendors match these filters/);
});

test("the vendor page renders inside the capability shell and agrees with its XML view", () => {
  const view = buildVendorDocumentView("ABM INDUSTRY GROUPS", contracts);
  const html = renderVendorCapabilityPage(view, { currentHref: "https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/" });
  assert.match(html, /data-capability-ui-shell="cityscroll.capability_ui_shell.v1"/);
  assert.match(html, /<h1>ABM INDUSTRY GROUPS LLC<\/h1>/);
  assert.match(html, /href="\/vendors\/ABM%20INDUSTRY%20GROUPS\/\?format=xml"/);
  const audit = auditCapabilityHtml(html, { route: "/vendors/ABM%20INDUSTRY%20GROUPS/", maxBytes: PAGE_BUDGET, requireShellMarker: true });
  assert.deepEqual(audit.failures, []);
  const parity = assertCapabilityParity({
    route: "/vendors/ABM%20INDUSTRY%20GROUPS/",
    capabilityRef: "contracts.browse@1",
    capabilityPayload: vendorPageXmlPayload(view),
    html,
  });
  assert.deepEqual(parity.failures, []);
  // No nested footprint boxes and no link back to the vendor itself.
  assert.doesNotMatch(html, /VENDOR CITY FOOTPRINT|VENDOR CONNECTIONS|Back to ABM/i);
});

test("the vendor page shows only the observed figure when no registered amount exists", () => {
  const awardsOnly = structuredClone(contracts);
  for (const result of awardsOnly.results) {
    result.lifecycle_stages = result.lifecycle_stages.filter((stage) => stage.stage !== "registered_contract");
    result.fields.contract_amount = null;
  }
  const html = renderVendorCapabilityPage(buildVendorDocumentView("ABM INDUSTRY GROUPS", awardsOnly));
  assert.doesNotMatch(html, /Registered total/);
});

test("semantic XML carries the same vendor identifiers and titles as the HTML", () => {
  const view = buildVendorDirectoryView({}, reads);
  const xml = serializeCapabilityXml("organizations.browse@1", vendorDirectoryXmlPayload(view), { route: "/vendors/" });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /capability="organizations.browse@1"/);
  for (const item of view.items) assert.ok(xml.includes(item.id), item.id);
});

function edgeEnv(onAsset = () => {}) {
  return {
    ASSETS: { fetch: async (request) => { onAsset(request); return new Response("<title>CityScroll · track RFPs</title>", { status: 200 }); } },
    CONTRACTS_READ_MODEL: "https://reads.test/contracts",
    PEOPLE_ORGANIZATIONS_READ_MODEL: "https://reads.test/people-organizations",
  };
}

async function withReads(responder, run) {
  const original = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    requested.push(url);
    return responder(url);
  };
  try { return await run(requested); } finally { globalThis.fetch = original; }
}

function directoryResponder(url) {
  if (url.pathname.endsWith("/contracts/analysis")) return Response.json(registered);
  if (url.searchParams.get("kind") === "agency") return Response.json(agencies);
  if (url.searchParams.get("kind") === "vendor") return Response.json(vendors);
  return new Response("unexpected", { status: 500 });
}

test("the edge answers /vendors/ with the directory and never falls through to the SPA", async () => {
  let assetFetches = 0;
  await withReads(directoryResponder, async (requested) => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/"), edgeEnv(() => { assetFetches += 1; }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    assert.match(response.headers.get("cache-control"), /s-maxage=300/);
    assert.equal(response.headers.get("vary"), "Accept");
    const html = await response.text();
    assert.match(html, /<h1>Vendors<\/h1>/);
    assert.doesNotMatch(html, /What's near you|track RFPs/);
    assert.ok(Buffer.byteLength(html) <= 35 * 1024);
    assert.equal(assetFetches, 0);
    assert.deepEqual([...new Set(requested.map((url) => url.host))], ["reads.test"]);
  });
});

test("bare /vendors redirects to the canonical directory", async () => {
  const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors?q=abm"), edgeEnv());
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("location"), "https://cityscroll.org/vendors/?q=abm");
  assert.equal(isVendorDirectoryPath("/vendors"), true);
  assert.equal(isVendorDirectoryPath("/vendors/"), true);
  assert.equal(isVendorDirectoryPath("/vendors/ABM/"), false);
  assert.equal(edgeRequestKind("https://cityscroll.org/vendors/"), "vendor-directory");
  assert.equal(edgeRequestKind("https://cityscroll.org/vendors/ABM/"), "entity");
});

test("?format=xml and Accept: application/xml return the semantic view of the same read", async () => {
  await withReads(directoryResponder, async () => {
    for (const request of [
      new Request("https://cityscroll.org/vendors/?format=xml"),
      new Request("https://cityscroll.org/vendors/", { headers: { Accept: "application/xml" } }),
    ]) {
      const response = await edgeWorker.fetch(request, edgeEnv());
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /application\/xml/);
      const xml = await response.text();
      assert.match(xml, /<cityscroll-view[^>]*capability="organizations.browse@1"/);
    }
  });
});

test("a search reaches the capability as a query and the registered ranking is not read", async () => {
  await withReads(directoryResponder, async (requested) => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/?q=wilson"), edgeEnv());
    assert.equal(response.status, 200);
    const vendorReads = requested.filter((url) => url.searchParams.get("kind") === "vendor");
    assert.equal(vendorReads.length, 1);
    assert.equal(vendorReads[0].searchParams.get("q"), "wilson");
    assert.equal(requested.some((url) => url.pathname.endsWith("/analysis")), false);
  });
});

test("the directory uses the published organizations model when the browse adapter is unavailable", async () => {
  const model = {
    schema: "cityscroll.people_organizations_read_model.v2",
    generated_at: "2026-12-21T00:00:00Z",
    row_kinds: ["vendor", "agency"],
    relation_states: ["published"],
    counts: { vendor: 1, agency: 1 },
    rows: [
      {
        kind: "vendor",
        id: "vendor:stem:ACME",
        label: "Acme Supplies LLC",
        href: "/vendors/ACME/",
        entity_ref: "vendor:stem:ACME",
        relation_state: "published",
        award_count: 4,
        agency_count: 1,
        agency_ids: ["agency:id:parks"],
        search_text: "acme supplies",
      },
      {
        kind: "agency",
        id: "agency:id:parks",
        label: "Parks",
        href: "/agencies/parks/",
        relation_state: "published",
        search_text: "parks",
      },
    ],
  };
  await withReads(async () => new Response("down", { status: 503 }), async () => {
    const env = edgeEnv();
    env.ASSETS = {
      fetch: async (request) => {
        const url = new URL(String(request.url));
        if (url.pathname === "/data/people_organizations_read_model.json") return Response.json(model);
        return new Response("<title>shell</title>", { status: 200, headers: { "content-type": "text/html" } });
      },
    };
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/"), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Acme Supplies LLC/);
    assert.match(html, /href="\/vendors\/ACME\/"/);
    assert.match(html, /data-vendor-directory-state="available"/);
    assert.doesNotMatch(html, /could not be read/);
  });
});

test("an unavailable read answers 503 uncached", async () => {
  await withReads(async () => new Response("down", { status: 503 }), async () => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/"), edgeEnv());
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(await response.text(), /could not be read/);
  });
});

test("the vendor route serves semantic XML for ?format=xml", async () => {
  await withReads(async () => Response.json(contracts), async () => {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/ABM%20INDUSTRY%20GROUPS/?format=xml"), edgeEnv());
    assert.equal(response.status, 200);
    const xml = await response.text();
    assert.match(xml, /capability="contracts.browse@1"/);
    assert.match(xml, /ABM INDUSTRY GROUPS LLC/);
  });
});

test("handleVendorDirectory caches 200 responses in caches.default separately by format and skips 503", async () => {
  const store = new Map();
  let putCalls = 0;
  const previousCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        putCalls += 1;
        assert.equal(res.headers.get("vary"), null, "stored cache entry must omit Vary: Accept for Cloudflare caches.default");
        store.set(req.url, res.clone());
      },
    },
  };
  try {
    await withReads(directoryResponder, async (requested) => {
      const waited = [];
      const ctx = { waitUntil(promise) { waited.push(promise); } };
      const first = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/?page=1&q=wilson"), edgeEnv(), ctx);
      assert.equal(first.status, 200);
      assert.equal(waited.length, 1, "edge cache writes must register with ctx.waitUntil so Workers keep them alive");
      await Promise.all(waited);
      assert.equal(putCalls, 1);
      const readsAfterFirst = requested.length;

      const second = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/?q=wilson&page=1"), edgeEnv(), ctx);
      assert.equal(second.status, 200);
      assert.equal(second.headers.get("vary"), "Accept");
      assert.equal(requested.length, readsAfterFirst);
      assert.equal(await second.text(), await first.text());

      const xml = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/?q=wilson&page=1&format=xml"), edgeEnv(), ctx);
      assert.equal(xml.status, 200);
      assert.match(xml.headers.get("content-type"), /application\/xml/);
      assert.equal(waited.length, 2);
      await Promise.all(waited);
      assert.equal(putCalls, 2);
    });
    await withReads(async () => new Response("down", { status: 503 }), async () => {
      const unavailable = await edgeWorker.fetch(new Request("https://cityscroll.org/vendors/?q=missing"), edgeEnv());
      assert.equal(unavailable.status, 503);
      assert.equal(putCalls, 2);
    });
  } finally {
    globalThis.caches = previousCaches;
  }
});

test("missing static JS/CSS assets return 404 instead of falling through to the HTML app shell", async () => {
  const env = {
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/app-shell.css") {
          return new Response("body { margin: 0; }", {
            status: 200,
            headers: { "Content-Type": "text/css; charset=utf-8" },
          });
        }
        return new Response("<!doctype html><html>shell</html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    },
  };
  const missingJs = await edgeWorker.fetch(new Request("https://cityscroll.org/clarity.js"), env);
  assert.equal(missingJs.status, 404);
  assert.match(missingJs.headers.get("content-type"), /text\/plain/);
  const headJs = await edgeWorker.fetch(new Request("https://cityscroll.org/retired.mjs", { method: "HEAD" }), env);
  assert.equal(headJs.status, 404);
  assert.equal(await headJs.text(), "");
  const presentCss = await edgeWorker.fetch(new Request("https://cityscroll.org/app-shell.css"), env);
  assert.equal(presentCss.status, 200);
  assert.match(presentCss.headers.get("content-type"), /text\/css/);
});
