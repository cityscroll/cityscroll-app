import {
  relevanceResultHref,
  renderUniversalSearchResultHtml,
} from "./universal_search_relevance_ux.mjs";
import {
  SEMANTIC_CANDIDATE_RESPONSE_SCHEMA,
  SEMANTIC_CIVIC_OBJECT_FAMILIES,
  normalizeSemanticCandidateResponse,
  topicCandidateTitle,
} from "./semantic_topic_search.mjs";
import { renderUniversalSearchCoverageHtml } from "./universal_search_coverage_receipt.mjs";
import { renderFamilyNav } from "./search_family_nav.mjs";
import {
  buildSearchLensHandoffHref,
  searchDestinationForResult,
  searchFamilyForResult,
} from "./search_lens_handoff.mjs";
import { bindSearchResultInspection } from "./search_result_inspection.mjs";
import { buildSearchRenderPlan } from "./search_render_plan.mjs";
import {
  SEARCH_FRONT_DOOR_SCOPES,
  searchFrontDoorHref,
  searchFrontDoorRequestPath,
  searchFrontDoorScopeFromParams,
} from "./search_front_door_scope.mjs";
import { recordSearchExecution, searchActivityScope } from "./search_activity_receipt.mjs";
import {
  appendAccountSearchHistory,
  buildSearchHistoryEntry,
  clearAccountSearchHistory,
  newSearchHistoryExecutionId,
  readAccountSearchHistory,
  removeAccountSearchHistoryEntry,
  searchHistoryScope,
} from "./search_history_client.mjs";
import {
  searchHistoryIslandHtml,
  searchHistoryUiState,
} from "./search_history_state.mjs";
import {
  clearRecentSearches,
  readRecentSearches,
  recordRecentSearch,
  removeRecentSearch,
} from "./search_recent_history.mjs";
import { renderRecentSearches } from "./search_recent_history_view.mjs";
import { paintConnectedHistoryJourney } from "./connected_history_journeys.mjs";
import { humanDateText } from "./human_date.mjs";
import { recordCardHTML } from "./record_card.mjs";

const MAX_QUERY_LENGTH = 240;
const SEARCH_TIMEOUT_MS = 12000;
const SEARCH_RETURN_STATE_KEY = "cityscroll.search_return_state.v1";
const SEARCH_API_ORIGIN = "https://api.cityscroll.org";
const SEARCH_API_FALLBACK_ORIGIN = "https://cityscroll-worker.crol-worker.workers.dev";
const LANES = Object.freeze([
  "contracts",
  "people-organizations",
  "land",
  "rules",
  "meetings",
  "exams",
  "consultations",
]);
const SEARCH_SCOPE_DOMAIN_FAMILIES = Object.freeze({
  contracts: "contracts",
  people: "people-organizations",
  places: "people-organizations",
  property: "land",
  zoning: "land",
  rules: "rules",
  meetings: "meetings",
  staffing: "exams",
  participation: "consultations",
});
// Stable resident labels are also inspected by entity surfaces that hand
// results into Search; keep the product-domain vocabulary centralized here.
const DOMAIN_LANES = Object.freeze({
  contracts: "Contracts",
  rules: "Rules",
  meetings: "Meetings",
  mandates: "Mandates",
  people: "People and organizations",
  places: "Community boards",
  staffing: "Civil-service exams",
  participation: "Consultations",
  legal: "Administrative Code",
  property: "Properties",
  zoning: "Land use",
});
const PLACE_KEYS = Object.freeze([
  ["boro", "Borough"],
  ["cd", "Community district"],
  ["council", "Council district"],
  ["neighborhood", "Neighborhood"],
  ["scope", "Area"],
]);
let searchCoverageProjectionPromise;

async function canonicalSearchCoverage(payload) {
  if (!payload?.federated) return payload?.coverage || null;
  try {
    searchCoverageProjectionPromise ||= import("./search_capability_projection.mjs");
    const { canonicalSearchCoverage: projectCoverage } = await searchCoverageProjectionPromise;
    return projectCoverage(payload);
  } catch {
    return payload?.coverage || null;
  }
}

function clean(value, max = MAX_QUERY_LENGTH) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function queryFromLocation() {
  const params = new URLSearchParams(location.search);
  return clean(params.get("q"));
}

function includeArchivedFromLocation() {
  return new URLSearchParams(location.search).get("archive") === "1";
}

/**
 * The active front-door scope, read from `/search/`'s own URL. This is the
 * one source of truth for "all sources" versus an explicit narrowing —
 * never inferred from a referrer, prior page, or route context.
 */
function scopeFromLocation() {
  return searchFrontDoorScopeFromParams(new URLSearchParams(location.search));
}

// Named "source_scope", not "scope": PLACE_KEYS already uses the bare
// "scope" query parameter for an unrelated place/Area context (see
// placeFromLocation/preservePlaceFields above), and this front-door
// narrowing must never collide with it.
function preserveScopeField(form, scope) {
  if (!form || scope.id === "all") return;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "source_scope";
  input.value = scope.id;
  form.append(input);
}

