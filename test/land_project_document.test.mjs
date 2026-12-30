import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import {
  LAND_PROJECT_DOCUMENT_SCHEMA,
  buildLandProjectDocumentView,
  landProjectPath,
  normalizeLandProjectId,
  renderLandProjectDocument,
} from "../site/land_project_document.mjs";
import edgeWorker, { edgeRequestKind } from "../site/pages_edge.mjs";
import { appendTraversalHop, emptyTraversalPath, traversalFromHref } from "../site/traversal_path.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SITE = resolve(ROOT, "site");

function readJson(rel) {
  return JSON.parse(readFileSync(resolve(SITE, rel), "utf8"));
}

function siteAssets(overrides = {}) {
  return {
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (overrides[pathname]) return new Response(readFileSync(overrides[pathname]), { status: 200 });
      const file = resolve(SITE, `.${pathname}`);
      if (file.startsWith(`${SITE}${sep}`) && existsSync(file) && statSync(file).isFile()) {
        return new Response(readFileSync(file), { status: 200 });
      }
      return new Response("missing", { status: 404 });
    },
  };
}

test("land project document normalizes ZAP IDs and builds connected sections from exact-key lookups", () => {
  assert.equal(normalizeLandProjectId("2020K0276"), "2020K0276");
  assert.equal(normalizeLandProjectId("bad id/with spaces"), "");
  assert.equal(landProjectPath("2020K0276"), "/projects/2020K0276/");

  const defaultUlurp = readJson("data/land_default_ulurp.json");
  const catalog = existsSync(resolve(SITE, "data/land_project_catalog.json"))
    ? readJson("data/land_project_catalog.json")
    : null;
  const placeMembership = readJson("data/land_place_membership.json");
  const boardPositions = readJson("data/community_board_land_positions.json");
  const landMatterLinks = readJson("data/council_land_matter_links.json");
  const matterIndex = readJson("data/legislative_matter_index.json");
  const upcomingHearings = readJson("data/land_upcoming_hearings.json");

  const linkedProjectId = Object.keys(landMatterLinks.projects || {})
    .find((id) => (defaultUlurp.projects || []).some((p) => p.project_id === id)
      || (catalog?.projects || []).some((p) => p.project_id === id));
  assert.ok(linkedProjectId, "expected a materialized ZAP project with Council matter links");

  const view = buildLandProjectDocumentView(linkedProjectId, {
    catalog,
    defaultUlurp,
    placeMembership,
    boardPositions,
    landMatterLinks,
    matterIndex,
    upcomingHearings,
  });
  assert.equal(view.schema, LAND_PROJECT_DOCUMENT_SCHEMA);
  assert.equal(view.id, linkedProjectId);
  assert.ok(view.matters.length >= 1, "linked Council matters are bound by exact project_id");
  assert.ok(view.borough?.href, "borough link is present");
  assert.ok(view.community_boards.length >= 1, "community board link is present");

  const html = renderLandProjectDocument(view);
  assert.match(html, /data-node-document="1"/);
  assert.match(html, /data-civic-object-kind="project"/);
  assert.match(html, /data-project-governance="1"/);
  assert.match(html, /data-project-council-matters="1"/);
  assert.match(html, /href="\/community-boards\/[^"]+\/"/);
  assert.match(html, /https:\/\/zap\.planning\.nyc\.gov\/projects\//);
  assert.deepEqual(detectNodePageCruft(html), []);
});

test("Pages edge serves /projects/<id>/ server-side and returns 404 for unknown projects", async () => {
  const defaultUlurp = readJson("data/land_default_ulurp.json");
  const projectId = defaultUlurp.projects[0].project_id;
  assert.equal(edgeRequestKind(`https://cityscroll.org/projects/${projectId}/`), "land-project");

  const env = { ASSETS: siteAssets() };
  const res = await edgeWorker.fetch(new Request(`https://cityscroll.org/projects/${projectId}/`), env);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /data-civic-object-kind="project"/);
  assert.match(html, new RegExp(`data-project-id="${projectId}"`));
  assert.ok(Buffer.byteLength(html) < 35_000, "canonical project document stays compact (<35 KB)");
  // The only script is the Cite or reproduce copy button.
  assert.doesNotMatch(html, /<script\b(?![^>]*src="\/cite_or_reproduce_client\.mjs")/);

  const missing = await edgeWorker.fetch(new Request("https://cityscroll.org/projects/9999Z9999/"), env);
  assert.equal(missing.status, 404);
  const missingHtml = await missing.text();
  assert.match(missingHtml, /Land-use project not found/);
  assert.match(missingHtml, /href="\/brand\.css"/);
});

