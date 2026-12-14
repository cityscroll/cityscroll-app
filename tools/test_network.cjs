// Loaded only in test processes. IPC and fixture servers are local.
// Live probes opt in by matching both the entry point and its named purpose.
"use strict";
const { basename } = require("node:path");
const net = require("node:net");
const { node: checks } = require("./test_network.json");

function local(host) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
}

function offline() {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const values = Array.isArray(args[0]) ? args[0] : args;
    const [first, second] = values;
    // Support both connect(options) and connect(port, host). Named pipes
    // and Unix domain sockets have no destination host.
    const host = typeof first === "object" ? first?.host :
      typeof second === "string" ? second : undefined;
    if (host && !local(host)) {
      throw new Error("Offline test blocked an external connection to " + host);
    }
    return connect.apply(this, args);
  };
}

function countedFetch(send, name, limit) {
  let used = 0;
  return async function request(input, init) {
    const target = new Request(input, init);
    if (local(new URL(target.url).hostname)) return send(input, init);
    if (used >= limit) {
      process.exitCode = 1;
      throw new Error(name + " exceeded its budget of " + limit + " external requests");
    }
    used += 1;
    target.headers.set("user-agent", "CityScrollSmoke/1.0 (" + name + ")");
    // Charge each redirect separately. Never forward credentials on a change of origin.
    const response = await send(target, { redirect: target.redirect === "follow" ? "manual" : target.redirect });
    const location = response.headers.get("location");
    if (target.redirect !== "follow" || !location || ![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    if (!["GET", "HEAD"].includes(target.method)) throw new Error("Unexpected live check redirect");
    await response.body?.cancel();
    const next = new URL(location, target.url);
    if (next.origin !== new URL(target.url).origin) {
      for (const key of ["authorization", "cookie", "proxy-authorization"]) target.headers.delete(key);
    }
    return request(next, { method: target.method, headers: target.headers, signal: target.signal });
  };
}

const script = basename(process.argv[1] || "");
const [name, limit] = checks[script] || [];
const enabled = name && process.env.CITYSCROLL_LIVE_CHECK === name;
if (!enabled) {
  offline();
} else if (script !== "live_mcp_canary.test.mjs") {
  globalThis.fetch = countedFetch(globalThis.fetch, name, limit);
}
// MCP keeps the real, unmodified SDK transport. Its budget lives beside its calls.
module.exports = { countedFetch, local };
