import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CAPABILITY_UI_SHELL_SCHEMA,
  renderCapabilityHubTabs,
  renderCapabilityPageShell,
} from "../site/capability_ui_shell.mjs";
import {
  auditCapabilityCss,
  auditCapabilityHtml,
  runSelfTest,
} from "../tools/verify_capability_ui_tier1.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("renderCapabilityPageShell stays <= 4 KB overhead with slim masthead and XML discovery", () => {
  const shellHtml = renderCapabilityPageShell({
    route: "/browse/contracts/",
    title: "Contracts",
    description: "Open NYC solicitations and registered contracts.",
    capabilityRef: "contracts.browse@1",
    activeTab: "contracts",
    tabCounts: { contracts: 36, rules: 88, meetings: 937, exams: 58 },
    xmlHref: "/browse/contracts/?format=xml",
    bodyHtml: "",
  });

  const bytes = Buffer.byteLength(shellHtml, "utf8");
  assert.ok(bytes <= 4096, `expected shell <= 4096B, got ${bytes}B`);
  assert.match(shellHtml, new RegExp(`data-capability-ui-shell="${CAPABILITY_UI_SHELL_SCHEMA}"`));
  assert.match(shellHtml, /<link rel="alternate" type="application\/xml"[^>]+href="\/browse\/contracts\/\?format=xml"/);
  assert.match(shellHtml, /href="\/capability-ui\.css"/);
  assert.doesNotMatch(shellHtml, /LOCAL MEETINGS|What's near you\?|traversal-path-head|◆/);

  const audit = auditCapabilityHtml(shellHtml, { route: "/browse/contracts/", requireShellMarker: true });
  assert.equal(audit.ok, true, audit.failures.join("; "));
});

test("renderCapabilityPageShell renders configured external return pill when matching ?from= is set", () => {
  const html = renderCapabilityPageShell({
    route: "/vendors/abm-industry-groups/",
    title: "ABM Industry Groups LLC",
    capabilityRef: "entity.dossier.get@1",
    currentHref: "https://cityscroll.org/vendors/abm-industry-groups/?from=partner",
    fallbackBackHref: "/browse/contracts/",
    fallbackBackLabel: "Back to contracts",
    externalBridge: {
      label: "Partner Tool",
      basePath: "/partner/",
      returnFromParam: "partner",
      returnLabel: "← Return to Partner Tool",
    },
    bodyHtml: "<h1>ABM Industry Groups LLC</h1>",
  });
  assert.match(html, /href="\/partner\/"/);
  assert.match(html, /Return to Partner Tool/);
  assert.doesNotMatch(html, /Back to contracts/);
});

test("renderCapabilityHubTabs keeps explicit space between label and count pill", () => {
  const tabs = renderCapabilityHubTabs({ activeTab: "rules", counts: { rules: 88, meetings: 937 } });
  assert.match(tabs, /Rules <span class="cap-tab-count">88<\/span>/);
  assert.match(tabs, /Meetings <span class="cap-tab-count">937<\/span>/);
  assert.doesNotMatch(tabs, /Rules88|Meetings937/);
});

test("site/capability-ui.css obeys anti-clipping CSS contract and shell has zero forbidden imports", () => {
  const css = readFileSync(resolve(ROOT, "site/capability-ui.css"), "utf8");
  const cssRes = auditCapabilityCss(css);
  assert.equal(cssRes.ok, true, cssRes.failures.join("; "));

  const shellSrc = readFileSync(resolve(ROOT, "site/capability_ui_shell.mjs"), "utf8");
  const projSrc = readFileSync(resolve(ROOT, "capabilities/semantic_view_projection.mjs"), "utf8");
  const verifierSrc = readFileSync(resolve(ROOT, "tools/verify_capability_ui_tier1.mjs"), "utf8");
  for (const [name, src] of [["shell", shellSrc], ["projection", projSrc], ["verifier", verifierSrc]]) {
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(codeOnly, /cityscroll-product/, `${name} must not import cityscroll-product`);
    assert.doesNotMatch(codeOnly, /site\/app\/core\.mjs|index\.html/, `${name} must not import legacy SPA`);
    assert.doesNotMatch(codeOnly, /playwright|puppeteer/i, `${name} must stay zero-browser pure Node`);
  }
});

test("verify_capability_ui_tier1 self-test passes positive and rejects all negative leak classes", () => {
  const res = runSelfTest(ROOT);
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.ok(res.negative_cases_verified >= 11);
});
