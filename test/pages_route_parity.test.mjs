import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import network from "../tools/test_network.cjs";
import {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  REQUESTS_PER_ATTEMPT,
  ROUTE_INVENTORY,
  compareInventories,
  formatParityReport,
  joinOrigin,
  runParity,
  targetsForOrigin,
} from "../tools/pages_route_parity.mjs";
import { CONTENT_MARKER, targetsFromCli } from "../tools/live_url_smoke.mjs";

const read = (path) => readFileSync(new URL(`../site/${path}`, import.meta.url), "utf8");

test("route inventory covers every sitemap page plus robots and sitemap", () => {
  const sitemap = read("sitemap.xml");
  const paths = [...sitemap.matchAll(/https:\/\/cityscroll\.org([^<]*)/g)].map((m) => {
    const raw = m[1] || "/";
    return raw === "" ? "/" : raw;
  });
  assert.ok(paths.includes("/"));
  for (const path of paths) {
    assert.ok(
      ROUTE_INVENTORY.some((route) => route.path === path),
      `missing inventory entry for sitemap path ${path}`,
    );
  }
  assert.ok(ROUTE_INVENTORY.some((r) => r.path === "/robots.txt"));
  assert.ok(ROUTE_INVENTORY.some((r) => r.path === "/sitemap.xml"));
  assert.ok(ROUTE_INVENTORY.some((r) => r.path === "/changelog.html" && r.retired && r.externalSameOrigin));
  assert.ok(ROUTE_INVENTORY.some((r) => r.path === "/about.html" && r.externalSameOrigin));
  assert.ok(ROUTE_INVENTORY.some((r) => r.path === "/standards.html" && r.externalSameOrigin));
  assert.ok(ROUTE_INVENTORY.some((r) => r.path === "/data.html" && r.retired));
  assert.doesNotMatch(sitemap, /\/(?:changelog|data)\.html/);
  assert.match(sitemap, /https:\/\/cityscroll\.org\/data-health\//);
});

test("targetsForOrigin joins without double slashes", () => {
  const targets = targetsForOrigin("https://cityscroll.pages.dev/");
  assert.equal(targets[0].url, "https://cityscroll.pages.dev/");
  assert.equal(
    targets.find((t) => t.id === "about").url,
    "https://cityscroll.pages.dev/about.html",
  );
  assert.equal(joinOrigin("https://example.com", "/x"), "https://example.com/x");
});

test("compareInventories passes when statuses and markers match", () => {
  const referenceRows = ROUTE_INVENTORY.map((route) => ({
    path: route.path,
    id: route.id,
    kind: route.kind,
    finalStatus: 200,
    ok: true,
    reason: null,
    statusChain: [{ status: 200 }],
  }));
  const candidateRows = referenceRows.map((row) => ({ ...row }));
  const comparison = compareInventories(referenceRows, candidateRows);
  assert.equal(comparison.ok, true);
  assert.equal(comparison.failures.length, 0);
});

test("compareInventories fails on status or marker mismatch", () => {
  const referenceRows = [
    {
      path: "/",
      id: "home",
      kind: "html",
      finalStatus: 200,
      ok: true,
      reason: null,
      statusChain: [{ status: 200 }],
    },
  ];
  const statusMismatch = compareInventories(referenceRows, [
    { ...referenceRows[0], finalStatus: 404, ok: false, reason: "final status 404" },
  ]);
  assert.equal(statusMismatch.ok, false);
  assert.match(statusMismatch.failures.join("\n"), /status 200 vs 404/);

  const markerMismatch = compareInventories(referenceRows, [
    { ...referenceRows[0], ok: false, reason: "body missing content marker" },
  ]);
  assert.equal(markerMismatch.ok, false);
  assert.match(markerMismatch.failures.join("\n"), /content failure/);
});

test("formatParityReport records both origins and PASS/FAIL", () => {
  const referenceRows = [
    {
      path: "/",
      id: "home",
      kind: "html",
      finalStatus: 200,
      ok: true,
      reason: null,
      statusChain: [{ status: 200 }],
    },
  ];
  const candidateRows = [{ ...referenceRows[0] }];
  const comparison = compareInventories(referenceRows, candidateRows);
  const report = formatParityReport({
    referenceOrigin: "https://cityscroll.org",
    candidateOrigin: "https://cityscroll.pages.dev",
    comparedAt: "2026-07-30T00:00:00.000Z",
    comparison,
    referenceRows,
    candidateRows,
  });
  assert.match(report, /PASS/);
  assert.match(report, /cityscroll\.org/);
  assert.match(report, /cityscroll\.pages\.dev/);
  assert.match(report, /direct Cloudflare Pages hostname/);
});

test("live_url_smoke CLI can target the direct Pages hostname", () => {
  const fromBase = targetsFromCli({ baseUrl: "https://cityscroll.pages.dev" });
  assert.deepEqual(
    fromBase.map((t) => t.url),
    [
      "https://cityscroll.pages.dev/",
      "https://cityscroll.pages.dev/meetings/meeting%3Acity_record%3A20260713006/",
      "https://cityscroll.pages.dev/meetings/meeting%3Acommunity_board%3Ahttps%3A%2F%2Fcbbronx.cityofnewyork.us%2Fcb6%2Fevent%2Ftransportation-health-committees-2%2F/",
    ],
  );
  const fromUrls = targetsFromCli({
    urls: ["https://cityscroll.pages.dev/data.html"],
  });
  assert.equal(fromUrls[0].url, "https://cityscroll.pages.dev/data.html");
  assert.equal(fromUrls[0].marker, CONTENT_MARKER);
});

function parityResponse(status, body) {
  return {
    status,
    statusText: "",
    headers: { get: () => null },
    text: async () => body,
  };
}

function plannedParityFetch({ failingCandidatePaths = new Set() } = {}) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "cityscroll.pages.dev" && failingCandidatePaths.has(parsed.pathname)) {
      return parityResponse(500, "Service Unavailable");
    }
    if (parsed.pathname === "/robots.txt") {
      return parityResponse(200, "Sitemap: https://cityscroll.org/sitemap.xml");
    }
    if (parsed.pathname === "/sitemap.xml") {
      return parityResponse(200, "<urlset></urlset>");
    }
    return parityResponse(200, "<title>CityScroll</title>");
  };
}

