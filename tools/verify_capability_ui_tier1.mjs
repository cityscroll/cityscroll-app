#!/usr/bin/env node
/**
 * Pure-Node Tier 1 semantic, parity, and hygiene verifier for Capability-Driven
 * UI views (cs-cap-ui-01).
 *
 * ZERO Chromium, ZERO Playwright, runs in < 1 second so parallel workers never
 * contend for browser headroom. Verifies:
 *   1. HTML payload budget (<= 35 KB default)
 *   2. 1:1 parity across capability JSON, semantic XML, and rendered SSR HTML
 *   3. Zero overloaded `◆` glyphs in visible text
 *   4. Zero literal HTML tags (`&lt;p&gt;`, `&lt;br&gt;`, etc.) in visible text
 *   5. Zero raw ISO-8601 `.000` timestamps (`2026-12-02T10:00:00.000`)
 *   6. Zero half-cent currency (`$253,549.7` — ignores `$150.8K`)
 *   7. Zero jammed stage counts (`All stages81`, `OTHER RULE NOTICES88`) or `210202702CSInspect`
 *   8. Zero empty `.traversal-path-head` bars (`<ol></ol>`)
 *   9. Zero browser-side `data.cityofnewyork.us/resource/` or `workers.dev` URLs
 *  10. Zero clipping `white-space: nowrap; overflow: hidden` rules in `site/capability-ui.css`
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractCapabilityParityTokens,
  serializeCapabilityXml,
} from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "../site/capability_ui_shell.mjs";

export const DEFAULT_MAX_HTML_BYTES = 35 * 1024;
// A list drawn with the shared record card (site/record_card.mjs) gives every
// row a kind chip, a deadline pill and an explicit primary action. Those rows
// measured 34.7–36.9 KB on their fullest committed pages, so card lists get
// this ceiling; every other route keeps the default.
export const RECORD_CARD_LIST_MAX_HTML_BYTES = 40 * 1024;

const LEAK_RULES = Object.freeze([
  ["overloaded_diamond", /◆/],
  ["raw_escaped_html_tag", /&lt;\/?(?:p|div|br|span|ul|li|strong)\b/i],
  ["raw_iso_millis", /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\b/],
  ["half_cent_currency", /\$\d[\d,]*\.\d(?![\dKMBkmb])/],
  ["jammed_stage_count", /\b(?:All stages|Scheduled|Agenda|Held|Outcomes|Notice|Anticipated|Proposal|Public process|Adoption|Effective|OTHER RULE NOTICES)\d+\b/],
  ["jammed_inspect", /\b\d{9}[A-Z]{1,2}Inspect\b/],
]);

function stripChromeScriptsAndStyles(html) {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}

function visibleTextFromHtml(html) {
  const cleaned = stripChromeScriptsAndStyles(html);
  // Keep escaped entities intact for raw_escaped_html_tag detection while stripping actual tags.
  return cleaned
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeBasicEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

/**
 * Audit a single rendered SSR HTML document against Tier 1 invariants.
 */
export function auditCapabilityHtml(html, {
  route = "/",
  maxBytes = DEFAULT_MAX_HTML_BYTES,
  requireShellMarker = false,
} = {}) {
  const source = String(html || "");
  const bytes = Buffer.byteLength(source, "utf8");
  const failures = [];

  if (bytes > maxBytes) {
    failures.push(`[${route}] HTML payload ${bytes}B exceeds ${maxBytes}B budget`);
  }
  if (requireShellMarker && !source.includes('data-capability-ui-shell="cityscroll.capability_ui_shell.v1"')) {
    failures.push(`[${route}] missing data-capability-ui-shell marker`);
  }
  if (/traversal-path-head[\s\S]{0,200}<ol>\s*<\/ol>/i.test(source)) {
    failures.push(`[${route}] empty traversal-path-head (<ol></ol>) rendered`);
  }
  if (/data\.cityofnewyork\.us\/resource\//i.test(source)) {
    failures.push(`[${route}] direct client Socrata URL found in HTML/scripts`);
  }
  if (/\.workers\.dev\b/i.test(source)) {
    failures.push(`[${route}] legacy workers.dev URL found in HTML/scripts`);
  }

  const visible = visibleTextFromHtml(source);
  for (const [name, pattern] of LEAK_RULES) {
    const m = visible.match(pattern);
    if (m) {
      failures.push(`[${route}] leak ${name}: ${JSON.stringify(m[0])}`);
    }
  }

  return { route, bytes, ok: failures.length === 0, failures };
}

/**
 * Prove 1:1 semantic parity between capability JSON, semantic XML, and SSR HTML.
 */
