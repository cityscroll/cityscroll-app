import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker from "../src/worker.mjs";
import {
  START_HOMEPAGE_HTML,
  handleStartHomepage,
  startPreviewRequest,
  startPreviewResponse,
  startRedirectResponse,
  usesStartPreview,
} from "../../site/start/response.mjs";
import pagesEdge from "../../site/_worker.js";

const ctx = { waitUntil() {}, passThroughOnException() {} };

class HeadRewriter {
  on(selector, handler) {
    assert.equal(selector, "head");
    handler.element({ append: html => { this.assets = html; } });
    return this;
  }
  transform(response) {
    const assets = this.assets;
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode((await response.text()).replace("</head>", assets + "</head>")));
        controller.close();
      },
    });
    return new Response(stream, response);
  }
}

test("request/response helpers strip validators on rewrite and preserve public cache headers", async () => {
  const request = new Request("https://cityscroll.org/browse/?q=Astoria", {
    headers: { Cookie: "unrelated=abc; cityscroll_start_preview=1", "If-None-Match": "older" },
  });
  assert.equal(usesStartPreview(request), true);
  assert.equal(usesStartPreview(new Request(request.url, { headers: { Cookie: "cityscroll_start_preview=0" } })), false);
  const refreshed = startPreviewRequest(request);
  assert.equal(refreshed.url, request.url);
  assert.equal(refreshed.headers.get("if-none-match"), null);
  assert.equal(request.headers.get("if-none-match"), "older");

  const source = new Response("<html><head></head><body>Records</body></html>", {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60", ETag: "public-page" },
  });
  const rewritten = startPreviewResponse(source, HeadRewriter);
  assert.equal(rewritten.headers.get("cache-control"), "public, max-age=60");
  assert.equal(rewritten.headers.get("etag"), null);
  const html = await rewritten.text();
  assert.match(html, /<script type="module" src="\/start\/preview\.mjs"><\/script>/);
  assert.match(html, /<body>Records<\/body>/);
  const json = Response.json({ items: [] });
  const missing = new Response("missing", { status: 404, headers: { "Content-Type": "text/html" } });
  assert.equal(startPreviewResponse(json, HeadRewriter), json);
  assert.equal(startPreviewResponse(missing, HeadRewriter), missing);

  const head = handleStartHomepage(new Request("https://cityscroll.org/", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("cache-control"), "public, max-age=300, must-revalidate");
  assert.equal(head.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await head.text(), "");
  const redir = startRedirectResponse("?utm=1");
  assert.equal(redir.status, 301);
  assert.equal(redir.headers.get("location"), "/?utm=1");
  assert.equal(redir.headers.get("cache-control"), "public, max-age=300");
  assert.equal(redir.headers.get("x-content-type-options"), null);
});

test("tracking and unrecognized root queries stay on the promoted homepage", async () => {
  const workerSource = readFileSync(new URL("../../site/start/response.mjs", import.meta.url), "utf8");
  const allowlistStart = workerSource.indexOf("NEAR_YOU_ROOT_DEEP_LINK_PARAMS = Object.freeze([");
  const allowlistEnd = workerSource.indexOf("]);", allowlistStart);
  const allowlist = workerSource.slice(allowlistStart, allowlistEnd);
  assert.match(allowlist, /"geo"/);
  assert.match(allowlist, /"lens"/);
  for (const tracking of ["referrer", "utm_source", "utm_medium", "utm_campaign", "ref", "fbclid", "gclid", "mc_cid", "mc_eid", "foo"]) {
    assert.doesNotMatch(allowlist, new RegExp(`"${tracking}"`), tracking);
  }

  const homepageQueries = [
    "",
    "?referrer=luma",
    "?utm_source=demo",
    "?utm_source=x&utm_medium=y&utm_campaign=z",
    "?foo=bar",
    "?ref=newsletter&fbclid=abc&gclid=def&mc_cid=1&mc_eid=2",
    "?_smoke=1797172050445",
  ];
  for (const host of ["cityscroll.org", "www.cityscroll.org"]) {
    for (const search of homepageQueries) {
      for (const method of ["GET", "HEAD"]) {
        const label = `${method} ${host}/${search}`;
        const response = await worker.fetch(new Request(`https://${host}/${search}`, {
          method,
          headers: { Accept: "text/html" },
        }), {}, ctx);
        assert.equal(response.status, 200, label);
        assert.equal(response.headers.get("location"), null, label);
        assert.equal(response.headers.get("cache-control"), "public, max-age=300, must-revalidate", label);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff", label);
        assert.match(response.headers.get("content-type"), /text\/html/, label);
        const body = await response.text();
        if (method === "HEAD") assert.equal(body, "", label);
        else {
          assert.equal(body, START_HOMEPAGE_HTML, label);
          assert.doesNotMatch(body, /data-near-you-root/, label);
        }
      }
    }
  }

  const legacy = await worker.fetch(new Request("https://cityscroll.org/?geo=nta2020:BK42&lens=meetings", {
    headers: { Accept: "text/html" },
  }), {}, ctx);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get("location"), null);
  assert.match(await legacy.text(), /data-near-you-root/);

  const trackedLegacy = await worker.fetch(new Request("https://cityscroll.org/?utm_source=demo&referrer=luma&boro=Queens", {
    headers: { Accept: "text/html" },
  }), {}, ctx);
  assert.equal(trackedLegacy.status, 200);
  assert.match(await trackedLegacy.text(), /data-near-you-root/);
});

