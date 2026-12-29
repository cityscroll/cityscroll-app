import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MCP_TOOLS } from "../capabilities/mcp_tool_declarations.mjs";
import { assertLocalData, availabilityLine, localFetch, LOCAL_TOOLS, startLocalMcp } from "../tools/serve_local_mcp.mjs";

test("the local server answers from the checkout and refuses outbound requests", async () => {
  const request = globalThis.fetch;
  const logged = [];
  const server = await startLocalMcp({ port: 0, log: (line) => logged.push(line) });
  const call = async (method, params) => {
    const response = await request(server.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(answer.jsonrpc, "2.0");
    assert.equal(answer.id, 7);
    return answer;
  };
  try {
    const list = await call("tools/list");
    assert.deepEqual(list.result.tools.map(({ name }) => name), MCP_TOOLS.map(({ name }) => name));

    const rules = (await call("tools/call", { name: "browse_rules", arguments: { limit: 1 } })).result;
    assert.equal(rules.content[0].type, "text");
    assert.equal(rules.structuredContent.results.length, 1);
    const meetings = (await call("tools/call", { name: "browse_meetings", arguments: { limit: 1 } })).result;
    assert.equal(meetings.structuredContent.results.length, 1);
    assert.deepEqual(logged, []);

    const notice = (await call("tools/call", { name: "get_notice", arguments: { request_id: "20260701001" } })).result;
    assert.equal(notice.structuredContent.availability, "unavailable");
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^blocked outbound request: https:\/\/data\.cityofnewyork\.us\/[^?]*$/);
  } finally {
    await server.close();
  }
  assert.equal(globalThis.fetch, request);
});

test("every tool is listed by what stands behind it, and an unknown one is not checked", () => {
  assert.deepEqual(Object.keys(LOCAL_TOOLS).sort(), MCP_TOOLS.map(({ name }) => name).sort());
  assert.match(availabilityLine(["browse_rules", "search_notices", "new_tool"]),
    /^Answers from local data: browse_rules\. Unavailable locally: search_notices \(needs .*\)\. Not checked: new_tool\.$/);
});

test("missing data stops the start and names the build step", () => {
  const empty = mkdtempSync(join(tmpdir(), "local-mcp-"));
  try {
    assert.throws(() => assertLocalData(empty), /site\/data\/staffing_exams\.json.*make prepare-offline/);
  } finally {
    rmSync(empty, { recursive: true });
  }
});

test("only the public data folder is read as a file", async () => {
  const read = localFetch(undefined, () => {});
  assert.equal((await read("https://cityscroll.org/data/absent.json")).status, 404);
  await assert.rejects(read("https://cityscroll.org/data/..%2f..%2fpackage.json"), /Unavailable locally/);
  await assert.rejects(read("https://api.cityscroll.org/mcp"), /Unavailable locally/);
});
