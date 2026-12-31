// Browse directory at /browse/ as a thin server-rendered projection.
//
// One deterministic pipeline: each record family the directory can count is
// read through the same capability execution its own collection page runs
// (`contracts.browse@1`, `organizations.browse@1`, `land.projects.browse@1`,
// `meetings.browse@1`, `rules.browse@1`, `exams.browse@1`), and those results
// become one directory payload — counts, live non-zero collection shortcuts,
// starter record searches, and the cross-record bridge to Leads — that feeds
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
import {
  buildMeetingsResult,
  meetingsCurrentNycDay,
  parseMeetingsQuery,
  withBsaSessions,
} from "./meetings_capability_page.mjs";
import { loadPeoplePage, parsePeopleQuery } from "./people_capability_page.mjs";
import { loadRulesPage, parseRulesQuery } from "./rules_capability_page.mjs";

export const BROWSE_DIRECTORY_SCHEMA = "cityscroll.browse_directory.v1";
export const BROWSE_DIRECTORY_ROUTE = "/browse/";
export const BROWSE_DIRECTORY_CAPABILITY = "search.federated@1";
export const BROWSE_DIRECTORY_SEARCH_ROUTE = "/search/";

const LEAD_QUESTIONS_ASSET_PATH = "/data/lead_questions.json";
const CROSS_RECORD_QUESTIONS_LIMIT = 3;

/**
 * Concrete starter searches that teach the grammar of the record search box
 * across distinct lookup shapes (place, agency, policy topic, street service,
 * public body) without requiring JavaScript.
 */
export const BROWSE_STARTER_SEARCHES = Object.freeze([
  Object.freeze({ label: "Brooklyn", query: "Brooklyn", href: "/search/?q=Brooklyn" }),
  Object.freeze({ label: "Transportation", query: "Transportation", href: "/search/?q=Transportation" }),
  Object.freeze({ label: "housing", query: "housing", href: "/search/?q=housing" }),
  Object.freeze({ label: "street trees", query: "street trees", href: "/search/?q=street+trees" }),
  Object.freeze({ label: "community board", query: "community board", href: "/search/?q=community+board" }),
]);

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
 * Memoize same-origin static asset reads within one directory request so
 * filtered collection shortcuts reuse the JSON already read for the main count.
 */
function memoizeReadAsset(readAsset) {
  if (typeof readAsset !== "function") return readAsset;
  const cache = new Map();
  return async (path) => {
    const key = String(path || "");
    if (!cache.has(key)) {
      cache.set(key, Promise.resolve().then(async () => {
        const response = await readAsset(path);
        if (!response) return { ok: false, status: 404, body: "" };
        const body = await response.text();
        return { ok: Boolean(response.ok), status: Number(response.status) || 200, body };
      }));
    }
    const cached = await cache.get(key);
    return new Response(cached.body, { status: cached.status });
  };
}

function positiveTotal(result) {
  if (!result || result.availability === "unavailable") return null;
  const total = result.total_matches;
  return Number.isInteger(total) && total > 0 ? total : null;
}

async function safePositiveTotal(read) {
  try {
    return positiveTotal(await read());
  } catch {
    return null;
  }
}

/**
 * Read one capability count and its live, non-zero shortcuts through the read
 * its own collection page runs. A read that fails leaves that family uncounted
 * and drops its counted shortcuts instead of failing the directory.
 */
async function countedCollection(family, read, buildShortcuts) {
  try {
    const result = await read();
    const total = Number.isInteger(result?.total_matches) && result.total_matches >= 0 ? result.total_matches : null;
    const unavailable = result?.availability === "unavailable" || total === null;
    if (unavailable) {
      return { availability: "unavailable", total_count: null, as_of: null, shortcuts: [] };
    }
    let shortcuts = [];
    if (typeof buildShortcuts === "function") {
      try {
        shortcuts = (await buildShortcuts(result))
          .filter((entry) => entry && entry.label && entry.href && (entry.count === null || (Number.isInteger(entry.count) && entry.count > 0)));
      } catch {
        shortcuts = [];
      }
    }
    return {
      availability: "complete",
      total_count: total,
      as_of: isoDayOf(result?.freshness?.as_of || result?.as_of),
      shortcuts,
    };
  } catch {
    return { availability: "unavailable", total_count: null, as_of: null, shortcuts: [] };
  }
}

/**
 * Select up to three ready cross-record questions from `lead_questions.json`,
 * preferring questions that cross two different record kinds with distinct
 * opening record kinds so visitors see the breadth of Leads at a glance.
 */
