import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { primaryDocumentOutputs } from "../tools/build_primary_documents.mjs";
import { OVERSIGHT_FINDING_PAGES_PATH } from "../tools/build_oversight_page.mjs";
import { ROUTE_INVENTORY } from "../tools/pages_route_parity.mjs";
import { capitalProjectIndex } from "../capabilities/capital_projects.mjs";
import { renderCapitalProjectSearch } from "../site/capital_project_page.mjs";
import { capitalProjectFiles } from "../worker/test/capital_projects_fixture.mjs";
import { mtaContractIndex } from "../capabilities/mta_contracts.mjs";
import { renderMtaContractSearch } from "../site/mta_contract_page.mjs";
import { MTA_CONTRACTS_SLICE } from "../worker/test/mta_contracts_fixture.mjs";
import { renderLeadsFrontPage } from "../site/leads_page.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { renderLeadMethodPage } from "../site/lead_method_page.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PLACEHOLDER = /__[A-Za-z0-9_]+__/;

test("every HTML route is placeholder-free after the production asset stamping step", (t) => {
  // Build only the HTML and translation assets needed by this contract; never copy
  // warehouse products or reach a publisher during the unit family.
  const artifact = mkdtempSync(join(tmpdir(), "served-route-html-"));
  t.after(() => rmSync(artifact, { recursive: true, force: true }));
  const generated = new Map(primaryDocumentOutputs());
  // The edge serves each finding page from one published file, so no HTML file
  // exists for it. Its built document is held to the same contract.
  const findings = JSON.parse(readFileSync(join(ROOT, OVERSIGHT_FINDING_PAGES_PATH), "utf8")).pages;
  for (const [slug, page] of Object.entries(findings)) {
    generated.set(join(ROOT, `site/oversight/${slug}/index.html`), page.html);
  }
  // The edge makes the capital project search from the published list of names.
  generated.set(join(ROOT, "site/capital-projects/index.html"), renderCapitalProjectSearch(capitalProjectIndex(capitalProjectFiles()["capital-project-history/names.json"])));
  // The MTA contract search is made the same way, from the State's yearly list.
  generated.set(join(ROOT, "site/mta-contracts/index.html"), renderMtaContractSearch(mtaContractIndex(MTA_CONTRACTS_SLICE.list, MTA_CONTRACTS_SLICE.companies)));
  // The Leads front page and individual lead pages are made from the committed lead file.
  const leadsDoc = JSON.parse(readFileSync(join(ROOT, "site/data/leads.json"), "utf8"));
  generated.set(join(ROOT, "site/leads/index.html"), renderLeadsFrontPage(leadsDoc));
  for (const slug of Object.keys(leadsDoc.leads)) {
    generated.set(join(ROOT, `site/leads/${slug}`), renderLeadDetailPage(leadsDoc, slug));
  }
  // The method cards page is made the same way, from the committed cards and the lead file.
  const methodCards = JSON.parse(readFileSync(join(ROOT, "site/data/lead_method_cards.json"), "utf8"));
  generated.set(join(ROOT, "site/leads/method/index.html"), renderLeadMethodPage(leadsDoc, methodCards));
  // Organization pages served outside this repository stay in the inventory so
  // production can still be checked, but this build does not contain their files.
  for (const route of ROUTE_INVENTORY.filter((entry) => entry.kind === "html" && entry.externalSameOrigin !== true)) {
    const path = route.path.endsWith("/") ? `${route.path}index.html` : route.path;
    const source = join(ROOT, "site", path);
    const html = generated.get(source) ?? readFileSync(source, "utf8");
    const destination = join(artifact, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, html);
  }
  cpSync(join(ROOT, "site/i18n.js"), join(artifact, "i18n.js"));
  cpSync(join(ROOT, "site/i18n/lang"), join(artifact, "i18n/lang"), { recursive: true });
  execFileSync("python3", [join(ROOT, "tools/stamp_i18n_assets.py"), "--site-root", artifact, "--stamp"]);
  execFileSync("python3", [join(ROOT, "tools/stamp_i18n_assets.py"), "--site-root", artifact, "--verify-built"]);
  for (const route of ROUTE_INVENTORY.filter((entry) => entry.kind === "html" && entry.externalSameOrigin !== true)) {
    const path = route.path.endsWith("/") ? `${route.path}index.html` : route.path;
    assert.equal(readFileSync(join(artifact, path), "utf8").match(PLACEHOLDER), null, route.path);
  }
});