test("Worker serves the promoted homepage at / without a cookie and redirects /start/ to /", async () => {
  const root = await worker.fetch(new Request("https://cityscroll.org/", { headers: { Accept: "text/html" } }), {}, ctx);
  assert.equal(root.status, 200);
  assert.match(root.headers.get("content-type"), /text\/html/);
  assert.equal(await root.text(), START_HOMEPAGE_HTML);

  const wwwRoot = await worker.fetch(new Request("https://www.cityscroll.org/"), {}, ctx);
  assert.equal(wwwRoot.status, 200);
  assert.match(await wwwRoot.text(), /Follow what New York City is doing/);

  for (const legacy of ["https://cityscroll.org/start", "https://cityscroll.org/start/"]) {
    const redirect = await worker.fetch(new Request(legacy), {}, ctx);
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get("location"), "/");
  }

  const wranglerToml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(wranglerToml, /pattern = "cityscroll\.org\/start"/);
  assert.match(wranglerToml, /pattern = "cityscroll\.org\/start\/"/);
  assert.doesNotMatch(wranglerToml, /pattern = "cityscroll\.org\/start\*"/);

  const priorRewriter = globalThis.HTMLRewriter;
  globalThis.HTMLRewriter = HeadRewriter;
  try {
    const following = await worker.fetch(new Request("https://cityscroll.org/following", {
      headers: { Accept: "text/html" },
    }), {}, ctx);
    assert.equal(following.status, 200);
    assert.match(await following.text(), /src="\/start\/preview\.mjs"/);

    const nearYou = await worker.fetch(new Request("https://cityscroll.org/near-you/", {
      headers: { Accept: "text/html" },
    }), {}, ctx);
    assert.equal(nearYou.status, 200);
    const nearYouHtml = await nearYou.text();
    assert.match(nearYouHtml, /data-near-you-root/);
    assert.match(nearYouHtml, /src="\/start\/preview\.mjs"/);

    const legacyNearYouQuery = await worker.fetch(new Request("https://cityscroll.org/?geo=nta2020:BK42&lens=meetings", {
      headers: { Accept: "text/html" },
    }), {}, ctx);
    assert.equal(legacyNearYouQuery.status, 200);
    assert.match(await legacyNearYouQuery.text(), /data-near-you-root/);
  } finally {
    globalThis.HTMLRewriter = priorRewriter;
  }

  const priorFetch = globalThis.fetch;
  let forwarded;
  globalThis.fetch = async (url, options) => {
    forwarded = { url, options };
    return new Response("<html><head></head><body>Browse remains public</body></html>", {
      headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=60", ETag: "browse-public" },
    });
  };
  try {
    const browse = await worker.fetch(new Request("https://cityscroll.org/browse/?q=parks", {
      headers: { Accept: "text/html", "If-None-Match": "browse-public" },
    }), {}, ctx);
    const upstream = new URL(forwarded.url);
    assert.equal(upstream.pathname + upstream.search, "/browse/?q=parks");
    assert.equal(forwarded.options.headers.get("if-none-match"), "browse-public");
    assert.equal(browse.headers.get("cache-control"), "public, max-age=60");
    assert.equal(browse.headers.get("etag"), "browse-public");
    assert.doesNotMatch(await browse.text(), /start\/preview\.mjs/);
  } finally {
    globalThis.fetch = priorFetch;
  }
});

