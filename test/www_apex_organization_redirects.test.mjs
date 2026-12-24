import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import edge, { WWW_APEX_ORGANIZATION_REDIRECTS, wwwApexOrganizationRedirect } from "../site/pages_edge.mjs";

const PATHS = Object.freeze([
  "/about",
  "/about.html",
  "/about/",
  "/privacy",
  "/privacy.html",
  "/standards",
  "/standards.html",
  "/changelog",
  "/changelog.html",
]);

test("www organization addresses redirect only on the nine apex paths", () => {
  assert.deepEqual(Object.keys(WWW_APEX_ORGANIZATION_REDIRECTS), PATHS);
  for (const path of PATHS) {
    assert.equal(
      wwwApexOrganizationRedirect(`https://www.cityscroll.org${path}?lang=es`),
      `https://cityscroll.org${path}?lang=es`,
    );
    assert.equal(wwwApexOrganizationRedirect(`https://WWW.CityScroll.org${path}`), `https://cityscroll.org${path}`);
    assert.equal(wwwApexOrganizationRedirect(`https://cityscroll.org${path}?lang=es`), null);
    assert.equal(wwwApexOrganizationRedirect(`https://cityscroll.pages.dev${path}`), null);
  }
  for (const path of ["/", "/near-you/", "/about/extra", "/privacy/policy", "/standards/wcag", "/changelog/1", "/api.html", "/browse/"]) {
    assert.equal(wwwApexOrganizationRedirect(`https://www.cityscroll.org${path}`), null);
    assert.equal(WWW_APEX_ORGANIZATION_REDIRECTS[path], undefined);
  }
});

test("Pages invokes the edge handler for those addresses and nowhere else new", async () => {
  const routes = JSON.parse(readFileSync(new URL("../site/_routes.json", import.meta.url), "utf8"));
  for (const path of PATHS) assert.ok(routes.include.includes(path), path);
  const extra = routes.include.filter((route) => !PATHS.includes(route));
  assert.equal(extra.some((route) => PATHS.some((path) => route !== path && route.startsWith(path))), false);

  const assets = {
    async fetch() {
      return new Response("built organization page", { status: 200, headers: { "Content-Type": "text/html" } });
    },
  };
  const www = await edge.fetch(new Request("https://www.cityscroll.org/privacy.html?ref=footer"), { ASSETS: assets }, {});
  assert.equal(www.status, 301);
  assert.equal(www.headers.get("location"), "https://cityscroll.org/privacy.html?ref=footer");

  const apex = await edge.fetch(new Request("https://cityscroll.org/privacy.html"), { ASSETS: assets }, {});
  assert.equal(apex.status, 200);
  assert.equal(await apex.text(), "built organization page");

  const other = await edge.fetch(new Request("https://www.cityscroll.org/api.html"), { ASSETS: assets }, {});
  assert.equal(other.status, 200);
  assert.equal(await other.text(), "built organization page");
});