async function loadCrossRecordQuestions(readAsset) {
  if (typeof readAsset !== "function") return [];
  try {
    const response = await readAsset(LEAD_QUESTIONS_ASSET_PATH);
    if (!response?.ok) return [];
    const doc = await response.json();
    const ready = (Array.isArray(doc?.questions) ? doc.questions : []).filter(
      (entry) => entry?.state === "ready" && entry?.id && entry?.question && Array.isArray(entry.record_kinds) && entry.record_kinds.length === 2,
    );
    const chosen = [];
    const seenPrimary = new Set();
    const pushIfNew = (entry) => {
      if (chosen.length >= CROSS_RECORD_QUESTIONS_LIMIT) return;
      if (chosen.some((existing) => existing.id === entry.id)) return;
      chosen.push({
        id: directoryClean(entry.id, 120),
        question: directoryClean(entry.question, 220),
        record_kinds: [directoryClean(entry.record_kinds[0], 60), directoryClean(entry.record_kinds[1], 60)],
        href: `/leads/questions/#${encodeURIComponent(String(entry.id).trim())}`,
      });
    };
    for (const entry of ready) {
      if (entry.record_kinds[0] !== entry.record_kinds[1] && !seenPrimary.has(entry.record_kinds[0])) {
        seenPrimary.add(entry.record_kinds[0]);
        pushIfNew(entry);
      }
    }
    for (const entry of ready) pushIfNew(entry);
    return chosen;
  } catch {
    return [];
  }
}

/**
 * Build the directory payload. `readAsset(path)` answers a same-origin static
 * asset; `clock` is the caller's evaluation time, passed through to the reads
 * that depend on today; `loadMeetingsModel()` answers the shared meeting read model.
 */
