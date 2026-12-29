#!/usr/bin/env node
// Send one request to the deployed tool endpoint as internal testing, so it counts in the
// developer bucket for this address and not against the public one. For a question the
// checkout can answer, use tools/serve_local_mcp.mjs instead.
//
//   node tools/mcp_developer_call.mjs --list [--dry-run]
//   node tools/mcp_developer_call.mjs --tool browse_rules --args '{"limit":1}' [--endpoint <url>] [--dry-run]
//
// The signing key comes from MCP_DEVELOPER_KEY, or from the file named by
// CITYSCROLL_MCP_DEVELOPER_KEY_FILE (mode 0600). Neither the key nor the token is ever printed.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { DEVELOPER_TOKEN_METER } from "../capabilities/machine_client_profile.mjs";
import { createMcpDeveloperToken, MCP_DEVELOPER_HEADER, MCP_METER_HEADER } from "../worker/src/lib/mcp_usage.mjs";

export const DEFAULT_ENDPOINT = "https://api.cityscroll.org/mcp";
const USAGE = "Usage: node tools/mcp_developer_call.mjs (--list | --tool <name> [--args '<json object>']) [--endpoint <url>] [--dry-run]";

export function requestFrom(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      list: { type: "boolean", default: false },
      tool: { type: "string" },
      args: { type: "string" },
      endpoint: { type: "string", default: DEFAULT_ENDPOINT },
      "dry-run": { type: "boolean", default: false },
    },
  });
  if (values.list === Boolean(values.tool) || (values.list && values.args !== undefined)) throw new Error(USAGE);
  const endpoint = new URL(values.endpoint);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new Error("--endpoint must be an https address.");
  }
  let args = {};
  if (values.args !== undefined) {
    try { args = JSON.parse(values.args); } catch { throw new Error("--args must be valid JSON."); }
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("--args must be a JSON object.");
  }
  const body = values.list
    ? { jsonrpc: "2.0", id: 1, method: "tools/list" }
    : { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: values.tool, arguments: args } };
  return { endpoint: endpoint.href, body, dryRun: values["dry-run"] };
}

export function developerKey(env = process.env) {
  let key = String(env.MCP_DEVELOPER_KEY || "").trim();
  if (!key && env.CITYSCROLL_MCP_DEVELOPER_KEY_FILE) {
    // The mode is read from the opened file, so it is the file whose text is used.
    const file = openSync(env.CITYSCROLL_MCP_DEVELOPER_KEY_FILE, "r");
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("The file named by CITYSCROLL_MCP_DEVELOPER_KEY_FILE must have mode 0600.");
      key = readFileSync(file, "utf8").trim();
    } finally {
      closeSync(file);
    }
  }
  if (!key) throw new Error("Set MCP_DEVELOPER_KEY, or CITYSCROLL_MCP_DEVELOPER_KEY_FILE to a file with mode 0600.");
  if (key.length < 32) throw new Error("The developer key must have at least 32 characters.");
  return key;
}

export async function main(argv, { env = process.env, print = console.log, warn = console.error, send = fetch } = {}) {
  const { endpoint, body, dryRun } = requestFrom(argv);
  const token = await createMcpDeveloperToken(developerKey(env));
  if (!token) throw new Error("A developer token could not be made from that key.");
  const headers = { "content-type": "application/json", accept: "application/json", [MCP_DEVELOPER_HEADER]: token };
  if (dryRun) {
    print(JSON.stringify({ endpoint, header_names: Object.keys(headers), body }, null, 2));
    return 0;
  }
  // A redirect is refused: it would carry the token to another address.
  const response = await send(endpoint, { method: "POST", headers, body: JSON.stringify(body), redirect: "error" });
  const text = await response.text();
  let answer = null;
  try { answer = JSON.parse(text); } catch { /* not JSON: only the status is reported */ }
  if (answer) print(JSON.stringify(answer, null, 2));
  // The endpoint names the meter only when it accepted the token. Without that
  // header the request was counted against the public limit for this address.
  const counted = response.headers.get(MCP_METER_HEADER) === DEVELOPER_TOKEN_METER;
  warn(counted
    ? "Counted in the developer bucket."
    : "The endpoint did not accept the developer token, so this request was counted in the public bucket. Check that the key matches the Worker's MCP_DEVELOPER_KEY.");
  if (response.ok && answer && !answer.error && !answer.result?.isError) return counted ? 0 : 1;
  warn(`The endpoint answered ${response.status}${answer ? "" : " without JSON"}.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
