import test from "node:test";
import assert from "node:assert/strict";
import { accessSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ASSISTANT_SETUP_CAPTURE_ROUTES,
  ASSISTANT_SETUP_VIEWPORTS,
  CAPABILITY_DISCOVERY_MATRIX,
  copyEndpointAddress,
  installEndpointCopyControl,
  renderAskWithAiLink,
  renderEndpointControl,
} from "../site/ai_discovery.mjs";
import {
  CAPABILITY_TASK_DISPOSITIONS,
  CAPABILITY_TASK_BINDINGS,
  CAPABILITY_TASK_PLACEMENTS,
  DISCOVERY_ANALYTICS_ALLOWLIST,
  DISCOVERY_CONTRACT_ID,
  DISCOVERY_REQUIREMENTS,
  GENERIC_AI_INTRODUCTION_PATH,
  INTRODUCTION_FAMILY,
  PAGE_FAMILY_DISCOVERY,
  pageFamilyCensusFromPublishedSurfaces,
  PRIVATE_DISCOVERY_BANLIST,
  pageFamilySurfaceIds,
  validateDiscoveryContract,
  validateMutatedDiscovery,
} from "../site/capability_discovery_contract.mjs";
import { AFFORDANCE_ACTION_ROLES } from "../site/affordance_grammar.mjs";
import { renderCivicDocumentMast, renderNodeFooter } from "../site/civic_document_chrome.mjs";
import { GUIDE_HELP } from "../site/guide_contextual_links.mjs";
import { withPinnedClock } from "./helpers/test_clock.mjs";
import { mountDocument } from "./helpers/preview_dom.mjs";

const root = resolve(import.meta.dirname, "..");
const siteRoot = new URL("../site/", import.meta.url);

function read(rel) {
  return readFileSync(resolve(root, rel), "utf8");
}

/** Soft-depend helper: import a sibling surface module only when it exists on this tree. */
async function importIfPresent(relPath) {
  const absolute = resolve(root, relPath);
  try {
    accessSync(absolute);
  } catch {
    return null;
  }
  return import(pathToFileURL(absolute).href);
}

function publishedSurfaceIds() {
  const manifest = JSON.parse(read("site/data/performance-classification-manifest.v1.json"));
  return manifest.surfaces.map((surface) => surface.surface_id);
}

function mcpToolNames() {
  const catalog = JSON.parse(read("site/data/mcp_tool_catalog.json"));
  return catalog.tools.map((tool) => tool.name);
}

function discoveryRenderOwnerSources() {
  const paths = new Set([
    ...PAGE_FAMILY_DISCOVERY.map((row) => row.render_owner),
    ...CAPABILITY_TASK_BINDINGS.map((row) => row.render_owner),
  ]);
  return Object.fromEntries([...paths].map((path) => [path, read(path)]));
}

