// Cases table and CSV download on /leads/<slug>: proves from a local data-plane
// directory that the HTML table, /leads/<slug>/cases.csv, and GET /leads/<slug>/cases
// return identical ids in identical order, formula-guards every CSV cell, handles
// count disagreement cleanly with logging, and shows the unavailable fallback once.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { csvCell } from "../site/lead_page.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { handleLeads as handleWorkerLeads } from "../worker/src/leads.mjs";
import { CHANNEL_SCHEMA } from "../worker/src/lib/data_plane_manifest.mjs";
import { LEAD_CASES_FIXTURE_COUNT, LEAD_CASES_FIXTURE_LEAD, leadCaseFiles } from "../worker/test/leads_fixture.mjs";

const fixtureLeadsText = readFileSync(new URL("./fixtures/leads/leads.json", import.meta.url), "utf8");
const fixtureLeads = JSON.parse(fixtureLeadsText);

function writeLocalDataPlane(files) {
  const root = mkdtempSync(join(tmpdir(), "lead-cases-data-plane-"));
  for (const [relativePath, payload] of Object.entries(files)) {
    const full = join(root, "data", relativePath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, JSON.stringify(payload), "utf8");
  }
  return root;
}

function makeDataPlaneFetch(root) {
  return async (url) => {
    const pathname = new URL(url).pathname.replace(/^\/+/, "");
    const target = join(root, pathname);
    try {
      const content = readFileSync(target, "utf8");
      return new Response(content, { status: 200, headers: { "content-type": "application/json" } });
    } catch {
      return new Response("not found", { status: 404 });
    }
  };
}

function makePagesEnv(leadsDoc, dataPlaneRoot) {
  const body = JSON.stringify(leadsDoc);
  return {
    ASSETS: {
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/data/leads.json") {
          return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    },
    DATA_PLANE_FETCH: makeDataPlaneFetch(dataPlaneRoot),
  };
}

let channelSeq = 0;

function makeWorkerEnv(leadsDoc, dataPlaneRoot, relativePaths) {
  const channel = `lead-cases-local-${channelSeq += 1}`;
  const routes = {};
  const objectFiles = new Map();
  for (const rel of relativePaths) {
    const full = join(dataPlaneRoot, "data", rel);
    const content = readFileSync(full, "utf8");
    const sha = createHash("sha256").update(content).digest("hex");
    const objectKey = `objects/${sha}`;
    objectFiles.set(objectKey, full);
    routes[`data/${rel}`] = {
      dataset_id: rel.split("/")[0],
      release_id: "r1",
      object_key: objectKey,
      sha256: sha,
      content_type: "application/json",
    };
  }
  const channelDoc = JSON.stringify({ schema: CHANNEL_SCHEMA, channel, routes, datasets: {} });
  return {
    GIT_COMMIT_SHA: "a".repeat(40),
    LEADS_READ_MODEL: leadsDoc,
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: {
      async get(key) {
        if (key === `channels/${channel}.json`) {
          return { body: channelDoc, text: async () => channelDoc, json: async () => JSON.parse(channelDoc) };
        }
        const diskPath = objectFiles.get(key);
        if (!diskPath) return null;
        const body = readFileSync(diskPath, "utf8");
        return { body, text: async () => body, json: async () => JSON.parse(body) };
      },
    },
  };
}

function parseCsvRows(csv) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"' && csv[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function matchingLeadDoc(count) {
  const doc = structuredClone(fixtureLeads);
  const lead = doc.leads[LEAD_CASES_FIXTURE_LEAD];
  lead.count = count;
  lead.out_of = Math.max(lead.out_of, count + 10);
  lead.figures.count.value = count;
  lead.figures.out_of.value = lead.out_of;
  lead.parts = [
    { label: "Under seven days", value: count, tone: "accent" },
    { label: "Seven days or more", value: lead.out_of - count, tone: "neutral" },
  ];
  return doc;
}