function scopeBarHtml(scope) {
  const target = SEARCH_FRONT_DOOR_SCOPES[scope.narrow_target];
  const href = searchFrontDoorHref(target.id, new URLSearchParams(location.search));
  const sentence = tr(scope.sentence_key, null, {
    search_scope_all: "Searching all public records",
    search_scope_contracts: "Searching city contracts",
    search_scope_consultations: "Searching public consultations",
  }[scope.sentence_key] || "Searching all public records");
  return `<div class="topic-search-scopebar" data-search-scope data-search-scope-id="${scope.id}">
    <p class="topic-search-scope-active"><strong data-search-scope-label>${sentence}</strong></p>
    <a class="mini topic-search-scope-toggle" data-search-scope-toggle="${target.id}" href="${href}">${tr(scope.narrow_label_key, null, target.id === "all" ? "Search all public records" : "Contracts only")}</a>
  </div>`;
}

function renderScopeBar(root, scope) {
  const bar = root.querySelector("[data-search-scope]");
  if (!bar) return;
  bar.outerHTML = scopeBarHtml(scope);
}

/**
 * Hide the family lanes an explicit narrowing does not request. A scope is
 * never inferred from route context; this only reflects the scope the URL
 * already states, so a resident who follows the visible toggle sees the same
 * families the URL and coverage receipt already describe.
 */
function applyScopeLaneVisibility(root, scope) {
  const allowed = scope.domains
    ? new Set(scope.domains.map((domain) => SEARCH_SCOPE_DOMAIN_FAMILIES[domain] || domain))
    : null;
  for (const lane of root.querySelectorAll("[data-semantic-family]")) {
    lane.hidden = Boolean(allowed) && !allowed.has(lane.dataset.semanticFamily);
  }
  for (const lane of root.querySelectorAll("[data-search-lane]")) {
    lane.hidden = Boolean(allowed) && !allowed.has(lane.dataset.searchLane);
  }
}

function remembersSearchReturnDestination(destination) {
  if (destination.pathname.startsWith("/consultations/")) return true;
  // Board-decision destinations keep the fragment so Back can restore focus
  // on the same result after the reader opens the exact decision.
  if (
    destination.pathname.startsWith("/community-boards/")
    && /#board-decision-[A-Za-z0-9_-]+/.test(destination.hash || "")
  ) {
    return true;
  }
  return false;
}

function rememberSearchReturnState(root) {
  if (!root || root.dataset.searchReturnStateBound === "true") return;
  root.dataset.searchReturnStateBound = "true";
  root.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link) return;
    const destination = new URL(link.href, location.href);
    if (!remembersSearchReturnDestination(destination)) return;
    try {
      sessionStorage.setItem(SEARCH_RETURN_STATE_KEY, JSON.stringify({
        route: `${location.pathname}${location.search}`,
        scroll_y: Math.round(window.scrollY),
        focus_href: document.activeElement?.getAttribute("href") || link.getAttribute("href"),
      }));
    } catch {
      // A blocked session store must never prevent opening the detail.
    }
  });
}

function restoreSearchReturnState(root) {
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(SEARCH_RETURN_STATE_KEY) || "null");
  } catch {
    return;
  }
  if (!saved || saved.route !== `${location.pathname}${location.search}`) return;
  const target = [...root.querySelectorAll("a[href]")].find((link) => (
    link.getAttribute("href") === saved.focus_href && link.offsetParent !== null
  ));
  const restore = (attempt = 0) => {
    window.scrollTo(0, Number(saved.scroll_y) || 0);
    target?.focus({ preventScroll: true });
    if (target && document.activeElement !== target && attempt < 5) {
      setTimeout(() => restore(attempt + 1), 25);
      return;
    }
    try {
      sessionStorage.removeItem(SEARCH_RETURN_STATE_KEY);
    } catch {
      // Restoration is complete even if cleanup is unavailable.
    }
  };
  requestAnimationFrame(restore);
}

