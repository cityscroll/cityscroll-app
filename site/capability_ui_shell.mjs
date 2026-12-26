/**
 * Shared thin SSR shell for Capability-Driven UI views (cs-cap-ui-01).
 *
 * Every migrated browse and entity route renders its data directly from a
 * registered `capabilities/*.mjs` output inside this <= 4 KB semantic HTML5
 * shell: slim masthead, optional wrapping record-type tab bar, optional
 * external-product return pill when configured, native XML `<link
 * rel="alternate">` discovery, and zero legacy SPA monolith chrome.
 */

import {
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderDocumentContextBack,
  renderNodeFooter,
} from "./civic_document_chrome.mjs";
import { externalReturnSpec } from "./external_bridge.mjs";

export const CAPABILITY_UI_SHELL_SCHEMA = "cityscroll.capability_ui_shell.v1";

export const CAPABILITY_HUB_TABS = Object.freeze([
  Object.freeze({ id: "contracts", label: "Contracts", href: "/browse/contracts/" }),
  Object.freeze({ id: "people", label: "People & agencies", href: "/agencies/" }),
  Object.freeze({ id: "land", label: "Land", href: "/browse/land/" }),
  Object.freeze({ id: "rules", label: "Rules", href: "/browse/rules/" }),
  Object.freeze({ id: "meetings", label: "Meetings", href: "/browse/meetings/" }),
  Object.freeze({ id: "exams", label: "Exams", href: "/browse/exams/" }),
]);

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (ch) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function prefixFor(assetPrefix) {
  const value = String(assetPrefix || "/");
  return value.endsWith("/") ? value : `${value}/`;
}

/**
 * Render the slim, wrapping record-type tab bar with explicitly spaced count
 * pills (never jammed `Rules88` strings).
 */
export function renderCapabilityHubTabs({ activeTab = "", counts = {} } = {}) {
  const items = CAPABILITY_HUB_TABS.map((tab) => {
    const current = activeTab === tab.id ? ' aria-current="page"' : "";
    const rawCount = counts?.[tab.id];
    const countHtml = Number.isInteger(rawCount) && rawCount >= 0
      ? ` <span class="cap-tab-count">${esc(rawCount.toLocaleString("en-US"))}</span>`
      : "";
    return `<a class="cap-hub-tab" href="${esc(tab.href)}"${current}>${esc(tab.label)}${countHtml}</a>`;
  }).join("");
  return `<nav class="cap-hub-tabs" aria-label="Public record types">${items}</nav>`;
}

/**
 * Render a thin, deterministic SSR document shell for any capability view.
 * Shell overhead stays <= 4 KB; zero legacy `site/index.html` SPA chrome, zero
 * 880px phantom hero, and zero empty `.traversal-path-head` bars.
 */
export function renderCapabilityPageShell({
  route,
  title,
  description = "",
  capabilityRef = "",
  activeNav = "browse",
  activeTab = "",
  tabCounts = null,
  showHubTabs = Boolean(activeTab),
  canonicalHref = "",
  currentHref = "",
  fallbackBackHref = "",
  fallbackBackLabel = "",
  externalReturn = null,
  externalBridge = null,
  bodyHtml = "",
  xmlHref = "",
  showMcpLink = true,
  developerLinksInFooter = false,
  islandScript = "",
  assetPrefix = "/",
  mastScope = null,
  extraHeadHtml = "",
  bodyAttributes = "",
} = {}) {
  const cleanRoute = String(route || "/").trim() || "/";
  const cleanTitle = String(title || "CityScroll").trim();
  const prefix = prefixFor(assetPrefix);
  const canonical = canonicalHref || `https://cityscroll.org${cleanRoute.startsWith("/") ? cleanRoute : `/${cleanRoute}`}`;
  const fullTitle = cleanTitle.includes("CityScroll") ? cleanTitle : `${cleanTitle} · CityScroll`;

  const resolvedReturn = externalReturn || externalReturnSpec(currentHref, { externalBridge });
  const backHtml = resolvedReturn?.href && resolvedReturn?.label
    ? `<p class="node-back product-return civic-object-back"><a href="${esc(resolvedReturn.href)}">${esc(resolvedReturn.label)}</a></p>`
    : (fallbackBackHref && fallbackBackLabel
      ? renderDocumentContextBack({
        fallbackHref: fallbackBackHref,
        fallbackLabel: fallbackBackLabel,
        currentHref,
        extraClass: "civic-object-back",
        externalBridge,
      })
      : "");

  const tabsHtml = showHubTabs ? renderCapabilityHubTabs({ activeTab, counts: tabCounts || {} }) : "";
  const xmlLinkTag = xmlHref
    ? `\n  <link rel="alternate" type="application/xml" title="Semantic XML view" href="${esc(xmlHref)}">`
    : "";
  const structuredLinks = xmlHref
    ? `<a href="${esc(xmlHref)}">Semantic XML →</a>${showMcpLink ? ' <a href="/use-with-ai/">Use with AI (MCP) →</a>' : ""}`
    : "";
  const xmlUtility = structuredLinks && !developerLinksInFooter
    ? `<div class="cap-prov-bar"><span class="cap-utility-row"><span>Structured view:</span> ${structuredLinks}</span></div>`
    : "";
  const islandTag = islandScript
    ? `\n  <script type="module" src="${esc(islandScript)}"></script>`
    : "";
  // Contracts and zoning are the server-rendered document families that share this shell.
  // Other capability pages stay script-free. Skip when a caller already loads the collector.
  const documentPath = cleanRoute.split("?")[0];
  const normalizedDocumentPath = documentPath.endsWith("/") ? documentPath : `${documentPath}/`;
  const wantsDocumentCollector = normalizedDocumentPath === "/browse/contracts/"
    || normalizedDocumentPath === "/browse/zoning/";
  const collectorTag = !wantsDocumentCollector || String(extraHeadHtml).includes("analytics.js")
    ? ""
    : `\n  <script type="module" src="${esc(`${prefix}analytics.js?v=1.4.0`)}"></script>`;
  const descTag = description
    ? `\n  <meta name="description" content="${esc(description)}">`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(fullTitle)}</title>${descTag}
  <link rel="canonical" href="${esc(canonical)}">${xmlLinkTag}
  ${renderCivicDocumentAssets(prefix)}
  <link rel="stylesheet" href="${esc(`${prefix}capability-ui.css`)}">${extraHeadHtml}
</head>
<body class="cap-shell"${bodyAttributes}>
  <a class="skip" href="#main">Skip to content</a>
  ${renderCivicDocumentMast({ current: activeNav, surfaceClass: "civic-object-mast", scope: mastScope })}
  <main id="main" class="cap-main" data-capability-ui-shell="${esc(CAPABILITY_UI_SHELL_SCHEMA)}" data-route="${esc(cleanRoute)}"${capabilityRef ? ` data-capability-ref="${esc(capabilityRef)}"` : ""}>
    ${backHtml}${tabsHtml}${bodyHtml}${xmlUtility}
  </main>
  ${renderNodeFooter({ extraClass: "civic-object-footer", developerLinks: developerLinksInFooter ? structuredLinks : "" })}${islandTag}${collectorTag}
</body>
</html>
`;
}