test("pages-parity request budget covers the configured retry window", () => {
  const config = JSON.parse(readFileSync(new URL("../tools/test_network.json", import.meta.url), "utf8"));
  const [purpose, budget] = config.node["pages_route_parity.mjs"];
  assert.equal(purpose, "pages-parity");
  assert.equal(REQUESTS_PER_ATTEMPT, ROUTE_INVENTORY.length * 2);

  const workflow = readFileSync(
    new URL("../.github/workflows/deploy-cloudflare-pages.yml", import.meta.url),
    "utf8",
  );
  const command = workflow.slice(workflow.indexOf("node tools/pages_route_parity.mjs"));
  const timeoutMs = Number(command.match(/--timeout-ms\s+(\d+)/)[1]);
  const intervalMs = Number(command.match(/--interval-ms\s+(\d+)/)[1]);
  const maxAttempts = Math.floor(timeoutMs / intervalMs) + 1;
  assert.ok(
    budget >= maxAttempts * REQUESTS_PER_ATTEMPT,
    `budget ${budget} must cover ${maxAttempts} attempts * ${REQUESTS_PER_ATTEMPT} requests`,
  );

  const defaultAttempts = Math.floor(DEFAULT_TIMEOUT_MS / DEFAULT_INTERVAL_MS) + 1;
  assert.ok(budget >= defaultAttempts * REQUESTS_PER_ATTEMPT);
});

test("a spent request budget stops retrying and preserves the last complete mismatch report", async (t) => {
  const previousExitCode = process.exitCode;
  const planned = plannedParityFetch({ failingCandidatePaths: new Set(["/"]) });
  const fetchImpl = network.countedFetch((request) => planned(request.url), "pages-parity", REQUESTS_PER_ATTEMPT + 18);
  t.after(() => { process.exitCode = previousExitCode; });

  let clock = 0;
  let sleeps = 0;
  const result = await runParity({
    reference: "https://cityscroll.org",
    candidate: "https://cityscroll.pages.dev",
    fetchImpl,
    timeoutMs: 720_000,
    intervalMs: 20_000,
    cacheBust: false,
    now: () => clock,
    sleep: async (ms) => {
      sleeps += 1;
      clock += ms;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.attempts, 2);
  assert.equal(sleeps, 1);
  assert.equal(result.referenceRows.length, ROUTE_INVENTORY.length);
  assert.equal(result.candidateRows.length, ROUTE_INVENTORY.length);
  assert.equal(result.candidateRows.find((row) => row.path === "/").finalStatus, 500);
  assert.match(result.comparison.failures.join("\n"), /^\/: status 200 vs 500$/m);
  assert.doesNotMatch(result.comparison.failures.join("\n"), /exceeded its budget/);

  const report = formatParityReport({
    referenceOrigin: "https://cityscroll.org",
    candidateOrigin: "https://cityscroll.pages.dev",
    comparedAt: "2026-12-17T00:00:00.000Z",
    comparison: result.comparison,
    referenceRows: result.referenceRows,
    candidateRows: result.candidateRows,
  });
  assert.match(report, /\| `\/` \| 200 \| 500 \| [^|]+ \| FAIL \|/);
  assert.doesNotMatch(report, /exceeded its budget/);
});

test("a budget spent during the first attempt stops without waiting out the timeout", async (t) => {
  const previousExitCode = process.exitCode;
  const planned = plannedParityFetch();
  const fetchImpl = network.countedFetch((request) => planned(request.url), "pages-parity", ROUTE_INVENTORY.length);
  t.after(() => { process.exitCode = previousExitCode; });

  let sleeps = 0;
  const result = await runParity({
    reference: "https://cityscroll.org",
    candidate: "https://cityscroll.pages.dev",
    fetchImpl,
    timeoutMs: 720_000,
    intervalMs: 20_000,
    cacheBust: false,
    now: () => 0,
    sleep: async () => { sleeps += 1; },
  });

  assert.equal(result.ok, false);
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.attempts, 1);
  assert.equal(sleeps, 0);
});
