import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pagesEdge from "../../site/_worker.js";
import {
  NEAR_YOU_ROOT_DEEP_LINK_PARAMS,
  nearYouRootSearchSelectsLegacy,
} from "../../site/near_you_root_params.mjs";

test("nearYouRootSearchSelectsLegacy selects recognized Near You parameters and ignores tracking queries", () => {
  assert.ok(NEAR_YOU_ROOT_DEEP_LINK_PARAMS.includes("geo"));
  assert.ok(NEAR_YOU_ROOT_DEEP_LINK_PARAMS.includes("lens"));
  for (const query of ["?lens=money", "?geo=11201", "?boro=Brooklyn&utm_source=card", "?q=schools"]) {
    assert.equal(nearYouRootSearchSelectsLegacy(query), true, query);
  }
  for (const query of [
    "",
    "?referrer=luma",
    "?utm_source=demo",
    "?utm_source=x&utm_medium=y&utm_campaign=z",
    "?foo=bar",
    "?ref=newsletter&fbclid=abc&gclid=def&mc_cid=1&mc_eid=2",
    "?_smoke=1797172050445",
  ]) {
    assert.equal(nearYouRootSearchSelectsLegacy(query), false, query);
  }
});

test("Pages edge forwards recognized Near You root queries to /near-you/ and serves the static shell otherwise", async () => {
  const routes = JSON.parse(readFileSync(new URL("../../site/_routes.json", import.meta.url), "utf8"));
  assert.ok(routes.include.includes("/"), "Pages must invoke the edge for the site root");

  const assetRequests = [];
  const env = {
    ASSETS: {
      fetch(request) {
        assetRequests.push(new URL(request.url).pathname + new URL(request.url).search);
        return new Response("<!doctype html><title>CityScroll</title><main>Near you shell</main>", {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=0, must-revalidate",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    },
  };

  for (const search of ["?lens=money", "?geo=11201&utm_source=card"]) {
    const res = await pagesEdge.fetch(new Request(`https://cityscroll.org/${search}`), env);
    assert.equal(res.status, 302, search);
    assert.equal(res.headers.get("location"), `https://cityscroll.org/near-you/${search}`);
  }

  for (const search of ["", "?utm_source=demo", "?_smoke=1797172050445"]) {
    const res = await pagesEdge.fetch(new Request(`https://cityscroll.org/${search}`), env);
    assert.equal(res.status, 200, search);
    assert.equal(res.headers.get("location"), null, search);
    assert.match(await res.text(), /Near you shell/);
  }
  assert.ok(assetRequests.some((entry) => entry.startsWith("/near-you/")));
});

test("Pages edge passes /browse/ documents through without injecting front-door scripts", async () => {
  const env = {
    ASSETS: {
      fetch() {
        return new Response("<html><head></head><body>Browse civic records</body></html>", {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=0" },
        });
      },
    },
  };
  const browse = await pagesEdge.fetch(new Request("https://cityscroll.org/browse/staffing/"), env);
  assert.equal(browse.status, 200);
  const html = await browse.text();
  assert.match(html, /Browse civic records/);
  assert.doesNotMatch(html, /\/start\/preview\.mjs/);
});
