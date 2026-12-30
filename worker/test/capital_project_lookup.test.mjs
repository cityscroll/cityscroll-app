import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { budgetSentences, capitalProjectView, CAPITAL_PROJECT_CAPABILITY, reportRange, roundDollars } from "../../capabilities/capital_projects.mjs";
import { handleCapitalProjects } from "../src/capital_projects.mjs";
import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import { handleMcp } from "../src/mcp.mjs";
import { CAPITAL_PROJECTS_SLICE, capitalProjectsDataPlane } from "./capital_projects_fixture.mjs";

const RED_366 = [
  ["September 2026", 38400822], ["September 2025 to May 2026", 44570094], ["January to May 2025", 44570366],
  ["September 2024", 51067366], ["September 2023 to May 2024", 24395366], ["May 2023", 27895366],
];
const figures = (history) => history.budgets.map((row) => [row.label, row.total_budget_usd]);

async function call(project, env = capitalProjectsDataPlane()) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_capital_project", arguments: { project } } }),
  }), env);
  return (await response.json()).result;
}

test("a budget number finds the project and every budget the City reported", async () => {
  for (const project of ["RED-366", "red 366", "RED366"]) {
    const { structuredContent: answer, content } = await call(project);
    assert.equal(answer.availability, "available", project);
    assert.equal(answer.matched_by, "fms_id");
    assert.deepEqual(figures(answer.history), RED_366);
    assert.deepEqual(answer.history.budgets[1].reports, ["202509", "202601", "202605"]);
    assert.deepEqual(answer.history.works[0].completion.map((row) => [row.label, row.forecast_completion]), [
      ["January to September 2026", "2029-06-18"], ["January to September 2025", "2028-10-30"], ["May 2023 to September 2024", "2028-06-30"],
    ]);
    assert.match(content[0].text, /The budget is \$38\.4 million, up from \$27\.9 million in May 2023\. It peaked at \$51\.1 million in September 2024\./);
    for (const [label, amount] of RED_366) assert.ok(content[0].text.includes(`- ${label}: $${amount.toLocaleString("en-US")}`), label);
    assert.match(content[0].text, /HWR1140A\): \$90,178,057 in September 2026/);
    assert.match(content[0].text, /First listed by the City in September 2010, at \$589,000/);
  }
});

test("words from the name find the project and carry its budgets", async () => {
  for (const project of ["Arthur Kill Road", "arthur kill rd"]) {
    const { structuredContent: answer, content } = await call(project);
    assert.equal(answer.availability, "several_matches");
    assert.equal(answer.matched_by, "name");
    assert.deepEqual(answer.matches.map(({ fms_id: id }) => id), ["HWR1140A", "RED-366", "HBRA24982", "HWRFPATH", "HWR919"].concat(answer.matches.slice(5).map(({ fms_id: id }) => id)));
    assert.deepEqual(figures(answer.matches.find(({ fms_id: id }) => id === "RED-366")), RED_366);
    assert.equal(answer.coverage.matching_projects, answer.matches.length);
    for (const [label, amount] of RED_366) assert.ok(content[0].text.includes(`${label}: $${amount.toLocaleString("en-US")}`), label);
  }
  const only = (await call("lift bridge arthur")).structuredContent;
  assert.deepEqual([only.availability, only.matched_by, only.history.fms_id], ["available", "name", "AKLBRENO"]);
});

test("a project id lists each of its budgets apart", async () => {
  for (const project of ["4216", "Project ID 4216"]) {
    const { structuredContent: answer } = await call(project);
    assert.deepEqual([answer.availability, answer.matched_by], ["several_matches", "project_id"]);
    assert.deepEqual(answer.matches.map(({ fms_id: id }) => id), ["HWR1140A", "RED-366"]);
  }
});

test("the answer names the published record it was read from", async () => {
  const env = capitalProjectsDataPlane();
  const { structuredContent: { history: { record, source } } } = await call("RED-366", env);
  assert.equal(record.url, "https://api.cityscroll.org/data/capital-project-history/RED-366.json");
  const served = await (await handleDataPlaneRequest(new Request(record.url), env)).text();
  assert.equal(record.sha256, createHash("sha256").update(served).digest("hex"));
  assert.equal(source.url, "https://data.cityofnewyork.us/d/fb86-vt7u");
});