export function assertCapabilityParity({
  route = "/",
  capabilityRef,
  capabilityPayload,
  html,
  xml = null,
} = {}) {
  const renderedXml = xml ?? serializeCapabilityXml(capabilityRef, capabilityPayload, { route });
  const tokens = extractCapabilityParityTokens(capabilityPayload);
  const decodedHtml = decodeBasicEntities(visibleTextFromHtml(html));
  const rawHtml = decodeBasicEntities(String(html || ""));
  const decodedXml = decodeBasicEntities(renderedXml);
  const failures = [];

  for (const id of tokens.ids) {
    if (!decodedXml.includes(id)) {
      failures.push(`[${route}] XML missing capability id ${JSON.stringify(id)}`);
    }
    if (!rawHtml.includes(id)) {
      failures.push(`[${route}] SSR HTML missing capability id ${JSON.stringify(id)}`);
    }
  }
  for (const title of tokens.titles) {
    if (!decodedXml.includes(title)) {
      failures.push(`[${route}] XML missing capability title ${JSON.stringify(title)}`);
    }
    if (!decodedHtml.includes(title)) {
      failures.push(`[${route}] SSR HTML missing capability title ${JSON.stringify(title)}`);
    }
  }
  for (const [k, v] of Object.entries(tokens.counts)) {
    const plain = String(v);
    const formatted = v.toLocaleString("en-US");
    if (!decodedXml.includes(plain)) {
      failures.push(`[${route}] XML missing count ${k}=${plain}`);
    }
    if (!decodedHtml.includes(plain) && !decodedHtml.includes(formatted)) {
      failures.push(`[${route}] SSR HTML missing count ${k}=${plain}`);
    }
  }

  return { route, ok: failures.length === 0, tokens, failures };
}

/**
 * Verify `site/capability-ui.css` contains no horizontal pill/heading clipping
 * anti-patterns (`white-space: nowrap` paired with `overflow: hidden`).
 */
