// Browse directory at /browse/ as a thin server-rendered projection.
//
// One deterministic pipeline: each record family the directory can count is
// read through the same capability execution its own collection page runs
// (`contracts.browse@1`, `meetings.browse@1`, `rules.browse@1`,
// `exams.browse@1`), and those results become one directory payload that feeds
// the HTML document, the semantic XML view and the parity checks. The search
// form submits to the record search that `search.federated@1` answers. The
// module ships no script: every control is a link or a GET form.

import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { BROWSE_FACETS, BROWSE_GROUPS } from "./browse_view.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { resolveProcurementBridge } from "./external_bridge.mjs";
import { loadContractsPage, parseContractsQuery } from "./contracts_capability_page.mjs";
import { loadExamsPage, parseExamsQuery } from "./exams_capability_page.mjs";
import { loadLandPage, parseLandQuery } from "./land_capability_page.mjs";
import { buildMeetingsResult, parseMeetingsQuery, withBsaSessions } from "./meetings_capability_page.mjs";
import { loadPeoplePage, parsePeopleQuery } from "./people_capability_page.mjs";
import { loadRulesPage, parseRulesQuery } from "./rules_capability_page.mjs";

export const BROWSE_DIRECTORY_SCHEMA = "cityscroll.browse_directory.v1";
export const BROWSE_DIRECTORY_ROUTE = "/browse/";
export const BROWSE_DIRECTORY_CAPABILITY = "search.federated@1";
export const BROWSE_DIRECTORY_SEARCH_ROUTE = "/search/";

/**
 * The record families the directory counts, each bound to the one capability
 * its collection page projects. A family without a capability keeps its card
 * and links and prints no count rather than a figure from another read.
 */
export const BROWSE_DIRECTORY_COUNTED = Object.freeze({
  money: Object.freeze({ collection: "contracts", capability: "contracts.browse@1", unit: ["open solicitation", "open solicitations"] }),
  "people-organizations": Object.freeze({ collection: "people", capability: "organizations.browse@1", unit: ["person or organization", "people and organizations"] }),
  "land-property": Object.freeze({ collection: "land", capability: "land.projects.browse@1", unit: ["land-use application", "land-use applications"] }),
  "rules-mandates": Object.freeze({ collection: "rules", capability: "rules.browse@1", unit: ["rule notice", "rule notices"] }),
  "meetings-decisions": Object.freeze({ collection: "meetings", capability: "meetings.browse@1", unit: ["meeting", "meetings"] }),
  exams: Object.freeze({ collection: "exams", capability: "exams.browse@1", unit: ["civil-service exam", "civil-service exams"] }),
});

const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

const directoryClean = (value, max = 240) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const directoryEsc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

