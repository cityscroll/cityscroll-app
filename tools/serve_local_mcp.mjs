#!/usr/bin/env node
// Answer the tool endpoint (POST /mcp) on this machine: the real Worker handler, in
// process, over this checkout's prepared data. Nothing leaves the machine. A read of
// https://cityscroll.org/data/... is answered from site/data, any other outbound fetch
// is refused, there is no daily request limit, and no usage is recorded.
//
//   make prepare-offline
//   node tools/serve_local_mcp.mjs [--port 8791] [--data-plane-dir <dir>]
//
// --data-plane-dir names a copy of the published data store files, by their public path
// (<dir>/data/bid-ledger/index.json) or as the bucket keeps them
// (<dir>/channels/production.json with <dir>/objects/<sha256>).

import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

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
  get_contract: { local: true },
  browse_contracts: { local: true },
  browse_bid_openings: { needs: DATA_STORE },
  browse_contracts_ending: { needs: DATA_STORE },
  analyze_contracts: { local: true },
  get_vendor_payments: { needs: DATA_STORE },
  get_capital_project: { needs: DATA_STORE },
  get_mta_contracts: { needs: DATA_STORE },
  get_procurement_oversight: { local: true },
  list_leads: { local: true },
  get_lead: { local: true },
  get_case: { needs: DATA_STORE },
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

/**
 * The files each data store tool reads, under data/<dataset>/. A `folders` entry holds one file per record or shard.
 * `releasedAs` is the name a bucket's manifest gives the dataset when it is not the folder's name.
 */
const STORE_TOOLS = Object.freeze({
  browse_bid_openings: { dataset: "bid-ledger", files: ["index.json", "bidders.json"], folders: ["openings"] },
  browse_contracts_ending: { dataset: "contracts-ending", files: ["index.json"], folders: ["months", "agencies", "industries"] },
  get_vendor_payments: { dataset: "vendor-payments", files: ["index.json", "names.json"], folders: ["shards", "stems"] },
  get_vendor_contract_record: { dataset: "vendor-contract-record", files: ["index.json", "names.json"], folders: ["shards", "stems"] },
  get_capital_project: { dataset: "capital-project-history", files: ["index.json", "names.json"], folders: ["shards"] },
  get_mta_contracts: { dataset: "mta-yearly-contracts", files: ["index.json", "companies.json", "list.json"], folders: ["shards"] },
  get_case: { dataset: "leads", releasedAs: "lead-cases", files: ["index.json"], folders: ["cases", "case"] },
});

/** What a data store directory lacks for each tool, and how many files stand in each folder. */
function storeStates(routes) {
  const paths = Object.keys(routes);
  return Object.fromEntries(Object.entries(STORE_TOOLS).map(([tool, { dataset, files, folders }]) => {
    const prefix = `data/${dataset}/`;
    const counts = folders.map((folder) => [folder, paths.filter((path) => path.startsWith(`${prefix}${folder}/`)).length]);
    return [tool, {
      missing: [
        ...files.filter((name) => !routes[prefix + name]).map((name) => prefix + name),
        ...counts.filter(([, count]) => !count).map(([folder]) => `${prefix}${folder}/`),
      ],
      counts: counts.map(([folder, count]) => `${count} in ${folder}/`).join(", "),
    }];
  }));
}

