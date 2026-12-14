import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker from "../src/worker.mjs";
import pagesEdge from "../../site/_worker.js";
import { validateFeedback } from "../src/lib/feedback.mjs";
import {
  BOOK_PAGE_HTML,
  OCULUS_REDIRECT_TARGET,
  buildBookMailto,
  buildBookPayload,
  validateBookForm,
} from "../../site/book/response.mjs";

const ctx = { waitUntil() {}, passThroughOnException() {} };

test("both deployment manifests include the exact booking and handout paths", () => {
  const pagesRoutes = JSON.parse(readFileSync(new URL("../../site/_routes.json", import.meta.url), "utf8"));
  const workerConfig = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

  for (const path of ["/book", "/book/", "/oculus", "/oculus/"]) {
    assert.ok(pagesRoutes.include.includes(path), `Pages route missing: ${path}`);
    assert.ok(workerConfig.includes(`{ pattern = "cityscroll.org${path}", zone_name = "cityscroll.org" }`),
      `Worker zone route missing: ${path}`);
  }
});

test("/oculus and /oculus/ return 302 no-store redirect to live WinCityWork Discover on Worker and Pages edge", async () => {
  for (const path of ["/oculus", "/oculus/"]) {
    for (const method of ["GET", "HEAD"]) {
      const req = new Request(`https://cityscroll.org${path}`, { method });
      const res = await worker.fetch(req, {}, ctx);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), OCULUS_REDIRECT_TARGET);
      assert.equal(res.headers.get("cache-control"), "no-store");

      const edgeRes = await pagesEdge.fetch(new Request(`https://cityscroll.org${path}`, { method }), {}, ctx);
      assert.equal(edgeRes.status, 302);
      assert.equal(edgeRes.headers.get("location"), OCULUS_REDIRECT_TARGET);
      assert.equal(edgeRes.headers.get("cache-control"), "no-store");
    }
  }
});

test("/book and /book/ serve the intake form matching site/book/index.html on Worker and Pages edge", async () => {
  const staticHtml = readFileSync(new URL("../../site/book/index.html", import.meta.url), "utf8");
  assert.equal(staticHtml, BOOK_PAGE_HTML);

  for (const path of ["/book", "/book/"]) {
    const getRes = await worker.fetch(new Request(`https://cityscroll.org${path}`), {}, ctx);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
    const body = await getRes.text();
    assert.equal(body, BOOK_PAGE_HTML);
    assert.match(body, /team@cityscroll\.org/);
    assert.match(body, /\/wincitywork\/live#discover/);

    const headRes = await worker.fetch(new Request(`https://cityscroll.org${path}`, { method: "HEAD" }), {}, ctx);
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const edgeRes = await pagesEdge.fetch(new Request(`https://cityscroll.org${path}`), {}, ctx);
    assert.equal(edgeRes.status, 200);
    assert.equal(await edgeRes.text(), BOOK_PAGE_HTML);
  }
});

test("book form validation, payload, and mailto link pass /feedback validation cleanly", () => {
  assert.equal(validateBookForm({ name: "", email: "a@example.com" }).ok, false);
  assert.equal(validateBookForm({ name: "Jordan", email: "not-an-email" }).ok, false);
  assert.equal(validateBookForm({ topicKey: "unknown", name: "Jordan", email: "a@example.com" }).ok, false);

  const intro = buildBookPayload({
    topicKey: "introduce",
    name: "Jordan Alvarez",
    email: "Jordan@Example.com",
    org: "Harlem Builders",
    when: "Tue 4pm ET",
    note: "Interested in NYCHA notices",
  });
  assert.equal(intro.ok, true);
  assert.equal(intro.payload.category, "general");
  assert.equal(intro.payload.email, "jordan@example.com");
  assert.match(intro.payload.message, /^\[WinCityWork \/book\]/);
  assert.equal(validateFeedback(intro.payload).ok, true);

  const pilot = buildBookPayload({
    topicKey: "pilot",
    name: "Samira Chen",
    email: "samira@example.com",
  });
  assert.equal(pilot.ok, true);
  assert.equal(pilot.payload.category, "beta");
  assert.equal(validateFeedback(pilot.payload).ok, true);

  const mailto = buildBookMailto({
    topicKey: "pilot",
    name: "Samira Chen",
    org: "NYC Org",
    when: "Thu 5pm",
    note: "Pilot test",
  });
  assert.ok(mailto.startsWith("mailto:team@cityscroll.org?subject="));
  assert.match(decodeURIComponent(mailto), /Pilot WinCityWork with our organization/);
});