test("the Pages edge adds persistent navigation on Browse without a cookie and redirects /start/ to /", async t => {
  const priorRewriter = globalThis.HTMLRewriter;
  globalThis.HTMLRewriter = HeadRewriter;
  t.after(() => { globalThis.HTMLRewriter = priorRewriter; });

  const requests = [];
  const document = "<html><head></head><body>Browse civic records</body></html>";
  const env = { ASSETS: { fetch(request) {
    requests.push(request);
    return new Response(document, {
      headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=0", ETag: "public" },
    });
  } } };
  const startRedirect = await pagesEdge.fetch(new Request("https://cityscroll.org/start/"), env);
  assert.equal(startRedirect.status, 301);
  assert.equal(startRedirect.headers.get("location"), "/");

  // A Browse collection still served as a built file passes through with its own caching.
  const browse = await pagesEdge.fetch(new Request("https://cityscroll.org/browse/people/", {
    headers: { "If-None-Match": "public" },
  }), env);
  assert.equal(requests[0].headers.get("if-none-match"), null);
  assert.equal(browse.headers.get("cache-control"), "public, max-age=0");
  const html = await browse.text();
  assert.match(html, /src="\/start\/preview\.mjs"/);
  assert.match(html, /Browse civic records/);

  // The Browse directory is rendered at the edge and gets the same navigation.
  const directory = await pagesEdge.fetch(new Request("https://cityscroll.org/browse/", {
    headers: { "If-None-Match": "public" },
  }), env);
  assert.equal(directory.status, 200);
  const directoryHtml = await directory.text();
  assert.match(directoryHtml, /src="\/start\/preview\.mjs"/);
  assert.match(directoryHtml, /data-build-rendered="browse-landing"/);
});

test("Pages serves the promoted homepage for root queries the Worker route does not match", async () => {
  const routes = JSON.parse(readFileSync(new URL("../../site/_routes.json", import.meta.url), "utf8"));
  assert.ok(routes.include.includes("/"), "Pages must invoke the edge for the site root");
  const workerSource = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
  assert.match(workerSource, /nearYouRootSearchSelectsLegacy\(search\)/);

  const assetRequests = [];
  const env = { ASSETS: { fetch(request) {
    assetRequests.push(new URL(request.url).pathname + new URL(request.url).search);
    return new Response("legacy-static-home", {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=0, must-revalidate" },
    });
  } } };
  const homepageQueries = [
    "?referrer=luma",
    "?utm_source=demo",
    "?zzq_arbitrary=1",
    "?utm_source=x&utm_medium=y&utm_campaign=z",
    "?foo=bar",
    "?_smoke=1797172050445",
  ];
  for (const host of ["cityscroll.org", "www.cityscroll.org", "cityscroll.pages.dev"]) {
    for (const search of homepageQueries) {
      for (const method of ["GET", "HEAD"]) {
        const label = `${method} ${host}/${search}`;
        const response = await pagesEdge.fetch(new Request(`https://${host}/${search}`, { method }), env);
        assert.equal(response.status, 200, label);
        assert.equal(response.headers.get("location"), null, label);
        assert.equal(response.headers.get("cache-control"), "public, max-age=300, must-revalidate", label);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff", label);
        assert.match(response.headers.get("content-type"), /text\/html/, label);
        const body = await response.text();
        if (method === "HEAD") assert.equal(body, "", label);
        else {
          assert.equal(body, START_HOMEPAGE_HTML, label);
          assert.doesNotMatch(body, /data-primary-context="home"/, label);
        }
      }
    }
  }
  assert.deepEqual(assetRequests, []);

  for (const host of ["cityscroll.org", "www.cityscroll.org", "cityscroll.pages.dev"]) {
    const bare = await pagesEdge.fetch(new Request(`https://${host}/`), env);
    assert.equal(bare.status, 200, host);
    assert.equal(bare.headers.get("location"), null, host);
    assert.equal(bare.headers.get("cache-control"), "public, max-age=0, must-revalidate", host);
    assert.equal(bare.headers.get("x-content-type-options"), null, host);
    assert.equal(await bare.text(), "legacy-static-home", host);
  }

  const legacy = await pagesEdge.fetch(new Request("https://cityscroll.org/?geo=nta2020:BK42&lens=meetings"), env);
  assert.equal(legacy.status, 302);
  assert.equal(legacy.headers.get("location"), "https://cityscroll.org/near-you/?geo=nta2020:BK42&lens=meetings");

  const trackedLegacy = await pagesEdge.fetch(new Request("https://www.cityscroll.org/?utm_source=demo&referrer=luma&boro=Queens"), env);
  assert.equal(trackedLegacy.status, 302);
  assert.equal(trackedLegacy.headers.get("location"), "https://www.cityscroll.org/near-you/?utm_source=demo&referrer=luma&boro=Queens");

  const otherPath = await pagesEdge.fetch(new Request("https://cityscroll.org/about.html?referrer=luma"), env);
  assert.equal(await otherPath.text(), "legacy-static-home");
});