function placeFromLocation() {
  const params = new URLSearchParams(location.search);
  return PLACE_KEYS
    .map(([key, label]) => [label, clean(params.get(key), 80)])
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value}`)
    .join(" · ");
}

function preservePlaceFields(form) {
  const params = new URLSearchParams(location.search);
  for (const [key] of PLACE_KEYS) {
    const value = clean(params.get(key), 80);
    if (!value) continue;
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = key;
    input.value = value;
    form.append(input);
  }
}

function apiOrigins() {
  return [...new Set([
    window.CROL_API_ORIGIN || SEARCH_API_ORIGIN,
    window.CROL_API_FALLBACK_ORIGIN || SEARCH_API_FALLBACK_ORIGIN,
  ])];
}

function tr(key, vars, fallback) {
  const translated = window.t?.(key, vars);
  if (translated && translated !== key) return translated;
  if (!vars) return fallback;
  return Object.entries(vars).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    fallback,
  );
}

function laneElements(root, lane) {
  const section = root.querySelector(`[data-search-lane="${lane}"]`);
  return {
    section,
    status: section?.querySelector(".topic-search-lane-status"),
    body: section?.querySelector(".topic-search-lane-body"),
  };
}

function setLaneState(root, lane, statusText, bodyText, className = "") {
  const elements = laneElements(root, lane);
  if (elements.status) {
    elements.status.removeAttribute("data-i18n");
    elements.status.textContent = statusText;
  }
  if (elements.body) {
    elements.body.removeAttribute("data-i18n");
    elements.body.className = `topic-search-lane-body${className ? ` ${className}` : ""}`;
    elements.body.textContent = bodyText;
  }
}

function semanticLaneElements(root, family) {
  const section = root.querySelector(`[data-semantic-family="${family}"]`);
  return {
    section,
    status: section?.querySelector(".topic-search-lane-status"),
    body: section?.querySelector(".topic-search-lane-body"),
  };
}

function setSemanticLaneState(root, family, statusText, bodyText, className = "") {
  const elements = semanticLaneElements(root, family);
  if (elements.status) {
    elements.status.removeAttribute("data-i18n");
    elements.status.textContent = statusText;
  }
  if (elements.body) {
    elements.body.removeAttribute("data-i18n");
    elements.body.className = `topic-search-lane-body${className ? ` ${className}` : ""}`;
    elements.body.textContent = bodyText;
    elements.body.setAttribute("aria-busy", className === "is-loading" ? "true" : "false");
  }
}

/**
 * Empty-lane paint for combined Search. `not_covered` is a standing coverage
 * gap (index not ready), not a transient fetch failure — keep it aligned with
 * the legacy keyword path so readers do not see a false Retry error.
 */
export function combinedEmptyLanePresentation({
  familyStatus = null,
  incomplete = false,
  translate = null,
} = {}) {
  const trFn = typeof translate === "function"
    ? translate
    : (key, _vars, fallback) => fallback || key;
  if (familyStatus === "not_covered") {
    return Object.freeze({
      status: "Not covered",
      body: "Keyword search is not available for this family yet.",
      className: "",
      retry: false,
    });
  }
  if (incomplete || familyStatus === "unknown") {
    return Object.freeze({
      status: trFn("topic_search_unavailable_status", null, "Unavailable"),
      body: trFn("could_not_reach", null, "The latest CityScroll snapshot is unavailable. Retry."),
      className: "is-error",
      retry: true,
    });
  }
  return Object.freeze({
    status: trFn("topic_search_no_matches_status", null, "No matches"),
    body: trFn("topic_search_bounded_empty", null, "No matches in this bounded source set."),
    className: "",
    retry: false,
  });
}

export function searchResultHref(record) {
  return relevanceResultHref(record);
}

export function searchResultLane(record) {
  return searchFamilyForResult(record);
}

/**
 * Project one search result card: canonical title/full-record destinations stay
 * grounded, while Continue-in-* remains a separately named collection handoff.
 * Money results no longer rewrite the primary title into the collection route.
 */
function parseHtmlElement(html, doc = document) {
  const template = doc.createElement("template");
  if (template && "content" in template) {
    template.innerHTML = html;
    return template.content.firstElementChild || template.content.children?.[0] || null;
  }
  const wrap = doc.createElement("div");
  wrap.innerHTML = html;
  return wrap.firstElementChild || wrap.children?.[0] || null;
}

export function renderSearchResultCard(record, payload, doc = document) {
  const html = renderUniversalSearchResultHtml(record);
  if (!html) return null;
  const card = parseHtmlElement(html, doc);
  if (!card) return null;
  const destination = searchDestinationForResult(record);
  const href = buildSearchLensHandoffHref(
    record,
    payload,
    typeof location !== "undefined" ? location.search : "",
  );
  if (destination && href) {
    const action = doc.createElement("p");
    action.className = "topic-search-result-handoff";
    const link = doc.createElement("a");
    link.href = href;
    link.dataset.searchHandoff = destination.surface;
    link.textContent = typeof globalThis.t === "function"
      ? globalThis.t("search_handoff_continue", { surface: destination.label })
      : `Continue in ${destination.label}`;
    action.append(link);
    card.append(action);
  }
  return card;
}

function renderResult(record, payload) {
  return renderSearchResultCard(record, payload);
}

function appendFamilyReceipt(body, family) {
  if (!family) return;
  const receipt = document.createElement("p");
  receipt.className = "topic-search-lane-source";
  receipt.textContent = [
    clean(family.source, 240),
    family.coverage?.freshness_state === "hybrid" && family.as_of
      ? `as of ${humanDateText(clean(family.as_of, 160))} · published snapshot plus live records`
      : family.as_of ? `as of ${humanDateText(clean(family.as_of, 160))}` : null,
    "Keyword search",
  ].filter(Boolean).join(" · ");
  body.append(receipt);
}

function renderResults(root, plan) {
  const payload = plan.keyword_payload;
  const families = new Map((payload?.lanes || []).map((family) => [family?.id, family]));
  let renderedCount = 0;
  for (const group of plan.families) {
    const lane = group.id;
    const items = group.items;
    const elements = laneElements(root, lane);
    if (!elements.body) continue;
    const family = families.get(lane);
    elements.status.textContent = items.length === 1
      ? tr("one_result", null, "1 result")
      : items.length
        ? tr("results_count", { n: items.length }, "{n} results")
        : tr("topic_search_no_matches_status", null, "No matches");
    elements.body.className = "topic-search-lane-body";
    elements.body.replaceChildren();
    if (!items.length) {
      if (family?.status === "unknown") {
        elements.status.textContent = tr("topic_search_unavailable_status", null, "Unavailable");
        elements.body.classList.add("is-error");
        const note = document.createElement("p");
        note.textContent = "This source could not be checked right now.";
        elements.body.append(note);
        const query = clean(new URLSearchParams(location.search).get("q"), MAX_QUERY_LENGTH);
        if (query) {
          const recovery = document.createElement("p");
          recovery.className = "topic-search-retry";
          const retry = document.createElement("a");
          retry.href = `/search/?q=${encodeURIComponent(query)}`;
          retry.textContent = tr("buyer_history_retry", null, "Try again");
          recovery.append(retry);
          elements.body.append(recovery);
        }
      } else if (family?.status === "not_covered") {
        elements.status.textContent = "Not covered";
        elements.body.textContent = "Keyword search is not available for this family yet.";
      } else {
        elements.body.textContent = "No keyword matches in this snapshot.";
      }
      appendFamilyReceipt(elements.body, family);
      continue;
    }
    const list = document.createElement("div");
    list.className = "topic-search-results";
    for (const item of items) {
      const rendered = renderResult(item.record, payload);
      if (rendered) {
        list.append(rendered);
        renderedCount += 1;
      }
    }
    elements.body.append(list);
    appendFamilyReceipt(elements.body, family);
  }
  return renderedCount;
}

function renderCoverage(root, coverage, matchCount = null) {
  const template = document.createElement("template");
  template.innerHTML = renderUniversalSearchCoverageHtml(coverage, {
    matchCount,
    translate: tr,
  });
  const next = template.content.firstElementChild;
  next.setAttribute("aria-busy", "false");
  const current = root.querySelector("[data-search-coverage]");
  if (current) current.replaceWith(next);
  else root.querySelector(".topic-search-lanes")?.before(next);
}

function renderLoadingState(root) {
  const status = root.querySelector("[data-search-coverage]");
  if (!status) return;
  status.className = "topic-search-coverage is-loading";
  status.dataset.coverageState = "loading";
  status.removeAttribute("hidden");
  status.setAttribute("aria-busy", "true");
  const message = document.createElement("p");
  const spinner = document.createElement("span");
  spinner.className = "loading";
  spinner.setAttribute("aria-hidden", "true");
  const copy = document.createElement("strong");
  copy.textContent = tr("topic_search_searching", null, "Searching…");
  message.append(spinner, copy);
  status.replaceChildren(message);
}

function appendHighlightedText(node, text, terms = []) {
  const sourceText = String(text || "");
  const needles = [...new Set((terms || []).map((term) => clean(term, 120)).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  if (!needles.length) {
    node.textContent = sourceText;
    return node;
  }
  const escaped = needles.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  let pattern;
  try {
    pattern = new RegExp(escaped.join("|"), "giu");
  } catch {
    node.textContent = sourceText;
    return node;
  }
  let cursor = 0;
  for (const match of sourceText.matchAll(pattern)) {
    const index = match.index ?? cursor;
    if (index > cursor) node.append(document.createTextNode(sourceText.slice(cursor, index)));
    const mark = document.createElement("mark");
    mark.textContent = match[0];
    node.append(mark);
    cursor = index + match[0].length;
  }
  if (cursor < sourceText.length) node.append(document.createTextNode(sourceText.slice(cursor)));
  return node;
}

function semanticPassageExcerpt(text, terms, maxLength = 520) {
  const sourceText = clean(text, 1_200);
  if (sourceText.length <= maxLength) return sourceText;
  const lowered = sourceText.toLocaleLowerCase("en-US");
  const ranges = [...new Set((terms || []).map((term) => clean(term, 120)).filter(Boolean))]
    .map((term) => {
      const index = lowered.indexOf(term.toLocaleLowerCase("en-US"));
      return index < 0 ? null : { start: index, end: index + term.length };
    })
    .filter(Boolean)
    .sort((left, right) => left.start - right.start);
  if (!ranges.length) return `${sourceText.slice(0, maxLength - 1)}…`;

  const merged = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end + 80) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  const coreLength = merged.reduce((total, range) => total + range.end - range.start, 0);
  const markerLength = 2 + Math.max(0, merged.length - 1) * 3;
  const context = Math.max(
    0,
    Math.floor((maxLength - coreLength - markerLength) / (merged.length * 2)),
  );
  const expanded = merged.map((range) => ({
    start: Math.max(0, range.start - context),
    end: Math.min(sourceText.length, range.end + context),
  }));
  const chunks = expanded.map((range) => sourceText.slice(range.start, range.end));
  return `${expanded[0].start ? "…" : ""}${chunks.join(" … ")}${expanded.at(-1).end < sourceText.length ? "…" : ""}`;
}

function sourceDataNode(tag, className, text, matchedTerms = []) {
  const node = document.createElement(tag);
  node.className = className;
  node.lang = "en";
  node.dir = "ltr";
  return appendHighlightedText(node, text, matchedTerms);
}

function renderSemanticCandidate(candidate) {
  const title = topicCandidateTitle(candidate);
  const href = candidate.source?.canonical_href || "";
  const rationale = tr(
    "topic_search_related_because",
    null,
    "Related because this source passage contains the topic words.",
  );
  const passage = candidate.passage?.text
    ? `<blockquote class="topic-search-result-passage" lang="en" dir="ltr"></blockquote>`
    : `<p class="topic-search-result-limit">${tr(
      "topic_search_evidence_limit",
      null,
      "Source passage text is unavailable for this candidate.",
    )}</p>`;
  const article = parseHtmlElement(recordCardHTML({
    id: candidate.candidate_id || "",
    kind: "record",
    title,
    href,
    facts: [{ text: rationale, className: "topic-search-result-reason" }],
  }, {
    tag: "article",
    heading: "h3",
    className: "topic-search-result topic-search-semantic-result",
    attributes: ` data-semantic-candidate="${String(candidate.candidate_id || "").replace(/[&<>"']/g, "")}"`,
    slots: { afterFacts: passage },
  }));
  if (!article) return document.createElement("article");
  const quote = article.querySelector(".topic-search-result-passage");
  if (quote && candidate.passage?.text) {
    appendHighlightedText(
      quote,
      semanticPassageExcerpt(candidate.passage.text, candidate.matched_terms),
      candidate.matched_terms,
    );
  }
  const titleNode = article.querySelector(".record-card-title-link, .record-card-title");
  if (titleNode) {
    titleNode.replaceChildren();
    appendHighlightedText(titleNode, title, candidate.matched_terms);
  }
  if (candidate.source?.url) {
    const source = document.createElement("a");
    source.className = "topic-search-result-source";
    source.href = candidate.source.url;
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    source.append(document.createTextNode(tr("topic_search_official_source", null, "Official source")));
    const arrow = document.createElement("span");
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "↗";
    source.append(arrow);
    article.append(source);
  }
  return article;
}

