import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { MCP_TOOLS } from "../capabilities/mcp_tool_declarations.mjs";
import { assertLocalData, availabilityLine, localDataPlane, localFetch, LOCAL_TOOLS, startLocalMcp } from "../tools/serve_local_mcp.mjs";
import { capitalProjectFiles } from "../worker/test/capital_projects_fixture.mjs";
import { leadCaseFiles } from "../worker/test/leads_fixture.mjs";
import { vendorPaymentsDataPlane } from "../worker/test/vendor_payments_fixture.mjs";

const BID_FILES = JSON.parse(readFileSync(new URL("../worker/test/fixtures/bid-ledger/release-slice.json", import.meta.url), "utf8"));
const ENDING_FILES = JSON.parse(readFileSync(new URL("../worker/test/fixtures/contracts-ending/release-slice.json", import.meta.url), "utf8"));

async function withFolder(run) {
  const folder = mkdtempSync(join(tmpdir(), "local-mcp-"));
  const write = (path, text) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  };
  try {
    return await run(folder, write);
  } finally {
    rmSync(folder, { recursive: true });
  }
}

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

// The list is not held equal to the connector's tools: a tool added or retired
// elsewhere must not fail here. A new tool prints as "Not checked" until listed.
test("a listed tool is printed by what stands behind it, and an unknown one is not checked", () => {
  const served = MCP_TOOLS.map(({ name }) => name);
  assert.ok(served.filter((name) => LOCAL_TOOLS[name]).length >= 20, "most served tools are listed");
  assert.doesNotMatch(availabilityLine(["browse_rules"]), /search_notices|Not checked/);
  assert.match(availabilityLine(["browse_rules", "search_notices", "new_tool"]),
    /^Answers from local data: browse_rules\. Unavailable locally: search_notices \(needs .*\)\. Not checked: new_tool\.$/);
});

test("missing data stops the start and names the build step", () => withFolder((empty) => {
  assert.throws(() => assertLocalData(empty), /site\/data\/staffing_exams\.json.*make prepare-offline/);
}));

test("a data store directory answers the store tools, in either layout", async () => {
  const request = globalThis.fetch;
  const { DATA_PLANE, DATA_PLANE_CHANNEL } = vendorPaymentsDataPlane({
    files: { ...capitalProjectFiles(), ...leadCaseFiles(), ...Object.fromEntries(Object.entries(ENDING_FILES).map(([name, document]) => [`contracts-ending/${name}`, document])), ...Object.fromEntries(Object.entries(BID_FILES).map(([name, document]) => [`bid-ledger/${name}`, document])) },
  });
  const manifest = await (await DATA_PLANE.get(`channels/${DATA_PLANE_CHANNEL}.json`)).json();
  // A bucket names the case files by their dataset, not by the folder they are served under.
  for (const [path, route] of Object.entries(manifest.routes)) if (path.startsWith("data/leads/")) route.dataset_id = "lead-cases";
  const routes = await Promise.all(Object.entries(manifest.routes).map(async ([path, { object_key }]) => [path, object_key, (await DATA_PLANE.get(object_key)).body]));
  const layouts = {
    public: (write) => routes.forEach(([path, , text]) => write(path, text)),
    bucket: (write) => {
      write("channels/production.json", JSON.stringify(manifest));
      routes.forEach(([, key, text]) => write(key, text));
    },
  };
  for (const [layout, fill] of Object.entries(layouts)) {
    await withFolder(async (folder, write) => {
      fill(write);
      const logged = [];
      const server = await startLocalMcp({ port: 0, dataPlaneDir: folder, log: (line) => logged.push(line) });
      const call = async (name, args) => {
        const response = await request(server.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
        return (await response.json()).result.structuredContent;
      };
      try {
        const bids = await call("browse_bid_openings", { number: "82626B0055" });
        assert.equal(bids.results[0].bids.length, 3, layout);
        assert.equal((await call("get_vendor_payments", { company: "AECOM USA Inc" })).availability, "available", layout);
        assert.equal((await call("get_capital_project", { project: "RED-366" })).availability, "available", layout);
        assert.equal((await call("browse_contracts_ending", { months: 12, industry: "construction" })).matched, 1, layout);
        const cases = await call("get_case", { lead: "short-deadlines" });
        assert.equal(cases.cases.length, 25, layout);
        assert.match(cases.input_sha256, /^[a-f0-9]{64}$/, layout);
        assert.equal((await call("get_case", { id: cases.cases[0].id })).case.lead, "short-deadlines", layout);
        // The tools that do not read the store still answer from the checkout.
        assert.equal((await call("list_leads", { limit: 1 })).leads.length, 1, layout);
        assert.equal((await call("get_lead", { slug: "short-deadlines" })).lead.slug, "short-deadlines", layout);
        assert.equal((await call("browse_contracts", { population: "registered", limit: 1 })).results.length, 1, layout);
        assert.equal((await call("browse_organizations", { limit: 1 })).results.length, 1, layout);
        const [local, unavailable] = availabilityLine(server.toolNames, server.stores).split(" Unavailable locally: ");
        for (const tool of ["browse_bid_openings", "browse_contracts_ending", "get_vendor_payments", "get_capital_project", "get_case"]) {
          assert.match(local, new RegExp(`${tool} \\(files present: `), layout);
          assert.doesNotMatch(unavailable, new RegExp(tool), layout);
        }
        assert.deepEqual(logged, []);
      } finally {
        await server.close();
      }
    });
  }
});

test("the startup line names the store files a directory lacks", () => withFolder(async (folder, write) => {
  for (const [name, document] of Object.entries(BID_FILES)) if (name !== "bidders.json") write(`data/bid-ledger/${name}`, JSON.stringify(document));
  const { states } = await localDataPlane(folder);
  const line = availabilityLine(["browse_bid_openings", "get_vendor_payments"], states);
  assert.match(line, /^Answers from local data: none\./);
  assert.match(line, /browse_bid_openings \(needs .*lacks data\/bid-ledger\/bidders\.json\)/);
  assert.match(line, /get_vendor_payments \(needs .*lacks data\/vendor-payments\/index\.json/);
  await assert.rejects(localDataPlane(join(folder, "absent")), /not a directory/);
}));

test("only the public data folder is read as a file", async () => {
  const read = localFetch(undefined, () => {});
  assert.equal((await read("https://cityscroll.org/data/absent.json")).status, 404);
  await assert.rejects(read("https://cityscroll.org/data/..%2f..%2fpackage.json"), /Unavailable locally/);
  await assert.rejects(read("https://api.cityscroll.org/mcp"), /Unavailable locally/);
});
