import {
  BROWSE_FACETS,
  buildBrowseLanding,
  buildBrowseView,
  renderBrowseLanding,
  renderBrowseView,
} from "./browse_view.mjs";
import { buildNowSurface, nowDataDay, renderNowHeadHTML } from "./now_surface.mjs";
import { migrateLegacyUrl } from "./route_migration.mjs";
import { BROWSE_CONCEPTS, buildBrowseConceptLanding, renderBrowseConceptLanding } from "./browse_concept_view.mjs";
import {
  ALL_DOCUMENT_LANGUAGES,
  renderCivicDocumentMast,
  renderDocumentLanguage,
  renderNodeBack,
} from "./civic_document_chrome.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { renderFollowDiscoveryForNow } from "./follow_discovery.mjs";
import {
  projectNowInspection,
  renderNowCardTitleClusterHTML,
  renderNowInspectionDetailHTML,
  renderNowInspectionOverviewHTML,
} from "./now_inspection_projection.mjs";

function esc(value) {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function findElementRange(html, id) {
  const pattern = new RegExp(`<([a-z][a-z0-9-]*)\\b[^>]*\\bid=["']${id}["'][^>]*>`, "i");
  const opening = pattern.exec(html);
  if (!opening) throw new Error(`Missing #${id} in document shell`);
  const tag = opening[1].toLowerCase();
  const tokens = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, "ig");
  tokens.lastIndex = opening.index + opening[0].length;
  let depth = 1;
  let tagMatch;
  while ((tagMatch = tokens.exec(html))) {
    depth += tagMatch[0].startsWith("</") ? -1 : 1;
    if (depth === 0) {
      return {
        openingStart: opening.index,
        contentStart: opening.index + opening[0].length,
        contentEnd: tagMatch.index,
        closingEnd: tagMatch.index + tagMatch[0].length,
      };
    }
  }
  throw new Error(`Unclosed #${id} in document shell`);
}

export function replaceElementContent(html, id, content) {
  const range = findElementRange(html, id);
  return `${html.slice(0, range.contentStart)}${content}${html.slice(range.contentEnd)}`;
}

function removeElement(html, id) {
  const range = findElementRange(html, id);
  return `${html.slice(0, range.openingStart).replace(/[ \t]*$/, "")}${html.slice(range.closingEnd).replace(/^[ \t]*\r?\n/, "")}`;
}

function activateTabButton(html, tab) {
  let out = html.replaceAll('class="tabbtn active"', 'class="tabbtn"');
  const groupPattern = new RegExp(`class="tabbtn"([^>]*\\bdata-route-facets="[^\"]*\\b${tab}\\b[^\"]*")`);
  const tabPattern = new RegExp(`class="tabbtn"([^>]*\\bdata-tab="${tab}")`);
  const grouped = out.replace(groupPattern, 'class="tabbtn active"$1');
  return grouped.includes('class="tabbtn active"')
    ? grouped
    : out.replace(tabPattern, 'class="tabbtn active"$1');
}

function activateTab(html, tab) {
  let out = activateTabButton(
    html.replaceAll('class="tabpane active"', 'class="tabpane"'),
    tab,
  );
  out = out.replace(`id="tab-${tab}" class="tabpane"`, `id="tab-${tab}" class="tabpane active"`);
  return out;
}

