import assert from "node:assert/strict";
import test from "node:test";
import { publisherAsker } from "../tools/lib/ask_publisher.mjs";

const URL_ASKED = "https://data.cityofnewyork.us/resource/x.json";
const answer = (status, { headers = {}, body = "" } = {}) => () => new Response(body, { status, headers });
const dropped = () => { throw new Error("socket hang up"); };

/** Ask `times` times. The publisher gives `answers` in turn, and the last one from then on. */
async function run(answers, { times = 1, urls = [URL_ASKED], ...options } = {}) {
  const waited = [];
  let asked = 0;
  const askPublisher = publisherAsker({
    ask: async () => answers[Math.min(asked++, answers.length - 1)](),
    pause: async (ms) => { waited.push(ms); },
    ...options,
  });
  const said = [];
  for (let turn = 0; turn < times; turn += 1) {
    said.push(await askPublisher(urls[turn % urls.length]).then((row) => row.status, (error) => error.message));
  }
  return { said, asked, waited };
}

test("a server error or a dropped connection is asked again twice at most", async () => {
  assert.deepEqual(await run([answer(503), answer(200)]), { said: [200], asked: 2, waited: [20_000] });
  assert.deepEqual(await run([dropped, answer(200)]), { said: [200], asked: 2, waited: [20_000] });
  const { said, asked, waited } = await run([answer(503)]);
  assert.match(said[0], /^503 /);
  assert.deepEqual([asked, waited], [3, [20_000, 60_000]]);
  assert.deepEqual((await run([dropped])).said, ["socket hang up"]);
});

test("a rate limit that names no wait ends the run's requests to that site, and is never called a refusal", async () => {
  const { said, asked, waited } = await run([answer(429)], { times: 3 });
  assert.equal(said[0], `rate limited (429): ${URL_ASKED}`);
  assert.equal(said[1], `not asked, rate limited (429): ${URL_ASKED}`);
  assert.deepEqual([asked, waited], [1, []]);
  assert.doesNotMatch(said.join(" "), /refus|forbid|denied|block/i);
  const other = await run([answer(429), answer(200)], { times: 2, urls: [URL_ASKED, "https://www.nyc.gov/"] });
  assert.equal(other.said[1], 200, "another site is still asked");
});

test("a rate limit that names a wait is honoured once, and only when it fits", async () => {
  const limited = (seconds) => answer(429, { headers: { "retry-after": String(seconds) } });
  assert.deepEqual(await run([limited(90), answer(200)]), { said: [200], asked: 2, waited: [90_000] });
  assert.deepEqual([(await run([limited(90)])).asked, (await run([limited(90)])).waited], [2, [90_000]]);
  const long = await run([limited(601)]);
  assert.match(long.said[0], /^rate limited \(429\)/);
  assert.deepEqual([long.asked, long.waited], [1, []]);
  // The waits of one run share one limit.
  assert.deepEqual((await run([limited(400), answer(200), limited(400)], { times: 2 })).waited, [400_000]);
  const dated = await run([answer(429, { headers: { "retry-after": "Thu, 31 Dec 2026 07:01:00 GMT" } }), answer(200)], { now: () => Date.parse("2026-12-31T07:00:00Z") });
  assert.deepEqual([dated.said, dated.waited], [[200], [60_000]]);
});

test("a 403 is described by the page it holds, and only a challenge or a sign-in stops the run's requests", async () => {
  const cases = [
    [{ headers: { "cf-mitigated": "challenge" } }, "a challenge page", 1],
    [{ body: "<title>Just a moment...</title>" }, "a challenge page", 1],
    [{ body: '<form><input name="p" type="password"></form>' }, "a sign-in page", 1],
    [{ body: "<h1>Forbidden</h1>" }, "neither a challenge nor a sign-in page", 2],
  ];
  for (const [page, name, requests] of cases) {
    const { said, asked, waited } = await run([answer(403, page)], { times: 2 });
    assert.equal(said[0], `403, ${name}: ${URL_ASKED}`);
    assert.deepEqual([asked, waited], [requests, []]);
  }
  assert.equal((await run([answer(404)])).asked, 1);
});
