import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.mjs";

const crawler = "Mozilla/5.0 (compatible; Reflectionbot/1.0; +https://reflection.ai/bot)";
function request(path, agent = crawler, method = "GET") {
  return new Request(new URL(path, "https://cityscroll.org"), {
    method, headers: { "User-Agent": agent },
  });
}

test("Reflectionbot shares one budget across both documents and their query variants", async () => {
  const keys = [];
  const env = {
    REFLECTIONBOT_LIMIT: {
      async limit({ key }) {
        keys.push(key);
        return { success: keys.length === 1 };
      },
    },
  };
  const first = await worker.fetch(request("/following/"), env, {});
  assert.equal(first.status, 200);
  for (const path of ["/near-you", "/near-you/?geo=test", "/following?lens=rules", "/following/"]) {
    const response = await worker.fetch(request(path, crawler.toLowerCase(), "HEAD"), env, {});
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(keys.length, 5);
  assert.equal(new Set(keys).size, 1);
});

test("other readers, adjacent routes and other methods bypass the crawler budget", async () => {
  let calls = 0;
  const env = { REFLECTIONBOT_LIMIT: { async limit() { calls++; return { success: false }; } } };
  for (const req of [
    request("/following", "Mozilla/5.0"),
    request("/following/", "Googlebot/2.1"),
    request("/following", "OtherReflectionbot/1.0"),
    request("/following/personal"),
    request("/near-you", crawler, "POST"),
    request("https://api.cityscroll.org/following"),
  ]) {
    const response = await worker.fetch(req, env, {});
    assert.notEqual(response.status, 429);
  }
  assert.equal(calls, 0);
});

test("high-volume crawlers have separate budgets, independent of query variants", async () => {
  const keys = [];
  const env = { REFLECTIONBOT_LIMIT: { async limit({ key }) { keys.push(key); return { success: false }; } } };
  for (const agent of ["GPTBot", "Amazonbot", "SemrushBot", "ClaudeBot"]) {
    for (const route of ["/near-you?utm_source=x", "/following/"]) {
      const res = await worker.fetch(request(route, agent + "/1.0"), env, {});
      assert.equal(res.status, 429);
    }
  }
  assert.equal(new Set(keys).size, 4);
});