/** `2026-11-28…` as `Nov 28, 2026`; anything that is not a day is dropped. */
export function directoryDay(value) {
  const match = directoryClean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${MONTHS[month - 1]} ${day}, ${match[1]}`;
}

function isoDayOf(value) {
  const match = directoryClean(value, 40).match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
}

function childRoute(child) {
  if (child.route) return child.route;
  return child.facet ? BROWSE_FACETS[child.facet]?.route || null : null;
}

// ---------------------------------------------------------------------------
// Read

/**
 * Read one capability count through the read its own collection page runs. A
 * read that fails leaves that family uncounted instead of failing the directory.
 */
async function countedCollection(family, read) {
  try {
    const result = await read();
    const total = Number.isInteger(result?.total_matches) && result.total_matches >= 0 ? result.total_matches : null;
    const unavailable = result?.availability === "unavailable" || total === null;
    return {
      availability: unavailable ? "unavailable" : "complete",
      total_count: unavailable ? null : total,
      as_of: isoDayOf(result?.freshness?.as_of || result?.as_of),
    };
  } catch {
    return { availability: "unavailable", total_count: null, as_of: null };
  }
}

/**
 * Build the directory payload. `readAsset(path)` answers a same-origin static
 * asset; `clock` is the caller's evaluation time, passed through to the reads
 * that depend on today; `loadMeetingsModel()` answers the shared meeting read model.
 */
export async function loadBrowseDirectory({ readAsset, clock, env = {}, loadMeetingsModel } = {}) {
  const reads = {
    contracts: async () => (await loadContractsPage(parseContractsQuery(""), { env, readAsset, clock })).result,
    people: async () => (await loadPeoplePage(parsePeopleQuery(""), { readAsset })).result,
    land: async () => (await loadLandPage(parseLandQuery(""), { readAsset })).result,
    rules: async () => (await loadRulesPage(parseRulesQuery(""), { readAsset })).result,
    exams: async () => (await loadExamsPage(parseExamsQuery(""), { readAsset, clock })).result,
    meetings: async () => {
      let model = loadMeetingsModel ? await loadMeetingsModel() : null;
      try {
        const bsa = await readAsset("/data/bsa_calendar.json");
        if (bsa?.ok) model = withBsaSessions(model, await bsa.json());
      } catch {
        // The count stands on the published model alone, as the Meetings page does.
      }
      const { result } = buildMeetingsResult(model, parseMeetingsQuery(""));
      return result;
    },
  };
  const counted = Object.entries(BROWSE_DIRECTORY_COUNTED);
  const counts = await Promise.all(counted.map(([, binding]) => countedCollection(binding.collection, reads[binding.collection])));
  const countByGroup = Object.fromEntries(counted.map(([groupId], index) => [groupId, counts[index]]));
  const items = BROWSE_GROUPS.map((group) => {
    const binding = BROWSE_DIRECTORY_COUNTED[group.id] || null;
    const count = binding ? countByGroup[group.id] : null;
    const links = group.children.map((child) => ({
      id: child.id,
      label: directoryClean(child.linkLabel || child.label),
      href: childRoute(child),
    }));
    return {
      id: group.id,
      title: group.label,
      question: group.description,
      sources: group.sources,
      filters: group.filters,
      href: links.find((link) => link.href)?.href || null,
      capability: binding?.capability || null,
      availability: binding ? count.availability : "not_counted",
      total_count: binding ? count.total_count : null,
      count_label: binding && Number.isInteger(count.total_count) ? binding.unit[count.total_count === 1 ? 0 : 1] : null,
      as_of: binding ? count.as_of : null,
      links,
    };
  });
  const dated = items.map((item) => item.as_of).filter(Boolean).sort();
  const countedItems = items.filter((item) => item.capability);
  return {
    schema: BROWSE_DIRECTORY_SCHEMA,
    route: BROWSE_DIRECTORY_ROUTE,
    availability: countedItems.every((item) => item.availability === "complete") ? "complete" : "partial",
    search: { capability: BROWSE_DIRECTORY_CAPABILITY, action: BROWSE_DIRECTORY_SEARCH_ROUTE, parameter: "q" },
    oldest_as_of: dated[0] || null,
    newest_as_of: dated.at(-1) || null,
    items,
  };
}

// ---------------------------------------------------------------------------
// Render

function renderCount(item) {
  if (!Number.isInteger(item.total_count)) return "";
  return `<p class="cap-directory-count"><span class="cap-kpi-value">${directoryEsc(item.total_count.toLocaleString("en-US"))}</span> <span class="cap-kpi-label">${directoryEsc(item.count_label)}</span></p>`;
}

function renderLink(link, index) {
  if (!link.href) return `<span class="cap-directory-pill" data-browse-child="${directoryEsc(link.id)}">${directoryEsc(link.label)}</span>`;
  const className = index === 0 ? "cap-directory-action cap-directory-primary" : "cap-directory-action";
  return `<a class="${className}" href="${directoryEsc(link.href)}">${directoryEsc(link.label)}</a>`;
}

function renderSources(sources) {
  const parts = String(sources || "").split(" · ").map((part) => part.trim()).filter(Boolean);
  return parts.length ? `<p class="cap-directory-sources">${parts.map((part) => `<span class="cap-directory-source">${directoryEsc(part)}</span>`).join("")}</p>` : "";
}

function renderCard(item) {
  const asOf = directoryDay(item.as_of);
  return `<article class="cap-directory-card" id="source-${directoryEsc(item.id)}" data-id="${directoryEsc(item.id)}"${item.capability ? ` data-capability-ref="${directoryEsc(item.capability)}"` : ""}>
<h3 class="cap-directory-title">${item.href ? `<a href="${directoryEsc(item.href)}">${directoryEsc(item.title)}</a>` : directoryEsc(item.title)}</h3>
${renderCount(item)}<p class="cap-directory-question">${directoryEsc(item.question)}</p>
${renderSources(item.sources)}${item.filters ? `<p class="cap-row-meta">${directoryEsc(item.filters)}</p>` : ""}${asOf ? `<p class="cap-row-meta">Updated ${directoryEsc(asOf)}</p>` : ""}
<div class="cap-directory-actions">${item.links.map(renderLink).join("")}</div>
</article>`;
}

function renderSearch(directory, query) {
  return `<form class="cap-directory-search" method="get" action="${directoryEsc(directory.search.action)}" role="search" data-capability-ref="${directoryEsc(directory.search.capability)}">
<label for="browse-search-q">What are you looking for?</label>
<div class="cap-directory-search-row"><input id="browse-search-q" name="${directoryEsc(directory.search.parameter)}" type="search" value="${directoryEsc(query)}" maxlength="240" autocomplete="off"><button type="submit">Search records</button></div>
</form>`;
}

function renderFreshness(directory) {
  const oldest = directoryDay(directory.oldest_as_of);
  const newest = directoryDay(directory.newest_as_of);
  const vintage = oldest && newest && oldest !== newest
    ? `Counts on this page were read from ${directoryEsc(oldest)} through ${directoryEsc(newest)}.`
    : newest ? `Counts on this page were read on ${directoryEsc(newest)}.` : "";
  return `<p class="cap-provenance">${vintage ? `${vintage} ` : ""}<a href="/guide/reference/sources-and-coverage/">See where these records come from</a></p>
<p class="cap-provenance"><a href="/leads/questions/">See questions you can check against the record</a></p>`;
}

/**
 * The whole document for one directory payload. `opts.query` pre-fills the
 * search box (a search that handed off to Browse keeps its words).
 */
export function renderBrowseCapabilityPage(directory, opts = {}) {
  const query = directoryClean(opts.query, 240);
  const unavailable = directory.items.filter((item) => item.capability && item.availability !== "complete");
  const note = unavailable.length
    ? `<p class="cap-note" role="status">Counts for ${directoryEsc(unavailable.map((item) => item.title).join(", "))} could not be read just now; their collections are still linked below.</p>`
    : "";
  const bridge = resolveProcurementBridge(opts);
  const bridgeHtml = bridge?.browseBannerText
    ? `<p class="cap-directory-bridge"><a href="${directoryEsc(bridge.basePath)}">${directoryEsc(bridge.browseBannerText)}</a></p>`
    : `<span data-external-bridge-slot="browse-banner"></span>`;
  // The directory keeps the identity marker journeys and captures wait on to recognise Browse.
  const body = `<div class="cap-directory-page" data-build-rendered="browse-landing"><header class="cap-header"><div><h1>Browse NYC public records</h1><p class="cap-subtitle">Choose a type of record, then search or filter that collection.</p></div>${bridgeHtml}</header>
${renderSearch(directory, query)}
<section class="cap-directory" data-browse-families aria-labelledby="browse-families-heading"><h2 id="browse-families-heading" class="cap-directory-heading">Record types</h2>${note}<div class="cap-directory-grid">${directory.items.map(renderCard).join("")}</div></section>
${renderFreshness(directory)}</div>`;
  return renderCapabilityPageShell({
    route: BROWSE_DIRECTORY_ROUTE,
    title: "Browse NYC’s public record",
    description: "Browse NYC contracts, people and organizations, land, rules, meetings, and exams from linked public sources.",
    capabilityRef: BROWSE_DIRECTORY_CAPABILITY,
    activeNav: "browse",
    showHubTabs: false,
    canonicalHref: `https://cityscroll.org${BROWSE_DIRECTORY_ROUTE}`,
    currentHref: BROWSE_DIRECTORY_ROUTE,
    xmlHref: `${BROWSE_DIRECTORY_ROUTE}?format=xml`,
    developerLinksInFooter: true,
    externalReturn: opts.externalReturn || null,
    externalBridge: opts.externalBridge || null,
    bodyHtml: body,
    assetPrefix: opts.assetPrefix || "/",
  });
}

/** The semantic XML view of the same directory the document renders. */
export function renderBrowseCapabilityXml(directory) {
  return serializeCapabilityXml(BROWSE_DIRECTORY_CAPABILITY, directory, {
    route: BROWSE_DIRECTORY_ROUTE,
    generatedAt: directory.newest_as_of || null,
  });
}