function renderSemanticResults(root, plan) {
  root.querySelector("[data-semantic-lanes]")?.removeAttribute("hidden");
  root.querySelector("[data-keyword-lanes]")?.setAttribute("hidden", "");
  renderCoverage(root, plan.coverage, plan.rendered_count);

  for (const group of plan.families) {
    const elements = semanticLaneElements(root, group.id);
    if (!elements.body || !elements.status) continue;
    elements.body.className = "topic-search-lane-body";
    elements.body.setAttribute("aria-busy", "false");
    elements.body.replaceChildren();
    if (!group.count) {
      elements.status.textContent = tr("topic_search_no_matches_status", null, "No matches");
      elements.body.textContent = tr(
        "topic_search_bounded_empty",
        null,
        "No matches in this bounded source set.",
      );
      continue;
    }
    elements.status.textContent = group.count === 1
      ? tr("one_result", null, "1 result")
      : tr("results_count", { n: group.count }, "{n} results");
    const list = document.createElement("div");
    list.className = "topic-search-results";
    group.items.forEach((item) => list.append(renderSemanticCandidate(item.candidate)));
    elements.body.append(list);
  }
}

function renderCombinedResults(root, plan) {
  root.querySelector("[data-semantic-lanes]")?.removeAttribute("hidden");
  root.querySelector("[data-keyword-lanes]")?.setAttribute("hidden", "");

  const keywordPayload = plan.keyword_payload;
  const families = new Map((keywordPayload?.lanes || []).map((family) => [family?.id, family]));

  let renderedCount = 0;
  for (const group of plan.families) {
    const elements = semanticLaneElements(root, group.id);
    if (!elements.body || !elements.status) continue;
    const count = group.count;
    elements.body.className = "topic-search-lane-body";
    elements.body.setAttribute("aria-busy", "false");
    elements.body.replaceChildren();
    elements.status.textContent = count === 1
      ? tr("one_result", null, "1 result")
      : count
        ? tr("results_count", { n: count }, "{n} results")
        : tr("topic_search_no_matches_status", null, "No matches");
    if (!count) {
      const family = families.get(group.id);
      const incomplete = (plan.incomplete_families || []).includes(group.id)
        || family?.status === "unknown";
      const presentation = combinedEmptyLanePresentation({
        familyStatus: family?.status || null,
        incomplete,
        translate: tr,
      });
      elements.status.removeAttribute("data-i18n");
      elements.body.removeAttribute("data-i18n");
      elements.status.textContent = presentation.status;
      elements.body.className = `topic-search-lane-body${presentation.className ? ` ${presentation.className}` : ""}`;
      elements.body.replaceChildren();
      if (presentation.retry) {
        const note = document.createElement("p");
        note.textContent = presentation.body;
        elements.body.append(note);
        const query = clean(new URLSearchParams(location.search).get("q"), MAX_QUERY_LENGTH);
        if (query) {
          const recovery = document.createElement("p");
          recovery.className = "topic-search-retry";
          const retry = document.createElement("a");
          retry.href = `/search/?q=${encodeURIComponent(query)}`;
          retry.textContent = tr("buyer_history_retry", null, "Try again");
          recovery.append(retry);
          elements.body.append(recovery);
        }
      } else {
        elements.body.textContent = presentation.body;
      }
      appendFamilyReceipt(elements.body, family);
      continue;
    }
    // The federated/keyword result is the one canonical result authority.
    // Semantic candidates render after it in their own labeled group — they
    // are evidence-preserving enrichment, never a second, competing result list.
    const canonicalItems = group.items.filter((item) => item.kind !== "semantic");
    const semanticItems = group.items.filter((item) => item.kind === "semantic");
    if (canonicalItems.length) {
      const list = document.createElement("div");
      list.className = "topic-search-results";
      for (const item of canonicalItems) {
        const rendered = renderResult(item.record, keywordPayload);
        if (rendered) {
          list.append(rendered);
          renderedCount += 1;
        }
      }
      elements.body.append(list);
    }
    if (semanticItems.length) {
      const enrichment = document.createElement("div");
      enrichment.className = "topic-search-enrichment";
      enrichment.dataset.searchEnrichment = "semantic";
      const list = document.createElement("div");
      list.className = "topic-search-results";
      for (const item of semanticItems) {
        list.append(renderSemanticCandidate(item.candidate));
        renderedCount += 1;
      }
      enrichment.append(list);
      elements.body.append(enrichment);
    }
    appendFamilyReceipt(elements.body, families.get(group.id));
  }
  renderCoverage(root, plan.coverage, renderedCount);
}

