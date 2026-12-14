import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { test } from "node:test";
import { once } from "node:events";
import network from "../tools/test_network.cjs";
import { readFileSync } from "node:fs";

test("the default transport allows fixture servers and refuses off-machine connections", async () => {
  const server = createServer((req, res) => res.end("local"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    assert.equal(await (await fetch(origin)).text(), "local");
    for (const host of ["traffic.invalid", "127.0.0.1.invalid", "192.0.2.1"]) {
      assert.throws(() => net.connect({ host, port: 443 }), /Offline test blocked/);
    }
    await assert.rejects(fetch("https://traffic.invalid/"), err => /Offline test/.test(err.cause?.message));
  } finally {
    server.close();
  }
});

test("a named probe tags and charges retries and redirects, and stops before another read", async () => {
  const calls = [];
  const send = network.countedFetch(async (request) => {
    calls.push(request);
    return calls.length === 1 ? Response.redirect("https://other.invalid/end") : new Response("ok");
  }, "example", 2);
  const previous = process.exitCode;
  try {
    assert.equal(await (await send("https://example.invalid/", {
      headers: { Authorization: "example" },
    })).text(), "ok");
    assert.equal(calls[1].headers.get("authorization"), null);
    for (const item of calls) assert.match(item.headers.get("user-agent"), /CityScrollSmoke.*example/);
    await assert.rejects(send("https://other.invalid/end"), /exceeded/);
    assert.equal(calls.length, 2);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previous;
  }
});

test("live exceptions require a purpose and a positive finite request count", () => {
  const policy = JSON.parse(readFileSync(new URL("../tools/test_network.json", import.meta.url)));
  for (const entries of Object.values(policy)) {
    for (const [name, limit] of Object.values(entries)) {
      assert.match(name, /^[a-z0-9-]+$/);
      assert.ok(Number.isSafeInteger(limit) && limit > 0);
    }
  }
});
