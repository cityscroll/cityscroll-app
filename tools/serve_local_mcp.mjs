#!/usr/bin/env node
// Answer the tool endpoint (POST /mcp) on this machine: the real Worker handler, in
// process, over this checkout's prepared data. Nothing leaves the machine. A read of
// https://cityscroll.org/data/... is answered from site/data, any other outbound fetch
// is refused, there is no daily request limit, and no usage is recorded.
//
//   make prepare-offline
//   node tools/serve_local_mcp.mjs [--port 8791]

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const DEFAULT_PORT = 8791;
const SITE_ORIGIN = "https://cityscroll.org";
const MAX_BODY_BYTES = 1024 * 1024;

const PEOPLE = "people_organizations_read_model.json";
const MEETINGS = "shared_meeting_read_model.json";
const CONTRACTS = "procurement_browse_capability.json";
const REGISTERED = "analytics_registered_contracts.json";
const DIGEST = "procurement_digest_snapshot.json";
const EXAMS = "staffing_exams.json";

/** Files under site/data that the build steps write. The server does not start without them. */
export const REQUIRED_DATA = Object.freeze([PEOPLE, MEETINGS, CONTRACTS, REGISTERED, DIGEST, EXAMS]);

const NOTICES_DATABASE = "the notices database (DB)";
const DATA_STORE = "the published data store (DATA_PLANE)";

/**
 * What stands behind each tool here. `local` tools answer from the checkout; the others
 * name the binding this machine does not have. A tool missing from this list is printed
 * as "not checked".
 */
export const LOCAL_TOOLS = Object.freeze({
  search_federated: { needs: `${NOTICES_DATABASE}; answers with no results and marks every source unavailable` },
  search_notices: { needs: NOTICES_DATABASE },
  get_notice: { needs: NOTICES_DATABASE },
  get_entity_dossier: { needs: NOTICES_DATABASE },
  get_entity_relationships: { needs: NOTICES_DATABASE },
  retrieve_cited_passages: { local: true },
  get_contract: { local: true },
  browse_contracts: { local: true },
  browse_bid_openings: { needs: DATA_STORE },
  analyze_contracts: { local: true },
  get_vendor_payments: { needs: DATA_STORE },
  get_capital_project: { needs: DATA_STORE },
  get_procurement_oversight: { local: true },
  get_person_or_organization: { local: true },
  browse_organizations: { local: true },
  get_meeting: { local: true },
  browse_meetings: { local: true },
  browse_rules: { local: true },
  browse_exams: { local: true },
  get_land_project: { local: true },
  browse_land_projects: { local: true },
  get_land_decision_path: { local: true },
  preview_watch: { needs: "a language model or live city data; only a meetings filter answers here" },
  create_watch: { needs: "a named client and mail; refused as an unknown tool" },
  list_capability_gaps: { local: true },
});

export function availabilityLine(toolNames) {
  const local = toolNames.filter((name) => LOCAL_TOOLS[name]?.local);
  const unavailable = toolNames.filter((name) => LOCAL_TOOLS[name]?.needs).map((name) => `${name} (needs ${LOCAL_TOOLS[name].needs})`);
  const unchecked = toolNames.filter((name) => !LOCAL_TOOLS[name]);
  return [
    `Answers from local data: ${local.join(", ") || "none"}.`,
    `Unavailable locally: ${unavailable.join(", ") || "none"}.`,
    ...(unchecked.length ? [`Not checked: ${unchecked.join(", ")}.`] : []),
  ].join(" ");
}

export function assertLocalData(root = ROOT) {
  const missing = REQUIRED_DATA.filter((name) => !existsSync(join(root, "site/data", name)));
  if (!missing.length) return;
  throw new Error(
    `Local data is missing: ${missing.map((name) => `site/data/${name}`).join(", ")}. `
    + "Run `make prepare-offline` in a disposable checkout first (and `make seed-pins` before it if the pinned files were never downloaded).",
  );
}