test("Pages resolves catalog-only projects and exact parcel links from published data when assets are absent", async () => {
  const project_id = "2022M0258";
  const datasets = {
    "/data/land_project_catalog.json": { projects: [{ project_id, project_name: "Catalog project" }] },
    "/data/property_cross_domain_lookup.json": { by_bbl: {
      "1006440001": { land_projects: [{ project_id }] },
      "1006440002": { land_projects: [{ project_id: "2022M0259" }] },
    } },
  };
  const env = {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    DATA_PLANE_FETCH: async (url) => {
      const data = datasets[new URL(url).pathname];
      return data ? Response.json(data) : new Response(null, { status: 404 });
    },
  };
  const res = await edgeWorker.fetch(new Request(`https://cityscroll.org/projects/${project_id}/`), env);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Catalog project/);
  assert.match(html, /href="\/parcels\/1006440001\//);
  assert.doesNotMatch(html, /1006440002/);
});

// The City's milestones as last read on December 29, 2026. The committed list is from December 10
// and still had each project at an earlier step. These pages read that list from a fixture: the
// nightly refresh rewrites the site's copy, and its read date is what the fallback label prints.
const LIVE_STEPS = JSON.parse(readFileSync(resolve(ROOT, "test/fixtures/land_project_current_step/answers_2026-12-29.json"), "utf8")).projects;
const COMMITTED_LIST = { "/data/land_default_ulurp.json": resolve(ROOT, "test/fixtures/land_project_current_step/committed_list_2026-12-10.json") };

async function projectPage(id, answer, now = "2026-12-29T15:00:00Z") {
  const asked = [];
  mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    asked.push(String(input?.url || input));
    return answer();
  };
  try {
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/projects/${id}/`), { ASSETS: siteAssets(COMMITTED_LIST) });
    const html = await response.text();
    const facts = Object.fromEntries([...html.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g)].map((m) => [m[1], m[2]]));
    return { status: response.status, facts, asked: asked.filter((url) => url.includes("/land-project")) };
  } finally {
    globalThis.fetch = realFetch;
    mock.timers.reset();
  }
}
const readToday = (id) => () => Response.json({ availability: "available", project: LIVE_STEPS[id] });

test("a project page shows the step from the latest read of the City, not from the committed list", async () => {
  const { facts, asked } = await projectPage("2025X0283", readToday("2025X0283"));
  assert.equal(facts["Current step"], "Review Session - Pre-Hearing Review / Post Referral · since Dec 21, 2026");
  assert.equal(facts["Last read from the City"], "Dec 29, 2026");
  assert.deepEqual(asked, ["https://api.cityscroll.org/land-project?id=2025X0283"]);
});

test("a finished step is called the latest step, with the day it was completed", async () => {
  // The City lists nothing in progress for these three.
  const council = await projectPage("2022K0416", readToday("2022K0416"));
  assert.equal(council.facts["Current step"], undefined);
  assert.equal(council.facts["Latest step"], "City Planning Commission Vote · completed Dec 16, 2026");
  const appeals = await projectPage("2023Q0125", readToday("2023Q0125"));
  assert.equal(appeals.facts["Latest step"], "Request for Appeals Board Review · completed Oct 13, 2026");
  const unlabelled = await projectPage("2025K0497", readToday("2025K0497"));
  assert.equal(unlabelled.facts["Latest step"], "City Planning Commission Review · completed Aug 12, 2026");
});

test("a leftover row and the letter that closes the file are not the current step", async () => {
  // Community board review was left in progress in March. The Council voted in October.
  const leftover = await projectPage("2022K0430", readToday("2022K0430"));
  assert.equal(leftover.facts["Latest step"], "Request for Appeals Board Review · completed Oct 14, 2026");
  const letter = await projectPage("2026M0382", readToday("2026M0382"));
  assert.equal(letter.facts["Latest step"], "Community Board Review · completed Nov 16, 2026");
});

test("when the latest read cannot be reached, the page says how old its step is", async () => {
  for (const answer of [() => new Response("no", { status: 503 }), () => { throw new Error("down"); }]) {
    const { status, facts } = await projectPage("2025X0283", answer);
    assert.equal(status, 200);
    assert.equal(facts["Current step"], undefined);
    assert.equal(facts["Step on Dec 10, 2026"], "EAS - Community Board Referral · Oct 2, 2026");
  }
});

test("a status from an old read is given with its day, not as today's", async () => {
  const { facts } = await projectPage("2025X0283", readToday("2025X0283"), "2027-01-20T15:00:00Z");
  assert.equal(facts.Status, undefined);
  assert.equal(facts["Status on Dec 29, 2026"], "In Public Review");
  assert.equal(facts["Current step"], undefined);
  assert.equal(facts["Step on Dec 29, 2026"], "Review Session - Pre-Hearing Review / Post Referral · since Dec 21, 2026");
});

test("traversal paths accept canonical /projects/<id>/ routes", () => {
  const hop = appendTraversalHop("/projects/2023M0452/", {
    source: { kind: "browse", id: "zoning", name: "Land", href: "/browse/zoning/" },
    relation: "land-use application",
    destination: { kind: "project", id: "2023M0452", name: "Allen Street Mall Demapping", href: "/projects/2023M0452/" },
  }, emptyTraversalPath());
  const state = traversalFromHref(hop.href);
  assert.equal(state.status, "active");
  assert.equal(state.hops[0].destination.href, "/projects/2023M0452/");
});