function renderLegacyResults(root, plan) {
  root.querySelector("[data-semantic-lanes]")?.setAttribute("hidden", "");
  root.querySelector("[data-keyword-lanes]")?.removeAttribute("hidden");
  const matchCount = renderResults(root, plan);
  renderCoverage(root, plan.coverage, matchCount);
}

function renderUnavailableState(root) {
  renderCoverage(root, null);
  const query = clean(new URLSearchParams(location.search).get("q"), MAX_QUERY_LENGTH);
  for (const family of SEMANTIC_CIVIC_OBJECT_FAMILIES) {
    setSemanticLaneState(
      root,
      family,
      tr("topic_search_unavailable_status", null, "Unavailable"),
      tr("could_not_reach", null, "The latest CityScroll snapshot is unavailable. Retry."),
      "is-error",
    );
  }
  if (!query) return;
  const lanes = root.querySelector("[data-semantic-lanes], [data-keyword-lanes]");
  if (!lanes || lanes.querySelector(".topic-search-retry")) return;
  const recovery = document.createElement("p");
  recovery.className = "topic-search-retry";
  recovery.dataset.searchOutcome = "unavailable";
  const retry = document.createElement("a");
  retry.href = `/search/?q=${encodeURIComponent(query)}`;
  retry.textContent = tr("buyer_history_retry", null, "Try again");
  recovery.append(retry);
  lanes.prepend(recovery);
}

