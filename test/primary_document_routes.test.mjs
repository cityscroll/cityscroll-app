import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { join, relative } from "node:path";

import {
  BROWSE_FACETS,
  BROWSE_GROUPS,
  buildBrowseLanding,
  buildBrowseView,
  browseActionTime,
  renderBrowseLanding,
  renderBrowseView,
} from "../site/browse_view.mjs";
import { BROWSE_CONCEPTS, buildBrowseConceptLanding, renderBrowseConceptLanding } from "../site/browse_concept_view.mjs";
import { forwardLegacyFragment } from "../site/legacy_hash_forward.mjs";
import edgeWorker, { edgeRequestKind, isMeetingDocumentHtml, renderEdgeNotice, browseRoute } from "../site/pages_edge.mjs";
import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import { encodeTraversalPath } from "../site/traversal_path.mjs";
import { primaryDocumentOutputs, sharedMeetingOutputs } from "../tools/build_primary_documents.mjs";
import { combineSharedMeetingReadModel } from "../site/shared_meeting_read_model_shards.mjs";
import { buildExamsDocument } from "../site/exams_surface.mjs";
import { EXAMS_SURFACE } from "../site/browse_surface_contracts.mjs";
import { handleStats } from "../worker/src/stats.mjs";
import { renderAgencyIndex } from "../tools/build_agency_documents.mjs";
import { renderProcurementDocument } from "../site/procurement_document.mjs";
import {
  composeProjectContextHtml,
  projectContextHtmlOwnedByNotice,
  resolveNoticeProjectContextHtml,
} from "../site/procurement_project_context.mjs";
import { captureOwnedProjectContextFirstPaint } from "../site/notice_subject_client.mjs";
import rulesSemanticLaneArtifact from "../site/data/rules_semantic_lane.json" with { type: "json" };
import procurementProjectContextMaterialization from "../site/data/procurement_project_context.json" with { type: "json" };
import procurementContractLifecycleMaterialization from "../site/data/procurement_contract_lifecycle.json" with { type: "json" };
import procurementPlaceFactsMaterialization from "../site/data/procurement_place_facts.json" with { type: "json" };
import {
  BUNDLE_REQUEST_ID,
  BLANK_SCOPE_REQUEST_ID,
  CROSS_AGENCY_COLLISION_REQUEST_ID,
  MUSEUM_REQUEST_ID,
  QUALIFICATION_REQUEST_ID,
  renderCase,
  renderCrossAgencyCollisionCase,
  solicitationFixture,
} from "./fixtures/procurement_project_context_fixtures.mjs";
import { withPinnedClock } from "./helpers/test_clock.mjs";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

const museumNotice = {
  request_id: "20260810048",
  short_title: "ACEDCA215 Brooklyn Childrens Museum HVAC Upgrade",
  type_of_notice_description: "Solicitation",
  agency_name: "Department of Design and Construction",
  pin: "85026B0110",
  additional_description_1: "The notice body publishes PIN 85026B01107.",
};

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const procurementParityFixture = JSON.parse(read("./fixtures/procurement-detail-parity/ct107120258801626.json"));

function procurementAssetEnv(procurementId = procurementParityFixture.object.procurement_id) {
  const manifest = JSON.parse(read("../site/data/shared_procurement_read_model.json"));
  const shardPath = manifest.procurement_shard_by_id[procurementId];
  if (!shardPath) throw new Error(`no shard for ${procurementId}`);
  const shard = JSON.parse(read(`../site/data/${shardPath}`));
  const requestedPaths = [];
  return {
    requestedPaths,
    shardPath,
    env: {
      ASSETS: {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          requestedPaths.push(path);
          if (path === "/data/shared_procurement_read_model.json") return new Response(JSON.stringify(manifest));
          if (path === `/data/${shardPath}`) return new Response(JSON.stringify(shard));
          return new Response("missing asset", { status: 404 });
        },
      },
    },
  };
}

function noticeRowForId(id) {
  const manifest = JSON.parse(read("../site/data/shared_procurement_read_model.json"));
  for (const shardName of new Set(Object.values(manifest.procurement_shard_by_id))) {
    const shard = JSON.parse(read(`../site/data/${shardName}`));
    const observation = (shard.observations || []).find((row) => (
      row.source_system === "city_record" && row.source_system_id === id
    ));
    if (observation?.snapshot) return observation.snapshot;
  }
  throw new Error(`no materialized notice row for ${id}`);
}