export async function loadBrowseDirectory({ readAsset, clock, env = {}, loadMeetingsModel } = {}) {
  const cachedReadAsset = memoizeReadAsset(readAsset);
  const meetingsToday = clock ? meetingsCurrentNycDay(clock) : null;
  let loadedMeetingsModel = null;

  const reads = {
    contracts: async () => (await loadContractsPage(parseContractsQuery(""), { env, readAsset: cachedReadAsset, clock })).result,
    people: async () => (await loadPeoplePage(parsePeopleQuery(""), { readAsset: cachedReadAsset })).result,
    land: async () => (await loadLandPage(parseLandQuery(""), { readAsset: cachedReadAsset })).result,
    rules: async () => (await loadRulesPage(parseRulesQuery(""), { readAsset: cachedReadAsset })).result,
    exams: async () => (await loadExamsPage(parseExamsQuery(""), { readAsset: cachedReadAsset, clock })).result,
    meetings: async () => {
      let model = loadMeetingsModel ? await loadMeetingsModel() : null;
      try {
        const bsa = await cachedReadAsset("/data/bsa_calendar.json");
        if (bsa?.ok) model = withBsaSessions(model, await bsa.json());
      } catch {
        // The count stands on the published model alone, as the Meetings page does.
      }
      loadedMeetingsModel = model;
      const { result } = buildMeetingsResult(model, parseMeetingsQuery(""), { today: meetingsToday });
      return result;
    },
  };

  const shortcutBuilders = {
    contracts: async () => {
      const closingCount = await safePositiveTotal(async () => (await loadContractsPage(parseContractsQuery("closing=week"), { env, readAsset: cachedReadAsset, clock })).result);
      return [
        ...(closingCount ? [{ label: "Closing this week", href: "/browse/contracts/?closing=week", count: closingCount }] : []),
        { label: "Recent awards", href: "/browse/contracts/?mode=award", count: null },
      ];
    },
    people: async () => {
      const [agencyCount, boardCount] = await Promise.all([
        safePositiveTotal(async () => (await loadPeoplePage(parsePeopleQuery("kind=agency"), { readAsset: cachedReadAsset })).result),
        safePositiveTotal(async () => (await loadPeoplePage(parsePeopleQuery("kind=community-board"), { readAsset: cachedReadAsset })).result),
      ]);
      return [
        ...(agencyCount ? [{ label: "City agencies", href: "/browse/people/?kind=agency", count: agencyCount }] : []),
        ...(boardCount ? [{ label: "Community boards", href: "/browse/people/?kind=community-board", count: boardCount }] : []),
      ];
    },
    land: async () => {
      const [reviewCount, ulurpCount] = await Promise.all([
        safePositiveTotal(async () => (await loadLandPage(parseLandQuery("status=public_review"), { readAsset: cachedReadAsset })).result),
        safePositiveTotal(async () => (await loadLandPage(parseLandQuery("procedure=ULURP"), { readAsset: cachedReadAsset })).result),
      ]);
      return [
        ...(reviewCount ? [{ label: "In public review", href: "/browse/zoning/?status=public_review", count: reviewCount }] : []),
        ...(ulurpCount ? [{ label: "ULURP applications", href: "/browse/zoning/?procedure=ULURP", count: ulurpCount }] : []),
      ];
    },
    rules: async (result) => {
      const stageCounts = result?.stage_counts || {};
      const candidates = [
        ["public_process", "Public hearing"],
        ["adoption", "Adopted rules"],
        ["proposal", "Proposed rules"],
      ];
      const shortcuts = [];
      for (const [stage, label] of candidates) {
        const count = stageCounts[stage];
        if (Number.isInteger(count) && count > 0) {
          shortcuts.push({ label, href: `/browse/rules/?stage=${stage}`, count });
        }
        if (shortcuts.length >= 2) break;
      }
      return shortcuts;
    },
    meetings: async () => {
      if (!loadedMeetingsModel) return [];
      const weekCount = positiveTotal(buildMeetingsResult(loadedMeetingsModel, parseMeetingsQuery("when=week"), { today: meetingsToday }).result);
      const upcomingCount = positiveTotal(buildMeetingsResult(loadedMeetingsModel, parseMeetingsQuery("when=upcoming"), { today: meetingsToday }).result);
      return [
        ...(weekCount ? [{ label: "Next 7 days", href: "/browse/meetings/?when=week", count: weekCount }] : []),
        ...(upcomingCount ? [{ label: "Upcoming meetings", href: "/browse/meetings/?when=upcoming", count: upcomingCount }] : []),
      ];
    },
    exams: async (result) => {
      const statusCounts = result?.status_counts || {};
      const shortcuts = [];
      if (Number.isInteger(statusCounts.open) && statusCounts.open > 0) {
        shortcuts.push({ label: "Open to apply", href: "/browse/exams/?status=open", count: statusCounts.open });
      }
      if (Number.isInteger(statusCounts.upcoming) && statusCounts.upcoming > 0) {
        shortcuts.push({ label: "Upcoming exams", href: "/browse/exams/?status=upcoming", count: statusCounts.upcoming });
      }
      return shortcuts;
    },
  };

  const counted = Object.entries(BROWSE_DIRECTORY_COUNTED);
  const [counts, crossRecordQuestions] = await Promise.all([
    Promise.all(counted.map(([, binding]) => countedCollection(binding.collection, reads[binding.collection], shortcutBuilders[binding.collection]))),
    loadCrossRecordQuestions(cachedReadAsset),
  ]);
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
      shortcuts: binding ? count.shortcuts : [],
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
    starter_searches: BROWSE_STARTER_SEARCHES.map((entry) => ({ ...entry })),
    oldest_as_of: dated[0] || null,
    newest_as_of: dated.at(-1) || null,
    items,
    cross_record_questions: crossRecordQuestions,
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

function renderShortcuts(shortcuts) {
  const list = Array.isArray(shortcuts) ? shortcuts.filter((entry) => entry?.label && entry?.href) : [];
  if (!list.length) return "";
  const items = list.map((entry) => {
    const countHtml = Number.isInteger(entry.count) && entry.count > 0
      ? ` <span class="cap-directory-shortcut-count">${directoryEsc(entry.count.toLocaleString("en-US"))}</span>`
      : "";
    return `<li><a class="cap-directory-shortcut" href="${directoryEsc(entry.href)}" data-browse-shortcut>${directoryEsc(entry.label)}${countHtml}</a></li>`;
  }).join("");
  return `<ul class="cap-directory-shortcuts" role="list" data-browse-shortcuts>${items}</ul>`;
}

function renderCard(item) {
  const asOf = directoryDay(item.as_of);
  const shortcutsHtml = renderShortcuts(item.shortcuts);
  const guidanceHtml = shortcutsHtml || (item.filters ? `<p class="cap-row-meta">${directoryEsc(item.filters)}</p>` : "");
  return `<article class="cap-directory-card" id="source-${directoryEsc(item.id)}" data-id="${directoryEsc(item.id)}"${item.capability ? ` data-capability-ref="${directoryEsc(item.capability)}"` : ""}>
<h3 class="cap-directory-title">${item.href ? `<a href="${directoryEsc(item.href)}">${directoryEsc(item.title)}</a>` : directoryEsc(item.title)}</h3>
${renderCount(item)}<p class="cap-directory-question">${directoryEsc(item.question)}</p>
${renderSources(item.sources)}${guidanceHtml}${asOf ? `<p class="cap-row-meta">Updated ${directoryEsc(asOf)}</p>` : ""}
<div class="cap-directory-actions">${item.links.map(renderLink).join("")}</div>
</article>`;
}

function renderStarterSearches(directory) {
  const starters = Array.isArray(directory?.starter_searches) ? directory.starter_searches : BROWSE_STARTER_SEARCHES;
  const list = starters.filter((entry) => entry?.label && entry?.href);
  if (!list.length) return "";
  const items = list.map((entry) => `<li><a class="cap-directory-starter" href="${directoryEsc(entry.href)}">${directoryEsc(entry.label)}</a></li>`).join("");
  return `<div class="cap-directory-starters" data-browse-starters><span class="cap-directory-starters-label">Try searching:</span><ul class="cap-directory-starters-list" role="list">${items}</ul></div>`;
}

function renderSearch(directory, query) {
  return `<form class="cap-directory-search" method="get" action="${directoryEsc(directory.search.action)}" role="search" data-capability-ref="${directoryEsc(directory.search.capability)}">
<label for="browse-search-q">What are you looking for?</label>
<div class="cap-directory-search-row"><input id="browse-search-q" name="${directoryEsc(directory.search.parameter)}" type="search" value="${directoryEsc(query)}" maxlength="240" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search" placeholder="Agency, vendor, street, or topic"><button type="submit">Search records</button></div>
${renderStarterSearches(directory)}
</form>`;
}

function renderLeadsBridge(directory) {
  const questions = Array.isArray(directory?.cross_record_questions)
    ? directory.cross_record_questions.filter((entry) => entry?.question && entry?.href)
    : [];
  const questionsHtml = questions.length
    ? `<ul class="cap-directory-questions" role="list">${questions.map((entry) => {
      const kinds = Array.isArray(entry.record_kinds) && entry.record_kinds.length === 2
        ? `<span class="cap-directory-question-kinds">${directoryEsc(entry.record_kinds[0])} × ${directoryEsc(entry.record_kinds[1])}</span>`
        : "";
      return `<li><a class="cap-directory-question-link" href="${directoryEsc(entry.href)}">${kinds}<span class="cap-directory-question-text">${directoryEsc(entry.question)}</span></a></li>`;
    }).join("")}</ul>`
    : "";
  return `<section class="cap-directory-leads-bridge" data-browse-leads-bridge aria-labelledby="browse-leads-bridge-heading">
<h2 id="browse-leads-bridge-heading" class="cap-directory-heading">Looking where two records cross?</h2>
<p class="cap-directory-bridge-lede">Records opens one collection at a time. Leads reads two kinds of City record side by side to flag dates, amounts, or names that do not match.</p>
${questionsHtml}<div class="cap-directory-actions"><a class="cap-directory-action cap-directory-primary" href="/leads/">Open Leads</a><a class="cap-directory-action" href="/leads/questions/">See questions you can check against the record</a></div>
</section>`;
}

function renderFreshness(directory) {
  const oldest = directoryDay(directory.oldest_as_of);
  const newest = directoryDay(directory.newest_as_of);
  const vintage = oldest && newest && oldest !== newest
    ? `Counts on this page were read from ${directoryEsc(oldest)} through ${directoryEsc(newest)}.`
    : newest ? `Counts on this page were read on ${directoryEsc(newest)}.` : "";
  return `<p class="cap-provenance">${vintage ? `${vintage} ` : ""}<a href="/guide/reference/sources-and-coverage/">See where these records come from</a></p>`;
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
  const body = `<div class="cap-directory-page" data-build-rendered="browse-landing"><header class="cap-header"><div><h1>Browse NYC public records</h1><p class="cap-subtitle">Search across City records by agency, place, or topic, or jump straight into a filtered collection.</p></div>${bridgeHtml}</header>
${renderSearch(directory, query)}
<section class="cap-directory" data-browse-families aria-labelledby="browse-families-heading"><h2 id="browse-families-heading" class="cap-directory-heading">Record types</h2>${note}<div class="cap-directory-grid">${directory.items.map(renderCard).join("")}</div></section>
${renderLeadsBridge(directory)}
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
