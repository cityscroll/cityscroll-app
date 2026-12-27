import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import test from "node:test";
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

function siteAssets() {
  return {
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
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