/** Paint the settled execution. Every mode paints from the same render plan. */
function paintResults(root, plan) {
  if (plan.mode === "combined") renderCombinedResults(root, plan);
  else if (plan.mode === "semantic") renderSemanticResults(root, plan);
  else if (plan.mode === "legacy") renderLegacyResults(root, plan);
  else renderUnavailableState(root);
  bindSearchResultInspection(root);
  renderFamilyNav(root);
}

function renderInitialState(root, query) {
  root.querySelector("[data-semantic-lanes]")?.removeAttribute("hidden");
  root.querySelector("[data-keyword-lanes]")?.setAttribute("hidden", "");
  const instruction = tr("topic_search_enter", null, "Enter a topic to search public records.");
  const searching = tr("topic_search_searching", null, "Searching…");
  if (query) renderLoadingState(root);
  else root.querySelector("[data-search-coverage]")?.setAttribute("hidden", "");
  for (const family of SEMANTIC_CIVIC_OBJECT_FAMILIES) {
    setSemanticLaneState(
      root,
      family,
      query ? searching : tr("topic_search_waiting", null, "Waiting"),
      query ? searching : instruction,
      query ? "is-loading" : "",
    );
  }
  for (const lane of LANES) {
    setLaneState(root, "" + lane, "Waiting", instruction);
  }
  renderFamilyNav(root);
}

