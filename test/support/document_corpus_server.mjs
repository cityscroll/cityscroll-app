#!/usr/bin/env node
/**
 * Local server for the Documents browser spec: the tracked site files, the
 * built Documents route, and the fixture release answered by the real read
 * contracts. `/__fixture/control` turns one stated failure on or off.
 * Fixture data only; it never reaches a deployed endpoint.
 */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { buildDocumentCorpusDocument } from "../../tools/build_primary_documents.mjs";
import { createCorpusFixture } from "./document_corpus_fixture.mjs";

const SITE = join(fileURLToPath(new URL("../../site/", import.meta.url)));
const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };

let fixture;
let served = true;
function reset() {
  fixture = createCorpusFixture();
  fixture.publish("fixture-1");
  served = true;
}
reset();

const shell = await readFile(join(SITE, "index.html"), "utf8");
const documentsPage = buildDocumentCorpusDocument(shell);

async function answer(request) {
  const url = new URL(request.url);
  if (url.pathname === "/__fixture/control") {
    const params = url.searchParams;
    if (params.has("reset")) reset();
    if (params.has("served")) served = params.get("served") !== "0";
    if (params.has("searchDown")) fixture.controls.searchDown = params.get("searchDown") === "1";
    if (params.has("failPageReads")) fixture.controls.failPageReads = Number(params.get("failPageReads"));
    if (params.has("expireAfterSearches")) {
      fixture.resetSearchCount();
      fixture.controls.expireAfterSearches = Number(params.get("expireAfterSearches"));
    }
    return Response.json({ ok: true, release: fixture.published[0].release_id });
  }
  if (url.pathname === "/browse/documents/") return new Response(documentsPage, { headers: { "content-type": TYPES[".html"] } });
  if (url.pathname === "/documents/search" || url.pathname.startsWith("/data/documents/")) {
    if (!served) return Response.json({ error: "not_found" }, { status: 404 });
    return fixture.handle(request);
  }
  const path = normalize(decodeURIComponent(url.pathname)).replace(/^\/+/, "");
  if (path.startsWith("..")) return new Response("not found", { status: 404 });
  try {
    return new Response(await readFile(join(SITE, path)), { headers: { "content-type": TYPES[extname(path)] || "application/octet-stream" } });
  } catch {
    return new Response("not found", { status: 404 });
  }
}

const server = createServer(async (req, res) => {
  try {
    const response = await answer(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(error?.message || error));
  }
});
server.listen(0, "127.0.0.1", () => console.log(`READY http://127.0.0.1:${server.address().port}`));
