import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(new URL("../tools/mcp_developer_call.mjs", import.meta.url));
const FAKE_KEY = "fake-developer-key-for-tests-0123456789";
const TOKEN = /v1\.\d+\.[A-Za-z0-9_-]{43}/;

// Every run is a dry run: no request leaves this test.
function dryRun(args, env) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [TOOL, "--dry-run", ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH, ...env },
  });
  assert.ok(!`${stdout}${stderr}`.includes(FAKE_KEY), "the key is never printed");
  assert.doesNotMatch(`${stdout}${stderr}`, TOKEN);
  return { status, stdout, stderr };
}

test("a dry run prints the request body and header names only", () => {
  const { status, stdout } = dryRun(["--tool", "browse_rules", "--args", '{"limit":1}'], { MCP_DEVELOPER_KEY: FAKE_KEY });
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(stdout), {
    endpoint: "https://api.cityscroll.org/mcp",
    header_names: ["content-type", "accept", "X-CityScroll-MCP-Developer"],
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browse_rules", arguments: { limit: 1 } } },
  });
  assert.equal(JSON.parse(dryRun(["--list"], { MCP_DEVELOPER_KEY: FAKE_KEY }).stdout).body.method, "tools/list");
});

test("a request the endpoint did not count in the developer bucket fails and says so", async () => {
  const { main } = await import("../tools/mcp_developer_call.mjs");
  const answer = (headers) => async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), { headers });
  const run = async (send) => {
    const printed = [];
    const warned = [];
    const status = await main(["--list"], { env: { MCP_DEVELOPER_KEY: FAKE_KEY }, print: (line) => printed.push(line), warn: (line) => warned.push(line), send });
    assert.ok(!`${printed}${warned}`.includes(FAKE_KEY));
    assert.doesNotMatch(`${printed}${warned}`, TOKEN);
    return { status, printed, warned };
  };
  const counted = await run(answer({ "X-CityScroll-MCP-Meter": "mcpdev" }));
  assert.equal(counted.status, 0);
  assert.deepEqual(counted.warned, ["Counted in the developer bucket."]);
  const fellBack = await run(answer({}));
  assert.equal(fellBack.status, 1);
  assert.equal(fellBack.printed.length, 1, "the answer is still printed");
  assert.match(fellBack.warned.join(" "), /did not accept the developer token.*counted in the public bucket.*MCP_DEVELOPER_KEY/);
});

test("a key file is read only with mode 0600", () => {
  const folder = mkdtempSync(join(tmpdir(), "developer-key-"));
  const file = join(folder, "key");
  try {
    writeFileSync(file, `${FAKE_KEY}\n`, { mode: 0o600 });
    assert.equal(dryRun(["--list"], { CITYSCROLL_MCP_DEVELOPER_KEY_FILE: file }).status, 0);
    chmodSync(file, 0o644);
    const refused = dryRun(["--list"], { CITYSCROLL_MCP_DEVELOPER_KEY_FILE: file });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /mode 0600/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("a missing key, bad arguments and a plain http address are refused", () => {
  assert.match(dryRun(["--list"], {}).stderr, /Set MCP_DEVELOPER_KEY/);
  const env = { MCP_DEVELOPER_KEY: FAKE_KEY };
  for (const [args, message] of [
    [[], /Usage/], [["--list", "--tool", "x"], /Usage/], [["--tool", "x", "--args", "[1]"], /JSON object/],
    [["--list", "--endpoint", "http://example.com/mcp"], /https/],
  ]) {
    const { status, stderr } = dryRun(args, env);
    assert.equal(status, 1);
    assert.match(stderr, message);
  }
});
