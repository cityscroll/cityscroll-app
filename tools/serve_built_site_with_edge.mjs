#!/usr/bin/env node
// Serve a built `_site/` the way production answers it: the Pages edge worker
// (site/pages_edge.mjs) over an ASSETS binding of the built tree, and the real
// Worker Contracts read (worker/src/contracts.mjs) behind `/contracts`.
//
// Nothing here replaces a built document. The edge worker reads `_site/` files
// through the binding exactly as Pages does, and the Worker's own reads of its
// public asset origin (https://cityscroll.org/data/...) are answered from the
// same `_site/` bytes. A route the edge worker does not own is served from
// `_site/` as a plain file. The base URL is printed on one line when ready.
//
//   node tools/serve_built_site_with_edge.mjs [--site-dir _site] [--port 0] [--pin-time <iso>]
//
// `--pin-time` fixes the clock the edge worker reads, so a document that decides
// what is still open from a committed snapshot answers the same on any day.

import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import edgeWorker, { edgeRequestKind } from "../site/pages_edge.mjs";
import { handleContractsAnalysis, handleContractsBrowse } from "../worker/src/contracts.mjs";
import { handlePeopleOrganizations } from "../worker/src/people_organizations.mjs";

const CONTENT_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".pbf": "application/x-protobuf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ics": "text/calendar; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
});

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
}

/** Create the server over one built site directory. Callers own listen/close. */
export function createBuiltSiteServer({ siteDir }) {
  const root = resolve(siteDir);

  async function readAsset(pathname) {
    let relative;
    try { relative = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, ""); } catch { return null; }
    if (relative.split(/[/\\]/).includes("..")) return null;
    const candidates = pathname.endsWith("/") || relative === ""
      ? [join(relative, "index.html")]
      : [relative, join(relative, "index.html")];
    for (const candidate of candidates) {
      const file = join(root, candidate);
      try {
        if ((await stat(file)).isFile()) return { body: await readFile(file), path: candidate };
      } catch {
        // Try the next spelling.
      }
    }
    return null;
  }

  const ASSETS = {
    async fetch(input) {
      const url = new URL(input.url || input);
      const asset = await readAsset(url.pathname);
      if (!asset) return new Response("Not found", { status: 404 });
      return new Response(asset.body, {
        status: 200,
        headers: { "content-type": CONTENT_TYPES[extname(asset.path).toLowerCase()] || "application/octet-stream" },
      });
    },
  };

  // The Worker reads its public asset origin over HTTPS in production. Here the
  // same paths resolve to the built tree; every other host is left alone.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://cityscroll.org") return ASSETS.fetch(url);
    return realFetch(input, init);
  };

  async function send(response, upstream, method) {
    const body = method === "HEAD" ? "" : Buffer.from(await upstream.arrayBuffer());
    response.writeHead(upstream.status, Object.fromEntries(upstream.headers));
    response.end(body);
  }

  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      const base = `http://${request.headers.host}`;
      if (url.pathname === "/contracts") {
        await send(response, await handleContractsBrowse(new Request(url, { method: request.method }), {}), request.method);
        return;
      }
      if (url.pathname === "/contracts/analysis") {
        await send(response, await handleContractsAnalysis(new Request(url, { method: request.method }), {}), request.method);
        return;
      }
      if (url.pathname === "/people-organizations") {
        await send(response, await handlePeopleOrganizations(new Request(url, { method: request.method }), {}), request.method);
        return;
      }
      if (edgeRequestKind(url.href) !== "asset") {
        const accept = request.headers.accept;
        const upstream = await edgeWorker.fetch(new Request(url, { method: request.method, ...(accept ? { headers: { accept } } : {}) }), {
          ASSETS,
          CONTRACTS_READ_MODEL: `${base}/contracts`,
          PEOPLE_ORGANIZATIONS_READ_MODEL: `${base}/people-organizations`,
        });
        await send(response, upstream, request.method);
        return;
      }
      await send(response, await ASSETS.fetch(new Request(url)), request.method);
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end(`server error: ${String(error?.message || error)}`);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pin = argument("pin-time", "");
  if (pin) {
    const pinned = Date.parse(pin);
    if (!Number.isFinite(pinned)) throw new Error(`--pin-time is not a timestamp: ${pin}`);
    const RealDate = globalThis.Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [pinned])); }
      static now() { return pinned; }
    };
  }
  const server = createBuiltSiteServer({ siteDir: argument("site-dir", "_site") });
  server.listen(Number(argument("port", "0")), "127.0.0.1", () => {
    console.log(`http://127.0.0.1:${server.address().port}`);
  });
}
