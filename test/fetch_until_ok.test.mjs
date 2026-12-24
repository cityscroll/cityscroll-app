import assert from "node:assert/strict";
import test from "node:test";
import { fetchUntilOk, PAGE_RETRY_DELAYS_MS } from "./helpers/fetch_until_ok.mjs";

function fakeFetch(statuses) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      calls.push(url);
      return { status: statuses[Math.min(calls.length - 1, statuses.length - 1)] };
    },
  };
}

test("a page that 404s just after a deploy is fetched again until it answers 200", async () => {
  const { calls, fetchImpl } = fakeFetch([404, 404, 200]);
  const slept = [];
  const lines = [];
  const response = await fetchUntilOk("https://x/p", {}, { fetchImpl, sleep: async (ms) => slept.push(ms), log: (l) => lines.push(l) });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
  assert.deepEqual(slept, PAGE_RETRY_DELAYS_MS.slice(0, 2));
  assert.match(lines[0], /first status 404, final status 200 after 3 attempt\(s\)/);
});

test("a page that stays 404 is returned as 404, so the caller's 200 assertion still fails", async () => {
  const { calls, fetchImpl } = fakeFetch([404]);
  const slept = [];
  const response = await fetchUntilOk("https://x/p", {}, { fetchImpl, sleep: async (ms) => slept.push(ms), log: () => {} });
  assert.equal(response.status, 404);
  assert.equal(calls.length, PAGE_RETRY_DELAYS_MS.length + 1);
  assert.equal(slept.reduce((a, b) => a + b, 0), 60_000);
});

test("a page that answers 200 at once is fetched once, without waiting", async () => {
  const { calls, fetchImpl } = fakeFetch([200]);
  const slept = [];
  await fetchUntilOk("https://x/p", {}, { fetchImpl, sleep: async (ms) => slept.push(ms), log: () => {} });
  assert.equal(calls.length, 1);
  assert.deepEqual(slept, []);
});

test("the retries fit the procurement-detail network budget with the two API searches", () => {
  assert.ok(PAGE_RETRY_DELAYS_MS.length + 1 + 2 <= 8);
});