async function fetchSearchResults(query) {
  let lastError = null;
  for (const origin of apiOrigins()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const response = await fetch(`${origin}/search/candidates?q=${encodeURIComponent(query)}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (response.ok) {
        const payload = await response.json();
        if (payload?.schema === SEMANTIC_CANDIDATE_RESPONSE_SCHEMA || Array.isArray(payload?.results)) {
          return payload;
        }
        throw new Error("invalid search response");
      }
      if (response.status !== 404 && response.status < 500) throw new Error(`search HTTP ${response.status}`);
      lastError = new Error(`search HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error("search unavailable");
}

async function fetchKeywordResults(query, scope) {
  const path = searchFrontDoorRequestPath(scope?.id, query);
  let lastError = null;
  for (const origin of apiOrigins()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const response = await fetch(`${origin}${path}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (response.ok) {
        const payload = await response.json();
        if (!payload || !Array.isArray(payload.results)) throw new Error("invalid keyword search response");
        return payload;
      }
      if (response.status !== 404 && response.status < 500) throw new Error(`search HTTP ${response.status}`);
      lastError = new Error(`search HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error("keyword search unavailable");
}

async function loadResults(root, query, scope, includeArchived) {
  if (!query) return;
  renderLoadingState(root);
  const searching = tr("topic_search_searching", null, "Searching…");
  for (const family of SEMANTIC_CIVIC_OBJECT_FAMILIES) {
    setSemanticLaneState(
      root,
      family,
      searching,
      searching,
      "is-loading",
    );
  }
  const [candidateAttempt, keywordAttempt] = await Promise.allSettled([
    fetchSearchResults(query),
    fetchKeywordResults(query, scope),
  ]);
  const candidatePayload = candidateAttempt.status === "fulfilled" ? candidateAttempt.value : null;
  const keywordPayload = keywordAttempt.status === "fulfilled" ? keywordAttempt.value : null;
  const keywordCoverage = await canonicalSearchCoverage(keywordPayload);
  const semantic = candidatePayload
    ? normalizeSemanticCandidateResponse(candidatePayload, { expectedQuery: query })
    : null;
  const candidateLegacy = Array.isArray(candidatePayload?.results) ? candidatePayload : null;
  const hasSemanticResults = semantic?.state === "typed"
    && semantic.groups.some((group) => group.candidates.length);
  const hasKeywordResults = Boolean(keywordPayload?.results.length);

  lastResponse = await settledResponse({
    semantic,
    hasSemanticResults,
    keywordPayload,
    hasKeywordResults,
    keywordCoverage,
    candidateLegacy,
  });
  const plan = buildSearchRenderPlan(lastResponse, { scope, includeArchived });
  paintResults(root, plan);
  applyScopeLaneVisibility(root, scope);
  restoreSearchReturnState(root);
  observeSearchExecution(root, query, plan);
}

/** Resolve which response the reader actually ends up looking at. */
async function settledResponse({
  semantic,
  hasSemanticResults,
  keywordPayload,
  hasKeywordResults,
  keywordCoverage,
  candidateLegacy,
}) {
  if (semantic?.state === "typed" && hasSemanticResults && hasKeywordResults) {
    return { state: "combined", semantic, keyword: keywordPayload, keywordCoverage };
  }
  if (keywordPayload && hasKeywordResults) {
    return { state: "legacy", payload: keywordPayload, coverage: keywordCoverage };
  }
  if (semantic?.state === "typed") {
    return { state: "semantic", semantic, keyword: keywordPayload, keywordCoverage };
  }
  if (candidateLegacy) {
    return {
      state: "legacy",
      payload: candidateLegacy,
      coverage: await canonicalSearchCoverage(candidateLegacy),
    };
  }
  if (keywordPayload) {
    return { state: "legacy", payload: keywordPayload, coverage: keywordCoverage };
  }
  return { state: "unavailable" };
}

/** Repaint the browser-local recent searches. Never throws into the render path. */
function paintRecentSearches(root, entries) {
  const region = root?.querySelector("[data-search-recent-region]");
  if (!region) return;
  try {
    renderRecentSearches(region, {
      entries: entries ?? readRecentSearches(),
      translate: tr,
      onRemove: (path) => removeRecentSearch(path),
      onClear: () => clearRecentSearches(),
      fallbackFocus: root.querySelector("#search-query"),
    });
  } catch {
    // A convenience list must never cost the reader the search itself.
  }
}

/**
 * Observe the settled execution once, from the same plan that just painted.
 * Fail-soft by construction: nothing here is awaited and nothing can throw into
 * the render path, so Search behaves identically whether or not intake works.
 *
 * Three projections leave here and they are independent of one another: the
 * private operational receipt; this browser's own local recent-search trail; and
 * — only if the reader is recognized, which the Worker decides — this account's
 * recent-search continuation. Any of them can fail without touching the others
 * or the page.
 *
 * All three describe one execution, so they share one execution identity minted
 * here. The browser-local trail is written first and never waits on anything, so
 * a reader keeps a way back to this search whether the intake is reachable,
 * hostile, or absent, and whether or not an account is recognized.
 */
function observeSearchExecution(root, query, plan) {
  const executionId = newSearchHistoryExecutionId();
  const scope = searchActivityScope(new URLSearchParams(location.search));
  try {
    paintRecentSearches(root, recordRecentSearch({ query, scope, searchExecutionId: executionId }));
  } catch {
    // Storage that is blocked, full, or hostile leaves Search untouched.
  }
  try {
    void recordSearchExecution(plan, { query, scope, origins: apiOrigins() });
  } catch {
    // A completed Search never depends on its own observation.
  }
  try {
    void rememberSearchExecution(root, query, executionId);
  } catch {
    // Nor on whether the reader has an account that could remember it.
  }
}

/* ---- recognized-account recent searches (a continuation, never a dependency) ---- */

function searchHistoryIsland(root) {
  return root?.querySelector("[data-search-history]") || null;
}

/*
 * The read, the append after a settled search, and each removal are independent
 * requests that can answer out of order. A ticket taken when a request is issued
 * decides which answer is allowed to paint, so a slow earlier read can never
 * restore a search the reader just removed.
 */
let searchHistoryIssued = 0;
let searchHistoryPainted = 0;

function searchHistoryTicket() {
  searchHistoryIssued += 1;
  return searchHistoryIssued;
}

/**
 * Paint the island from one endpoint answer. States a reader cannot act on
 * render nothing and stay hidden, so an expired session or an unavailable store
 * leaves the Search page exactly as it is for an anonymous reader.
 */
function paintSearchHistory(root, result, ticket = searchHistoryTicket()) {
  const island = searchHistoryIsland(root);
  if (!island || ticket < searchHistoryPainted) return null;
  searchHistoryPainted = ticket;
  const state = searchHistoryUiState({
    fetchFailed: !!result?.failed,
    responseOk: result?.ok !== false,
    responseState: result?.state ?? null,
    entryCount: result?.entries?.length || 0,
  });
  const html = searchHistoryIslandHtml(state, { entries: result?.entries || [] });
  island.dataset.searchHistoryState = state;
  island.innerHTML = html;
  island.hidden = !html;
  return state;
}

/** Read this account's remembered searches once per page load. */
async function loadSearchHistory(root) {
  if (!searchHistoryIsland(root)) return;
  const ticket = searchHistoryTicket();
  paintSearchHistory(root, { ok: true, state: null, entries: [], failed: false }, ticket);
  paintSearchHistory(root, await readAccountSearchHistory({ origins: apiOrigins() }), ticket);
}

/**
 * Offer the settled search to the account history. An anonymous browser is told
 * it is anonymous and nothing is stored, so recognition later cannot adopt a
 * search that was run without it.
 */
async function rememberSearchExecution(root, query, executionId) {
  const entry = buildSearchHistoryEntry({
    query,
    scope: searchHistoryScope(new URLSearchParams(location.search)),
    executionId,
  });
  if (!entry) return;
  const ticket = searchHistoryTicket();
  const result = await appendAccountSearchHistory(entry, { origins: apiOrigins() });
  if (result?.state === "recognized") paintSearchHistory(root, result, ticket);
}

/** Remove one remembered search, or all of them, and repaint from the answer. */
function installSearchHistoryControls(root) {
  const island = searchHistoryIsland(root);
  if (!island) return;
  island.addEventListener("click", (event) => {
    const remove = event.target.closest?.("[data-search-history-remove]");
    const clear = event.target.closest?.("[data-search-history-clear]");
    if (!remove && !clear) return;
    event.preventDefault();
    const origins = apiOrigins();
    const ticket = searchHistoryTicket();
    const pending = remove
      ? removeAccountSearchHistoryEntry(remove.dataset.searchHistoryRemove, { origins })
      : clearAccountSearchHistory({ origins });
    void pending.then((result) => paintSearchHistory(root, result, ticket)).catch(() => {});
  });
}

let lastResponse = null;
let activeScope = SEARCH_FRONT_DOOR_SCOPES.all;
let activeIncludeArchived = false;

function repaintResults(root) {
  // Language switches repaint the same settled execution; they never re-observe it.
  if (lastResponse) paintResults(root, buildSearchRenderPlan(lastResponse, {
    scope: activeScope,
    includeArchived: activeIncludeArchived,
  }));
}

function render() {
  const root = document.querySelector("[data-search-document]");
  if (!root) return;
  const query = queryFromLocation();
  activeScope = scopeFromLocation();
  activeIncludeArchived = includeArchivedFromLocation();
  rememberSearchReturnState(root);
  const heading = root.querySelector("#search-heading");
  const input = root.querySelector("#search-query");
  const context = root.querySelector("[data-search-place]");
  if (query) heading?.removeAttribute("data-i18n");
  const paintHeading = () => {
    if (heading) heading.textContent = query
      ? tr("topic_search_results_for", { query }, "Results for {query}")
      : tr("topic_search_heading", null, "What's happening in your city?");
  };
  paintHeading();
  if (input) input.value = query;
  const archiveToggle = root.querySelector("[data-search-archive]");
  if (archiveToggle) archiveToggle.checked = activeIncludeArchived;
  const place = placeFromLocation();
  if (context && place) {
    context.textContent = `Place context · ${place}`;
    context.hidden = false;
  }
  const form = root.querySelector("[data-search-form]");
  if (form) preservePlaceFields(form);
  if (form) preserveScopeField(form, activeScope);
  renderScopeBar(root, activeScope);
  applyScopeLaneVisibility(root, activeScope);
  paintRecentSearches(root);
  renderInitialState(root, query);
  void paintConnectedHistoryJourney(root, query);
  installSearchHistoryControls(root);
  void loadSearchHistory(root);
  void loadResults(root, query, activeScope, activeIncludeArchived);
  window.initSubpageLangSwitcher?.(() => {
    paintHeading();
    paintRecentSearches(root);
    renderScopeBar(root, activeScope);
    if (lastResponse) repaintResults(root);
    else renderInitialState(root, query);
  });
  // The language switcher paints static data-i18n text during initialization.
  // Restore the query-bearing title afterward because it is runtime copy.
  paintHeading();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true });
  else render();
}