export function auditCapabilityCss(cssText, pathLabel = "site/capability-ui.css") {
  const failures = [];
  const stripped = String(cssText || "").replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = stripped.split("}");
  for (const block of blocks) {
    const hasNowrap = /white-space\s*:\s*nowrap/i.test(block);
    const hasOverflowHidden = /overflow(?:-x)?\s*:\s*hidden/i.test(block);
    if (hasNowrap && hasOverflowHidden) {
      const selector = block.split("{")[0].trim().slice(0, 80);
      failures.push(`[${pathLabel}] clipping pattern (nowrap + overflow:hidden) in selector ${JSON.stringify(selector)}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Built-in positive + negative self-test verifying every Tier 1 failure class
 * actually triggers when broken and passes when clean.
 */
export function runSelfTest(repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))) {
  const samplePayload = {
    schema: "cityscroll.contracts_browse.v1",
    total_count: 36,
    items: [
      {
        id: "20261014020",
        display_title: "Replacement of Multi-Rake Climber Screen & Degritting System",
        agency: "Environmental Protection",
      },
    ],
  };

  const goodHtml = renderCapabilityPageShell({
    route: "/browse/contracts/",
    title: "Contracts",
    capabilityRef: "contracts.browse@1",
    activeTab: "contracts",
    tabCounts: { contracts: 36, rules: 88, meetings: 937 },
    xmlHref: "/browse/contracts/?format=xml",
    bodyHtml: `<h1>Contracts</h1><p>36 open solicitations</p><ul class="cap-list"><li class="cap-row" data-id="20261014020"><h2 class="cap-row-title">Replacement of Multi-Rake Climber Screen &amp; Degritting System</h2><p class="cap-row-meta">Environmental Protection · Dec 2, 2026</p></li></ul>`,
  });

  const cleanAudit = auditCapabilityHtml(goodHtml, { route: "/browse/contracts/", requireShellMarker: true });
  const cleanParity = assertCapabilityParity({
    route: "/browse/contracts/",
    capabilityRef: "contracts.browse@1",
    capabilityPayload: samplePayload,
    html: goodHtml,
  });
  const cssText = readFileSync(resolve(repoRoot, "site/capability-ui.css"), "utf8");
  const cssAudit = auditCapabilityCss(cssText);

  const errors = [...cleanAudit.failures, ...cleanParity.failures, ...cssAudit.failures];

  // Negative regression matrix: every single leak class MUST fail cleanly.
  const badCases = [
    ["overloaded_diamond", goodHtml.replace("Environmental Protection", "◆ Environmental Protection")],
    ["raw_escaped_html_tag", goodHtml.replace("Dec 2, 2026", "&lt;p&gt;Scope text&lt;/p&gt;")],
    ["raw_iso_millis", goodHtml.replace("Dec 2, 2026", "2026-12-02T10:00:00.000")],
    ["half_cent_currency", goodHtml.replace("Dec 2, 2026", "$253,549.7")],
    ["jammed_stage_count", goodHtml.replace("36 open solicitations", "All stages81")],
    ["jammed_inspect", goodHtml.replace("Dec 2, 2026", "210202702CSInspect")],
    ["empty_traversal", goodHtml.replace("<main", '<div class="traversal-path-head"><ol></ol></div><main')],
    ["socrata_url", goodHtml.replace("</body>", '<script>fetch("https://data.cityofnewyork.us/resource/dg92-zbpx.json")</script></body>')],
    ["workers_dev_url", goodHtml.replace("</body>", '<script>fetch("https://cityscroll-worker.crol-worker.workers.dev/vendor-profile")</script></body>')],
    ["budget_exceeded", goodHtml + " ".repeat(DEFAULT_MAX_HTML_BYTES + 100)],
  ];

  for (const [label, brokenHtml] of badCases) {
    const res = auditCapabilityHtml(brokenHtml, { route: `/bad/${label}` });
    if (res.ok) {
      errors.push(`self-test negative case ${label} unexpectedly passed!`);
    }
  }

  // Ensure abbreviated $150.8K is NOT a false positive for half_cent_currency.
  const abbrAudit = auditCapabilityHtml(goodHtml.replace("Dec 2, 2026", "$150.8K"), { route: "/abbr" });
  if (!abbrAudit.ok) {
    errors.push(`self-test false positive on $150.8K: ${abbrAudit.failures.join("; ")}`);
  }

  // Ensure missing parity token fails cleanly.
  const brokenParity = assertCapabilityParity({
    route: "/bad/parity",
    capabilityRef: "contracts.browse@1",
    capabilityPayload: samplePayload,
    html: goodHtml.replace("Replacement of Multi-Rake Climber Screen &amp; Degritting System", "Other Title"),
  });
  if (brokenParity.ok) {
    errors.push("self-test parity mismatch unexpectedly passed!");
  }

  return {
    ok: errors.length === 0,
    shell_bytes: Buffer.byteLength(goodHtml, "utf8"),
    negative_cases_verified: badCases.length + 1,
    errors,
  };
}

async function main(argv) {
  if (argv.includes("--self-test")) {
    const res = runSelfTest();
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (argv.includes("--all")) {
    const { verifyAllCapabilityRoutes } = await import("./capability_ui_route_matrix.mjs");
    const res = await verifyAllCapabilityRoutes({ assertCapabilityParity, auditCapabilityHtml, DEFAULT_MAX_HTML_BYTES, RECORD_CARD_LIST_MAX_HTML_BYTES });
    const failures = res.routes.flatMap((route) => route.failures);
    if (argv.includes("--json")) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const route of res.routes) {
        console.log(`${route.ok ? "ok  " : "FAIL"} ${String(route.status).padEnd(3)} ${String(route.bytes).padStart(6)}B  ${route.route}${route.capability ? `  [${route.capability}]` : ""}`);
      }
      for (const retained of res.retained) console.log(`kept ${retained.route}: ${retained.reason}`);
      for (const failure of failures) console.error(failure);
      console.log(`${res.routes.length} routes, ${failures.length} failures, ${res.elapsed_ms} ms, network reads: 0, browser: none`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  const baseIdx = argv.indexOf("--base");
  const routesIdx = argv.indexOf("--routes");
  if (baseIdx === -1 || routesIdx === -1) {
    console.error("Usage: node tools/verify_capability_ui_tier1.mjs --self-test | --all [--json] | --base <url> --routes <r1> [r2...]");
    process.exit(2);
  }
  const base = argv[baseIdx + 1].replace(/\/$/, "");
  const routes = [];
  for (let i = routesIdx + 1; i < argv.length && !argv[i].startsWith("--"); i++) {
    routes.push(argv[i]);
  }
  const results = [];
  let failed = false;
  for (const route of routes) {
    const resp = await fetch(`${base}${route}`);
    const html = await resp.text();
    const audit = auditCapabilityHtml(html, { route });
    if (!resp.ok) {
      audit.ok = false;
      audit.failures.unshift(`[${route}] HTTP ${resp.status}`);
    }
    if (!audit.ok) failed = true;
    results.push(audit);
  }
  console.log(JSON.stringify({ base, routes: results, ok: !failed }, null, 2));
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main(process.argv.slice(2));
}
