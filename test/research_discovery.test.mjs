/**
 * Contextual discovery of existing research utilities.
 *
 *   node --test test/research_discovery.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  MORE_TOOLS_LABEL,
  MORE_TOOLS_REGION_ATTR,
  RESEARCH_CAPABILITY_FAMILIES,
  RESEARCH_TASK_ENTRANCES_ID,
  asOfContextHref,
  comparativeAnalysisHref,
  evidenceContextHref,
  projectResearchTools,
  renderMoreToolsRegion,
  renderRecordActionRegions,
  renderResearchNavigation,
  renderResearchTaskEntrances,
  researchFamilyIds,
} from "../site/research_discovery.mjs";
import { GUIDE_HELP } from "../site/guide_contextual_links.mjs";
import { CAPABILITY_DISCOVERY_MATRIX } from "../site/ai_discovery.mjs";
import {
  buildAgencyConstellationView,
  renderAgencyConstellationDeferredFragment,
  renderAgencyConstellationDocument,
} from "../site/agency_constellation.mjs";

const routing = readFileSync(new URL("../site/app/routing.mjs", import.meta.url), "utf8");
const noticeSubjectClient = readFileSync(new URL("../site/notice_subject_client.mjs", import.meta.url), "utf8");
const moneyHistory = readFileSync(new URL("../site/app/money-history.mjs", import.meta.url), "utf8");
const workspace = readFileSync(new URL("../site/app/workspace.mjs", import.meta.url), "utf8");
const entities = readFileSync(new URL("../site/app/entities.mjs", import.meta.url), "utf8");
const apiHtml = readFileSync(new URL("../site/api.html", import.meta.url), "utf8");
const guideHome = readFileSync(new URL("../site/guide/index.html", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");
const functional = readFileSync(new URL("../test/functional/resident_document_presentation.py", import.meta.url), "utf8");
const capabilityDiscoveryFunctional = readFileSync(
  new URL("../test/functional/capability_discovery.py", import.meta.url),
  "utf8",
);

test("research capability families cover the census research utilities", () => {
  assert.deepEqual(researchFamilyIds(), [
    "evidence",
    "asOf",
    "comparative",
    "share",
    "saveSearch",
    "collection",
    "export",
    "print",
  ]);
  for (const name of ["Evidence", "As-of", "Comparative analysis", "Saved searches", "Collection/export"]) {
    assert.ok(CAPABILITY_DISCOVERY_MATRIX.some(([label]) => label === name), name);
  }
  assert.equal(RESEARCH_CAPABILITY_FAMILIES.evidence.guideTopic, "connection");
  assert.equal(RESEARCH_CAPABILITY_FAMILIES.asOf.guideTopic, "asOf");
  assert.equal(RESEARCH_CAPABILITY_FAMILIES.collection.guideTopic, "emptyCollection");
});

test("each capability family has one eligible and one ineligible fixture", () => {
  const eligible = projectResearchTools({
    surface: "notice",
    evidencePath: "/agencies/parks-and-recreation/",
    evidenceClaimId: "claim-1",
    asOfSupported: true,
    asOfPath: "/agencies/parks-and-recreation/",
    asOfDay: "2026-01-15",
    comparativeAgency: "Department of Parks and Recreation",
    comparativeFiscalYear: 2026,
    comparativeMeasure: "current",
    hasShareHandler: true,
    hasSaveSearchHandler: true,
    hasCollectionHandler: true,
    hasExportHandler: true,
    hasPrintHandler: true,
  });
  assert.deepEqual(eligible.eligible.map((tool) => tool.id), researchFamilyIds());
  assert.equal(eligible.ineligible.length, 0);
  assert.match(eligible.eligible.find((tool) => tool.id === "comparative").href, /ap_agency=Department\+of\+Parks\+and\+Recreation/);
  assert.match(eligible.eligible.find((tool) => tool.id === "comparative").href, /ap_fy=2026/);
  assert.match(eligible.eligible.find((tool) => tool.id === "comparative").href, /ap_measure=current/);
  assert.equal(
    eligible.eligible.find((tool) => tool.id === "evidence").href,
    "/agencies/parks-and-recreation/?claim=claim-1#claim-claim-1",
  );
  assert.match(eligible.eligible.find((tool) => tool.id === "asOf").href, /as_of=2026-01-15/);

  const ineligible = projectResearchTools({
    surface: "notice",
    requireEvidence: true,
    requireAsOf: true,
    requireComparative: true,
    hasShareHandler: false,
    hasSaveSearchHandler: false,
    hasCollectionHandler: false,
    hasExportHandler: false,
    hasPrintHandler: false,
    requireShare: true,
    requireSaveSearch: true,
    requireCollection: true,
    requireExport: true,
    requirePrint: true,
  });
  assert.equal(ineligible.eligible.length, 0);
  assert.deepEqual(ineligible.ineligible.map((tool) => tool.id), researchFamilyIds());
});

test("optional missing data creates no empty More tools panel or fabricated success", () => {
  assert.equal(renderMoreToolsRegion({ content: "" }), "");
  assert.equal(renderMoreToolsRegion({ content: "   " }), "");
  assert.equal(renderResearchNavigation(projectResearchTools({ surface: "notice" })), "");
  assert.equal(comparativeAnalysisHref({}), null);
  assert.equal(evidenceContextHref({}), null);
  assert.equal(asOfContextHref({ path: "/agencies/x/", asOfDay: "not-a-day" }), null);

  const html = renderMoreToolsRegion({
    content: `<button type="button" id="nqr">QR</button><button type="button" id="nxlsx">Export</button>`,
    id: "notice-more-tools",
  });
  assert.match(html, new RegExp(`${MORE_TOOLS_REGION_ATTR}="1"`));
  assert.match(html, /<details class="[^"]*more-tools/);
  assert.doesNotMatch(html, /\sopen/);
  assert.match(html, />More tools</);
  assert.match(html, /id="nqr"/);
  assert.match(html, /id="nxlsx"/);
  assert.match(html, /id="notice-more-tools"/);
});

test("record action regions keep civic actions primary and compose the More tools region", () => {
  const html = renderRecordActionRegions({
    primaryHtml: `<button id="ncopy">Copy link</button><a class="notice-source-link" href="https://example.test">Official</a>`,
    moreToolsHtml: `<button id="nqr">QR</button><button id="nxlsx">Export</button><button id="nprint">Print</button><button data-pin="1">Pin</button>`,
    researchHtml: renderResearchNavigation(projectResearchTools({
      surface: "notice",
      evidencePath: "/agencies/parks-and-recreation/",
      evidenceClaimId: "contracts:contract:CT1-846-1",
      asOfSupported: true,
      asOfPath: "/agencies/parks-and-recreation/",
      comparativeAgency: "Department of Parks and Recreation",
    })),
    moreToolsId: "notice-more-tools",
  });
  assert.match(html, /data-record-action-regions="1"/);
  assert.match(html, /id="ncopy"/);
  assert.match(html, /notice-source-link/);
  assert.match(html, /data-more-tools-region="1"/);
  assert.match(html, /id="notice-more-tools"/);
  assert.ok(html.indexOf("ncopy") < html.indexOf("notice-more-tools"));
  assert.match(html, /data-research-tool="evidence"/);
  assert.match(html, /data-research-tool="asOf"/);
  assert.match(html, /data-research-tool="comparative"/);
  assert.doesNotMatch(html, /second workspace|pinning system|onboarding/i);
});

test("Guide and API expose direct research task entrances", () => {
  const rendered = renderResearchTaskEntrances({ includeApi: true });
  assert.match(rendered, new RegExp(`id="${RESEARCH_TASK_ENTRANCES_ID}"`));
  assert.match(rendered, new RegExp(GUIDE_HELP.connection.href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(rendered, new RegExp(GUIDE_HELP.asOf.href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(rendered, new RegExp(GUIDE_HELP.emptyCollection.href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(rendered, /\/browse\/contracts\/\?mode=award/);

  assert.match(apiHtml, /id="research-task-entrances"/);
  assert.match(apiHtml, /data-research-task="evidence"/);
  assert.match(apiHtml, /data-research-task="asOf"/);
  assert.match(apiHtml, /data-research-task="collection"/);
  assert.match(apiHtml, /data-research-task="comparative"/);

  assert.match(guideHome, /\/guide\/how-to\/check-the-evidence-behind-a-connection\//);
  assert.match(guideHome, /\/guide\/how-to\/look-at-records-as-of-a-day\//);
  assert.match(guideHome, /\/guide\/how-to\/collect-records-and-export-them\//);
});

test("eligible contract entity and institution surfaces mount the discovery projection", () => {
  const discovery = readFileSync(new URL("../site/research_discovery.mjs", import.meta.url), "utf8");
  assert.match(routing, /notice_subject_client\.mjs/);
  assert.match(noticeSubjectClient, /renderNoticeClientActionRegions/);
  assert.match(discovery, /notice-more-tools/);
  for (const [name, source] of [
    ["money-history", moneyHistory],
    ["workspace", workspace],
    ["entities", entities],
  ]) {
    assert.match(source, /renderEligibleRecordTools/, name);
    assert.match(source, /more-tools/, name);
  }
  const intelligence = JSON.parse(readFileSync(
    new URL("../site/data/entity_intelligence_lookup.json", import.meta.url),
    "utf8",
  ));
  const agencyView = buildAgencyConstellationView("parks-and-recreation", { intelligence });
  const claimId = agencyView.claims[0]?.claim_id;
  assert.ok(claimId, "fixture exposes a real connection claim");
  const unscopedDocument = renderAgencyConstellationDocument(agencyView);
  const unscopedDeferred = renderAgencyConstellationDeferredFragment(agencyView);
  assert.doesNotMatch(unscopedDocument, /href="#edge-provenance"/);
  assert.match(unscopedDeferred, /id="edge-provenance"[^>]*hidden/);
  assert.match(unscopedDeferred, /data-civic-time-ledger-slot/);
  const claimDeferred = renderAgencyConstellationDeferredFragment(agencyView, { activeClaimId: claimId });
  assert.match(claimDeferred, new RegExp(`data-edge-claim="${claimId}"`));
  assert.doesNotMatch(claimDeferred, /id="edge-provenance"[^>]*hidden/);
  assert.doesNotMatch(routing, /per-row toolbar|second workspace/i);
});

test("saved collection and share control ids remain available inside More tools", () => {
  const discovery = readFileSync(new URL("../site/research_discovery.mjs", import.meta.url), "utf8");
  assert.match(noticeSubjectClient, /renderNoticeClientActionRegions\(/);
  assert.match(discovery, /id="ncopy"/);
  assert.match(discovery, /id="nxlsx"/);
  assert.match(discovery, /id="nprint"/);
  assert.match(discovery, /notice-more-tools/);
  assert.match(moneyHistory, /id="dcopy"/);
  assert.match(moneyHistory, /qrButtonHTML\("dqr"/);
  assert.match(moneyHistory, /notice-detail-more-tools/);
  assert.match(workspace, /matter-more-tools/);
  assert.match(entities, /agency-more-tools/);
  assert.match(entities, /vendor-more-tools/);
  assert.match(i18n, /more_tools_label:\s*"More tools"/);
  assert.equal(MORE_TOOLS_LABEL, "More tools");
});

test("research-tools browser case is registered for composed notice verification", () => {
  assert.match(functional, /research-tools/);
  assert.match(functional, /data-more-tools-region|more-tools/);
  // Shared capability-discovery functional evidence entry owns the live journey.
  assert.match(capabilityDiscoveryFunctional, /assert_research_tools_journey/);
  assert.match(capabilityDiscoveryFunctional, /data-more-tools-region/);
  assert.match(capabilityDiscoveryFunctional, /research-task-entrances/);
});

test("browser case counts the research navigation against the census and checks addresses unconditionally", () => {
  // The staged hydration case compares rendered (id, href) pairs against the
  // shared census projection and the live journey compares the complete
  // ordered id set. Neither may fall back to a floor of one, and the on-site
  // address check may not sit behind a rendered-count conditional. Both wait
  // for the client More tools region so edge first paint cannot satisfy the
  // census with a comparative-less navigation.
  assert.match(functional, /research_navigation_census/);
  assert.match(functional, /must match the capability census exactly/);
  assert.match(functional, /data-more-tools-region/);
  assert.match(functional, /#ncopy/);
  assert.doesNotMatch(functional, /research\.count\(\) >= 1/);
  assert.match(capabilityDiscoveryFunctional, /matches the capability census/);
  assert.match(capabilityDiscoveryFunctional, /data-more-tools-region/);
  assert.doesNotMatch(capabilityDiscoveryFunctional, /research\.count\(\) >= 1/);
  assert.doesNotMatch(capabilityDiscoveryFunctional, /if research\.count\(\):/);
  assert.match(functional, /stay on-site/);
  assert.match(capabilityDiscoveryFunctional, /stay on-site/);
});

test("research-tools census comparison runs as a fixture self-test, not source text alone", () => {
  // The source-text tripwires above can be defeated by rewriting the same
  // hole in different syntax. The browser case now routes its comparison
  // through a shared named-defects helper, and this runs that helper's own
  // fixture self-test so each failure shape — a navigation that rendered
  // nothing, dropped a family, added an uncatalogued one, drifted an address
  // or an order, left the site, or lost an entrance's scope — fails
  // behaviorally. Every date routes through the shared test clock day the
  // census itself reads.
  const result = spawnSync(
    "python3",
    ["test/functional/resident_document_presentation.py", "--case", "research-tools", "--self-test"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK research-tools census-comparison self-test/);
  assert.match(functional, /def research_navigation_defects\(/);
  assert.match(functional, /research-navigation-empty/);
  assert.match(functional, /research-navigation-dropped:/);
  assert.match(functional, /research-navigation-uncatalogued:/);
  assert.match(functional, /research-navigation-off-site:/);
});

test("browser case preserves research entrance scope by value through the shared test clock", () => {
  // Census expectations derive from the shared discovery module and identity
  // resolver; the only date the browser case touches is the shared test clock
  // day, read through the helper with no shift applied.
  assert.match(functional, /test_clock\.mjs/);
  assert.match(functional, /clock_today/);
  assert.match(functional, /ap_agency=/);
  assert.match(functional, /as_of/);

  const withoutClaim = projectResearchTools({
    surface: "notice",
    evidencePath: "/agencies/parks-and-recreation/",
    asOfSupported: true,
    asOfPath: "/agencies/parks-and-recreation/",
    comparativeAgency: "Department of Parks and Recreation",
  });
  assert.equal(withoutClaim.eligible.some((tool) => tool.id === "evidence"), false);
  const withClaim = projectResearchTools({
    surface: "notice",
    evidencePath: "/agencies/parks-and-recreation/",
    evidenceClaimId: "contracts:contract:CT1-846-1",
  });
  assert.equal(
    withClaim.eligible.find((tool) => tool.id === "evidence")?.href,
    "/agencies/parks-and-recreation/?claim=contracts%3Acontract%3ACT1-846-1#claim-contracts%3Acontract%3ACT1-846-1",
  );
});

test("comparative evidence and as-of entrances preserve scope by exact value", () => {
  // Named boundary assertion: population and measure stay on the comparative
  // address, relation identity stays on the evidence address, and only a
  // supported day may appear on the as-of address. Absence yields null rather
  // than an empty shell or bare hidden #edge-provenance fragment.
  assert.equal(
    comparativeAnalysisHref({
      agency: "Department of Parks and Recreation",
      fiscalYear: 2026,
      measure: "current",
    }),
    "/browse/contracts/?mode=award&ap_agency=Department+of+Parks+and+Recreation&ap_fy=2026&ap_measure=current",
  );
  assert.equal(
    evidenceContextHref({
      path: "/agencies/parks-and-recreation/",
      claimId: "claim-1",
    }),
    "/agencies/parks-and-recreation/?claim=claim-1#claim-claim-1",
  );
  assert.equal(
    evidenceContextHref({ path: "/agencies/parks-and-recreation/" }),
    null,
  );
  assert.equal(
    asOfContextHref({ path: "/agencies/parks-and-recreation/", asOfDay: "2026-01-15" }),
    "/agencies/parks-and-recreation/?as_of=2026-01-15",
  );
  assert.equal(asOfContextHref({ path: "/agencies/parks-and-recreation/", asOfDay: "15 Jan 2026" }), null);
  assert.equal(comparativeAnalysisHref({ measure: "current" }), null);
  assert.equal(evidenceContextHref({ claimId: "claim-1" }), null);
});

test("a consolidated record region carries every utility and research link in one disclosure", async () => {
  const { renderEligibleRecordTools } = await import("../site/research_discovery.mjs");
  const html = renderEligibleRecordTools({
    surface: "notice",
    evidencePath: "/agencies/housing-authority/",
    evidenceClaimId: "contracts:contract:CT1-996-1",
    comparativeAgency: "Housing Authority",
    handlers: { share: true, collection: true, export: true, print: true },
    consolidated: true,
    primaryHtml: `<button id="dcopy">Copy notice link</button>`,
    moreToolsHtml: `<button id="dxlsx">Export Excel</button>`,
    moreToolsId: "notice-detail-more-tools",
    translate: (_key, fallback) => fallback,
  });
  assert.equal((html.match(/<summary[^>]*>/g) || []).length, 1, "one disclosure");
  assert.equal((html.match(/More tools/g) || []).length, 1);
  const open = html.indexOf('id="notice-detail-more-tools"');
  assert.ok(html.indexOf('id="dcopy"') < open, "the primary action stays visible");
  for (const inside of ['id="dxlsx"', 'data-research-tool="evidence"', 'data-research-tool="asOf"']) {
    assert.ok(html.indexOf(inside) > open, `${inside} sits inside the disclosure`);
  }
});
