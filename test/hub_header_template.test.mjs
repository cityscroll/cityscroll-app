// One header on every hub page, and one language control in every footer.
//
// The pages come from many renderers: the application shell, static builders, the
// edge, and the Worker. This reads what each one actually emits and compares the
// headers as text, so a renderer that grows its own header fails here by name.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { capitalProjectIndex, capitalProjectView } from "../capabilities/capital_projects.mjs";
import { mtaContractIndex, mtaEntryView } from "../capabilities/mta_contracts.mjs";
import { buildAgencyConstellationView, renderAgencyConstellationDocument } from "../site/agency_constellation.mjs";
import { renderCapabilityPageShell } from "../site/capability_ui_shell.mjs";
import { renderCapitalProjectPage, renderCapitalProjectSearch } from "../site/capital_project_page.mjs";
import * as chrome from "../site/civic_document_chrome.mjs";
import { renderLeadsFrontPage } from "../site/leads_page.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { renderMtaContractPage, renderMtaContractSearch } from "../site/mta_contract_page.mjs";
import { renderNoticeDocument } from "../site/pages_edge.mjs";
import { SELECTABLE_LANGS } from "../site/route_migration.mjs";
import { OVERSIGHT_FINDING_PAGES_PATH } from "../tools/build_oversight_page.mjs";
import { primaryDocumentOutputs } from "../tools/build_primary_documents.mjs";
import { handleAccountPage } from "../worker/src/account-page.mjs";
import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import { capitalProjectFiles, capitalProjectsDataPlane } from "../worker/test/capital_projects_fixture.mjs";
import { MTA_CONTRACTS_SLICE, mtaContractsDataPlane } from "../worker/test/mta_contracts_fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const built = new Map(primaryDocumentOutputs().map(([path, body]) => [path.replace(/\\/g, "/"), body]));
const builtDocument = (route) => {
  const key = [...built.keys()].find((path) => path.endsWith(`/site${route}index.html`));
  assert.ok(key, `${route} is a build output`);
  return built.get(key);
};
const account = async (path) => (await handleAccountPage(
  new Request(`https://cityscroll.org${path}`), { CITYSCROLL_ACCOUNTS_ENABLED: "true" }, path,
)).text();

const listShell = {
  title: "Contracts", heading: "Contracts", activeNav: "browse", bodyHtml: "<p>Records</p>",
  canonicalHref: "https://cityscroll.org/browse/contracts/",
};

const capitalFiles = capitalProjectFiles();
const capitalRecord = await (await handleDataPlaneRequest(
  new Request("https://api.cityscroll.org/data/capital-project-history/RED-366.json"),
  capitalProjectsDataPlane(),
)).json();
const mtaRecord = await (await handleDataPlaneRequest(
  new Request("https://api.cityscroll.org/data/mta-yearly-contracts/14-MNT-2932.json"),
  mtaContractsDataPlane(),
)).json();
const oversightFindings = JSON.parse(read(OVERSIGHT_FINDING_PAGES_PATH)).pages;

const leadsDocument = JSON.parse(read("site/data/leads.json"));

// Route, document, and how many languages that document can really be read in.
const PAGES = [
  ["/leads/", renderLeadsFrontPage(leadsDocument), 1],
  ["/leads/comment-under-7-days", renderLeadDetailPage(leadsDocument, "comment-under-7-days"), 1],
  ["/leads/retroactive-registration", renderLeadDetailPage(leadsDocument, "retroactive-registration"), 1],
  ["/now/", builtDocument("/now/"), 11],
  ["/browse/", builtDocument("/browse/"), 11],
  ["/browse/contracts/", builtDocument("/browse/contracts/"), 11],
  ["/browse/documents/", builtDocument("/browse/documents/"), 11],
  ["/browse/contracts/ (edge)", renderCapabilityPageShell(listShell), 1],
  ["/search/", builtDocument("/search/"), 1],
  ["/near-you/", read("site/near-you/index.html"), 1],
  ["/near-you/borough/queens/", read("site/near-you/borough/queens/index.html"), 1],
  ["/following/", read("site/following/index.html"), 11],
  ["/guide/", read("site/guide/index.html"), 11],
  ["/exams/", read("site/exams/7067/index.html"), 1],
  ["/oversight/registered-value-growth/", oversightFindings["registered-value-growth"].html, 1],
  ["/capital-projects/", renderCapitalProjectSearch(capitalProjectIndex(capitalFiles["capital-project-history/names.json"])), 1],
  ["/capital-projects/RED-366/", renderCapitalProjectPage(capitalProjectView(capitalRecord, { record: { url: "https://api.cityscroll.org/data/capital-project-history/RED-366.json", sha256: "a".repeat(64) } })), 1],
  ["/mta-contracts/", renderMtaContractSearch(mtaContractIndex(MTA_CONTRACTS_SLICE.list, MTA_CONTRACTS_SLICE.companies)), 1],
  ["/mta-contracts/14-MNT-2932/", renderMtaContractPage(mtaEntryView(mtaRecord, { record: { url: "https://api.cityscroll.org/data/mta-yearly-contracts/14-MNT-2932.json", sha256: "a".repeat(64) } })), 1],
  ["/notices/", renderNoticeDocument({ title: "Notice", canonical: "/notices/1/", id: "1", bodyHtml: "<h1>Notice</h1>" }), 1],
  ["/agencies/", renderAgencyConstellationDocument(buildAgencyConstellationView("aging")), 1],
  ["/account", await account("/account"), 1],
  ["/account/confirm", await account("/account/confirm"), 1],
];