function assertionHolds(route, html) {
  if (route === "/") {
    assert.match(html, /data-near-you-root/);
    assert.match(html, /use-with-ai\//);
    assert.match(html, /Ask with AI/);
    assert.match(html, /href="\/browse\/"/);
    assert.match(html, /href="\/following\/"/);
    return;
  }
  if (route === "/use-with-ai/") {
    for (const token of [
      "mcp-endpoint",
      "data-copy-endpoint",
      "connect-first",
      "id=\"connect\"",
      "id=\"claude-web\"",
      "id=\"claude\"",
      "id=\"other\"",
      "id=\"try\"",
      "id=\"next\"",
      "CT107120258801626",
      "2024Q0356",
      "/api.html#mcp",
      "no account",
      "installEndpointCopyControl",
      "/ai_discovery.mjs",
    ]) {
      assert.match(html, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), token);
    }
    return;
  }
  if (route === "/api.html#mcp") {
    assert.match(html, /id="mcp"/);
    assert.match(html, /use-with-ai\//);
    return;
  }
  assert.fail(`unexpected capture route: ${route}`);
}

test("the public discovery projection covers the declared utility families", () => {
  const names = CAPABILITY_DISCOVERY_MATRIX.map(([name]) => name);
  for (const name of ["MCP", "Follow", "Calendar", "Feeds", "Saved searches", "Collection/export", "Evidence", "As-of", "Comparative analysis"]) {
    assert.ok(names.includes(name), name);
  }
  assert.equal(names.length, CAPABILITY_TASK_BINDINGS.length);
});

test("shared and standalone public surfaces link to the static introduction", async () => {
  const pages = ["index.html", "api.html", "stats.html", "guide/index.html", "use-with-ai/index.html"];
  for (const page of pages) {
    const html = await readFile(new URL(page, siteRoot), "utf8");
    assert.match(html, /use-with-ai\//, page);
  }
  const escaped = renderAskWithAiLink({ href: "/use-with-ai/?q=a&amp;b=1", translate: () => "<Ask>" });
  assert.match(escaped, /&lt;Ask&gt;/);
  assert.match(escaped, /use-with-ai\/\?q=a&amp;amp;b=1/);
});

test("introduction keeps primary recovery and copy fallback visible", async () => {
  const html = await readFile(new URL("use-with-ai/index.html", siteRoot), "utf8");
  for (const token of [
    "mcp-endpoint",
    "data-copy-endpoint",
    "Claude Code",
    "get_contract",
    "get_land_decision_path",
    "CT107120258801626",
    "2024Q0356",
    "/api.html#mcp",
    "no account",
  ]) {
    assert.match(html, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), token);
  }
  assert.match(renderEndpointControl(), /data-copy-endpoint/);
});

test("A6: endpoint copy control exercises clipboard success and focus-select fallback", async () => {
  await withPinnedClock("2026-09-16T12:00:00.000Z", async () => {
    const markup = renderEndpointControl();
    const { container } = mountDocument(markup);
    const input = container.querySelector("#mcp-endpoint");
    Object.defineProperty(input, "value", {
      configurable: true,
      get() { return this.getAttribute("value") || ""; },
      set(value) { this.setAttribute("value", String(value)); },
    });
    input.selectCount = 0;
    input.select = function selectEndpoint() { this.selectCount += 1; };

    const writes = [];
    const onClick = installEndpointCopyControl(container, {
      writeText: async (text) => { writes.push(text); },
    });
    assert.equal(typeof onClick, "function");
    await onClick();
    assert.deepEqual(writes, ["https://api.cityscroll.org/mcp"]);

    const fallback = await copyEndpointAddress(input, {
      writeText: async () => { throw new Error("clipboard blocked"); },
    });
    assert.equal(fallback, "fallback");
    assert.ok(input.focusCount >= 1);
    assert.ok(input.selectCount >= 1);

    const unavailable = await copyEndpointAddress(input, { writeText: undefined });
    assert.equal(unavailable, "fallback");
    assert.ok(input.selectCount >= 2);
  });
});

test("A6: declared capture routes, viewports, and translated link match live public sources", async () => {
  assert.deepEqual(
    ASSISTANT_SETUP_VIEWPORTS.map((item) => item.viewport).sort(),
    ["1440x1000", "390x844"],
  );
  assert.equal(ASSISTANT_SETUP_CAPTURE_ROUTES.length, 3);
  const routeSources = [
    ["/", "site/near-you/index.html"],
    ["/use-with-ai/", "site/use-with-ai/index.html"],
    ["/api.html#mcp", "site/api.html"],
  ];
  for (const [route, sourcePath] of routeSources) {
    const html = await readFile(new URL(`../${sourcePath}`, import.meta.url), "utf8");
    assertionHolds(route, html);
  }
  const translated = renderAskWithAiLink({ translate: (value) => (value === "Ask with AI" ? "Preguntar con IA" : value) });
  assert.match(translated, /Preguntar con IA/);
  assert.doesNotMatch(translated, /Ask with AI/);
});

test("A1: discovery contract states requirements and censes every published page family", () => {
  for (const key of ["task", "eligibility", "placement", "exact_context", "recovery", "evidence"]) {
    assert.equal(typeof DISCOVERY_REQUIREMENTS[key], "string");
    assert.ok(DISCOVERY_REQUIREMENTS[key].length > 20, key);
  }
  assert.equal(INTRODUCTION_FAMILY.path, GENERIC_AI_INTRODUCTION_PATH);
  assert.equal(INTRODUCTION_FAMILY.disposition, "introduction");

  const published = publishedSurfaceIds();
  const result = validateDiscoveryContract({
    publishedSurfaceIds: published,
    mcpToolNames: mcpToolNames(),
    chromeSource: read("site/civic_document_chrome.mjs"),
    analyticsSource: read("site/analytics.js"),
    renderOwnerSources: discoveryRenderOwnerSources(),
  });
  assert.equal(result.contract_id, DISCOVERY_CONTRACT_ID);
  assert.deepEqual(result.problems, [], result.problems.join("\n"));
  assert.equal(result.ok, true);
  assert.equal(pageFamilySurfaceIds().sort().join(","), published.slice().sort().join(","));
  assert.deepEqual(
    PAGE_FAMILY_DISCOVERY.filter((row) => row.disposition === "justified_omission").map((row) => row.surface_id),
    ["about", "changelog", "standards"],
  );
});

test("A1: the published route-family census, not a hand-picked sample, owns every entry", () => {
  const manifest = JSON.parse(read("site/data/performance-classification-manifest.v1.json"));
  const census = pageFamilyCensusFromPublishedSurfaces(manifest.surfaces);
  assert.equal(census.length, manifest.surfaces.length);
  assert.equal(census.some((row) => row.census_declaration_missing), false, "every published family needs a declaration");

  const standalone = census.filter((row) => row.disposition === "standalone_link");
  assert.ok(standalone.some((row) => row.surface_id === "home"));
  assert.ok(census.some((row) => row.surface_id === "about" && row.disposition === "justified_omission" && row.omission_reason));
  assert.ok(standalone.some((row) => row.surface_id === "api-guide"));
  assert.ok(standalone.some((row) => row.surface_id === "public-stats"));
  assert.ok(census.some((row) => row.surface_id === "guide"));
  for (const family of standalone) {
    const source = read(family.render_owner);
    assert.match(source, /use-with-ai\//, family.surface_id);
    assert.match(source, /Ask with AI/, family.surface_id);
  }

  const inherited = census.filter((row) => row.disposition === "inherited_chrome");
  assert.ok(inherited.length > 0, "the census must include generated document families");
  assert.match(read("site/civic_document_chrome.mjs"), /renderAskWithAiLink/);
  const mast = renderCivicDocumentMast({ current: "guide" });
  assert.equal((mast.match(/class="ask-with-ai-link"/g) || []).length, 0, "primary document nav stays focused on timeline and action");
  const footer = renderNodeFooter();
  assert.equal((footer.match(/class="ask-with-ai-link"/g) || []).length, 1, "shared chrome mounts one secondary Ask with AI entry in the footer");
  for (const family of census) {
    if (family.disposition === "justified_omission") {
      assert.ok(family.omission_reason, family.surface_id);
      continue;
    }
    assert.ok(family.ai_entry, family.surface_id);
    assert.ok(family.render_owner, family.surface_id);
  }
});

test("A2: topology-style discovery checks reject unknown bindings and dangling guides", () => {
  const healthy = validateDiscoveryContract({ mcpToolNames: mcpToolNames() });
  assert.equal(healthy.ok, true, healthy.problems.join("\n"));

  const matrixByName = new Map(CAPABILITY_DISCOVERY_MATRIX.map((row) => [row[0], row]));
  assert.equal(matrixByName.size, CAPABILITY_TASK_BINDINGS.length);
  for (const binding of CAPABILITY_TASK_BINDINGS) {
    const row = matrixByName.get(binding.name);
    assert.ok(row, binding.name);
    assert.equal(row[1], binding.task, binding.name);
    assert.equal(row[3], binding.render_owner, binding.name);
    assert.ok(CAPABILITY_TASK_DISPOSITIONS.includes(row[4]), `${binding.name}: disposition`);
    assert.equal(row[5], binding.placement, binding.name);
    assert.ok(discoveryRenderOwnerSources()[binding.render_owner], binding.name);
  }

  const home = read("site/index.html");
  assert.equal((home.match(/<form\s+class="home-topic-form"/g) || []).length, 1, "homepage keeps one primary topic search");
  assert.ok(home.indexOf('class="home-topic-form"') < home.indexOf("Ask with AI"), "assistant entry remains secondary to search");
  assert.match(read("site/notice_reader_presentation.mjs"), /<details[^>]+notice-more-tools/, "record tools remain folded");

  const unknown = validateDiscoveryContract({
    mcpToolNames: mcpToolNames(),
    taskBindings: CAPABILITY_TASK_BINDINGS.map((row) => (
      row.name === "MCP" ? { ...row, mcp_tools: ["not_registered_tool"] } : row
    )),
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.problems.some((problem) => problem.includes("unknown MCP binding")));

  const dangling = validateDiscoveryContract({
    mcpToolNames: mcpToolNames(),
    taskBindings: CAPABILITY_TASK_BINDINGS.map((row) => (
      row.name === "Evidence" ? { ...row, guide_topic: "no-such-guide" } : row
    )),
  });
  assert.equal(dangling.ok, false);
  assert.ok(dangling.problems.some((problem) => problem.includes("dangling guide topic")));

  const missingOwner = validateDiscoveryContract({
    mcpToolNames: mcpToolNames(),
    pageFamilies: PAGE_FAMILY_DISCOVERY.map((row) => (
      row.surface_id === "notice" ? { ...row, render_owner: "" } : row
    )),
  });
  assert.equal(missingOwner.ok, false);
  assert.ok(missingOwner.problems.some((problem) => problem.includes("absent render owner")));

  const unmapped = validateDiscoveryContract({
    mcpToolNames: mcpToolNames(),
    taskBindings: CAPABILITY_TASK_BINDINGS.map((row) => (
      row.name === "Calendar" ? { ...row, placement: "row_toolbar" } : row
    )),
  });
  assert.equal(unmapped.ok, false);
  assert.ok(unmapped.problems.some((problem) => problem.includes("unsupported task mapping for Calendar: row_toolbar")));
});

test("A2 negative: remove, duplicate, and drop-scope mutations fail behaviorally", () => {
  const removed = validateMutatedDiscovery("remove_required_entry", { mcpToolNames: mcpToolNames() });
  assert.equal(removed.ok, false);
  assert.ok(removed.problems.some((problem) => problem.includes("published surface missing discovery census: home")));
  assert.match(read("site/index.html"), /use-with-ai/);

  const duplicated = validateMutatedDiscovery("duplicate_control", { mcpToolNames: mcpToolNames() });
  assert.equal(duplicated.ok, false);
  assert.ok(duplicated.problems.some((problem) => problem.includes("duplicate page family: home")));

  const dropped = validateMutatedDiscovery("drop_scope");
  assert.equal(dropped.ok, false);
  assert.ok(dropped.problems.some((problem) => problem.includes("dangling guide topic")));
  assert.ok(dropped.problems.some((problem) => problem.includes("unknown MCP binding")));
});

test("A2 negative: an unsupported task mapping fails on its own named problem", () => {
  const healthy = validateDiscoveryContract({ mcpToolNames: mcpToolNames() });
  assert.equal(healthy.ok, true, healthy.problems.join("\n"));

  const mapped = validateMutatedDiscovery("unsupported_task_mapping");
  assert.equal(mapped.ok, false);
  assert.ok(
    mapped.problems.some((problem) => problem.includes("unsupported task mapping for Calendar: row_toolbar")),
    mapped.problems.join("\n"),
  );
  // Control against passing for the wrong reason: the mutation changes only
  // the placement field, so the failure must be the mapping rejection itself —
  // not the binding, guide, and owner problems the other mutations already
  // cover recycling back in.
  assert.equal(mapped.problems.some((problem) => problem.includes("unknown MCP binding")), false, mapped.problems.join("\n"));
  assert.equal(mapped.problems.some((problem) => problem.includes("dangling guide topic")), false, mapped.problems.join("\n"));
  assert.equal(mapped.problems.some((problem) => problem.includes("absent render owner")), false, mapped.problems.join("\n"));
  // And the shipped Calendar binding still carries a supported placement, so
  // the named problem can only come from the mutation path.
  const calendar = CAPABILITY_TASK_BINDINGS.find((row) => row.name === "Calendar");
  assert.ok(CAPABILITY_TASK_PLACEMENTS.includes(calendar.placement));
  for (const binding of CAPABILITY_TASK_BINDINGS) {
    assert.ok(CAPABILITY_TASK_PLACEMENTS.includes(binding.placement), binding.name);
  }
});

test("A3: discovery reuses affordance roles and keeps analytics bounded", () => {
  for (const binding of CAPABILITY_TASK_BINDINGS) {
    assert.ok(Object.values(AFFORDANCE_ACTION_ROLES).includes(binding.action_role), binding.name);
    if (!binding.requires_mcp) {
      assert.ok(binding.render_owner.startsWith("site/") || binding.render_owner.startsWith("capabilities/") || binding.render_owner.startsWith("ops/application-runtime-release-pin.json"), binding.name);
    }
  }
  const analytics = read("site/analytics.js");
  for (const banned of PRIVATE_DISCOVERY_BANLIST) {
    assert.doesNotMatch(analytics, new RegExp(`discovery[^\\n]{0,80}${banned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"));
  }
  assert.doesNotMatch(analytics, /mcp[_-]?connected|assistant[_-]?connected|completed[_-]?external[_-]?connection/);
  assert.doesNotMatch(analytics, /retrieve_cited_passages|CT\d{12}|@gmail\./);
  for (const event of DISCOVERY_ANALYTICS_ALLOWLIST) {
    assert.equal(typeof event, "string");
  }
  const intro = read("site/use-with-ai/index.html");
  for (const banned of ["Desk capability", "/admin/", "watch-management token"]) {
    assert.doesNotMatch(intro, new RegExp(banned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("A4: public projection refuses private Desk text, credential-bearing URLs, and script-only navigation", () => {
  const projectionPaths = [
    "site/index.html",
    "site/use-with-ai/index.html",
    "site/api.html",
    "site/stats.html",
    "site/guide/index.html",
  ];
  const credentialAddress = /(?:[?&](?:key|token|secret|password|credential|authorization)=|Bearer\s+[A-Za-z0-9._-]+|\/admin\/)/i;
  for (const path of projectionPaths) {
    const html = read(path);
    for (const banned of PRIVATE_DISCOVERY_BANLIST) {
      const escaped = banned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = banned === "Desk" ? `\\b${escaped}\\b` : escaped;
      assert.doesNotMatch(html, new RegExp(pattern, "i"), `${path}: ${banned}`);
    }
    assert.doesNotMatch(html, credentialAddress, `${path}: credential-bearing address`);
    assert.doesNotMatch(html, /href\s*=\s*["']javascript:/i, `${path}: javascript navigation`);
  }

  const chrome = read("site/civic_document_chrome.mjs");
  assert.match(chrome, /renderAskWithAiLink\(\{ href: `\$\{siteBase\}\/use-with-ai\/`, translate \}\)/);
  assert.doesNotMatch(chrome, /renderAskWithAiLink\([\s\S]{0,240}target=/);
  assert.doesNotMatch(chrome, /renderAskWithAiLink\([\s\S]{0,240}external/);
  assert.match(read("site/guide/es/index.html"), /href="\/use-with-ai\/\?lang=es"/);
  assert.match(read("site/guide/es/index.html"), /class="ask-with-ai-link"/);
});

/*
 * Soft-depend on sibling surfaces that may still be open.
 * Follow has landed on main; research and contextual handoff still bind only
 * when present. This card does not ship stand-in suites for those siblings.
 */

test("soft-depend: follow discovery, when present, covers censused product surfaces without MCP", async (t) => {
  for (const name of ["Follow", "Calendar", "Feeds"]) {
    const binding = CAPABILITY_TASK_BINDINGS.find((row) => row.name === name);
    assert.ok(binding, name);
    assert.equal(binding.requires_mcp, false, name);
  }
  assert.ok(GUIDE_HELP.following);
  assert.ok(GUIDE_HELP.calendar);
  for (const surfaceId of ["search", "browse", "browse-meetings", "now", "near-you", "following"]) {
    const family = PAGE_FAMILY_DISCOVERY.find((row) => row.surface_id === surfaceId);
    assert.ok(family, surfaceId);
    assert.notEqual(family.disposition, "justified_omission", surfaceId);
  }

  const mod = await importIfPresent("site/follow_discovery.mjs");
  if (!mod) {
    t.skip("site/follow_discovery.mjs not on this tree; sibling surface soft-depend");
    return;
  }
  assert.ok(Array.isArray(mod.FOLLOW_DISCOVERY_SURFACE_MATRIX));
  const surfaces = mod.FOLLOW_DISCOVERY_SURFACE_MATRIX.map((row) => row.surface);
  for (const name of ["search", "browse", "now", "near_you", "following"]) {
    assert.ok(surfaces.includes(name), name);
  }
  assert.equal(typeof mod.projectFollowDiscovery, "function");
  const projection = mod.projectFollowDiscovery({
    surface: "browse",
    scope: { lens: "meetings", agency: "City Planning" },
    lens: "meetings",
    rows: [{ event_date: "2026-09-15T11:00:00.000", title: "Hearing" }],
  });
  assert.equal(projection.creates_subscription_on_open, false);
  assert.ok(Array.isArray(projection.actions));
  assert.ok(projection.actions.length >= 1);
});

test("soft-depend: research discovery, when present, projects eligible tools under More tools", async (t) => {
  for (const name of ["Evidence", "As-of", "Comparative analysis", "Saved searches", "Collection/export"]) {
    const binding = CAPABILITY_TASK_BINDINGS.find((row) => row.name === name);
    assert.ok(binding, name);
    assert.ok(CAPABILITY_TASK_PLACEMENTS.includes(binding.placement), name);
  }
  assert.ok(GUIDE_HELP.connection);
  assert.ok(GUIDE_HELP.asOf);
  assert.ok(GUIDE_HELP.emptyCollection);

  const mod = await importIfPresent("site/research_discovery.mjs");
  if (!mod) {
    t.skip("site/research_discovery.mjs not on this tree; sibling surface soft-depend");
    return;
  }
  assert.ok(mod.RESEARCH_CAPABILITY_FAMILIES);
  assert.equal(typeof mod.projectResearchTools, "function");
  assert.equal(typeof mod.renderMoreToolsRegion, "function");
  const eligible = mod.projectResearchTools({
    surface: "notice",
    evidencePath: "/agencies/parks-and-recreation/",
    evidenceClaimId: "claim-1",
    asOfSupported: true,
    asOfPath: "/agencies/parks-and-recreation/",
    asOfDay: "2026-01-15",
    hasShareHandler: true,
    hasSaveSearchHandler: true,
    hasCollectionHandler: true,
    hasExportHandler: true,
    hasPrintHandler: true,
  });
  assert.ok(eligible.eligible.length >= 1);
  assert.ok(eligible.eligible.every((tool) => tool.href || tool.action));
  const html = mod.renderMoreToolsRegion({ tools: eligible.eligible });
  assert.match(html, new RegExp(mod.MORE_TOOLS_REGION_ATTR || "data-more-tools"));
});

test("soft-depend: contextual AI handoff, when present, keeps public context and recovery", async (t) => {
  for (const surfaceId of ["notice", "meeting", "procurement", "agency", "vendor", "search", "browse"]) {
    const family = PAGE_FAMILY_DISCOVERY.find((row) => row.surface_id === surfaceId);
    assert.ok(family, surfaceId);
    assert.notEqual(family.disposition, "justified_omission", surfaceId);
  }
  assert.equal(INTRODUCTION_FAMILY.path, GENERIC_AI_INTRODUCTION_PATH);

  const mod = await importIfPresent("site/ai_context_handoff.mjs");
  if (!mod) {
    t.skip("site/ai_context_handoff.mjs not on this tree; sibling surface soft-depend");
    return;
  }
  assert.equal(typeof mod.buildAiContextHandoff, "function");
  assert.equal(typeof mod.renderAiContextHandoffLink, "function");
  const contract = mod.buildContractAiContextHandoff?.({
    procurementId: "procurement:contract:CT107120258801626",
    path: "/procurement/CT107120258801626/",
  }) || mod.buildAiContextHandoff({
    kind: "contract",
    procurementId: "procurement:contract:CT107120258801626",
    path: "/procurement/CT107120258801626/",
  });
  assert.ok(contract);
  const serialized = JSON.stringify(contract);
  for (const banned of PRIVATE_DISCOVERY_BANLIST) {
    assert.doesNotMatch(serialized, new RegExp(banned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.doesNotMatch(serialized, /watch-management|session_id|@gmail\./i);
  const href = typeof mod.aiContextHandoffHref === "function"
    ? mod.aiContextHandoffHref(contract)
    : GENERIC_AI_INTRODUCTION_PATH;
  assert.match(href, /use-with-ai/);
  const link = mod.renderAiContextHandoffLink(contract, { translate: (value) => value });
  assert.match(link, /use-with-ai/);
  assert.doesNotMatch(link, /javascript:/i);
});