/** Reads of the public site's data files answer from the checkout. Everything else is refused. */
export function localFetch(root = ROOT, log = console.error) {
  const data = join(root, "site", "data") + sep;
  return async function fetchLocally(input) {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin === SITE_ORIGIN) {
      const file = resolve(join(root, "site"), `.${decodeURIComponent(url.pathname)}`);
      if (file.startsWith(data)) {
        try {
          return new Response(await readFile(file), { headers: { "content-type": "application/json" } });
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
          log(`not in the local data: ${url.pathname}`);
          return new Response("Not found", { status: 404 });
        }
      }
    }
    // The address without its query: a query can carry what the caller asked.
    log(`blocked outbound request: ${url.origin}${url.pathname}`);
    throw new Error(`Unavailable locally: this needs ${url.host}, and the local server makes no outbound requests.`);
  };
}

function memoryStore(entries = []) {
  const held = new Map(entries);
  return {
    get: async (key) => held.get(key) ?? null,
    put: async (key, value) => { held.set(key, String(value)); },
    delete: async (key) => { held.delete(key); },
  };
}

/** The Worker bindings this machine can stand in for. An absent one is a binding it cannot. */
async function localEnv(root) {
  const [{ buildMeetings }, { readSharedMeetingReadModelDocument }, { HEARINGS_KV_KEY }, { MEETING_MANIFEST_KEY }] = await Promise.all([
    import("./build_worker_route_read_models.mjs"),
    import("./lib/shared_meeting_read_model_io.mjs"),
    import("../worker/src/hearings.mjs"),
    import("../worker/src/lib/route_read_model_kv.mjs"),
  ]);
  const meetings = readSharedMeetingReadModelDocument(join(root, "site/data", MEETINGS));
  const slices = buildMeetings(meetings, "local");
  return {
    ANALYTICS_ENVIRONMENT: "development",
    NL_METER: memoryStore(),
    SUBS: memoryStore(),
    ALERT_STATE: memoryStore([
      ...slices.entries.map(({ key, value }) => [key, value]),
      [MEETING_MANIFEST_KEY, JSON.stringify(slices.manifest)],
      [HEARINGS_KV_KEY, JSON.stringify({ ...meetings, hearings: undefined })],
    ]),
    PEOPLE_ORGANIZATIONS_READ_MODEL: JSON.parse(await readFile(join(root, "site/data", PEOPLE), "utf8")),
  };
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Start the server. While it runs, `fetch` in this process is the local one above;
 * `close` puts the original back.
 */
export async function startLocalMcp({ port = DEFAULT_PORT, log = console.error } = {}) {
  assertLocalData();
  let handleMcp;
  let toolNames;
  try {
    const mcp = await import("../worker/src/mcp.mjs");
    await import("../site/land_projects_attach.mjs");
    handleMcp = mcp.handleMcp;
    toolNames = mcp.MCP_TOOLS.map(({ name }) => name);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new Error(
      `The Worker cannot be loaded: ${error.message}. Run \`make prepare-offline\`, and \`pnpm install\` in worker/, first.`,
    );
  }
  const env = await localEnv(ROOT);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = localFetch(ROOT, log);

  const server = http.createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, "http://127.0.0.1");
      if (pathname !== "/mcp") {
        response.writeHead(404, { "content-type": "text/plain" }).end("Only /mcp is served here.");
        return;
      }
      const body = await readBody(request);
      if (!body) {
        response.writeHead(413, { "content-type": "text/plain" }).end("Request too large");
        return;
      }
      // Only the body is passed on: with no caller address there is no address bucket.
      const answer = await handleMcp(new Request(`http://127.0.0.1${pathname}`, {
        method: request.method,
        headers: { "content-type": "application/json" },
        ...(["GET", "HEAD"].includes(request.method) ? {} : { body }),
      }), env);
      const bytes = Buffer.from(await answer.arrayBuffer());
      response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(bytes);
    } catch (error) {
      log(`request failed: ${error?.message || error}`);
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      response.end("Local server error");
    }
  });
  const close = async () => {
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  };
  try {
    await new Promise((ready, failed) => {
      server.once("error", failed);
      server.listen(port, "127.0.0.1", ready);
    });
  } catch (error) {
    globalThis.fetch = originalFetch;
    throw error;
  }
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, toolNames, close };
}

function portFrom(args) {
  if (!args.length) return DEFAULT_PORT;
  const port = Number(args[1]);
  if (args.length !== 2 || args[0] !== "--port" || !args[1] || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Usage: node tools/serve_local_mcp.mjs [--port <0-65535>]");
  }
  return port;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { url, toolNames } = await startLocalMcp({ port: portFrom(process.argv.slice(2)) });
    console.log(url);
    console.log(availabilityLine(toolNames));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