export function availabilityLine(toolNames, stores = {}) {
  const isLocal = (name) => LOCAL_TOOLS[name]?.local || stores[name]?.missing.length === 0;
  // The count is printed because a record in an absent shard reads as "not found".
  const local = toolNames.filter(isLocal).map((name) => (stores[name] ? `${name} (files present: ${stores[name].counts})` : name));
  const unavailable = toolNames.filter((name) => LOCAL_TOOLS[name]?.needs && !isLocal(name))
    .map((name) => `${name} (needs ${LOCAL_TOOLS[name].needs}${stores[name] ? `; the directory lacks ${stores[name].missing.join(", ")}` : ""})`);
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

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
let stores = 0;

/**
 * A DATA_PLANE binding over a directory. The Worker asks a bucket for a channel manifest,
 * which maps public paths to objects/<sha256>, and then for those objects. A copy that
 * holds only the public files gets the same manifest, made here. Only the datasets the
 * store tools read are mapped, so every other tool answers as it does without it.
 */
export async function localDataPlane(directory) {
  const base = resolve(directory);
  if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--data-plane-dir is not a directory: ${base}`);
  const datasets = Object.values(STORE_TOOLS).map(({ dataset }) => dataset);
  const released = Object.values(STORE_TOOLS).flatMap(({ dataset, releasedAs }) => [dataset, releasedAs ?? dataset]);
  const held = new Map();
  const routes = {};
  const manifest = join(base, "channels/production.json");
  if (existsSync(manifest)) {
    for (const [path, route] of Object.entries(JSON.parse(await readFile(manifest, "utf8")).routes || {})) {
      const ours = released.includes(route.dataset_id) && /^objects\/[a-f0-9]{64}$/.test(route.object_key);
      if (!ours || !existsSync(join(base, route.object_key))) continue;
      routes[path] = route;
      held.set(route.object_key, join(base, route.object_key));
    }
  }
  for (const dataset of datasets) {
    const folder = join(base, "data", dataset);
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder, { recursive: true }).filter((file) => file.endsWith(".json"))) {
      const path = `data/${dataset}/${name.split(sep).join("/")}`;
      if (routes[path]) continue;
      const bytes = await readFile(join(folder, name));
      const digest = sha256(bytes);
      held.set(`objects/${digest}`, join(folder, name));
      routes[path] = {
        dataset_id: dataset, release_id: "local", object_key: `objects/${digest}`, sha256: digest,
        bytes: bytes.length, content_type: "application/json; charset=utf-8",
      };
    }
  }
  // The Worker keeps a manifest by channel name, so each directory gets its own.
  const channel = `local-${stores += 1}`;
  const { CHANNEL_SCHEMA, channelKeyFor } = await import("../worker/src/lib/data_plane_manifest.mjs");
  const channelText = JSON.stringify({ schema: CHANNEL_SCHEMA, channel, routes });
  return {
    states: storeStates(routes),
    env: {
      DATA_PLANE_ENABLED: "true",
      DATA_PLANE_CHANNEL: channel,
      DATA_PLANE: {
        async get(key) {
          if (key !== channelKeyFor(channel) && !held.has(key)) return null;
          const body = held.has(key) ? await readFile(held.get(key)) : channelText;
          return { body, json: async () => JSON.parse(body), text: async () => String(body) };
        },
      },
    },
  };
}

/**
 * A published file the directory does not hold is read from the checkout, so a tool that does not read the
 * directory answers as it does without one.
 */
async function withCheckoutCopies(bucket, channel, root = ROOT) {
  const [{ SERVED_PATH_TARGETS }, { withCheckoutServedFiles }] = await Promise.all([
    import("../worker/src/lib/data_plane_production_head.mjs"),
    import("./lib/checkout_served_files.mjs"),
  ]);
  const paths = Object.entries(SERVED_PATH_TARGETS).map(([servedPath, { datasetId }]) => [servedPath, datasetId]);
  return withCheckoutServedFiles(bucket, channel, root, paths);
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

/** Minimal JSON-RPC 2.0 handler for the three leads tools without needing hydrated non-lead files. */
async function createLeadsOnlyMcpHandler() {
  const [
    { MCP_TOOLS },
    { executeLeadCases, formatLeadCasesText, formatLeadText, formatLeadsListText },
    { workerLeadCases, workerLeadGet, workerLeadsList },
  ] = await Promise.all([
    import("../capabilities/mcp_tool_declarations.mjs"),
    import("../capabilities/leads.mjs"),
    import("../worker/src/leads.mjs"),
  ]);
  const leadTools = MCP_TOOLS.filter((tool) => ["list_leads", "get_lead", "get_case"].includes(tool.name));
  const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
  const structured = (result, text) => ({
    content: [{ type: "text", text }],
    structuredContent: result,
    isError: false,
  });
  const toolError = (message) => ({
    content: [{ type: "text", text: String(message) }],
    isError: true,
  });
  const handleMcp = async (request, env) => {
    if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
    const rpc = await request.json();
    const id = rpc?.id ?? null;
    if (rpc?.method === "initialize") {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "cityscroll-local-leads", version: "1.0.0" } },
      });
    }
    if (rpc?.method === "tools/list") {
      return jsonResponse({ jsonrpc: "2.0", id, result: { tools: leadTools } });
    }
    if (rpc?.method === "tools/call") {
      const name = rpc?.params?.name;
      const args = rpc?.params?.arguments ?? {};
      let result;
      try {
        if (name === "list_leads") {
          const out = workerLeadsList(env).list(args);
          result = structured(out, formatLeadsListText(out));
        } else if (name === "get_lead") {
          const out = workerLeadGet(env).get(args);
          result = structured(out, formatLeadText(out));
        } else if (name === "get_case") {
          const out = await executeLeadCases(workerLeadCases(env), args);
          result = structured(out, formatLeadCasesText(out));
        } else {
          result = toolError(`Unknown tool in leads-only mode: ${name}`);
        }
      } catch (error) {
        result = toolError(error?.message || "Lead request is invalid.");
      }
      return jsonResponse({ jsonrpc: "2.0", id, result });
    }
    return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${rpc?.method}` } });
  };
  return { handleMcp, toolNames: leadTools.map(({ name }) => name) };
}

/**
 * Start the server. While it runs, `fetch` in this process is the local one above;
 * `close` puts the original back.
 */
export async function startLocalMcp({ port = DEFAULT_PORT, dataPlaneDir = null, leadsOnly = false, log = console.error } = {}) {
  let handleMcp;
  let toolNames;
  let env;
  const store = dataPlaneDir ? await localDataPlane(dataPlaneDir) : null;
  if (leadsOnly) {
    ({ handleMcp, toolNames } = await createLeadsOnlyMcpHandler());
    env = { ANALYTICS_ENVIRONMENT: "development", ...store?.env };
  } else {
    assertLocalData();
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
    env = { ...await localEnv(ROOT), ...store?.env };
    if (store) env.DATA_PLANE = await withCheckoutCopies(env.DATA_PLANE, env.DATA_PLANE_CHANNEL);
  }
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
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, toolNames, stores: store?.states, close };
}

function optionsFrom(args) {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string", default: String(DEFAULT_PORT) },
      "data-plane-dir": { type: "string" },
      "leads-only": { type: "boolean", default: false },
    },
  });
  const port = Number(values.port);
  if (!values.port || !Number.isInteger(port) || port < 0 || port > 65535 || values["data-plane-dir"] === "") {
    throw new Error("Usage: node tools/serve_local_mcp.mjs [--port <0-65535>] [--data-plane-dir <dir>] [--leads-only]");
  }
  return { port, dataPlaneDir: values["data-plane-dir"], leadsOnly: Boolean(values["leads-only"]) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { url, toolNames, stores: states } = await startLocalMcp(optionsFrom(process.argv.slice(2)));
    console.log(url);
    console.log(availabilityLine(toolNames, states));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