function pageMetadata(html, { title, description, canonical, primaryContext }) {
  let out = html
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
    .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${esc(canonical)}">`)
    .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(description)}">`)
    .replace("<main id=\"main\"", '<main id="main" data-document-rendered="true"');
  if (primaryContext) {
    if (/<body\b[^>]*\bdata-primary-context=/i.test(out)) {
      out = out.replace(/(<body\b[^>]*\bdata-primary-context=")[^"]*(")/i, `$1${esc(primaryContext)}$2`);
    } else {
      out = out.replace(/<body\b/i, `<body data-primary-context="${esc(primaryContext)}"`);
    }
  }
  if (!/<base\b/i.test(out)) out = out.replace("<head>", '<head>\n<base href="/">');
  return useHubChrome(out, primaryContext);
}

/**
 * Give a document built from the application shell the header every other hub
 * page has. The shell keeps its own masthead for the app itself; here only the
 * parts the client still writes to are carried over: the record-type tabs, the
 * translation notice and the signed-in banner. The page name stays the h1.
 * The language select moves to the footer with the shell's own early binding,
 * so a pick made before the application starts is still applied.
 */
function useHubChrome(html, current) {
  const masthead = /<header class="masthead">[\s\S]*?<\/header>\n?/.exec(html)?.[0];
  if (!masthead) throw new Error("Missing the application masthead in document shell");
  const carried = (id) => {
    const range = findElementRange(masthead, id);
    return masthead.slice(range.openingStart, range.closingEnd);
  };
  const earlyBinding = /<script data-lang-select-early-bind="true">[\s\S]*?<\/script>/.exec(masthead)?.[0];
  if (!earlyBinding) throw new Error("Missing the early language binding in document shell");
  // The client turns the inner nav into a tablist, which is not a landmark, so the
  // row needs a named region of its own now that it sits outside the header.
  const tabs = current === "browse"
    ? `\n<section class="wrap hub-tabs" aria-label="Browse by type" data-i18n-aria="browse_facet_label">${carried("browse-child-nav")}</section>`
    : "";
  const status = `
<div class="wrap hub-status">
  <h1 class="sr-only">CityScroll</h1>
  ${carried("langNotice")}
  ${carried("sessionBanner")}
</div>`;
  const language = renderDocumentLanguage({ languages: ALL_DOCUMENT_LANGUAGES, after: earlyBinding });
  const out = html
    .replace(masthead, () => `${renderCivicDocumentMast({ current, surfaceClass: "hub-mast" })}${tabs}\n`)
    .replace(/<main id="main"[^>]*>/, (opening) => `${opening}${status}`);
  const footerEnd = out.lastIndexOf("</div>", out.lastIndexOf("</footer>"));
  if (footerEnd < 0) throw new Error("Missing the footer in document shell");
  return `${out.slice(0, footerEnd)}${language}\n  ${out.slice(footerEnd)}`;
}

function addRouteStyles(html, paths) {
  const links = paths
    .filter((path) => !html.includes(`href="${path}"`))
    .map((path) => `<link rel="stylesheet" href="${path}" data-route-style="${path}">`)
    .join("\n");
  return links ? html.replace("</head>", `${links}\n</head>`) : html;
}

function canonicalRoute(route) {
  return `https://cityscroll.org${route}`;
}

function routeHref(route) {
  if (/^#notice\//.test(route || "")) return migrateLegacyUrl(`/${route}`).target;
  if (/^#/.test(route || "")) return `/${route}`;
  return route || "/browse/";
}

function staticAction(matter) {
  if (matter?.kind === "exam" && matter.official_application_url) {
    return [{
      type: "official_application",
      delivery: "official_handoff",
      destination: matter.official_application_url,
    }];
  }
  return [{ type: "bid_checklist", delivery: "local" }];
}

function nowCard(item) {
  const href = routeHref(item.route);
  const projection = projectNowInspection({ ...item, route: href });
  const action = item.action?.destination && item.action.destination !== item.route
    ? `<a class="act primary" href="${esc(item.action.destination)}" rel="noopener noreferrer">Take action</a>`
    : `<a class="act primary ${item.action?.destination === item.route || !item.action?.destination ? "now-card-full-record" : ""}" href="${esc(href)}">Open details</a>`;
  const overview = renderNowInspectionOverviewHTML(projection || { ...item, route: href }, { esc });
  const detail = renderNowInspectionDetailHTML(projection || { ...item, route: href }, {
    esc,
    fullRecordLabel: "Open full record",
  });
  return `<article class="now-card" data-now-item="${esc(item.id)}" data-now-lane="${esc(item.lane)}">
    <div class="now-card-tags"><span class="tag ${item.lane === "act_by" ? "urgency" : "open"}">${esc(item.kind.replaceAll("_", " "))}</span><span class="tag asset">${esc(item.source.label)}</span></div>
    ${item.time?.value ? `<p class="now-card-when"><time datetime="${esc(item.time.value)}"><b>${esc(item.time.day || item.time.value)}</b></time></p>` : ""}
    ${renderNowCardTitleClusterHTML(projection || { ...item, route: href }, { esc })}
    ${overview}
    ${detail}
    <div class="actions">${action}</div>
  </article>`;
}

function nowLane(id, title, deck, items, emptyText) {
  return `<section class="now-lane" aria-labelledby="${id}-title">
    <header class="now-lane-head"><div><h3 id="${id}-title">${esc(title)}</h3><p>${esc(deck)}</p></div><span class="now-count">${items.length} ${items.length === 1 ? "item" : "items"}</span></header>
    <div class="now-list" data-now-list="${id}" data-now-count="${items.length}">${items.length ? items.map(nowCard).join("") : `<div class="empty">${esc(emptyText)}</div>`}</div>
  </section>`;
}

export function renderNowBuildView(sources, today, strings) {
  const t = (key, vars = {}) => esc(Object.entries(vars)
    .reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), strings[key]));
  const surface = buildNowSurface(sources, { today, compileActionRail: staticAction });
  const actions = [...surface.act_by.dated, ...surface.act_by.open_without_date];
  const followDiscovery = renderFollowDiscoveryForNow(surface, { followLabel: strings.now_email_me });
  return `<div class="now-surface" data-build-rendered="now" data-generated-for="${esc(surface.generated_for)}">
    ${renderNodeBack({ href: "/browse/", label: "Browse city topics", extraClass: "now-back" })}
    ${renderNowHeadHTML({ t, dataDay: nowDataDay(sources) || surface.generated_for })}
    ${followDiscovery}
    <div class="now-lanes">${nowLane("act-by", "Act by", "Applications, responses, comments, and objections with a published date.", actions, strings.now_empty_act)}${nowLane("happening-soon", "Happening soon", "Hearings, meetings, auctions, effective dates, and decisions.", surface.happening_soon.items, strings.now_empty_events)}</div>
  </div>`;
}

export function buildNowDocument(shell, sources, options = {}) {
  const today = options.today || sources.money?.open_as_of || sources.money?.generated_at;
  let html = pageMetadata(shell, {
    title: "Now · CityScroll",
    description: options.strings.now_deck,
    canonical: canonicalRoute("/now/"),
    primaryContext: "now",
  });
  html = activateTab(html, "now");
  html = html.replace('id="nowview" hidden', 'id="nowview"');
  return replaceElementContent(html, "nowview", renderNowBuildView(sources, today, options.strings));
}

export function buildBrowseLandingDocument(shell, payloads, options = {}) {
  let html = pageMetadata(shell, {
    title: "Browse NYC’s public record · CityScroll",
    description: "Browse NYC contracts, people and organizations, land, rules, meetings, and exams from linked public sources.",
    canonical: canonicalRoute("/browse/"),
    primaryContext: "browse",
  });
  html = activateTab(html, "browse");
  html = addRouteStyles(html, ["browse.css", "walk-entry.css"]);
  const landing = buildBrowseLanding(payloads, options);
  return replaceElementContent(html, "browseview", renderBrowseLanding(landing));
}

export function buildOwnedBrowseDocument(shell, surface, { container, view }) {
  let html = pageMetadata(shell, {
    title: `${surface.title} · Browse · CityScroll`,
    description: surface.description,
    canonical: canonicalRoute(surface.canonicalRoute),
    primaryContext: "browse",
  });
  // Runtime ownership follows the unique surface ID. navigationFamily only
  // selects the visual group in the Browse navigation.
  html = activateTab(html, surface.surfaceId);
  html = activateTabButton(html, surface.navigationFamily);
  html = html.replace(`href="${surface.canonicalRoute}"`, `href="${surface.canonicalRoute}" aria-current="page"`);
  html = html.replace(
    '<body data-primary-context="browse"',
    `<body data-primary-context="browse" data-browse-surface="${esc(surface.surfaceId)}"`,
  );
  html = addRouteStyles(html, ["browse.css"]);
  return withCiteClient(replaceElementContent(html, container, renderBrowseView(view)));
}

export function buildBrowseDocument(shell, facet, payload, params = new URLSearchParams(), options = {}) {
  const config = BROWSE_FACETS[facet];
  if (!config) throw new Error(`Unknown Browse facet: ${facet}`);
  const route = options.route || (facet === "contracts" ? "/browse/" : `/browse/${facet}/`);
  const view = buildBrowseView(facet, payload, params, {
    semanticArtifact: options.semanticArtifact || null,
    clock: options.clock ?? null,
  });
  let html = pageMetadata(shell, {
    title: `${config.label} · Browse · CityScroll`,
    description: `Browse NYC ${config.label.toLowerCase()} public records by agency, place, status, date, or keyword.`,
    canonical: canonicalRoute(route),
    primaryContext: "browse",
  });
  html = activateTab(html, config.tab);
  html = html.replace(`href="${config.route}"`, `href="${config.route}" aria-current="page"`);
  html = addRouteStyles(html, ["browse.css"]);
  if (facet === "property") html = addRouteStyles(html, ["property.css"]);
  return withCiteClient(replaceElementContent(html, config.container, renderBrowseView(view)));
}

/** The list's "Cite or reproduce" row copies its citation through this module. */
function withCiteClient(html) {
  const tag = '<script type="module" src="/cite_or_reproduce_client.mjs"></script>';
  return html.includes(tag) ? html : html.replace("</body>", `${tag}\n</body>`);
}

export function buildBrowseConceptDocument(shell, kind, sources, options = {}) {
  const config = BROWSE_CONCEPTS[kind];
  if (!config) throw new Error(`Unknown Browse concept: ${kind}`);
  const route = options.route || config.route;
  const title = options.title || config.title;
  let html = pageMetadata(shell, {
    title: `${title} · Browse · CityScroll`,
    description: options.description || config.description,
    canonical: canonicalRoute(route),
    primaryContext: "browse",
  });
  // Concept landings live in the Browse document pane; unlike lens routes they do
  // not have an SPA pane named after the concept. Keep the concept link selected
  // while making the actual static Browse pane visible.
  html = activateTab(html, "browse");
  html = html.replace(`class="tabbtn" href="${config.route}"`, `class="tabbtn active" href="${config.route}"`);
  html = addRouteStyles(html, ["browse.css", "local_constellation.css"]);
  if (options.surface) {
    html = html.replace(
      '<body data-primary-context="browse"',
      `<body data-primary-context="browse" data-browse-surface="${esc(options.surface.surfaceId)}"`,
    );
  }
  const rendered = replaceElementContent(html, "browseview", renderBrowseConceptLanding(buildBrowseConceptLanding(kind, sources)));
  return kind === "people"
    ? rendered.replace("</body>", '<script type="module" src="/people_organizations.mjs"></script>\n</body>')
    : rendered;
}

function searchLane(id, title, { description = "", semantic = false, titleKey = "" } = {}) {
  const laneAttribute = semantic ? `data-semantic-family="${esc(id)}"` : `data-search-lane="${esc(id)}"`;
  const headingId = `search-${semantic ? "semantic-" : ""}lane-${esc(id)}`;
  const i18nAttribute = titleKey ? ` data-i18n="${esc(titleKey)}"` : "";
  const descriptionHtml = description ? `<p>${esc(description)}</p>` : "";
  return `<section class="topic-search-lane" ${laneAttribute} aria-labelledby="${headingId}">
    <header class="topic-search-lane-head"><div><h3 id="${headingId}"${i18nAttribute}>${esc(title)}</h3>${descriptionHtml}</div><span class="topic-search-lane-status" data-i18n="topic_search_waiting">Waiting</span></header>
    <div class="topic-search-lane-body" role="status" aria-live="polite" data-i18n="topic_search_enter">Enter a topic to search public records.</div>
  </section>`;
}

export function renderSearchDocument() {
  return `<div class="topic-search-document" data-search-document>
    <p class="topic-search-kicker" data-i18n="search_label">Search</p>
    <header class="topic-search-head" style="margin-bottom:10px"><h2 id="search-heading" data-i18n="topic_search_heading" style="margin:0 0 4px;font-size:1.35rem;line-height:1.2">What's happening in your city?</h2><p data-i18n="topic_search_intro">Search public records by topic, place, or agency. Results stay grouped by record type.</p></header>
    <form class="topic-search-form" method="get" action="/search/" data-search-form>
      <label for="search-query" class="sr-only" data-i18n="topic_search_query_label">Search public records</label>
      <div class="topic-search-form-row"><input id="search-query" name="q" type="search" maxlength="240" autocomplete="off" placeholder="Try a topic, place, or agency" data-i18n-placeholder="topic_search_placeholder"><button type="submit" data-i18n="search_label">Search</button></div>
      <label class="topic-search-archive-toggle"><input type="checkbox" name="archive" value="1" data-search-archive style="flex:0 0 auto;width:1rem;height:1rem;min-height:1rem;margin:0 .4rem 0 0;padding:0;border-radius:2px"><span data-i18n="search_include_historical">Include historical consultations</span></label>
    </form>
    <div class="topic-search-context" data-search-place hidden></div>
    <div class="topic-search-scopebar" data-search-scope hidden></div>
    <section class="connected-history" id="connected-history" data-connected-history hidden></section>
    <noscript>
      <section class="connected-history" aria-labelledby="connected-history-noscript-heading">
        <p class="connected-history-kicker">Documented histories</p>
        <h3 id="connected-history-noscript-heading">Open an official history source</h3>
        <p>Search enhancement needs JavaScript. These fixed source destinations remain ordinary links, and Back returns to the submitted query.</p>
        <ul>
          <li><a href="https://a856-cityrecord.nyc.gov/RequestDetail/20260723030">Coyle Street BSA cases</a></li>
          <li><a href="https://zap-api-production.herokuapp.com/document/projectaction/sites/nycdcppfs/dcp_projectaction/ZM%20-%20Zoning%20Map%20Amendment%20_90047288D727ED11B83C001DD80696EC/230356.pdf">Franklin Avenue applications</a></li>
          <li><a href="https://zap.planning.nyc.gov/projects/2025X0262">Kingsbridge Armory proposals</a></li>
          <li><a href="https://www.nyc.gov/html/dot/html/about/current-projects.shtml">Sixth Avenue corridor</a></li>
          <li><a href="https://www.nyc.gov/html/dot/downloads/pdf/31-ave-phase-ii-steinway-st-51-st-may2026-2.pdf">31st Avenue corridor</a></li>
          <li><a href="https://edc.nyc/project/lighthouse-point">Lighthouse Point components</a></li>
        </ul>
      </section>
    </noscript>
    <div class="topic-search-recent-region" data-search-recent-region>
      <section class="topic-search-recent" data-search-recent aria-labelledby="search-recent-heading" hidden>
        <div class="topic-search-recent-head">
          <div>
            <h3 id="search-recent-heading" data-i18n="search_recent_heading">Recent searches</h3>
            <p class="topic-search-recent-note" data-i18n="search_recent_note">Kept in this browser only.</p>
          </div>
          <button type="button" class="topic-search-recent-clear" data-search-recent-clear data-i18n="search_recent_clear" data-i18n-aria="search_recent_clear_aria" aria-label="Clear recent searches">Clear</button>
        </div>
        <ul class="topic-search-recent-list" data-search-recent-list></ul>
      </section>
      <p class="topic-search-recent-status" data-search-recent-status role="status" aria-live="polite"></p>
    </div>
    <section class="topic-search-coverage is-unavailable" data-search-coverage data-coverage-state="unavailable" role="status" hidden></section>
    <nav class="topic-search-family-nav" data-search-family-nav aria-label="Jump to a result family" hidden><ul data-search-family-nav-list></ul></nav>
    <div class="topic-search-lanes" data-semantic-lanes aria-label="Search results by record type" data-i18n-aria="topic_search_results_aria">
      ${searchLane("contracts", "Contracts", { semantic: true, titleKey: "tab_money" })}
      ${searchLane("people-organizations", "People + organizations", { semantic: true })}
      ${searchLane("land", "Land", { semantic: true })}
      ${searchLane("rules", "Rules", { semantic: true, titleKey: "tab_rules" })}
      ${searchLane("meetings", "Meetings", { semantic: true, titleKey: "tab_meetings" })}
      ${searchLane("exams", "Exams", { semantic: true })}
      ${searchLane("consultations", "Consultations", { semantic: true })}
    </div>
    <div class="topic-search-lanes" data-keyword-lanes aria-label="Search result types" hidden>
      ${searchLane("contracts", "Contracts", { description: "Public contract opportunities and awards.", titleKey: "tab_money" })}
      ${searchLane("people-organizations", "People + organizations", { description: "Officials, people, agencies, and public bodies." })}
      ${searchLane("land", "Land", { description: "Zoning and land-use projects." })}
      ${searchLane("rules", "Rules", { description: "Published rulemaking records.", titleKey: "tab_rules" })}
      ${searchLane("meetings", "Meetings", { description: "Public meetings and decisions.", titleKey: "tab_meetings" })}
      ${searchLane("exams", "Exams", { description: "Civil-service exams and published schedules." })}
      ${searchLane("consultations", "Consultations", { description: "Public consultation rounds, organizers, places, and response dates." })}
    </div>
    <section class="topic-search-history" data-search-history hidden></section>
  </div>`;
}

export function buildSearchDocument() {
  // The Search route is its own document. It does not clone the home newspaper
  // shell (stacked local/topic cards, Guide pill, and the rest of the SPA).
  const bodyHtml = `${renderSearchDocument()}
    <p class="topic-search-follow"><a id="homeCtaTopics" href="/following/?onboarding=1" data-i18n="home_cta_topics">Choose what to follow</a></p>`;
  const page = renderCapabilityPageShell({
    route: "/search/",
    title: "Search NYC records",
    description: "Search NYC public records by topic before choosing a record type.",
    activeNav: "search",
    canonicalHref: "https://cityscroll.org/search/",
    bodyHtml,
    bodyAttributes: ' data-primary-context="search"',
    extraHeadHtml: '\n  <link rel="stylesheet" href="/search.css">\n  <link rel="preconnect" href="https://api.cityscroll.org" crossorigin>\n  <link rel="modulepreload" href="/search_document.mjs">\n  <style id="search-vertical-chrome">\n    .topic-search-context[hidden]{display:none !important}\n    .topic-search-form-row > .topic-search-scopebar{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;margin:0;padding:0;background:transparent;border:0;box-shadow:none}\n    .topic-search-form-row > .topic-search-scopebar[hidden]{display:none !important}\n  </style>\n  <script>\n    (function () {\n      var API = String(window.CROL_API_ORIGIN || "https://api.cityscroll.org").replace(/\\/$/, "");\n      var params = new URLSearchParams(location.search);\n      var query = String(params.get("q") || "").replace(/[\\u0000-\\u001f\\u007f]/g, " ").replace(/\\s+/g, " ").trim().slice(0, 240);\n      var scope = params.get("source_scope");\n      if (query && scope !== "contracts" && scope !== "consultations") {\n        ["/search/candidates?q=" + encodeURIComponent(query), "/search?q=" + encodeURIComponent(query)].forEach(function (path) {\n          window.fetch(API + path, { headers: { Accept: "application/json" } }).then(function (response) {\n            return response.arrayBuffer();\n          }).catch(function () {});\n        });\n      }\n      function placeScope() {\n        var row = document.querySelector(".topic-search-form-row");\n        var bar = document.querySelector("[data-search-scope]");\n        if (row && bar && bar.parentElement !== row) row.append(bar);\n      }\n      function currentQuery() {\n        return String(new URLSearchParams(location.search).get("q") || "").replace(/\\s+/g, " ").trim().toLowerCase();\n      }\n      function tightenRecent() {\n        var section = document.querySelector("[data-search-recent]");\n        if (!section) return;\n        var queries = Array.prototype.map.call(section.querySelectorAll(".topic-search-recent-query"), function (node) {\n          return node.textContent.replace(/\\s+/g, " ").trim().toLowerCase();\n        });\n        if (queries.length === 1 && queries[0] && queries[0] === currentQuery()) section.hidden = true;\n      }\n      function watchRecent() {\n        var section = document.querySelector("[data-search-recent]");\n        if (!section || section.nodeType !== 1 || !window.MutationObserver) return;\n        if (section.dataset.searchRecentTightened === "1") return;\n        section.dataset.searchRecentTightened = "1";\n        new window.MutationObserver(function () { tightenRecent(); }).observe(section, { childList: true, subtree: true });\n      }\n      function boot() { placeScope(); tightenRecent(); watchRecent(); }\n      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);\n      else boot();\n    })();\n  </script>\n  <script type="module" src="/search_entry.mjs"></script>\n  <script type="module" src="/analytics.js?v=1.4.0"></script>',
  });
  return page.replace(
    '<link href="https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">',
    '<link href="https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet" media="print" onload="this.media=\'all\'">',
  );
}