test("HTML table, /leads/<slug>/cases.csv, and GET /leads/<slug>/cases return identical ids in identical order from a local data-plane directory", async () => {
  const files = leadCaseFiles();
  const root = writeLocalDataPlane(files);
  try {
    const doc = matchingLeadDoc(LEAD_CASES_FIXTURE_COUNT);
    const pagesEnv = makePagesEnv(doc, root);
    const workerEnv = makeWorkerEnv(doc, root, Object.keys(files));

    // Page 1 and page 2 of HTML lead page.
    const page1Res = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}`), pagesEnv, {});
    assert.equal(page1Res.status, 200);
    const page1Html = await page1Res.text();
    assert.match(page1Html, /data-lead-cases="available"/);
    assert.match(page1Html, /<h2 id="lead-cases-heading">The cases<\/h2>/);
    assert.match(page1Html, new RegExp(`data-lead-cases-count="${LEAD_CASES_FIXTURE_COUNT}">${LEAD_CASES_FIXTURE_COUNT}<`));
    assert.match(page1Html, new RegExp(`Download all ${LEAD_CASES_FIXTURE_COUNT} as CSV`));
    assert.match(page1Html, new RegExp(`href="/leads/${LEAD_CASES_FIXTURE_LEAD}/cases\\.csv"`));
    assert.match(page1Html, new RegExp(`href="/leads/${LEAD_CASES_FIXTURE_LEAD}\\?page=2#cases"`));
    assert.match(page1Html, /data-lead-cases-scroll/);
    assert.doesNotMatch(page1Html, /The records behind this count are not published as a list yet/);
    assert.doesNotMatch(page1Html, /The list is being refreshed/);

    const page1Ids = [...page1Html.matchAll(/data-case-id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(page1Ids.length, 25);
    for (const id of page1Ids) {
      assert.ok(page1Html.includes(`href="/case/${id}"`), `missing /case/${id} link`);
    }
    assert.match(page1Html, /Department of Example Parks/);
    assert.match(page1Html, /Printed on 2026-11-02 with responses due 2026-11-05, 3 days later\./);
    assert.match(page1Html, /lead-badge-accepted/);
    assert.match(page1Html, /<time datetime="2026-11-02">Nov 2, 2026<\/time>/);

    const page2Res = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}?page=2`), pagesEnv, {});
    assert.equal(page2Res.status, 200);
    const page2Html = await page2Res.text();
    const page2Ids = [...page2Html.matchAll(/data-case-id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(page2Ids.length, LEAD_CASES_FIXTURE_COUNT - 25);
    assert.match(page2Html, new RegExp(`href="/leads/${LEAD_CASES_FIXTURE_LEAD}#cases"`));
    const htmlIds = [...page1Ids, ...page2Ids];

    // CSV download route.
    const csvRes = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases.csv`), pagesEnv, {});
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get("content-type") || "", /^text\/csv; charset=utf-8/i);
    assert.match(csvRes.headers.get("content-disposition") || "", /short-deadlines-cases\.csv/);
    const csvRows = parseCsvRows(await csvRes.text());
    assert.deepEqual(csvRows[0], ["id", "date", "agency", "title", "statement", "label", "case_url", "record_url"]);
    const csvIds = csvRows.slice(1).map((r) => r[0]);

    const csvHead = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases.csv`, { method: "HEAD" }), pagesEnv, {});
    assert.equal(csvHead.status, 200);
    assert.equal(await csvHead.text(), "");

    // Worker GET /leads/<slug>/cases (page 1 + page 2).
    const api1 = await (await handleWorkerLeads(new Request(`https://api.cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=1`), workerEnv)).json();
    const api2 = await (await handleWorkerLeads(new Request(`https://api.cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=2`), workerEnv)).json();
    const apiIds = [...api1.cases, ...api2.cases].map((c) => c.id);

    assert.equal(htmlIds.length, LEAD_CASES_FIXTURE_COUNT);
    assert.deepEqual(htmlIds, apiIds);
    assert.deepEqual(csvIds, apiIds);
    assert.equal(edgeRequestKind(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases.csv`), "lead-cases-csv");

    // Out-of-range page shows clean notice with link back to page 1.
    const oobRes = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}?page=99`), pagesEnv, {});
    assert.equal(oobRes.status, 200);
    const oobHtml = await oobRes.text();
    assert.match(oobHtml, /data-lead-cases="out-of-range"/);
    assert.match(oobHtml, new RegExp(`href="/leads/${LEAD_CASES_FIXTURE_LEAD}#cases"`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CSV download formula-guards every cell against spreadsheet injection", async () => {
  assert.equal(csvCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(csvCell("+cmd|' /C calc'!A0"), "'+cmd|' /C calc'!A0");
  assert.equal(csvCell("-2+3"), "'-2+3");
  assert.equal(csvCell("@SUM(1+1)"), "'@SUM(1+1)");
  assert.equal(csvCell("\t=1+1"), "'\t=1+1");
  assert.equal(csvCell(" =HYPERLINK(\"http://evil\")"), "\"' =HYPERLINK(\"\"http://evil\"\")\"");

  const files = leadCaseFiles();
  files[`leads/cases/${LEAD_CASES_FIXTURE_LEAD}/1.json`].cases[0].agency = "=IMPORTXML(\"http://example.invalid\")";
  files[`leads/cases/${LEAD_CASES_FIXTURE_LEAD}/1.json`].cases[0].title = "+1+1, \"quoted\"";
  files[`leads/cases/${LEAD_CASES_FIXTURE_LEAD}/1.json`].cases[1].agency = "@SUM(A1)";
  files[`leads/cases/${LEAD_CASES_FIXTURE_LEAD}/1.json`].cases[2].title = "-dangerous";
  const root = writeLocalDataPlane(files);
  try {
    const doc = matchingLeadDoc(LEAD_CASES_FIXTURE_COUNT);
    const pagesEnv = makePagesEnv(doc, root);
    const csvRes = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases.csv`), pagesEnv, {});
    assert.equal(csvRes.status, 200);
    const rows = parseCsvRows(await csvRes.text());
    assert.equal(rows[1][2], "'=IMPORTXML(\"http://example.invalid\")");
    assert.equal(rows[1][3], "'+1+1, \"quoted\"");
    assert.equal(rows[2][2], "'@SUM(A1)");
    assert.equal(rows[3][3], "'-dangerous");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("count disagreement shows the lead and 'The list is being refreshed', hides the stale count, and logs a warning", async () => {
  const files = leadCaseFiles();
  // Case index has 30 rows, while the lead file claims 42.
  const doc = matchingLeadDoc(42);
  const root = writeLocalDataPlane(files);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const pagesEnv = makePagesEnv(doc, root);
    const res = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}`), pagesEnv, {});
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-lead-cases="refreshing"/);
    assert.match(html, /The list is being refreshed\./);
    assert.doesNotMatch(html, /data-lead-cases-table/);
    assert.doesNotMatch(html, /data-lead-csv/);
    assert.match(html, /data-lead-count="42">42</);
    assert.doesNotMatch(html, /Download all 30/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /short-deadlines/);
    assert.match(warnings[0], /30/);
    assert.match(warnings[0], /42/);

    // CSV also refuses while refreshing and logs.
    const csvRes = await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases.csv`), pagesEnv, {});
    assert.equal(csvRes.status, 503);
    assert.equal(csvRes.headers.get("retry-after"), "60");
    assert.match(await csvRes.text(), /The list is being refreshed/);
    assert.equal(warnings.length, 2);
  } finally {
    console.warn = origWarn;
    rmSync(root, { recursive: true, force: true });
  }
});

test("unpublished cases show the fallback sentence once with connector and source guidance, and CSV answers 404", async () => {
  const files = leadCaseFiles();
  const root = writeLocalDataPlane(files);
  try {
    const pagesEnv = makePagesEnv(fixtureLeads, root);
    const res = await edge.fetch(new Request("https://cityscroll.org/leads/names-in-both-registers"), pagesEnv, {});
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-lead-cases="unavailable"/);
    const matches = html.match(/The records behind this count are not published as a list yet/g) || [];
    assert.equal(matches.length, 1);
    assert.match(html, /href="\/use-with-ai\/"/);
    assert.match(html, /get_case/);
    assert.match(html, /names-in-both-registers/);
    assert.match(html, /href="https:\/\/example\.org\/people"/);
    assert.doesNotMatch(html, /data-lead-cases-table/);
    assert.doesNotMatch(html, /data-lead-csv/);

    const csvRes = await edge.fetch(new Request("https://cityscroll.org/leads/names-in-both-registers/cases.csv"), pagesEnv, {});
    assert.equal(csvRes.status, 404);
    assert.match(await csvRes.text(), /The records behind this count are not published as a list yet/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("contradicted and shared_name rows are withheld from the table, CSV, and API alike", async () => {
  const files = leadCaseFiles({ refusedLabels: ["contradicted", "shared_name"] });
  const root = writeLocalDataPlane(files);
  try {
    const doc = matchingLeadDoc(LEAD_CASES_FIXTURE_COUNT + 2);
    const pagesEnv = makePagesEnv(doc, root);
    const workerEnv = makeWorkerEnv(doc, root, Object.keys(files));

    const html1 = await (await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}`), pagesEnv, {})).text();
    const html2 = await (await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}?page=2`), pagesEnv, {})).text();
    const htmlIds = [...html1.matchAll(/data-case-id="([^"]+)"/g), ...html2.matchAll(/data-case-id="([^"]+)"/g)].map((m) => m[1]);

    const csvText = await (await edge.fetch(new Request(`https://cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases.csv`), pagesEnv, {})).text();
    const csvIds = parseCsvRows(csvText).slice(1).map((r) => r[0]);

    const api1 = await (await handleWorkerLeads(new Request(`https://api.cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=1`), workerEnv)).json();
    const api2 = await (await handleWorkerLeads(new Request(`https://api.cityscroll.org/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=2`), workerEnv)).json();
    const apiIds = [...api1.cases, ...api2.cases].map((c) => c.id);

    assert.equal(htmlIds.length, LEAD_CASES_FIXTURE_COUNT);
    assert.deepEqual(htmlIds, apiIds);
    assert.deepEqual(csvIds, apiIds);
    for (const forbidden of ["crol-900000200", "crol-900000201"]) {
      assert.ok(!htmlIds.includes(forbidden));
      assert.ok(!csvIds.includes(forbidden));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