const headers = (html) => html.match(/<header class="(?:document-mast|masthead)\b[\s\S]*?<\/header>/g) || [];

/** Only what is allowed to differ: the current page, a place carried along, the surface class, the origin. */
function normalized(header) {
  return header
    .replaceAll(' aria-current="page"', "")
    .replace(/<header class="document-mast[^"]*"/, '<header class="document-mast"')
    .replace(/href="(?:https:\/\/cityscroll\.org)?(\/[^"?]*)(?:\?[^"]*)?"/g, 'href="$1"');
}

const EXPECTED = normalized(chrome.renderCivicDocumentMast({}));

for (const [route, html, languages] of PAGES) {
  test(`${route} carries the standard hub header, once`, () => {
    const found = headers(html);
    assert.equal(found.length, 1, "exactly one page header");
    assert.equal(normalized(found[0]), EXPECTED);
  });

  test(`${route} has one language control, in the footer`, () => {
    const footer = html.slice(html.lastIndexOf("<footer"), html.lastIndexOf("</footer>"));
    const controls = (part) => part.match(/data-document-language=|id="langSelect"[^>]*class="lang-select"|class="lang-switcher"|class="guide-languages" aria-label/g) || [];
    assert.equal(controls(html).length, 1, "one control on the page");
    assert.equal(controls(footer).length, 1, "and it is in the footer");
    assert.doesNotMatch(headers(html).join(""), /<select|language/i);
    if (languages === 1) {
      assert.match(footer, />Language: English<\/p>/);
      assert.doesNotMatch(footer, /<select/);
    } else {
      assert.match(footer, /<label for="langSelect"[^>]*>Language<\/label> <select id="langSelect"/);
      assert.equal((footer.match(/<option /g) || []).length, languages);
    }
  });
}

test("the old masthead is gone from Now", () => {
  assert.doesNotMatch(builtDocument("/now/"), /class="masthead"|home-local-entry|now-entry-row|browse-child-nav/);
});

test("the header opens the hub on Leads, and Search is the last entry and marks itself", () => {
  const mast = chrome.renderCivicDocumentMast({ current: "search" });
  assert.match(mast, /<a class="document-brand brand-lockup home" href="\/leads\/" aria-label="CityScroll Data Hub"/);
  assert.match(mast, /<a aria-current="page" href="\/search\/" class="document-nav-search"><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg><span[^>]*>Search<\/span><\/a><\/nav>/);
  assert.equal((mast.match(/aria-current/g) || []).length, 1);
  const elsewhere = chrome.renderCivicDocumentMast({ siteBase: "https://cityscroll.org" });
  assert.deepEqual([...elsewhere.matchAll(/href="([^"]*)"/g)].map((match) => match[1]),
    ["leads", "leads", "now", "near-you", "following", "browse", "search"].map((route) => `https://cityscroll.org/${route}/`));
  assert.match(headers(builtDocument("/search/"))[0], /aria-current="page" href="\/search\/"/);
});

test("no page offers a language it cannot show, and the footer list matches the catalog", () => {
  const sandbox = { window: {}, document: { addEventListener() {}, documentElement: {}, querySelectorAll: () => [] }, localStorage: { getItem: () => null }, location: { search: "", href: "https://cityscroll.org/" }, navigator: {} };
  Object.assign(sandbox.window, sandbox);
  vm.runInNewContext(`${read("site/i18n.js")};window.__meta=typeof LANG_META==="object"?LANG_META:window.LANG_META;`, sandbox);
  const meta = sandbox.window.__meta;
  assert.deepEqual([...chrome.ALL_DOCUMENT_LANGUAGES].sort(), [...SELECTABLE_LANGS].sort());
  for (const { code, label, dir = "ltr" } of chrome.DOCUMENT_LANGUAGES) {
    assert.equal(meta[code].label, label, code);
    assert.equal(meta[code].dir, dir, code);
  }
  const two = chrome.renderDocumentLanguage({ languages: ["en", "es"], current: "es" });
  assert.deepEqual([...two.matchAll(/value="([^"]+)"/g)].map((match) => match[1]), ["en", "es"]);
  assert.match(two, /value="es" lang="es" selected/);
});

test("every header and footer label has a translation in every language", () => {
  const keys = new Set([...`${chrome.renderCivicDocumentMast({})}${chrome.renderDocumentLanguage({ languages: ["en", "es"] })}`
    .matchAll(/data-i18n(?:-aria)?="([^"]+)"/g)].map((match) => match[1]));
  assert.ok(keys.has("brand_hub_aria") && keys.has("search_label") && keys.has("lang_switcher_label"));
  for (const code of chrome.ALL_DOCUMENT_LANGUAGES.filter((lang) => lang !== "en")) {
    const catalog = read(`site/i18n/lang/${code}.js`);
    for (const key of keys) assert.match(catalog, new RegExp(`["']?${key}["']?:\\s*"[^"]+"`), `${code} ${key}`);
  }
  const spanish = headers(read("site/guide/es/index.html"))[0];
  assert.doesNotMatch(spanish, />Search<|>Records<|>Leads<|>Browse<|"CityScroll Data Hub"/);
  assert.match(read("site/guide/es/index.html"), /<label for="langSelect"[^>]*>Idioma<\/label>/);
});