function noticeAssetEnv() {
  const requestedPaths = [];
  return {
    requestedPaths,
    env: {
      ASSETS: {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          requestedPaths.push(path);
          if (path === "/" || path === "") {
            return new Response(
              "<!doctype html><html><head><title>CityScroll</title></head><body><main id=\"noticeview\"></main></body></html>",
              { status: 200, headers: { "Content-Type": "text/html" } },
            );
          }
          if (path === "/data/meeting_outcomes_snapshot.json") {
            return new Response(JSON.stringify({ by_notice: {} }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (path === "/data/notice_mandate_backlinks_lookup.json") {
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response("missing asset", { status: 404 });
        },
      },
    },
  };
}

function paymentSummaryAttrs(html) {
  const pick = (name) => {
    const match = html.match(new RegExp(`data-${name}="([^"]*)"`));
    return match ? match[1] : null;
  };
  return {
    total_count: pick("payment-total-count"),
    total_spent: pick("payment-total-spent"),
    latest_date: pick("latest-payment-date"),
    latest_amount: pick("latest-payment-amount"),
    capped: pick("payment-rows-capped"),
  };
}

function fakeKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) { store.set(key, value); },
    async list({ prefix = "" } = {}) {
      return { keys: [...store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  };
}

class TestHTMLRewriter {
  constructor(response) { this.response = response; this.handlers = []; }
  on(selector, handlers) { this.handlers.push({ selector, handlers }); return this; }
  async transform(response = this.response) {
    let html = await response.text();
    for (const { selector, handlers } of this.handlers) {
      if (selector !== "#noticeview") continue;
      html = html.replace(/<main id="noticeview"><\/main>/, () => {
        const element = { setInnerContent: (value) => { element.content = value; } };
        handlers.element(element);
        return `<main id="noticeview">${element.content || ""}</main>`;
      });
    }
    return new Response(html, { status: response.status, headers: response.headers });
  }
}

test("notice handler renderer exposes the retained wider-project scope", () => {
  const html = renderEdgeNotice(museumNotice, museumNotice.request_id, null, null, {
    projectContextMaterialization: procurementProjectContextMaterialization,
  });
  assert.match(html, /BCM-HVAC Upgrades/);
  assert.match(html, /replacement of four air handler units/);
  assert.match(html, /10 heat pumps/);
  assert.match(html, /Temporary cooling will be needed/);
  assert.match(html, /electrical work.*plumbing work/);
  assert.match(html, /href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20260810048"/);
});

test("notice handler renderer preserves exact project figures and observation dates", () => {
  const html = renderEdgeNotice(museumNotice, museumNotice.request_id, null, null, {
    projectContextMaterialization: procurementProjectContextMaterialization,
  });
  assert.match(html, /\$19,905,485\.81/);
  assert.match(html, /\$2,116,345\.32/);
  assert.match(html, /June 25, 2029/);
  assert.match(html, /May 18, 2026/);
  assert.match(html, /June 23, 2026/);
});

test("notice handler renderer keeps conflicting identifiers separate without a portal link", () => {
  const html = renderEdgeNotice(museumNotice, museumNotice.request_id, null, null, {
    projectContextMaterialization: procurementProjectContextMaterialization,
  });
  assert.match(html, /85026B0110/);
  assert.match(html, /85026B01107/);
  const context = html.match(/<section class="project-context"[\s\S]*?<\/section>/)?.[0] || "";
  assert.doesNotMatch(context, /PASSPort|passportpublic/i);
});

test("notice project-context section attributes every scope fact to the wider project", () => {
  const html = renderEdgeNotice(museumNotice, museumNotice.request_id, null, null, {
    projectContextMaterialization: procurementProjectContextMaterialization,
  });
  const context = html.match(/<section class="project-context"[\s\S]*?<\/section>/)?.[0] || "";
  assert.ok(context, "the notice renderer must include the extracted project context");
  assert.match(context, /The advertised package is one part of it/);
  for (const fact of [
    "BCM-HVAC Upgrades",
    "replacement of four air handler units",
    "10 heat pumps",
    "electrical work",
    "plumbing work",
    "Temporary cooling will be needed",
  ]) assert.match(context, new RegExp(fact), fact);
});

test("project context keeps project figures distinct from solicitation and contract fields", () => {
  const html = renderEdgeNotice(museumNotice, museumNotice.request_id, null, null, {
    projectContextMaterialization: procurementProjectContextMaterialization,
  });
  const context = html.match(/<section class="project-context"[\s\S]*?<\/section>/)?.[0] || "";
  assert.match(context, /<dt>Project budget<\/dt><dd>\$19,905,485\.81<\/dd>/);
  assert.match(context, /<dt>Project forecast completion<\/dt><dd>June 25, 2029<\/dd>/);
  assert.doesNotMatch(context, /bid deadline|contract amount/i);
  assert.match(context, /<dt>Published project code<\/dt><dd>ACEDCA215<\/dd>/);
});

test("named project-context fixtures retain official links, no JavaScript handoffs, and only their published scope", () => {
  for (const requestId of [
    MUSEUM_REQUEST_ID,
    BLANK_SCOPE_REQUEST_ID,
    QUALIFICATION_REQUEST_ID,
    BUNDLE_REQUEST_ID,
  ]) {
    const html = renderCase(requestId);
    assert.doesNotMatch(html, /javascript:/i, requestId);
    assert.match(html, /class="project-context-official-link" href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\//, requestId);
  }
  const blankScope = renderCase(BLANK_SCOPE_REQUEST_ID);
  assert.doesNotMatch(blankScope, /<p class="project-context-scope">/);
  const qualification = renderCase(QUALIFICATION_REQUEST_ID);
  assert.match(qualification, /not a construction bid deadline/);
  const bundle = renderCase(BUNDLE_REQUEST_ID);
  assert.match(bundle, /PV820HVAC/);
  assert.match(bundle, /not covered above/);
});

test("production procurement handler composes the project materialization", async () => {
  const { object, observations } = solicitationFixture("20260810048");
  const manifest = { rows: [object], observations, sources: {} };
  const env = { ASSETS: { fetch: async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/data/shared_procurement_read_model.json") return new Response(JSON.stringify(manifest));
    return new Response("missing", { status: 404 });
  } } };
  const response = await edgeWorker.fetch(new Request(
    `https://cityscroll.org/procurements/${encodeURIComponent(object.procurement_id)}/`,
  ), env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Back to contracts/);
  assert.doesNotMatch(html, /product-return/);
  const bridgeEnv = {
    ...env,
    EXTERNAL_BRIDGES_JSON: JSON.stringify({
      procurement: {
        label: "Partner Tool",
        basePath: "/partner/",
        returnFromParam: "partner",
        returnLabel: "← Return to Partner Tool",
      },
    }),
  };
  const handoff = await edgeWorker.fetch(new Request(
    `https://cityscroll.org/procurements/${encodeURIComponent(object.procurement_id)}/?from=partner`,
  ), bridgeEnv);
  const handoffHtml = await handoff.text();
  assert.match(handoffHtml, /href="\/partner\/"/);
  assert.match(handoffHtml, /← Return to Partner Tool/);
  assert.doesNotMatch(handoffHtml, /Back to contracts/);
  assert.match(html, /BCM-HVAC Upgrades/);
  assert.match(html, /\$19,905,485\.81/);
  assert.match(html, /\$2,116,345\.32/);
  assert.match(html, /85026B0110/);
  const context = html.match(/<section class="project-context"[\s\S]*?<\/section>/)?.[0] || "";
  assert.doesNotMatch(context, /PASSPort|passportpublic/i);
});

test("production notice handler supplies the project materialization", async () => {
  const fixture = solicitationFixture(MUSEUM_REQUEST_ID);
  const row = fixture.observations[0].snapshot;
  const priorFetch = globalThis.fetch;
  const priorRewriter = globalThis.HTMLRewriter;
  globalThis.HTMLRewriter = TestHTMLRewriter;
  globalThis.fetch = async (request) => {
    const url = new URL(request.url || request);
    if (url.hostname === "api.cityscroll.org" && url.pathname === "/notice") {
      assert.equal(url.searchParams.get("id"), MUSEUM_REQUEST_ID);
      return new Response(JSON.stringify({ row, civic_time: null }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`unexpected notice source request: ${url}`);
  };
  try {
    const env = {
      ASSETS: {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/data/meeting_outcomes_snapshot.json") return Response.json({ by_notice: {} });
          if (path === "/data/notice_mandate_backlinks_lookup.json") return Response.json({});
          return new Response("<!doctype html><html><head><title>CityScroll</title></head><body><main id=\"noticeview\"></main></body></html>");
        },
      },
    };
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/notices/${MUSEUM_REQUEST_ID}/`), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(Buffer.byteLength(html) < 35000, `notice document is ${Buffer.byteLength(html)} bytes`);
    assert.match(html, /<h1 class="rolename"/);
    assert.doesNotMatch(html, /Newest staffing notices|Consolidated digest \(demo\)/);
    assert.match(html, /BCM-HVAC Upgrades/);
    assert.match(html, /ACEDCA215/);
    assert.match(html, /19,905,485|19905485/);
    assert.match(html, /85026B0110/);
    assert.match(html, /class="project-context-official-link" href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20260810048/);
    assert.doesNotMatch(html, /javascript:/i);
  } finally {
    globalThis.fetch = priorFetch;
    globalThis.HTMLRewriter = priorRewriter;
  }
});

test("cross-agency collision fixture stays unjoined while retaining its official notice", () => {
  const html = renderCrossAgencyCollisionCase();
  assert.match(html, new RegExp(`RequestDetail/${CROSS_AGENCY_COLLISION_REQUEST_ID}`));
  assert.match(html, /MASPETH SUPPLY CO LLC/);
  assert.doesNotMatch(html, /class="project-context"/);
  assert.doesNotMatch(html, /javascript:/i);
});

test("client rebuild retains owned museum project context and refuses a foreign section", () => {
  const officialNotice = {
    href: `https://a856-cityrecord.nyc.gov/RequestDetail/${MUSEUM_REQUEST_ID}`,
    label: "Official record",
  };
  const museum = composeProjectContextHtml(
    procurementProjectContextMaterialization,
    { request_id: MUSEUM_REQUEST_ID },
    { officialNotice, headingId: "notice-project-context-heading" },
  );
  assert.ok(projectContextHtmlOwnedByNotice(museum, MUSEUM_REQUEST_ID));
  assert.equal(projectContextHtmlOwnedByNotice(museum, CROSS_AGENCY_COLLISION_REQUEST_ID), false);

  const retained = resolveNoticeProjectContextHtml({
    requestId: MUSEUM_REQUEST_ID,
    firstPaintHtml: museum,
    materializationFailed: true,
  });
  assert.equal(retained, museum);
  assert.match(retained, /BCM-HVAC Upgrades/);
  assert.match(retained, /DCLA/);
  assert.match(retained, /DDC/);
  assert.match(retained, /\$19,905,485\.81/);
  assert.match(retained, /\$2,116,345\.32/);
  assert.match(retained, /June 25, 2029/);
  assert.match(retained, />4369</);
  assert.match(retained, /four air handler/);
  assert.match(retained, /10 heat pumps/);
  assert.match(retained, /Temporary cooling/);
  assert.match(retained, /85026B0110/);
  assert.match(retained, /85026B01107/);
  assert.doesNotMatch(retained, /executed contract|bid deadline|contract amount/i);
  assert.match(retained, /The advertised package is one part of it/);

  const foreignCleared = resolveNoticeProjectContextHtml({
    requestId: CROSS_AGENCY_COLLISION_REQUEST_ID,
    firstPaintHtml: museum,
    materialization: procurementProjectContextMaterialization,
    officialNotice: {
      href: `https://a856-cityrecord.nyc.gov/RequestDetail/${CROSS_AGENCY_COLLISION_REQUEST_ID}`,
      label: "Official record",
    },
  });
  assert.equal(foreignCleared, "");
  assert.doesNotMatch(foreignCleared, /BCM-HVAC|project-context/);

  const composed = resolveNoticeProjectContextHtml({
    requestId: MUSEUM_REQUEST_ID,
    firstPaintHtml: "",
    materialization: procurementProjectContextMaterialization,
    officialNotice,
  });
  assert.match(composed, /data-project-context-notice-id="20260810048"/);
  assert.match(composed, /BCM-HVAC Upgrades/);
});

test("edge notice stamps project-context ownership and the client preserves only that stamp", () => {
  const html = renderEdgeNotice(museumNotice, museumNotice.request_id, null, null, {
    projectContextMaterialization: procurementProjectContextMaterialization,
  });
  assert.match(html, /data-project-context-notice-id="20260810048"/);
  const section = html.match(/<section class="project-context"[\s\S]*?<\/section>/)?.[0] || "";
  assert.ok(section);
  assert.equal(projectContextHtmlOwnedByNotice(section, MUSEUM_REQUEST_ID), true);

  const box = {
    querySelector(selector) {
      if (selector.includes("data-edge-rendered") && selector.includes(MUSEUM_REQUEST_ID)) {
        return {
          querySelector(inner) {
            if (inner.includes("data-project-context")) {
              return { outerHTML: section };
            }
            return null;
          },
        };
      }
      if (selector.includes("data-edge-rendered") && selector.includes(CROSS_AGENCY_COLLISION_REQUEST_ID)) {
        return {
          querySelector() {
            return { outerHTML: section };
          },
        };
      }
      return null;
    },
  };
  assert.equal(captureOwnedProjectContextFirstPaint(box, MUSEUM_REQUEST_ID), section);
  assert.equal(captureOwnedProjectContextFirstPaint(box, CROSS_AGENCY_COLLISION_REQUEST_ID), "");
});

test("notice client keeps an owned project-context slot through showNotice replacement", () => {
  const source = read("../site/notice_subject_client.mjs");
  assert.match(source, /captureOwnedProjectContextFirstPaint/);
  assert.match(source, /mountNoticeProjectContext/);
  assert.match(source, /id="nproject"/);
  assert.match(source, /projectContextFirstPaint/);
  assert.match(source, /resolveNoticeProjectContextHtml|composeProjectContextHtml|procurement_project_context/);
  assert.match(source, /data\/procurement_project_context\.json/);
  assert.doesNotMatch(source, /data\.cityofnewyork\.us|passportpublic|a856-cityrecord\.nyc\.gov\/Search/);
});

test("project-context retention browser harness records the post-ready journey", () => {
  const harness = read("./functional/project_context_retention_case.py");
  assert.match(harness, /data-app-ready|wait_for_app_ready|dataset\.appReady/);
  assert.match(harness, /noticeContextReady|data-notice-context-ready|notice-context/);
  assert.match(harness, /20260810048/);
  assert.match(harness, /BCM-HVAC Upgrades/);
  assert.match(harness, /go_back|goBack/);
  assert.match(harness, /390/);
  assert.match(harness, /java_script_enabled=False|javascript_enabled=False|no.javascript/i);
  assert.match(harness, /notice-project-context-retention/);
  const selfTest = spawnSync(
    "python3",
    ["test/functional/project_context_retention_case.py", "--self-test"],
    { encoding: "utf8" },
  );
  assert.equal(selfTest.status, 0, selfTest.stderr || selfTest.stdout);
  assert.match(selfTest.stdout, /OK project-context-retention/);
});

test("primary navigation is four real document links on every promoted shell", () => {
  for (const html of [read("../site/index.html"), read("../site/near-you/index.html"), read("../site/following/index.html")]) {
    assert.match(html, /aria-label="Primary"/);
    for (const route of ["/now/", "/near-you/", "/following/", "/browse/"]) {
      assert.match(html, new RegExp(`href="${route.replaceAll("/", "\\/")}"`));
    }
  }
  const root = read("../site/index.html");
  assert.match(root, /<body data-primary-context="home" data-home-ready="true">/);
  assert.match(root, /<form class="home-topic-form" method="get" action="\/search\/">/);
  assert.match(root, /name="q"[^>]+maxlength="240"/);
  assert.match(root, /What's happening in your city\?/);
  assert.doesNotMatch(root, /<section id="tab-money" class="tabpane active"/);
  const loader = read("../site/app/main.mjs");
  assert.match(loader, /isNeutralHome/);
  assert.match(loader, /import\("\.\.\/home_entry\.mjs"\)/);
  const routes = [
    ["contracts", "/browse/contracts/", "money"],
    ["people", "/browse/people/", "people"],
    ["land", "/browse/zoning/", "land"],
    ["rules", "/browse/rules/", "rules"],
    ["meetings", "/browse/meetings/", "meetings"],
    ["exams", "/browse/exams/", "exams"],
  ];
  assert.match(root, /class="browse-child-nav"/);
  assert.match(root, /Browse by type/);
  const civicObjectNav = root.match(/<nav class="tabs browse-child-tabs" aria-label="Browse by type"[^>]*>[\s\S]*?<\/nav>/)?.[0] || "";
  assert.ok(civicObjectNav, "the root chooser keeps its record-type navigation");
  assert.doesNotMatch(civicObjectNav, /class="tabbtn active"|aria-current="page"/, "the root chooser has no preselected record type");
  for (const [label, route, tab] of routes) {
    assert.match(root, new RegExp(`href="${route.replaceAll("/", "\\/")}"[^>]+data-tab="${tab}"`), `${label} keeps a canonical Browse destination`);
  }
  assert.match(root, /<section id="tab-exams" class="tabpane">[\s\S]*<div id="examsview">/);
  assert.doesNotMatch(root, /data-browse-stub="exams"|Coming soon/);
  assert.match(root, /Land/);
  assert.doesNotMatch(root, /href="\/browse\/places\//);
  assert.deepEqual(BROWSE_GROUPS.map((group) => group.label), [
    "Contracts",
    "People + organizations",
    "Land",
    "Rules",
    "Meetings",
    "Exams",
  ]);
  const peopleGroup = BROWSE_GROUPS.find((group) => group.id === "people-organizations");
  assert.equal(peopleGroup.children.find((child) => child.facet === "staffing").label, "Staffing");
  assert.deepEqual(peopleGroup.children.map((child) => child.id), ["people-directory", "staffing"]);
  for (const [facet, config] of Object.entries(BROWSE_FACETS)) {
    const child = BROWSE_GROUPS.flatMap((group) => group.children).find((candidate) => candidate.facet === facet);
    assert.ok(child, `${facet} remains represented in the civic-object groups`);
    assert.equal(child.route || config.route, config.route, `${facet} keeps its existing destination`);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(BROWSE_CONCEPTS).map(([kind, config]) => [kind, config.route])), {
    people: "/browse/people/",
    places: "/browse/places/",
  });
});

test("Browse route matrix rejects retired and unknown facets instead of treating them as the home asset", () => {
  for (const [facet, config] of Object.entries(BROWSE_FACETS)) {
    assert.deepEqual(browseRoute(config.route), { kind: "facet", facet });
  }
  assert.equal(browseRoute("/browse/contracts/").kind, "facet");
  assert.deepEqual(browseRoute("/browse/land/"), { kind: "unknown", facet: "land" });
  assert.deepEqual(browseRoute("/browse/unknown/"), { kind: "unknown", facet: "unknown" });
  assert.deepEqual(browseRoute("/browse/"), { kind: "landing", facet: null });
  assert.deepEqual(browseRoute("/browse/people/"), { kind: "concept", concept: "people" });
  assert.deepEqual(browseRoute("/browse/places/"), { kind: "concept", concept: "places" });
  assert.deepEqual(browseRoute("/browse/exams/"), { kind: "object", object: "exams" });
});

test("served procurement route reads one bounded shard and preserves the complete specimen record", async () => {
  const { env, requestedPaths } = procurementAssetEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("unexpected request-time procurement source fetch"); };
  try {
    const id = procurementParityFixture.object.procurement_id;
    const response = await edgeWorker.fetch(new Request(
      `https://cityscroll.org/procurements/${encodeURIComponent(id)}/`,
    ), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    const specimenShard = `/data/${JSON.parse(readFileSync(new URL("../site/data/shared_procurement_read_model.json", import.meta.url))).procurement_shard_by_id[id]}`;
    assert.deepEqual(requestedPaths, [
      "/data/shared_procurement_read_model.json",
      specimenShard,
    ]);
    for (const href of [
      "/agencies/homeless-services/",
      "/vendors/BHRAGS%20HOME%20CARE/",
      "/search/?q=CT107120258801626",
      "/search/?q=07124E0044001",
      "/notices/20240829105",
      "https://a0333-passportpublic.nyc.gov/contracts.html",
      "https://www.checkbooknyc.com/smart_search/citywide?search_term=CT107120258801626",
    ]) assert.ok(html.includes(`href="${href}"`), href);
    // Each date is written in words and keeps its ISO day machine-readable, which the live canary asserts.
    assert.match(html, /Contract start<\/dt><dd><time datetime="2023-10-11">Oct 11, 2023<\/time>/);
    assert.match(html, /Contract end<\/dt><dd><time datetime="2026-06-30">Jun 30, 2026<\/time>/);
    assert.match(html, /Registration date<\/dt><dd><time datetime="2024-08-28">Aug 28, 2024<\/time>/);
    // Both events sit alone on their spine stage, so the spine reads them and no second list restates them.
    assert.doesNotMatch(html, /<h2[^>]*>Observed events<\/h2>/);
    assert.match(html, /data-lifecycle-date="2024-09-05">Sep 5, 2024</);
    assert.doesNotMatch(html, /Lookup not run/);
    assert.doesNotMatch(html, /NYS ABO/);
    assert.doesNotMatch(html, /procurement-opportunity-window|procurement-opportunity-month/);
    assert.doesNotMatch(html, /tabindex="-1"/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DocGo canonical route renders exactly joined Comptroller evidence with observed amounts", async () => {
  const id = "procurement:contract:CT180620248801671";
  const { env, requestedPaths, shardPath } = procurementAssetEnv(id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("unexpected request-time procurement source fetch"); };
  try {
    const response = await edgeWorker.fetch(new Request(
      `https://cityscroll.org/procurements/${encodeURIComponent(id)}/`,
    ), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.deepEqual(requestedPaths, [
      "/data/shared_procurement_read_model.json",
      `/data/${shardPath}`,
    ]);
    assert.match(html, /DocGo-Asylee Housing Flex\/Surge Program for NYC/);
    assert.match(html, /Current contract total<\/dt><dd>\$432,000,000/);
    assert.match(html, /data-substance-receipt="real-corpus"/);
    assert.match(html, /data-observed-authorized-total="\$432,000,000"/);
    assert.match(html, /data-observed-paid-total="\$295,632,631\.69"/);
    assert.match(html, /data-observation-vintage="2026-09-19T12:00:00\.000Z"/);
    assert.match(html, /Comptroller audit reports/);
    assert.match(html, /The audit reports these contract terms/);
    assert.match(html, /href="https:\/\/comptroller\.nyc\.gov\/reports\/audit-of-the-department-of-housing-preservation-and-developments-oversight-of-its-contract-with-rapid-reliable-testing-ny-llc-aka-docgo\//);
    assert.doesNotMatch(html, /<h3[^>]*>What the vendor promised<\/h3>/);
    assert.doesNotMatch(html, /data-substance-role="performance_evaluation"[\s\S]*?What the vendor promised/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("canonical procurement route shows exact-contract payments and notice place facts from materializations", async () => {
  const { env, requestedPaths } = procurementAssetEnv();
  let publisherAttempts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (request) => {
    publisherAttempts += 1;
    throw new Error(`unexpected publisher request: ${request?.url || request}`);
  };
  try {
    const id = procurementParityFixture.object.procurement_id;
    const response = await edgeWorker.fetch(new Request(
      `https://cityscroll.org/procurements/${encodeURIComponent(id)}/`,
    ), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal(publisherAttempts, 0);
    const specimenShard = `/data/${JSON.parse(readFileSync(new URL("../site/data/shared_procurement_read_model.json", import.meta.url))).procurement_shard_by_id[id]}`;
    assert.deepEqual(requestedPaths, [
      "/data/shared_procurement_read_model.json",
      specimenShard,
    ]);
    assert.match(html, /data-procurement-payment-evidence="1"/);
    assert.match(html, /data-payment-total-count="31"/);
    assert.match(html, /data-payment-total-spent="7385672\.19"/);
    assert.match(html, /data-latest-payment-date="2026-08-06"/);
    assert.match(html, /data-latest-payment-amount="66216\.68"/);
    assert.match(html, /data-payment-rows-capped="true"/);
    assert.match(html, /Showing 12 of 31 payments on this contract/);
    assert.match(html, /20270016167-1-DSB-EFT/);
    assert.match(html, /\$66,591\.17/);
    assert.match(html, /\$54,214\.14/);
    assert.match(html, /data-payment-acquisition-at="2026-09-14T13:10:41\.533Z"/);
    assert.match(html, /data-payment-as-of="2026-08-06"/);
    assert.match(html, /Authorized minus paid is not remaining liability/);
    // Scoped summary: headline Paid amount agrees with the payment section; encumbered stays distinct.
    assert.match(html, /Paid amount<\/dt><dd>\$7,385,672\.19/);
    assert.match(html, /Encumbered amount<\/dt><dd>\$7,385,672\.52/);
    assert.doesNotMatch(html, /Paid amount<\/dt><dd>\$7,319,455\.51/);
    assert.match(html, /data-retained-paid-amount="7385672\.19"/);
    assert.match(html, /data-retained-paid-source="passport_public_contracts"/);
    assert.match(html, /data-retained-paid-vintage="\d{4}-\d{2}-\d{2}T[^"]+"/);
    const spendingCoverage = html.match(/data-source-system="checkbook_spending"[\s\S]*?<\/li>/)?.[0] || "";
    assert.match(spendingCoverage, /data-coverage-state="checked-no-match"/);
    assert.match(spendingCoverage, /No exact match in analytics spending lookup/);
    assert.match(spendingCoverage, /Checked \d{4}-\d{2}-\d{2}/);
    assert.match(html, /data-procurement-place-facts="1"/);
    assert.match(html, /3218 Emmons Avenue, Brooklyn/);
    assert.match(html, /60 units/);
    assert.match(html, /Notice 20240829105/);
    const placeSection = html.match(/data-procurement-place-facts="1"[\s\S]*?<\/section>/)?.[0] || "";
    assert.match(placeSection, /3218 Emmons Avenue, Brooklyn/);
    assert.doesNotMatch(placeSection, /City Record notice/);
    assert.match(html, /Original contract amount<\/dt><dd>\$10,869,881/);
    assert.match(html, /Current contract total<\/dt><dd>\$10,869,881/);
    assert.match(html, /Contract start<\/dt><dd><time datetime="2023-10-11">Oct 11, 2023<\/time>/);
    assert.match(html, /Contract end<\/dt><dd><time datetime="2026-06-30">Jun 30, 2026<\/time>/);
    assert.match(html, /href="https:\/\/www\.checkbooknyc\.com\/smart_search\/citywide\?search_term=CT107120258801626"/);
    assert.doesNotMatch(html, /had no exact payment match in this snapshot/);
    assert.doesNotMatch(html, /javascript:/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("notice and canonical routes show consistent payment summary and scope", async () => {
  await withPinnedClock("2026-09-16T12:00:00.000Z", async () => {
    const noticeId = "20240829105";
    const procurementId = procurementParityFixture.object.procurement_id;
    const noticeShell = noticeAssetEnv();
    const procurementShell = procurementAssetEnv();
    const originalFetch = globalThis.fetch;
    const originalRewriter = globalThis.HTMLRewriter;
    let publisherAttempts = 0;
    globalThis.HTMLRewriter = TestHTMLRewriter;
    globalThis.fetch = async (request) => {
      const url = new URL(request.url || request);
      if (url.hostname === "api.cityscroll.org" && url.pathname === "/notice") {
        assert.equal(url.searchParams.get("id"), noticeId);
        return new Response(JSON.stringify({ row: noticeRowForId(noticeId), civic_time: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      publisherAttempts += 1;
      throw new Error(`unexpected publisher request: ${url}`);
    };
    try {
      const noticeResponse = await edgeWorker.fetch(
        new Request(`https://cityscroll.org/notices/${noticeId}/`),
        noticeShell.env,
      );
      assert.equal(noticeResponse.status, 200);
      const noticeHtml = await noticeResponse.text();

      const canonicalResponse = await edgeWorker.fetch(
        new Request(`https://cityscroll.org/procurements/${encodeURIComponent(procurementId)}/`),
        procurementShell.env,
      );
      assert.equal(canonicalResponse.status, 200);
      const canonicalHtml = await canonicalResponse.text();

      assert.equal(publisherAttempts, 0);
      assert.deepEqual(procurementShell.requestedPaths, [
        "/data/shared_procurement_read_model.json",
        `/data/${procurementShell.shardPath}`,
      ]);
      const noticeSummary = paymentSummaryAttrs(noticeHtml);
      const canonicalSummary = paymentSummaryAttrs(canonicalHtml);
      assert.deepEqual(noticeSummary, {
        total_count: "31",
        total_spent: "7385672.19",
        latest_date: "2026-08-06",
        latest_amount: "66216.68",
        capped: "true",
      });
      assert.deepEqual(canonicalSummary, noticeSummary);
      assert.match(noticeHtml, /Showing 12 of 31 payments on this contract/);
      assert.match(canonicalHtml, /Showing 12 of 31 payments on this contract/);
      assert.match(noticeHtml, /\$7,385,672\.19/);
      assert.match(canonicalHtml, /\$7,385,672\.19/);
      assert.match(noticeHtml, /Authorized minus paid is not remaining liability/);
      assert.match(canonicalHtml, /Authorized minus paid is not remaining liability/);
      // Compare visible definition cells, not only payment-section attributes.
      assert.match(canonicalHtml, /Paid amount<\/dt><dd>\$7,385,672\.19/);
      assert.match(canonicalHtml, /Encumbered amount<\/dt><dd>\$7,385,672\.52/);
      assert.doesNotMatch(canonicalHtml, /Paid amount<\/dt><dd>\$7,319,455\.51/);
      assert.match(canonicalHtml, /data-retained-paid-amount="7385672\.19"/);
      assert.match(canonicalHtml, /data-retained-paid-vintage="\d{4}-\d{2}-\d{2}T[^"]+"/);
      const canonicalSpending = canonicalHtml.match(/data-source-system="checkbook_spending"[\s\S]*?<\/li>/)?.[0] || "";
      assert.match(canonicalSpending, /No exact match in analytics spending lookup/);
      assert.match(canonicalSpending, /Checked \d{4}-\d{2}-\d{2}/);
      // Duplicate accounting lines share one document id and the letter's date.
      for (const html of [noticeHtml, canonicalHtml]) {
        assert.match(html, /Showing 12 of 31 payments on this contract/);
        assert.match(html, /20270016167-1-DSB-EFT/);
        assert.match(html, /\$66,591\.17/);
        assert.match(html, /\$54,214\.14/);
        const dualRows = [...html.matchAll(
          /<tr><td>2026-07-07<\/td><td><b>\$(?:66,591\.17|54,214\.14)<\/b><\/td><td>[^<]*<code class="lc-pay-doc">20270016167-1-DSB-EFT<\/code><\/td><\/tr>/g,
        )];
        assert.equal(dualRows.length, 2, "both dated duplicate lines must appear in the served payment table");
        assert.match(html, /data-payment-acquisition-at="2026-09-14T13:10:41\.533Z"/);
        assert.match(html, /data-payment-as-of="2026-08-06"/);
        assert.notEqual("2026-09-14T13:10:41.533Z".slice(0, 10), "2026-08-06");
      }
      // Facility context is notice-attributed on the canonical procurement document.
      assert.match(canonicalHtml, /data-procurement-place-facts="1"/);
      const placeSection = canonicalHtml.match(/data-procurement-place-facts="1"[\s\S]*?<\/section>/)?.[0] || "";
      assert.match(placeSection, /3218 Emmons Avenue, Brooklyn/);
      assert.match(placeSection, /60 units/);
      assert.match(placeSection, /Notice 20240829105/);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.HTMLRewriter = originalRewriter;
    }
  });
});

test("unavailable payment and place enrichment keeps the record and official source links", async () => {
  // Same contract with enrichment forced off at the renderer: proves headings stay
  // absent when the optional materializations are unavailable for this record.
  const object = {
    ...procurementParityFixture.object,
    compatibility: {
      city_record_notice_hrefs: ["/notices/20240829105"],
    },
    procurement_source_lookup_receipt: {
      schema: "cityscroll.procurement_source_lookup_receipt.v1",
      version: 1,
      procurement_id: procurementParityFixture.object.procurement_id,
      sources: [{
        source_system: "checkbook_spending",
        applicability: "applicable",
        state: "checked-no-match",
        queried_keys: ["CT107120258801626"],
        matched_source_observation_refs: [],
        matched_analytical_row_refs: [],
        basis: "exact_prime_contract_document_relationship",
        snapshot_vintage: "2026",
        lookup_as_of: "2026-08-26T00:00:00.000Z",
      }],
    },
  };
  const rendered = renderProcurementDocument(object, procurementParityFixture.observations, {
    contractLifecycleMaterialization: null,
    placeFactsMaterialization: null,
    projectContextMaterialization: null,
  });
  assert.match(rendered, /BHRAGS HOME CARE CORP/);
  assert.match(rendered, /CT107120258801626/);
  assert.match(rendered, /href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20240829105"/);
  assert.doesNotMatch(rendered, /data-procurement-payment-evidence=/);
  assert.doesNotMatch(rendered, /data-procurement-place-facts=/);
  assert.doesNotMatch(rendered, /<h2[^>]*>Facility<\/h2>/);
  assert.doesNotMatch(rendered, /<h2[^>]*>Contract payments<\/h2>/);
  assert.doesNotMatch(rendered, /enrichment failed|unable to load enrichment/i);

  // Handler path: a real served procurement whose materializations do not attach
  // keeps the record and official notice link without inventing payment or place UI.
  const unavailableId = "procurement:contract:CT107120248801554";
  const { env, requestedPaths, shardPath } = procurementAssetEnv(unavailableId);
  let publisherAttempts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (request) => {
    publisherAttempts += 1;
    throw new Error(`unexpected publisher request: ${request?.url || request}`);
  };
  try {
    const response = await edgeWorker.fetch(new Request(
      `https://cityscroll.org/procurements/${encodeURIComponent(unavailableId)}/`,
    ), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal(publisherAttempts, 0);
    assert.deepEqual(requestedPaths, [
      "/data/shared_procurement_read_model.json",
      `/data/${shardPath}`,
    ]);
    assert.match(html, /CT107120248801554/);
    assert.match(html, /href="\/notices\/20230823106"/);
    assert.match(html, /href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20230823106"/);
    assert.doesNotMatch(html, /data-procurement-payment-evidence=/);
    assert.doesNotMatch(html, /data-procurement-place-facts=/);
    assert.doesNotMatch(html, /<h2[^>]*>Facility<\/h2>/);
    assert.doesNotMatch(html, /<h2[^>]*>Contract payments<\/h2>/);
    assert.doesNotMatch(html, /enrichment failed|unable to load enrichment/i);
    assert.doesNotMatch(html, /javascript:/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("payment and place materializations retain acquisition and payment vintages separately", () => {
  assert.equal(procurementContractLifecycleMaterialization.schema, "cityscroll.procurement_contract_lifecycle_materialization.v1");
  assert.equal(procurementPlaceFactsMaterialization.schema, "cityscroll.procurement_place_facts_materialization.v1");
  const [lifecycle] = procurementContractLifecycleMaterialization.rows;
  assert.equal(lifecycle.checkbook_acquisition.observed_at, "2026-09-14T13:10:41.533Z");
  assert.equal(lifecycle.checkbook_acquisition.payment_as_of, "2026-08-06");
  assert.notEqual(
    lifecycle.checkbook_acquisition.observed_at.slice(0, 10),
    lifecycle.checkbook_acquisition.payment_as_of,
  );
  assert.equal(procurementPlaceFactsMaterialization.rows[0].request_id, "20240829105");
  assert.equal(procurementPlaceFactsMaterialization.rows[0].units, 60);
});

function builtSharedMeetingCatalog() {
  const outputs = sharedMeetingOutputs();
  const indexEntry = outputs.find(([path]) => {
    const normalized = path.replace(/\\/g, "/");
    return normalized.endsWith("/data/shared_meeting_read_model.json");
  });
  assert.ok(indexEntry, "the build must emit the shared meeting read model index");
  const manifest = JSON.parse(indexEntry[1]);
  const bySuffix = new Map(outputs.map(([path, body]) => [path.replace(/\\/g, "/"), body]));
  const shards = (manifest.shards || []).map((descriptor) => {
    const entry = [...bySuffix.entries()].find(([path]) => path.endsWith(`/data/${descriptor.path}`) || path.endsWith(descriptor.path));
    assert.ok(entry, `missing shard output for ${descriptor.path}`);
    return JSON.parse(entry[1]);
  });
  const readModel = combineSharedMeetingReadModel(manifest, shards);
  const assetBodies = new Map([
    ["/data/shared_meeting_read_model.json", indexEntry[1]],
    ...((manifest.shards || []).map((descriptor, index) => [
      `/data/${descriptor.path}`,
      `${JSON.stringify(shards[index], null, 2)}\n`,
    ])),
  ]);
  return { manifest, readModel, assetBodies, shards };
}

test("canonical meeting routes resolve exact read-model rows and reject unknown ids", async () => {
  const { readModel, assetBodies } = builtSharedMeetingCatalog();
  // Pick smoke ids from the built model so rolling City Record windows cannot
  // invalidate a named July notice pin.
  const cityRecordId = readModel.rows.find((row) => row.meeting_id.startsWith("meeting:city_record:"))?.meeting_id;
  const communityBoardId = readModel.rows.find((row) => row.meeting_id.startsWith("meeting:community_board:"))?.meeting_id;
  assert.ok(cityRecordId, "the shared model must retain City Record coverage");
  assert.ok(communityBoardId, "the shared model must retain community-board coverage");
  assert.ok(readModel.rows.some((row) => row.meeting_id === cityRecordId), "City Record smoke meeting must be in the built read model");
  assert.ok(readModel.rows.some((row) => row.meeting_id === communityBoardId), "community-board smoke meeting must be in the built read model");

  const spaShell = `<!doctype html><html><head><title>CityScroll · track RFPs, rezonings, meetings</title></head><body><main id="app">Contracts</main></body></html>`;
  const requestedPaths = [];
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        requestedPaths.push(path);
        if (assetBodies.has(path)) {
          return new Response(assetBodies.get(path), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(spaShell, { status: 200, headers: { "Content-Type": "text/html" } });
      },
    },
  };

  assert.equal(edgeRequestKind(`https://cityscroll.org/meetings/${encodeURIComponent(cityRecordId)}/`), "meeting");
  assert.equal(isMeetingDocumentHtml(spaShell, cityRecordId), false);
  assert.equal(
    isMeetingDocumentHtml(
      `<main data-civic-object-kind="meeting" data-meeting-id="${cityRecordId}">Meeting</main>`,
      cityRecordId,
    ),
    true,
  );
  assert.equal(
    isMeetingDocumentHtml(
      '<main data-civic-object-kind="meeting" data-meeting-id="meeting:community_board:https://example.test/a&amp;b">Meeting</main>',
      "meeting:community_board:https://example.test/a&b",
    ),
    true,
  );

  const missing = await edgeWorker.fetch(new Request("https://cityscroll.org/meetings/meeting%3Acity_record%3Aunknown/"), env);
  assert.equal(missing.status, 404);
  assert.doesNotMatch(await missing.text(), /track RFPs, rezonings, meetings|Contracts/);

  for (const meetingId of [cityRecordId, communityBoardId]) {
    const present = await edgeWorker.fetch(new Request(`https://cityscroll.org/meetings/${encodeURIComponent(meetingId)}/`), env);
    assert.equal(present.status, 200, meetingId);
    const presentBody = await present.text();
    assert.equal(isMeetingDocumentHtml(presentBody, meetingId), true, meetingId);
    assert.match(presentBody, new RegExp(`<h1>[^<]+</h1>`), meetingId);
  }

  const calendar = await edgeWorker.fetch(new Request(
    `https://cityscroll.org/meeting.ics?id=${encodeURIComponent(communityBoardId)}`,
  ), env);
  assert.equal(calendar.status, 200);
  assert.match(calendar.headers.get("content-type") || "", /text\/calendar/);
  assert.match(calendar.headers.get("content-disposition") || "", /attachment; filename="meeting-/);
  const calendarBody = await calendar.text();
  assert.match(calendarBody, /BEGIN:VCALENDAR/);
  const expectedDay = readModel.rows.find((row) => row.meeting_id === communityBoardId).event_date.slice(0, 10).replaceAll("-", "");
  assert.match(calendarBody, new RegExp(`DTSTART(?:;VALUE=DATE|;TZID=America/New_York)?:${expectedDay}`));

  const cityRecordCalendar = await edgeWorker.fetch(new Request(
    `https://cityscroll.org/meeting.ics?id=${encodeURIComponent(cityRecordId)}`,
  ), env);
  assert.equal(cityRecordCalendar.status, 200);
  assert.match(cityRecordCalendar.headers.get("content-type") || "", /text\/calendar/);
  assert.match(await cityRecordCalendar.text(), /BEGIN:VCALENDAR/);

  const head = await edgeWorker.fetch(new Request(`https://cityscroll.org/meetings/${encodeURIComponent(communityBoardId)}/`, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.deepEqual(requestedPaths.filter((path) => path.startsWith("/meetings/")), [], "edge resolution must not fetch an encoded per-id asset");
});

test("the built Meetings listing is covered by the shared read model", () => {
  const outputs = new Map(primaryDocumentOutputs());
  const listing = outputs.get([...outputs.keys()].find((path) => path.endsWith("site/browse/meetings/index.html")));
  const { readModel, shards } = builtSharedMeetingCatalog();
  const listedIds = [...listing.matchAll(/data-record-id="([^"]+)"/g)].map((match) => match[1]);
  const readableIds = new Set(readModel.rows.map((row) => row.meeting_id));
  const missing = listedIds.filter((id) => !readableIds.has(id));
  assert.ok(listedIds.length > 0, "the built Meetings listing must contain records");
  assert.deepEqual(missing, [], "every listed meeting must be present in the resolver catalog");
  const calendar = JSON.parse(readFileSync(new URL("../site/data/bsa_calendar.json", import.meta.url), "utf8"));
  const shardRows = shards.flatMap((shard) => shard.rows || []);
  const bsaRows = shardRows.filter((row) => row.source_system === "bsa_calendar");
  const sessionsById = new Map(calendar.rows.map((session) => [session.meeting_id, session]));
  assert.deepEqual(bsaRows.map((row) => row.meeting_id).sort(), [...sessionsById.keys()].sort());
  assert.equal(new Set(shardRows.map((row) => row.meeting_id)).size, shardRows.length);
  for (const row of bsaRows) {
    const session = sessionsById.get(row.meeting_id);
    assert.equal(row.publisher_identifier, session.publisher_identifier);
    assert.equal(row.source_record.identifier, session.publisher_identifier);
    assert.deepEqual(row.source_receipt, session.source_receipt);
    assert.deepEqual(row.source_record.receipt, session.source_receipt);
    assert.equal(row.source_url, session.source_url);
  }
});

test("materialized City Record meetings resolve with notice richness and no request-time source fetch", async () => {
  const { readModel, assetBodies } = builtSharedMeetingCatalog();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (request) => {
    const url = new URL(String(request.url || request));
    calls.push(url);
    throw new Error(`unexpected request-time meeting source fetch: ${url}`);
  };
  try {
    const env = {
      ASSETS: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (assetBodies.has(path)) {
            return new Response(assetBodies.get(path), { status: 200 });
          }
          return new Response("shell", { status: 200 });
        },
      },
    };
    // The City Record acquisition serves a rolling forward window, so a named
    // request id is not a stable witness: these two are only checked while the
    // window still carries them, and the population floor below is what the
    // richness claim actually rests on.
    const richWitnesses = readModel.rows
      .filter((row) => String(row.meeting_id || "").startsWith("meeting:city_record:"))
      .filter((row) => String(row.additional_description_1 || "").trim())
      .filter((row) => row.street_address_1 || row.document_links?.length || row.source_links?.length);
    assert.ok(richWitnesses.length >= 10, "the window retains a materialized rich City Record cohort");
    for (const [requestId, expected] of [
      ["20260810053", /Design Commission Meeting Agenda/],
      ["20260713006", /DCWP NOH Rules Relating to Waitlist/],
    ]) {
      const meetingId = `meeting:city_record:${requestId}`;
      const row = readModel.rows.find((candidate) => candidate.meeting_id === meetingId);
      if (!row) continue;
      if (!String(row.additional_description_1 || "").trim()) continue;
      assert.ok(row.street_address_1 || row.document_links?.length || row.source_links?.length, `${requestId} should retain a source-rich field`);
      const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/meetings/${encodeURIComponent(meetingId)}/`), env);
      assert.equal(response.status, 200, requestId);
      const body = await response.text();
      assert.equal(isMeetingDocumentHtml(body, meetingId), true, requestId);
      assert.match(body, expected, requestId);
      assert.match(body, /Notice details/);
    }

    const unknownId = "meeting:city_record:20990101001";
    const unknown = await edgeWorker.fetch(new Request(`https://cityscroll.org/meetings/${encodeURIComponent(unknownId)}/`), env);
    assert.equal(unknown.status, 404);
    // The only permitted read is CityScroll's own published catalog on the data
    // plane; no publisher source is ever fetched at request time.
    assert.ok(
      calls.every((url) => url.origin === "https://api.cityscroll.org" && url.pathname.startsWith("/data/shared_meeting_read_model")),
      "meeting routes must not fetch the live hearings source",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("entity routes serve agency constellation documents when present, else the SPA shell", async () => {
  const home = "<title>CityScroll · track RFPs, rezonings, meetings</title><div id=\"entityview\">Agency profile</div>";
  const constellation = '<main data-civic-object-kind="agency-constellation" data-subject-ref="agency:id:housing-preservation-and-development"><h1>Housing Preservation and Development</h1><h2>Records by category</h2></main>';
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
        if (path === "/agencies/housing-preservation-and-development" || path === "/agencies/parks-and-recreation") {
          return new Response(constellation, { headers: { "Content-Type": "text/html" } });
        }
        if (path.startsWith("/agencies/") && path !== "/agencies") {
          // Unknown agency ids fall through to the SPA shell.
          return new Response(home, { headers: { "Content-Type": "text/html" } });
        }
        return new Response(home, { headers: { "Content-Type": "text/html" } });
      },
    },
  };
  const entity = await edgeWorker.fetch(new Request("https://cityscroll.org/agencies/hpd/"), env);
  assert.equal(entity.status, 200);
  assert.match(await entity.text(), /id="entityview"/);
  const housingAlias = await edgeWorker.fetch(new Request(
    "https://cityscroll.org/agencies/n-y-c-housing-authority/?claim=staffing%3Aexam%3A1017",
  ), env);
  assert.equal(housingAlias.status, 308);
  assert.equal(
    housingAlias.headers.get("Location"),
    "https://cityscroll.org/agencies/housing-authority/?claim=staffing%3Aexam%3A1017",
  );
  const parks = await edgeWorker.fetch(new Request("https://cityscroll.org/agencies/parks-and-recreation/"), env);
  assert.equal(parks.status, 200);
  const parksBody = await parks.text();
  assert.match(parksBody, /data-civic-object-kind="agency-constellation"/);
  assert.match(parksBody, /Records by category/);
  const entityHead = await edgeWorker.fetch(new Request("https://cityscroll.org/agencies/hpd/", { method: "HEAD" }), env);
  assert.equal(entityHead.status, 200);
  assert.equal(await entityHead.text(), "");
  const interactive = await edgeWorker.fetch(new Request("https://cityscroll.org/agencies/parks-and-recreation/?tab=forecast"), env);
  assert.equal(interactive.status, 200);
  assert.match(await interactive.text(), /id="entityview"/);

  const agencyIndex = read("../site/agencies/index.html");
  assert.equal(agencyIndex, renderAgencyIndex());
  const links = [...agencyIndex.matchAll(/href="(\/agencies\/[^\"]+\/?)"/g)].map((match) => match[1]);
  assert.ok(links.length > 0, "agency index must not be hollow");
  for (const href of links.slice(0, 5)) {
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org${href}`), env);
    assert.equal(response.status, 200, href);
    const body = await response.text();
    assert.match(body, /id="entityview"|data-civic-object-kind="agency-constellation"/, href);
  }

  const land = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/land/"), env);
  assert.equal(land.status, 302);
  assert.equal(land.headers.get("Location"), "https://cityscroll.org/browse/zoning/");

  const unknown = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/unknown/"), env);
  assert.equal(unknown.status, 404);
  assert.doesNotMatch(await unknown.text(), /track RFPs, rezonings, meetings/);
});

test("generated agency pivots round-trip to content-bearing entity routes", async () => {
  const htmlFiles = readdirSync(new URL("../site/", import.meta.url), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".html"))
    .map((entry) => join(entry.parentPath || entry.path, entry.name));
  const hrefs = new Map();
  for (const path of htmlFiles) {
    const html = readFileSync(path, "utf8");
    for (const match of html.matchAll(/href="(\/agencies\/[^\"?#]+\/?)(?:\?[^\"]*)?"/g)) hrefs.set(match[1], path);
  }
  assert.ok(hrefs.size > 0, "generated surfaces must emit agency pivots");
  const home = "<main id=\"entityview\">Agency profile</main>";
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
        if (path.startsWith("/agencies/") && path !== "/agencies") {
          const id = path.slice("/agencies/".length);
          return new Response(
            `<main data-civic-object-kind="agency-constellation" data-subject-ref="agency:id:${id}"><h2>Records by category</h2></main>`,
            { headers: { "Content-Type": "text/html" } },
          );
        }
        return new Response(home, { headers: { "Content-Type": "text/html" } });
      },
    },
  };
  for (const [href, source] of hrefs) {
    let response = await edgeWorker.fetch(new Request(`https://cityscroll.org${href}`), env);
    if (response.status === 308) {
      const location = response.headers.get("Location");
      assert.ok(location, `${source}: ${href} redirect has a target`);
      response = await edgeWorker.fetch(new Request(location), env);
    }
    assert.equal(response.status, 200, `${source}: ${href}`);
    const body = await response.text();
    assert.match(body, /id="entityview"|data-civic-object-kind="agency-constellation"|Records by category/, `${source}: ${href}`);
  }
});

test("Browse landing and every bounded child are exact build outputs with useful no-JS HTML", () => {
  const outputs = primaryDocumentOutputs();
  const outputPath = (route) => join(process.cwd(), route.replace(/^\//, ""));
  const expectedPaths = [
    "/site/now/index.html",
    "/site/observe/index.html",
    "/site/consultations/index.html",
    ...[
      "dot-fast-buses-central-brooklyn",
      "dot-coney-island-transportation-study",
      "dot-secure-bike-parking",
      "dot-public-ebike-charging",
      "cb14-community-budget-fy2028",
      "bloomingdale-library-and-housing",
    ].map((id) => `/site/consultations/${id}/index.html`),
    "/site/search/index.html",
    "/site/browse/index.html",
    "/site/browse/documents/index.html",
    "/site/browse/exams/index.html",
    ...Object.keys(BROWSE_CONCEPTS).map((kind) => `/site/browse/${kind}/index.html`),
    ...Object.keys(BROWSE_FACETS).map((facet) => `/site/browse/${facet}/index.html`),
  ];
  assert.deepEqual(outputs.map(([path]) => path), expectedPaths.map(outputPath));
  for (const [path, generated] of outputs) {
    const relativePath = relative(process.cwd(), path);
    const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", relativePath], {
      cwd: process.cwd(),
      stdio: "ignore",
    }).status === 0;
    if (existsSync(path) && tracked) assert.equal(readFileSync(path, "utf8"), generated, `${relativePath} is stale`);
    const searchDocument = path.endsWith("/site/search/index.html");
    if (!searchDocument) {
      assert.match(generated, /<base href="\/">/);
      assert.match(generated, /data-document-rendered="true"/);
    }
    assert.doesNotMatch(generated, /<link rel="canonical" href="https:\/\/cityscroll\.org\/">/);
  }
  const output = (suffix) => outputs.find(([path]) => path.endsWith(suffix))?.[1] || "";
  const search = output("/site/search/index.html");
  assert.match(search, /data-capability-ui-shell="cityscroll.capability_ui_shell.v1"/);
  assert.match(search, /data-primary-context="search"/);
  assert.match(search, /href="\/search\.css"/);
  assert.doesNotMatch(search, /home-local-entry|home-topic-entry|now-entry-row|class="masthead"/);
  assert.match(search, /<form class="topic-search-form" method="get" action="\/search\/"/);
  assert.match(search, /data-search-coverage[^>]*hidden/);
  assert.doesNotMatch(search, /How results match|Keyword fallback|data-search-method-value/);
  assert.match(search, /data-semantic-lanes/);
  for (const lane of ["Contracts", "People + organizations", "Land", "Rules", "Meetings", "Exams", "Consultations"]) {
    const escapedLane = lane.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(search, new RegExp(`<h3[^>]*>${escapedLane}<\\/h3>`));
  }
  assert.equal((search.match(/data-semantic-family=/g) || []).length, 7);
  assert.doesNotMatch(search, /data-semantic-family="city_record_notice"/);
  assert.match(search, /data-keyword-lanes[^>]*hidden/);
  for (const lane of [
    "Contracts",
    "People + organizations",
    "Land",
    "Rules",
    "Meetings",
    "Exams",
    "Consultations",
  ]) {
    const escapedLane = lane.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(search, new RegExp(`<h3[^>]*>${escapedLane}<\\/h3>`));
  }
  assert.equal((search.match(/data-search-lane=/g) || []).length, 7);
  assert.match(search, /name="q"[^>]+maxlength="240"/);
  assert.doesNotMatch(search, /app\/main\.mjs/);
  assert.match(search, /search_(?:entry|document)\.mjs/);
  assert.doesNotMatch(search, /home_cta_prompt|id="homeCtaForm"|id="homeCtaEmail"|id="homeCtaMsg"|id="homeCtaPrompt"/);
  assert.match(search, /id="homeCtaTopics"[^>]*href="\/following\/\?onboarding=1"/);
  assert.match(search, /width:1rem;height:1rem/);
  const now = output("/site/now/index.html");
  assert.match(now, /data-build-rendered="now"/);
  assert.match(now, /data-now-item=/);
  assert.match(now, /href="\/notices\/[A-Za-z0-9_-]+"/);
  assert.match(now, />← Browse CityScroll<\/a>/);
  assert.doesNotMatch(now, /Browse every source/i);
  assert.doesNotMatch(now, /class="browse-child-nav"[^>]*>[\s\S]{0,300}data-tab=/);
  const landing = output("/site/browse/index.html");
  assert.match(landing, /data-build-rendered="browse-landing"/);
  assert.match(landing, /<h2[^>]*>Browse NYC public records<\/h2>/);
  assert.match(landing, /href="\/browse\/contracts\/"/);
  assert.match(landing, /40 open opportunities/);
  // The exam population rolls with each fiscal-year schedule release, so the
  // landing is checked against the committed artifact rather than one release's
  // count.
  const examCount = JSON.parse(
    readFileSync(new URL("../site/data/staffing_exams.json", import.meta.url), "utf8"),
  ).exams.length;
  assert.ok(examCount > 0);
  assert.match(landing, new RegExp(`${examCount} civil-service exams`));
  assert.match(landing, /Choose a type of record, then search or filter that collection\./);
  const landingBody = landing.match(/<div class="browse-landing"[\s\S]*?<footer class="browse-source-ledger"[\s\S]*?<\/footer>/)?.[0] || "";
  assert.ok(landingBody, "the built landing is present");
  const landingGrid = landingBody.indexOf("browse-source-grid");
  assert.ok(landingGrid > 0, "the built landing renders the record-family grid");
  assert.equal((landingBody.match(/class="browse-source-grid"/g) || []).length, 1);
  assert.equal((landingBody.match(/data-browse-freshness/g) || []).length, 1);
  assert.match(landingBody, /href="\/guide\/reference\/sources-and-coverage\/"/);
  assert.match(landingBody, /data-external-bridge-slot="browse-banner"/);
  assert.doesNotMatch(landingBody, /data-browse-explore-connections|Official data from|Update date unavailable|◆/);
  for (const route of ["/browse/contracts/", "/browse/zoning/", "/browse/meetings/", "/browse/people/", "/browse/rules/", "/browse/exams/"]) {
    assert.equal((landingBody.match(new RegExp(`href="${route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "g")) || []).length, 1, `${route} appears once`);
  }
  const exams = output("/site/browse/exams/index.html");
  assert.match(exams, /data-browse-surface="exams"/);
  assert.match(exams, /id="tab-exams" class="tabpane active"/);
  assert.match(exams, /class="tabbtn active" href="\/browse\/exams\/" aria-current="page" data-tab="exams"/);
  assert.doesNotMatch(exams, /class="tabbtn active" href="\/browse\/people\/" data-tab="people"/);
  assert.match(exams, /id="career-guide"/);
  assert.match(exams, /id="career-results"/);
  assert.doesNotMatch(exams, /id="tab-staffing" class="tabpane active"/);
  assert.match(exams, /data-build-rendered="browse" data-browse-facet="exams"/);
  assert.doesNotMatch(exams, /data-browse-object-family="exams"/);
  assert.doesNotMatch(exams, /Coming soon|data-browse-stub/);

  assert.match(landing, /data-browse-source-trail/);
  assert.doesNotMatch(landing, /every source|source view|source lenses/i);
  assert.deepEqual(detectNodePageCruft(landing), []);
  assert.doesNotMatch(landing, /data-browse-facet="contracts"/);
  for (const kind of Object.keys(BROWSE_CONCEPTS)) {
    const html = output(`/site/browse/${kind}/index.html`);
    assert.match(html, new RegExp(`data-browse-concept="${kind}"`));
    assert.match(html, /data-build-rendered="browse-concept"/);
    assert.match(html, kind === "people" ? /City Council members\/officials/ : /Community boards/);
  }
  for (const facet of Object.keys(BROWSE_FACETS)) {
    const html = output(`/site/browse/${facet}/index.html`);
    assert.match(html, new RegExp(`data-browse-facet="${facet}"`));
    assert.match(html, /data-record-id=/);
    assert.doesNotMatch(html, /data-build-rendered="browse"[\s\S]{0,200}<span class="loading"/);
  }
});

test("People, Staffing, and Exams each render only their owned surface", () => {
  const outputs = primaryDocumentOutputs();
  const output = (suffix) => outputs.find(([path]) => path.endsWith(suffix))?.[1] || "";
  const staffing = output("/site/browse/staffing/index.html");
  const exams = output("/site/browse/exams/index.html");

  assert.match(staffing, /<title>Staffing · Browse · CityScroll<\/title>/);
  assert.match(staffing, /rel="canonical" href="https:\/\/cityscroll\.org\/browse\/staffing\/"/);
  assert.match(staffing, /data-browse-surface="staffing"/);
  assert.match(staffing, /id="tab-staffing" class="tabpane active"/);
  assert.match(staffing, /data-build-rendered="browse" data-browse-facet="staffing"/);
  assert.match(staffing, /id="staffing-notice-list"/);
  assert.match(staffing, /data-record-id=/);
  assert.doesNotMatch(staffing, /data-browse-concept="people"|data-browse-facet="exams"/);
  assert.doesNotMatch(staffing, /id="people-organizations-list"|data-civic-object-kind="official"/);

  assert.match(exams, /data-browse-surface="exams"/);
  assert.match(exams, /data-browse-facet="exams"/);
  assert.match(exams, /data-civic-object-kind="exam"/);
  assert.doesNotMatch(exams, /data-browse-concept="people"/);

  const people = output("/site/browse/people/index.html");
  assert.match(people, /data-browse-surface="people-organizations"/);
  assert.match(people, /data-browse-concept="people"/);
  assert.match(people, /id="people-organizations-list"/);
  assert.doesNotMatch(people, /data-browse-facet="staffing"|data-browse-facet="exams"/);
  const boardDirectory = people.match(/<section[^>]+id="community-boards"[\s\S]*?<\/section>/)?.[0] || "";
  assert.equal((boardDirectory.match(/class="browse-board-borough"/g) || []).length, 5);
  assert.equal((boardDirectory.match(/href="\/community-boards\/[^"/]+\/"/g) || []).length, 59);
  assert.doesNotMatch(boardDirectory, /Covers |Community District/);
});

test("People and Places landings use populated entity and geography indexes", () => {
  const people = buildBrowseConceptLanding("people", {
    people: { by_person_id: { "7801": { person_id: "7801", person_name: "Christopher Marte" } } },
    committees: {
      publication: "published",
      nodes: [{ id: "committee:1", type: "committee", name: "Committee on Housing" }],
      public_edges: [{ type: "member_of", from: "official:7801", to: "committee:1" }],
    },
    awards: { rows: [{ vendor_name: "ACME LLC" }] },
    places: {
      nodes: [{
        id: "community-board:bronx-cb-01",
        type: "community-board",
        name: "Bronx Community Board 1",
        properties: { borough: "Bronx", district: 1 },
      }],
      public_edges: [{ type: "covers", from: "community-board:bronx-cb-01", to: "community-district:X01" }],
    },
  });
  const peopleHtml = renderBrowseConceptLanding(people);
  assert.match(peopleHtml, /href="\/officials\/7801\/"/);
  assert.match(peopleHtml, /href="\/vendors\/ACME\/"/);
  assert.match(peopleHtml, /Committee on Housing/);
  assert.match(peopleHtml, /Bronx Community Board 1/);
  assert.match(peopleHtml, /href="\/community-boards\/bronx-cb-01\/"/);
  assert.match(peopleHtml, /data-body-id="bronx-cb-01"/);
  const boardDirectory = peopleHtml.match(/<section[^>]+id="community-boards"[\s\S]*?<\/section>/)?.[0] || "";
  assert.match(boardDirectory, /Bronx community boards:/);
  assert.match(boardDirectory, /aria-label="Bronx Community Board 1"[^>]*>1<\/a>/);
  assert.doesNotMatch(boardDirectory, /Covers |Community District X01|· (?:Published|Unknown)|browse-concept-status-rail/);
  assert.match(peopleHtml, /href="\/committees\/1\/"/);

  const places = buildBrowseConceptLanding("places", {
    places: {
      nodes: [{ id: "community-board:bronx-cb-01", type: "community-board", name: "Bronx Community Board 1", properties: { borough: "Bronx", district: 1 } }],
      public_edges: [{ type: "covers", from: "community-board:bronx-cb-01", to: "community-district:X01" }],
    },
  });
  const placesHtml = renderBrowseConceptLanding(places);
  assert.doesNotMatch(placesHtml, /Bronx Community Board 1/);
  assert.match(placesHtml, /Open Near you for place discovery/);
  assert.doesNotMatch(placesHtml, /59/);
  assert.match(placesHtml, /\/community-boards\//);
  const placesDocument = primaryDocumentOutputs().find(([path]) => path.endsWith("/browse/places/index.html"));
  assert.ok(placesDocument, "the Places document is generated");
  assert.match(placesDocument[1], /id="tab-browse" class="tabpane active"/);
  assert.match(placesDocument[1], /data-browse-concept="places"/);
  assert.doesNotMatch(placesDocument[1], />Places<\/a>/);

  const examsDocument = primaryDocumentOutputs().find(([path]) => path.endsWith("/browse/exams/index.html"));
  assert.ok(examsDocument, "the Exams document is generated");
  assert.match(examsDocument[1], /<title>Exams · Browse · CityScroll<\/title>/);
  assert.match(examsDocument[1], /rel="canonical" href="https:\/\/cityscroll\.org\/browse\/exams\/"/);
  assert.match(examsDocument[1], /data-browse-surface="exams"/);
  assert.match(examsDocument[1], /id="tab-exams" class="tabpane active"/);
  assert.match(examsDocument[1], /id="career-guide"/);
  assert.match(examsDocument[1], /data-build-rendered="browse" data-browse-facet="exams"/);
  assert.doesNotMatch(examsDocument[1], /id="tab-staffing" class="tabpane active"/);
});

test("Exams builds directly from its surface owner", () => {
  assert.equal(EXAMS_SURFACE.canonicalRoute, "/browse/exams/");
  assert.equal(EXAMS_SURFACE.navigationFamily, "exams");
  const shell = read("../site/index.html");
  const html = buildExamsDocument(shell, { exams: [] });
  assert.match(html, /id="career-guide"/);
  assert.match(html, /data-browse-surface="exams"/);
  assert.match(html, /id="tab-exams" class="tabpane active"/);
  assert.doesNotMatch(html, /data-browse-object-family="exams"/);
});

test("Browse landing counts are labeled with source dates without coverage caveats", () => {
  const landing = buildBrowseLanding({
    contracts: { open_as_of: "2026-08-03", notices: Array.from({ length: 3 }, (_, i) => ({ request_id: String(i) })) },
    staffing: { generated_at: "2026-08-02T12:00:00Z", notices: Array.from({ length: 4 }, (_, i) => ({ request_id: String(i) })) },
    zoning: { generated_at: "2026-08-05T12:00:00Z", projects: [{ project_id: "P1" }] },
    property: { generated_at: "2026-08-02T12:00:00Z", property_rows: [{ request_id: "P" }] },
    rules: { retrieved_at: "2026-08-03T12:00:00Z", rows: [{ request_id: "R" }] },
    meetings: { retrieved_at: "2026-08-02T12:00:00Z", rows: [{ request_id: "M" }] },
  }, { groupMetrics: { "people-organizations": { count: 12, countLabel: "people" } } });
  assert.equal(landing.cards.length, 6);
  assert.equal(landing.cards[0].count, 3);
  const people = landing.cards.find((card) => card.id === "people-organizations");
  assert.equal(people.count, 12);
  assert.equal(people.children[0].route, "/browse/people/");
  assert.equal(people.children[1].route, "/browse/staffing/");
  const html = renderBrowseLanding(landing);
  assert.match(html, /datetime="2026-08-03"/);
  assert.match(html, /Aug 3/);
  assert.match(html, /class="browse-source-action" href="\/browse\/contracts\/"/);
  assert.match(html, /class="browse-source-pill"/);
  assert.doesNotMatch(html, /◆|Official data from|Update date unavailable|data-browse-explore-connections/);
  assert.doesNotMatch(html, /Counts describe|full historical history|bounded|joined by parcel/i);
});

test("Browse landing hides objects without a positive primary count", () => {
  const landing = buildBrowseLanding({
    contracts: { open_as_of: "2026-08-03", notices: [{ request_id: "1" }] },
  });
  const html = renderBrowseLanding(landing);
  assert.match(html, /id="source-contracts"/);
  assert.doesNotMatch(html, /id="source-places"/);
  assert.doesNotMatch(html, />Places<\/h3>/);
  assert.equal(landing.cards.length, 6, "the six civic-object groups remain in the model");
});

test("Browse landing omits the empty card grid when no object is ready", () => {
  const html = renderBrowseLanding(buildBrowseLanding({}));
  assert.match(html, /data-build-rendered="browse-landing"/);
  assert.doesNotMatch(html, /browse-source-grid/);
  assert.doesNotMatch(html, /<article class="browse-source-card"/);
});

test("public identity copy describes a linked multi-source record", () => {
  const index = read("../site/index.html");
  for (const html of [index, read("../site/api.html"), read("../site/stats.html")]) {
    assert.doesNotMatch(html, /search interface over|searches the City Record Open Data|the City Record, made legible|The City Record, searchable/i);
  }
  assert.match(index, /NYC’s public record/);
  assert.match(index, /agencies, mandates, parcels, people, and processes/);
  assert.match(index, /City Record as one source among five/);
  assert.match(index, /August 5, 2026/);
});

test("Browse edge filtering is semantic and uses a copy-free live-filter loading state", () => {
  const payload = {
    open_as_of: "2026-08-05",
    notices: [
      { request_id: "1", short_title: "Queens bridge repair", agency_name: "DOT", due_date: "2026-08-09" },
      { request_id: "2", short_title: "Bronx tree care", agency_name: "Parks", due_date: "2026-09-30" },
    ],
  };
  const view = buildBrowseView("contracts", payload, new URLSearchParams("q=bridge&closing=week&mode=award"));
  assert.equal(view.total, 1);
  assert.deepEqual(view.liveOnlyFilters, ["mode"]);
  const html = renderBrowseView(view);
  assert.match(html, /class="ui-constellation-link browse-record-link ui-object-card-title"[^>]*href="\/notices\/1"/);
  assert.match(html, /class="ui-constellation-link browse-agency-link"/);
  assert.match(html, /class="note warn browse-filter-disclosure"[^>]+role="status"/);
  assert.doesNotMatch(html, /need the live Browse controls|bounded default|until the page is enhanced/i);
  assert.doesNotMatch(html, /Bronx tree care/);
});

test("build-rendered Rules cards preserve the canonical title and Copy link before hydration", () => {
  const html = renderBrowseView(buildBrowseView("rules", {
    rows: [{
      request_id: "20260804030",
      short_title: "Emergency surcharge filing rule",
      agency_name: "Finance",
      start_date: "2026-08-05",
    }],
  }));

  assert.match(html, /class="ui-constellation-link ui-object-card-title"[^>]*href="\/notices\/20260804030"[^>]*data-affordance-role="navigate"[^>]*><span class="ui-link-label">Emergency surcharge filing rule/);
  assert.match(html, /class="ui-object-card-copy"[^>]*data-object-card-copy="https:\/\/cityscroll\.org\/notices\/20260804030"[^>]*>Copy link<\/button>/);
  assert.doesNotMatch(html, /ui-object-card-action-rail|What can I do now/);
});

test("build-rendered Rules search keeps lexical cards first and adds the reviewed related-language lane", () => {
  const payload = JSON.parse(read("../site/data/rules_domain_observations.json"));
  const query = new URLSearchParams({
    q: "rules for keeping pedestrians safe around construction scaffolding",
  });
  const view = buildBrowseView("rules", payload, query, {
    semanticArtifact: rulesSemanticLaneArtifact,
  });
  const html = renderBrowseView(view);

  assert.equal(view.total, 0, "the existing exact lane remains unchanged");
  assert.equal(view.semanticLane.state, "matched");
  assert.match(html, /data-rules-semantic-lane="matched"/);
  assert.match(html, /href="\/notices\/20260707025"/);
  assert.match(html, /<blockquote[^>]*>Final Rule - Amendment of Rules relating to Sidewalk Sheds/);
  assert.match(html, /data-record-type="rule"/);
  assert.doesNotMatch(html, /semantic_score|0\.428851/);

  const held = buildBrowseView("rules", payload, new URLSearchParams({
    q: query.get("q"),
    agency: "Consumer and Worker Protection",
  }), { semanticArtifact: rulesSemanticLaneArtifact });
  assert.equal(held.semanticLane.state, "held");
  assert.doesNotMatch(renderBrowseView(held), /href="\/notices\/20260707025"/);

  const lexical = buildBrowseView("rules", payload, new URLSearchParams({ q: "sidewalk sheds" }), {
    semanticArtifact: rulesSemanticLaneArtifact,
  });
  // One exact "sidewalk sheds" rule in this generation; the newer proposal
  // states the singular, so the lexical lane does not claim it.
  assert.equal(lexical.total, 1);
  assert.equal(lexical.semanticLane.state, "lexical_only");
  assert.doesNotMatch(renderBrowseView(lexical), /data-rules-semantic-lane/);
});

test("build-rendered Meeting cards expose the shared canonical title, Copy, and source grammar", () => {
  const html = renderBrowseView(buildBrowseView("meetings", {
    rows: [{
      meeting_id: "meeting:community_board:harbor-committee",
      source_system: "community_board",
      title: "Harbor committee meeting",
      event_date: "2026-08-20",
      source_url: "https://example.gov/meetings/harbor",
      meeting_origin: "community_board_source_observed",
    }],
  }));

  assert.match(html, /class="ui-constellation-link ui-object-card-title"[^>]*href="\/meetings\/meeting%3Acommunity_board%3Aharbor-committee"[^>]*data-affordance-role="navigate"[^>]*><span class="ui-entity-chip" data-entity-kind="meeting">Meeting<\/span><span class="ui-link-label">Harbor committee meeting/);
  assert.match(html, /class="ui-object-card-copy"[^>]*data-object-card-copy="https:\/\/cityscroll\.org\/meetings\/meeting%3Acommunity_board%3Aharbor-committee"[^>]*>Copy link<\/button>/);
  assert.match(html, /class="ui-official-source-link"[^>]*href="https:\/\/example\.gov\/meetings\/harbor"[^>]*>Community board source observed<span aria-hidden="true">↗<\/span>/);
  assert.doesNotMatch(html, /ui-object-card-action-rail|What can I do now/);
});

test("Browse record cards lead with typed action time and keep undated rows title-led", () => {
  assert.deepEqual(
    browseActionTime("contracts", { due_date: "2026-08-09T10:30:00.000" }),
    { label: "Responses due", date: "2026-08-09T10:30:00.000" },
  );
  assert.deepEqual(
    browseActionTime("meetings", { type_of_notice_description: "Public Hearings", event_date: "2026-08-19T10:00:00.000" }),
    { label: "Hearing", date: "2026-08-19T10:00:00.000" },
  );
  assert.equal(browseActionTime("rules", { start_date: "2026-08-05" }), null);

  const html = renderBrowseView(buildBrowseView("contracts", {
    notices: [{ request_id: "1", short_title: "Bridge repair", due_date: "2026-08-09" }],
  }));
  // The shared record card leads with its deadline pill, written in words.
  assert.match(html, /class="record-card-deadline[^"]*"><span class="record-card-deadline-label">Responses due<\/span> <time datetime="2026-08-09">Aug 9, 2026<\/time>/);
  assert.ok(html.indexOf("record-card-deadline") < html.indexOf("Bridge repair"));
  assert.doesNotMatch(html, /Official data from/);
});

test("legacy fragments use a finite location.replace bridge and preserve language", () => {
  const calls = [];
  const location = {
    href: "https://cityscroll.org/?lang=es#notice/20240515016",
    pathname: "/",
    search: "?lang=es",
    hash: "#notice/20240515016",
    replace(value) { calls.push(value); },
  };
  assert.equal(forwardLegacyFragment(location), true);
  assert.deepEqual(calls, ["/notices/20240515016?lang=es"]);
  location.href = "https://cityscroll.org/#matter/84124P0003001";
  location.search = "";
  location.hash = "#matter/84124P0003001";
  assert.equal(forwardLegacyFragment(location), true);
  assert.deepEqual(calls, [
    "/notices/20240515016?lang=es",
    "/app/#matter/84124P0003001",
  ]);
});

test("notice response renderer supplies semantic HTML before the enhancement island", () => {
  const html = renderEdgeNotice({
    request_id: "20240515016",
    short_title: "Forest <management>",
    agency_name: "Parks & Recreation",
    type_of_notice_description: "Solicitation",
    due_date: "2026-08-20T00:00:00.000",
    pin: "PIN-1",
    additional_description_1: "Public notice text",
  }, "20240515016");
  assert.match(html, /data-edge-rendered="notice"/);
  assert.match(html, /Forest &lt;management&gt;/);
  assert.match(html, /data-notice-deadline="dated">Responses due Aug 20, 2026</);
  assert.match(html, /RequestDetail\/20240515016/);
  assert.match(html, /class="ui-constellation-link notice-agency-link"[^>]*href="\/agencies\/parks-and-recreation\/"/);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /class="ui-official-source-link notice-source-link"[^>]*>Official record<span aria-hidden="true">↗<\/span>/);
  assert.doesNotMatch(html, /ui-official-source-link act primary|class="act primary"[^>]+a856-cityrecord/);
  assert.doesNotMatch(html, /class="loading"/);
});

test("notice back control consumes a carried walk path", () => {
  const walk = encodeTraversalPath({ hops: [{
    source: { kind: "agency", id: "parks-and-recreation", name: "Parks and Recreation", href: "/agencies/parks-and-recreation/" },
    relation: "hosted meeting",
    destination: { kind: "notice", id: "20240515016", name: "Forest management", href: "/notices/20240515016" },
  }] });
  const html = renderEdgeNotice({
    request_id: "20240515016",
    short_title: "Forest management",
    agency_name: "Parks & Recreation",
    type_of_notice_description: "Solicitation",
  }, "20240515016", null, null, {
    currentHref: `https://cityscroll.org/notices/20240515016?walk=${walk}`,
  });
  assert.match(html, /data-route-back="traversal"/);
  assert.match(html, /href="\/agencies\/parks-and-recreation\/"/);
  assert.doesNotMatch(html, /href="\/browse\/"[^>]*data-route-back/);
});

test("notice response renderer preserves an attachment-only notice affordance", () => {
  const html = renderEdgeNotice({
    request_id: "20180705102",
    short_title: "ACS FY19 regulatory agenda",
    agency_name: "Administration for Children's Services",
    type_of_notice_description: "Notice",
    section_name: "Agency Rules",
    document_links: {
      url: "https://a856-cityrecord.nyc.gov/Search/GetFile?SectionID=4&amp;RequestID=20180705102&amp;DocumentID=3423",
    },
  }, "20180705102");
  assert.match(html, /notice-attachment-fallback/);
  assert.match(html, /Read the attachment/);
  assert.match(html, /DocumentID=3423/);
  assert.doesNotMatch(html, /Notice text/);
});

test("notice agency facts link only to reviewed agency pages", () => {
  const nycha = renderEdgeNotice({
    request_id: "20260626002",
    short_title: "Housing authority notice",
    agency_name: "Housing Authority",
    type_of_notice_description: "Solicitation",
  }, "20260626002");
  assert.match(nycha, /class="ui-constellation-link notice-agency-link"[^>]*href="\/agencies\/housing-authority\/"/);
  assert.match(nycha, /class="notice-party"[^>]*>.*<span class="ui-entity-chip" data-entity-kind="agency">Agency<\/span><span class="ui-link-label">Housing Authority<\/span>/);

  const unresolved = renderEdgeNotice({
    request_id: "20260626003",
    short_title: "Unresolved notice",
    agency_name: "Agency Without A Profile",
    type_of_notice_description: "Solicitation",
  }, "20260626003");
  assert.match(unresolved, /<span class="notice-party"[^>]*>Agency Without A Profile<\/span>/);
  assert.doesNotMatch(unresolved, /href="\/agencies\/agency-without-a-profile\//);
});

test("notice edge first paint links an accepted vendor to its canonical profile", () => {
  const html = renderEdgeNotice({
    request_id: "20260806014",
    short_title: "Information technology services",
    agency_name: "Police Department",
    vendor_name: "General Dynamics Information Technology Inc",
    type_of_notice_description: "Award",
  }, "20260806014");
  assert.match(html, /class="notice-party"[^>]*>.*notice-vendor-link[^>]*href="\/vendors\/GENERAL%20DYNAMICS%20INFORMATION%20TECHNOLOGY\/"/);
  assert.match(html, /data-link-confidence="strong"/);
});

test("missing notice response is a CityScroll object shell with internal continuation", () => {
  const html = renderEdgeNotice(null, "20991231999");
  assert.match(html, /data-edge-rendered="notice-unavailable"/);
  assert.match(html, /data-notice-id="20991231999"/);
  assert.match(html, /<p class="ftype">Public record<\/p>/);
  assert.match(html, /<h2 class="rolename">CityScroll public record 20991231999<\/h2>/);
  assert.match(html, /ui-constellation-link act primary[^>]+href="\/browse\/"/);
  assert.match(html, /ui-constellation-link[^>]+href="\/following\/"/);
  assert.match(html, /ui-official-source-link[^>]+>Official record<span aria-hidden="true">↗<\/span>/);
  assert.doesNotMatch(html, /City Record notice|View City Record|ui-official-source-link act primary/);
  assert.deepEqual(detectNodePageCruft(html), []);
});

test("notice response renderer includes a known meeting outcome or honest absence", () => {
  const row = {
    request_id: "20260805001",
    short_title: "Community meeting",
    agency_name: "City Council",
    section_name: "Public Hearings and Meetings",
  };
  const html = renderEdgeNotice(row, row.request_id, {
    request_id: row.request_id,
    snapshot_state: "absent",
  });
  assert.match(html, /data-meeting-outcomes-first-paint="1"/);
  assert.match(html, /No decision documents published for this meeting\./);
  assert.doesNotMatch(html, /class="loading"/);
});

test("Pages edge routing is a narrow waist and explicitly excludes the public Stats document", () => {
  // The Browse directory is projected at the edge (site/browse_capability_page.mjs), not served as a file.
  assert.equal(edgeRequestKind("https://cityscroll.org/browse/"), "browse");
  assert.equal(edgeRequestKind("https://cityscroll.org/notices/20240515016"), "notice");
  assert.equal(edgeRequestKind("https://cityscroll.org/rules/rulemaking%3Adot%3Abicycle-racks"), "rulemaking");
  assert.equal(edgeRequestKind("https://cityscroll.org/browse/rules/?q=air"), "browse");
  assert.equal(edgeRequestKind("https://cityscroll.org/browse/people/"), "browse");
  assert.equal(edgeRequestKind("https://cityscroll.org/browse/places/"), "browse");
  assert.equal(edgeRequestKind("https://cityscroll.org/agencies/design-and-construction/"), "entity");
  assert.equal(edgeRequestKind("https://cityscroll.org/vendors/CAMBA/"), "entity");
  assert.equal(edgeRequestKind("https://cityscroll.org/officials/7801/"), "entity");
  assert.equal(edgeRequestKind("https://cityscroll.org/committees/5261/"), "committee");
  assert.equal(edgeRequestKind("https://cityscroll.org/mandates/64116-001"), "mandate");
  assert.equal(edgeRequestKind("https://cityscroll.org/procurements/procurement%3Acontract%3ACT1"), "procurement");
  assert.equal(edgeRequestKind("https://cityscroll.org/stats.html"), "asset");
  assert.equal(edgeRequestKind("https://api.cityscroll.org/stats"), "asset");
  const routes = JSON.parse(read("../site/_routes.json"));
  assert.deepEqual(routes.exclude, ["/stats.html"]);
  assert.ok(routes.include.includes("/meeting.ics"));
  assert.ok(!routes.exclude.includes("/meeting.ics"));
  assert.ok(routes.include.length <= 100, "Pages Functions route include limit");
  assert.ok(routes.include.includes("/notices/*"));
  assert.ok(routes.include.includes("/rules/*"));
  // Without this include, Pages never invokes the worker for mandate documents
  // and the route falls back to the blank SPA shell (live defect 64116-001).
  assert.ok(routes.include.includes("/mandates/*"));
  assert.ok(routes.include.includes("/matters/*"));
  assert.ok(routes.include.includes("/procurements/*"));
  assert.ok(routes.include.includes("/agencies/*"));
  assert.ok(routes.include.includes("/vendors/*"));
  assert.ok(routes.include.includes("/officials/*"));
  assert.ok(routes.include.includes("/committees/*"));
  // Without this include, Pages never invokes the worker for Administrative
  // Code as-of documents and the route falls back to the SPA shell.
  assert.ok(routes.include.includes("/administrative-code/*"));
  assert.ok(routes.include.includes("/browse/*"));
  // Without this include, Pages serves the static data-health file and the
  // visibility gate in pages_edge never runs.
  assert.ok(routes.include.includes("/data-health*"));
  assert.equal(edgeRequestKind("https://cityscroll.org/data-health/"), "data-health");
  assert.equal(edgeRequestKind("https://cityscroll.org/data-health"), "data-health");
});

test("notice-linked mandate route renders its real detail document at the edge", async () => {
  // Regression lock for the notice → "Connected mandate" class: the backlink
  // lookup names the mandate, and the same id must render a non-empty
  // document through the edge worker against the committed read models.
  const obligations = JSON.parse(read("../site/data/agency_obligations_lookup.json"));
  const backlinks = JSON.parse(read("../site/data/notice_mandate_backlinks_lookup.json"));
  const conformance = JSON.parse(read("../site/data/process_conformance_lookup.json"));
  const linked = (backlinks.by_notice?.["20260605008"] || [])
    .map((row) => row.mandate_id);
  assert.ok(linked.includes("64116-001"), "notice 20260605008 links mandate 64116-001");
  const env = {
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/data/agency_obligations_lookup.json") return Response.json(obligations);
        if (path === "/data/notice_mandate_backlinks_lookup.json") return Response.json(backlinks);
        if (path === "/data/process_conformance_lookup.json") return Response.json(conformance);
        return new Response("missing", { status: 404 });
      },
    },
  };
  const response = await edgeWorker.fetch(new Request("https://cityscroll.org/mandates/64116-001"), env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /data-mandate-id="64116-001"/);
  assert.match(html, /data-civic-object-kind="mandate"/);
  assert.match(html, /Regulate the conduct of businesses authorized to collect commercial waste/);
  assert.match(html, /Sanitation/);
  assert.deepEqual(detectNodePageCruft(html), []);

  const head = await edgeWorker.fetch(new Request("https://cityscroll.org/mandates/64116-001", { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  const missing = await edgeWorker.fetch(new Request("https://cityscroll.org/mandates/99999-999"), env);
  assert.equal(missing.status, 404);
});

test("canonical committee routes serve exact graph records with linked officials", async () => {
  const graph = {
    schema: "cityscroll.committee_graph.v1",
    publication: "published",
    generated_at: "2026-08-12T14:37:51Z",
    nodes: [{
      id: "committee:5261",
      type: "committee",
      name: "Subcommittee on Landmarks, Public Sitings and Dispositions",
      properties: { body_id: "5261", body_name: "Subcommittee on Landmarks, Public Sitings and Dispositions" },
    }],
    public_edges: [{
      type: "member_of",
      from: "official:7801",
      to: "committee:5261",
      title: "Committee Member",
      valid_from: "2024-01-18",
      valid_to: "2025-12-31",
    }],
    public_reverse_edges: [{
      type: "has_member",
      from: "committee:5261",
      to: "official:7801",
    }],
  };
  const people = { by_person_id: { "7801": { person_id: "7801", person_name: "Christopher Marte" } } };
  const env = {
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/data/committee_graph_lookup.json") return Response.json(graph);
        if (path === "/data/person_hub_lookup.json") return Response.json(people);
        return new Response("missing", { status: 404 });
      },
    },
  };
  const response = await edgeWorker.fetch(
    new Request("https://cityscroll.org/committees/5261/"),
    env,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /data-civic-object-kind="committee"/);
  assert.match(html, /Subcommittee on Landmarks, Public Sitings and Dispositions/);
  assert.match(html, /href="\/officials\/7801\/"/);
  assert.match(html, /href="\/browse\/people\/"/);
  assert.doesNotMatch(html, /Provisional: destination not verified/);

  const missing = await edgeWorker.fetch(
    new Request("https://cityscroll.org/committees/9999/"),
    env,
  );
  assert.equal(missing.status, 404);
});

test("Stats document and API keep their exact public endpoints with the served-coverage contract", async () => {
  const html = read("../site/stats.html");
  assert.match(html, /<link rel="canonical" href="https:\/\/cityscroll\.org\/stats\.html">/);
  assert.match(html, /https:\/\/api\.cityscroll\.org\/stats/);
  const worker = read("../worker/src/worker.mjs");
  assert.match(worker, /pathname === "\/stats"\) return handleStats/);
  const env = { ALERT_STATE: fakeKV(), NL_METER: fakeKV(), SUBS: fakeKV() };
  const response = await handleStats(new Request("https://api.cityscroll.org/stats"), env, { waitUntil() {} }, {
    now: "2026-08-05T12:00:00Z",
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/json/);
  const body = await response.json();
  assert.equal(body.schema, "public-stats.v4");
  assert.equal(body.coverage.available, true);
  assert.ok(body.coverage.domains.some((domain) => domain.units.some((unit) => unit.state === "measured")));
  assert.equal(body.language_coverage.site_languages, 11);
  for (const privateField of ["subscriptions", "digests", "nl_search", "history", "usage"]) {
    assert.equal(Object.hasOwn(body, privateField), false, `${privateField} stays behind the desk`);
  }
});

test("client island recognizes promoted document routes without converting entity or matter pages", () => {
  const routing = read("../site/app/routing.mjs");
  const main = read("../site/app/main.mjs");
  assert.match(routing, /function documentRouteRaw\(\)/);
  assert.match(routing, /\^\\\/notices\\\//);
  assert.match(routing, /\^\\\/browse/);
  assert.match(main, /CrolRouteMigration = await import/);
  assert.doesNotMatch(routing, /pathname.*(?:entity|matter)/);
});

test("client island preserves independently owned Browse documents", () => {
  const routing = read("../site/app/routing.mjs");
  const core = read("../site/app/core.mjs");
  assert.match(routing, /DOCUMENT_CONCEPT_ROUTES/);
  assert.doesNotMatch(routing, /BROWSE_DOCUMENT_CONCEPT_ROUTE_ENTRIES_COMPAT|canonicalInputRoute/);
  assert.match(routing, /browse-concept\//);
  assert.match(routing, /if\(raw\.startsWith\("browse-concept\/"\)\) return true/);
  assert.match(core, /OWNED_BROWSE_DOCUMENT_PATHS/);
  assert.match(core, /if\(isOwnedBrowseDocumentLink\(b\.href\)\) return/);
  assert.match(core, /if\(!document\.getElementById\(`tab-\$\{b\.dataset\.tab\}`\)\) return;/);
});


test("the historical Bronx CB6 meeting still resolves through its exact canonical route in a frozen fixture", async () => {
  const fixture = JSON.parse(read("./fixtures/first-class-refresh/historical.json"));
  const model = { schema: "cityscroll.shared_meeting_read_model.v1", rows: [fixture.meeting] };
  const env = { ASSETS: { fetch: async () => new Response(JSON.stringify(model), { headers: { "Content-Type": "application/json" } }) } };
  const id = fixture.meeting.meeting_id;
  const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/meetings/${encodeURIComponent(id)}/`), env);
  assert.equal(response.status, 200);
  assert.ok(isMeetingDocumentHtml(await response.text(), id));
  const missing = await edgeWorker.fetch(new Request("https://cityscroll.org/meetings/unknown-historical-meeting/"), env);
  assert.equal(missing.status, 404);
});

test("edge notice omits bare #edge-provenance, scopes as-of to published day, and exposes copy/print/email tools", () => {
  const html = renderEdgeNotice({
    request_id: "20261002033",
    short_title: "Apparatus, 2000GPM Pumper - FDNY",
    section_name: "Procurement",
    type_of_notice_description: "Solicitation",
    agency_name: "Citywide Administrative Services",
    start_date: "2026-10-08T00:00:00.000",
    pin: "85727B0025",
  }, "20261002033");
  assert.doesNotMatch(html, /#edge-provenance/);
  assert.doesNotMatch(html, /Check connection evidence/);
  assert.match(html, /href="\/agencies\/citywide-administrative-services\/\?as_of=2026-10-08"/);
  assert.match(html, /data-object-copy="1"[^>]*>Copy link<\/button>/);
  assert.match(html, /data-object-print="1"[^>]*>Print \/ save PDF<\/button>/);
  assert.match(html, /href="mailto:[^>]*>Email<\/a>/);
});

test("edge notice copy and print handlers report clipboard and fallback outcomes", async () => {
  const row = {
    request_id: "20261002033",
    short_title: "Apparatus, 2000GPM Pumper - FDNY",
    section_name: "Procurement",
    type_of_notice_description: "Solicitation",
    agency_name: "Citywide Administrative Services",
    start_date: "2026-10-08T00:00:00.000",
    pin: "85727B0025",
  };
  const originalFetch = globalThis.fetch;
  let html;
  globalThis.fetch = async (request) => {
    const url = new URL(request.url || request);
    if (url.hostname === "api.cityscroll.org" && url.pathname === "/notice") {
      return Response.json({ row, civic_time: null });
    }
    throw new Error(`unexpected notice source request: ${url}`);
  };
  try {
    const response = await edgeWorker.fetch(
      new Request("https://cityscroll.org/notices/20261002033/"),
      noticeAssetEnv().env,
    );
    assert.equal(response.status, 200);
    html = await response.text();
  } finally {
    globalThis.fetch = originalFetch;
  }
  const inlineScripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  const clientScript = inlineScripts.at(-1)?.[1];
  assert.ok(clientScript, "notice document emits its delegated client handler");

  const runHandler = async ({ clipboard, execCommand = () => false, target }) => {
    let clickHandler = null;
    let printed = 0;
    const appended = [];
    const root = {
      addEventListener(type, handler) {
        if (type === "click") clickHandler = handler;
      },
    };
    const document = {
      getElementById(id) { return id === "noticeview" ? root : null; },
      createElement() {
        return {
          style: {},
          select() {},
          remove() { this.removed = true; },
        };
      },
      body: { append(node) { appended.push(node); } },
      execCommand,
    };
    runInNewContext(clientScript, {
      document,
      navigator: { clipboard },
      location: { href: "https://cityscroll.org/notices/20261002033/" },
      setTimeout() {},
      window: { print() { printed += 1; } },
    });
    assert.equal(typeof clickHandler, "function");
    await clickHandler({ target });
    return { appended, printed };
  };

  const copyButton = (overrides = {}) => ({
    textContent: "Copy link",
    attributes: {},
    closest(selector) { return selector === "[data-object-copy]" ? this : null; },
    getAttribute(name) { return name === "data-copy-url" ? "/notices/20261002033/" : null; },
    setAttribute(name, value) { this.attributes[name] = value; },
    ...overrides,
  });

  const primary = copyButton();
  const writes = [];
  const primaryResult = await runHandler({
    clipboard: { async writeText(value) { writes.push(value); } },
    target: primary,
  });
  assert.deepEqual(writes, ["/notices/20261002033/"]);
  assert.equal(primary.textContent, "Copied");
  assert.equal(primary.attributes["aria-live"], "polite");
  assert.equal(primaryResult.appended.length, 0);

  const fallback = copyButton();
  const fallbackResult = await runHandler({
    clipboard: { async writeText() { throw new Error("denied"); } },
    execCommand: (command) => command === "copy",
    target: fallback,
  });
  assert.equal(fallback.textContent, "Copied");
  assert.equal(fallbackResult.appended[0].value, "/notices/20261002033/");
  assert.equal(fallbackResult.appended[0].removed, true);

  const failed = copyButton();
  await runHandler({ clipboard: undefined, target: failed });
  assert.equal(failed.textContent, "Copy failed");

  const printButton = {
    closest(selector) { return selector === "[data-object-print]" ? this : null; },
  };
  const printResult = await runHandler({ clipboard: undefined, target: printButton });
  assert.equal(printResult.printed, 1);
});


test("bare legacy collection paths 301 redirect to canonical /browse/<domain>/ while preserving query params and detail routes", async () => {
  const env = {
    ASSETS: {
      fetch: async () => new Response("fallback", { status: 200 }),
    },
  };
  const cases = [
    ["/land/", "/browse/zoning/"],
    ["/land", "/browse/zoning/"],
    ["/rules/", "/browse/rules/"],
    ["/rules?q=scaffolding", "/browse/rules/?q=scaffolding"],
    ["/exams/", "/browse/exams/"],
    ["/people/", "/browse/people/"],
    ["/contracts/", "/browse/contracts/"],
    ["/contracts/?mode=award", "/browse/contracts/?mode=award"],
    ["/meetings/", "/browse/meetings/"],
    ["/meetings", "/browse/meetings/"],
    ["/meetings/?when=upcoming", "/browse/meetings/?when=upcoming"],
    ["/zoning/", "/browse/zoning/"],
    ["/zoning", "/browse/zoning/"],
    ["/zoning/?boro=Queens", "/browse/zoning/?boro=Queens"],
    ["/browse/vendors/", "/vendors/"],
    ["/browse/vendors/?q=docgo", "/vendors/?q=docgo"],
  ];
  for (const [from, expected] of cases) {
    const res = await edgeWorker.fetch(new Request(`https://cityscroll.org${from}`), env);
    assert.equal(res.status, 301, `${from} should return 301`);
    assert.equal(res.headers.get("location"), `https://cityscroll.org${expected}`, `${from} location`);
  }
  // Detail routes remain handled directly (not redirected to /browse/...).
  const examDetail = await edgeWorker.fetch(new Request("https://cityscroll.org/exams/6001/"), env);
  assert.notEqual(examDetail.status, 301);
  const meetingDetail = await edgeWorker.fetch(new Request("https://cityscroll.org/meetings/meeting%3Acity_record%3A20260713006/"), env);
  assert.notEqual(meetingDetail.status, 301, "a meeting record must stay on its own address");

  // Without explicit Pages Functions route includes in site/_routes.json,
  // Cloudflare Pages falls back to static index.html (200) instead of invoking
  // pages_edge.mjs for bare legacy collection paths.
  const routes = JSON.parse(read("../site/_routes.json"));
  const matchesRouteRule = (pathname, rule) => {
    if (rule.endsWith("/*")) return pathname.startsWith(rule.slice(0, -1));
    if (rule.endsWith("*")) return pathname.startsWith(rule.slice(0, -1));
    return pathname === rule;
  };
  for (const barePath of ["/land", "/land/", "/rules", "/rules/", "/exams", "/exams/", "/people", "/people/", "/contracts", "/contracts/", "/meetings", "/meetings/", "/zoning", "/zoning/"]) {
    assert.ok(
      routes.include.some((rule) => matchesRouteRule(barePath, rule)),
      `site/_routes.json must include ${barePath} so Pages invokes pages_edge.mjs`,
    );
  }
  // Cloudflare Pages rejects an include list when a splat rule shares a prefix
  // with any other include rule. `/meetings/*` already covers `/meetings/`.
  for (const rule of routes.include) {
    if (!rule.endsWith("*")) continue;
    const prefix = rule.slice(0, -1);
    for (const other of routes.include) {
      if (other !== rule && other.startsWith(prefix)) {
        assert.fail(`site/_routes.json include rules overlap: ${rule} and ${other}`);
      }
    }
  }
});