test("no match and an unread store are different answers", async () => {
  const none = await call("No Such Boulevard Tunnel");
  assert.deepEqual([none.structuredContent.availability, none.structuredContent.error], ["not_found", "not-found"]);
  assert.match(none.content[0].text, /No project in the City's capital project reports since May 2023 matches/);
  const unread = await call("RED-366", capitalProjectsDataPlane({ published: false }));
  assert.equal(unread.structuredContent.availability, "unavailable");
  assert.equal((await call("  ")).isError, true);
});

const POINTER = "To count across all projects, for example how many budgets grew or how many completion dates moved later, call get_procurement_oversight with indicator capital_project_overruns.";

test("asking for every project names the tool that has the count", async () => {
  for (const project of ["*", "all", " All Projects ", "EVERY PROJECT", "  "]) {
    const answer = await call(project);
    assert.equal(answer.isError, true, project);
    assert.equal(answer.content[0].text, "project is required: this tool reads one project. To count across all projects, call get_procurement_oversight with indicator capital_project_overruns.", project);
  }
});

test("a name that matches nothing points to the count across all projects", async () => {
  const none = await call("No Such Boulevard Tunnel");
  assert.equal(none.structuredContent.availability, "not_found");
  assert.ok(none.content[0].text.includes(`budget number (FMS id). ${POINTER}`), none.content[0].text);
});

test("the tool description says it reads one project and where to count", async () => {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  }), capitalProjectsDataPlane());
  const tool = (await response.json()).result.tools.find(({ name }) => name === "get_capital_project");
  assert.ok(tool.description.endsWith(`This reads one project at a time. ${POINTER}`), tool.description);
});

test("the same answer is served over HTTP", async () => {
  const env = capitalProjectsDataPlane();
  const ask = (query, init) => handleCapitalProjects(new Request(`https://api.cityscroll.org/capital-projects?${query}`, init), env);
  const found = await ask("project=RED-366");
  assert.equal(found.status, 200);
  assert.deepEqual(figures((await found.json()).history), RED_366);
  assert.match(await (await ask("project=RED-366&format=text")).text(), /up from \$27\.9 million/);
  assert.equal((await ask("project=zzzz")).status, 404);
  assert.equal((await ask("project=")).status, 400);
  assert.equal((await ask("project=RED-366", { method: "POST" })).status, 405);
});

const view = (slug) => capitalProjectView({ ...CAPITAL_PROJECTS_SLICE.header, schema: "cityscroll.capital_project_history.v1", ...CAPITAL_PROJECTS_SLICE.projects[slug] });

test("two agencies under one number stay apart", () => {
  const together = view("HL82MORHC");
  assert.equal(together.agencies_overlap, true);
  assert.deepEqual(together.budgets.map((row) => [row.managing_agency, row.total_budget_usd]), [["DCAS", 1239000], ["DOHMH", 20250000], ["DOHMH", 2496000]]);
  const handed = view("CK26W02BS");
  assert.equal(handed.agencies_overlap, false);
  assert.deepEqual(handed.budgets.slice(-2).map((row) => [row.label, row.managing_agency]), [["January 2025", "DDC"], ["September 2024", "DEP"]]);
});

test("the sentence is true for every shape of history", () => {
  const change = { first_period: "202305", latest_period: "202609", highest_period: "202305", first_budget_usd: 5_000_000, latest_budget_usd: 5_000_000, highest_budget_usd: 5_000_000, change_usd: 0 };
  const say = (fields, current = true) => Object.values(budgetSentences({ change: { ...change, ...fields }, in_latest_report: current })).join(" ").trim();
  assert.equal(say({}), "The budget is $5 million, the same as in May 2023.");
  assert.equal(say({}, false), "The last budget the City reported was $5 million, in September 2026 and the same as in May 2023.");
  assert.equal(say({ latest_budget_usd: 5_000_400, highest_budget_usd: 5_000_400, change_usd: 400 }), "The budget is $5,000,400, up from $5,000,000 in May 2023.");
  assert.equal(say({ first_period: "202609", change_usd: null }), "The budget is $5 million, first reported in September 2026.");
  assert.equal(say({ latest_budget_usd: 0, change_usd: -5_000_000 }), "The budget is $0, down from $5 million in May 2023.");
  assert.equal(say({ latest_budget_usd: 589_000, latest_period: "202501", highest_period: "202409", highest_budget_usd: 1_234_000_000, change_usd: -1 }, false),
    "The last budget the City reported was $589,000, in January 2025, down from $5 million in May 2023. It peaked at $1.23 billion in September 2024.");
  assert.equal(roundDollars(999_960_000), "$1 billion");
  assert.equal(reportRange("202501", "202505"), "January to May 2025");
  assert.equal(CAPITAL_PROJECT_CAPABILITY.reference, "capital.projects.get@1");
});
