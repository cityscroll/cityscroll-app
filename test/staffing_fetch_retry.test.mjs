import test from "node:test";
import assert from "node:assert/strict";
import { fetchJson, FETCH_ATTEMPTS } from "../tools/build_staffing_exams.mjs";

const URL_ = "https://data.cityofnewyork.us/resource/4ptz-hmtc.json?%24select=max%28data_current_as_of%29+as+latest";

function reply(status, body = null, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: { 200: "OK", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" }[status] || "",
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json: async () => body,
    body: { cancel: async () => {} },
  };
}

/** A publisher that answers from a script, one request at a time, and records every wait. */
function publisher(script) {
  const calls = [];
  const waits = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    calls,
    waits,
    get maxInFlight() { return maxInFlight; },
    fetchImpl: async (url) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push(url);
      const next = script[Math.min(calls.length - 1, script.length - 1)];
      inFlight -= 1;
      return next;
    },
    sleep: async (ms) => { waits.push(ms); },
    now: () => Date.parse("2026-12-31T07:21:00Z"),
  };
}

test("one 503 from the publisher is waited out and the read goes on", async () => {
  const p = publisher([reply(503), reply(200, [{ latest: "2026-12-30T00:00:00.000" }])]);
  const rows = await fetchJson(URL_, p);
  assert.deepEqual(rows, [{ latest: "2026-12-30T00:00:00.000" }]);
  assert.equal(p.calls.length, 2);
  assert.equal(p.waits.length, 1);
  assert.ok(p.waits[0] > 0, "the retry waits before asking again");
  assert.equal(p.maxInFlight, 1, "one request at a time");
});

test("a Retry-After in seconds is waited out in full", async () => {
  const p = publisher([reply(503, null, { "Retry-After": "7" }), reply(200, [])]);
  await fetchJson(URL_, p);
  assert.deepEqual(p.waits, [7000]);
});

test("a Retry-After as an HTTP date is waited out until that time", async () => {
  const p = publisher([reply(429, null, { "Retry-After": "Thu, 31 Dec 2026 07:21:12 GMT" }), reply(200, [])]);
  await fetchJson(URL_, p);
  assert.deepEqual(p.waits, [12000]);
});

test("backoff grows between attempts", async () => {
  const p = publisher([reply(503), reply(502), reply(500), reply(200, [])]);
  await fetchJson(URL_, p);
  assert.equal(p.waits.length, 3);
  for (let index = 1; index < p.waits.length; index += 1) assert.ok(p.waits[index] > p.waits[index - 1]);
});

test("a publisher still failing at the cap fails loudly with the status, the url and the attempts", async () => {
  const p = publisher([reply(503)]);
  await assert.rejects(fetchJson(URL_, p), (error) => {
    assert.match(error.message, /^503 Service Unavailable: /);
    assert.ok(error.message.includes(URL_));
    assert.match(error.message, new RegExp(`after ${FETCH_ATTEMPTS} attempts`));
    return true;
  });
  assert.equal(p.calls.length, FETCH_ATTEMPTS);
  assert.equal(p.waits.length, FETCH_ATTEMPTS - 1);
  assert.ok(FETCH_ATTEMPTS <= 5, "the retry is small");
});

test("a Retry-After longer than the run can hold stops at once instead of waiting or asking sooner", async () => {
  const p = publisher([reply(503, null, { "Retry-After": "3600" }), reply(200, [])]);
  await assert.rejects(fetchJson(URL_, p), /Retry-After/);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.waits, []);
});

test("a refusal that is not a server error is not retried", async () => {
  const p = publisher([reply(404), reply(200, [])]);
  await assert.rejects(fetchJson(URL_, p), /^Error: 404 Not Found: /);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.waits, []);
});
