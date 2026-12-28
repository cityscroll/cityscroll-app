/**
 * Inspectable comparison populations with a switchable unit of analysis.
 *
 * An admitted comparison answers one question about one subject. The answer is
 * only reproducible when its denominator is inspectable: which records qualify
 * as the reference population, how many were eligible, how many matched, which
 * were excluded and why, when the evidence was observed, and what metric was
 * measured. This module renders exactly that, and lets the reader ask the same
 * question at the paired unit the comparison supports — a solicitation and its
 * class, a buyer and the market, a facility and its operator, a project and its
 * board, a matched panel and its policy period.
 *
 * Boundaries kept here:
 * - Measurement and admission happen upstream. This module never computes a
 *   score, rank, or allegation, and never admits a new comparison.
 * - A negative claim (for example "no successor exists") is not a denominator
 *   question: it stays unpublished upstream and is refused here at every unit.
 * - A cohort under the family minimum shows exact counts but withholds its
 *   member list, and is marked unsupported rather than silently shown.
 * - Absent input renders unavailable with a reason, never as a zero.
 *
 * Everything here is pure. Nothing fetches, reads a clock, or contacts a
 * publisher; the caller hands in the population and the display context.
 */

import { normalizeInvestigationComparativeSignal } from "./investigation_comparative_signal.mjs";

export const RESEARCH_COMPARE_SCHEMA = "cityscroll.research_compare.v1";
export const COMPARISON_POPULATION_SCHEMA = "cityscroll.comparison_population.v1";

/** Units of analysis a comparison may switch between, in supported pairs. */
export const COMPARISON_UNITS = Object.freeze({
  solicitation: Object.freeze({
    id: "solicitation",
    label: "Solicitation",
    member_label: "bid",
    switch_to: "solicitation_class",
  }),
  solicitation_class: Object.freeze({
    id: "solicitation_class",
    label: "Solicitation class",
    member_label: "solicitation",
    switch_to: "solicitation",
  }),
  buyer: Object.freeze({
    id: "buyer",
    label: "Buyer",
    member_label: "contract",
    switch_to: "market",
  }),
  market: Object.freeze({
    id: "market",
    label: "Market",
    member_label: "buyer",
    switch_to: "buyer",
  }),
  facility: Object.freeze({
    id: "facility",
    label: "Facility",
    member_label: "operating period",
    switch_to: "operator",
  }),
  operator: Object.freeze({
    id: "operator",
    label: "Operator",
    member_label: "facility",
    switch_to: "facility",
  }),
  project: Object.freeze({
    id: "project",
    label: "Project",
    member_label: "request",
    switch_to: "board",
  }),
  board: Object.freeze({
    id: "board",
    label: "Board",
    member_label: "project",
    switch_to: "project",
  }),
  matched_panel: Object.freeze({
    id: "matched_panel",
    label: "Matched panel",
    member_label: "member",
    switch_to: "policy_period",
  }),
  policy_period: Object.freeze({
    id: "policy_period",
    label: "Policy period",
    member_label: "period",
    switch_to: "matched_panel",
  }),
});

/** Query keys this surface reads and preserves across a unit switch. */
export const RESEARCH_COMPARE_QUERY_KEYS = Object.freeze([
  "rc_unit",
  "rc_subject",
  "rc_release",
]);

/** Date and release keys carried alongside the analytical filter keys. */
export const RESEARCH_COMPARE_CONTEXT_KEYS = Object.freeze([
  "as_of",
  "known_as_of",
  "release",
]);

/** Peer lists are bounded; a larger population is counted, not enumerated. */
export const MAX_COMPARISON_PEER_LIST = 12;
/** A caller-supplied member roster above this size is refused, not truncated. */
export const MAX_COMPARISON_MEMBERS = 2000;
/** Exclusion reasons beyond this many distinct kinds are collapsed to "other". */
export const MAX_EXCLUSION_REASONS = 8;

export const COMPARISON_POPULATION_STATES = Object.freeze([
  "supported",
  "unsupported_small_cohort",
  "unavailable",
]);

function text(value, max = 300) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function nullableText(value, max = 300) {
  const cleaned = text(value, max);
  return cleaned || null;
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function isoDay(value) {
  const day = text(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== day ? null : day;
}

function safeHref(value) {
  const href = text(value, 500);
  if (href.startsWith("/") && !href.startsWith("//")) return href;
  try {
    const url = new URL(href);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function unavailable(unit, subject, reason) {
  return {
    schema: COMPARISON_POPULATION_SCHEMA,
    state: "unavailable",
    reason,
    unit: unit || null,
    subject: subject || null,
    reference_count: null,
    eligible_count: null,
    matched_count: null,
    excluded_count: null,
    exclusions: [],
    peers_withheld: false,
    observation: null,
    metric: null,
    peers: [],
    peer_set_href: null,
    source_links: [],
  };
}

function subjectOf(value) {
  const id = text(value?.id, 200);
  const label = text(value?.label, 300);
  return id && label ? { id, label, type: text(value?.type, 80) || "record" } : null;
}

function memberOf(value) {
  const id = text(value?.id, 200);
  const label = text(value?.label, 300) || id;
  if (!id) return null;
  const eligible = value?.eligible === true;
  const matched = eligible && value?.matched === true;
  return {
    id,
    label,
    eligible,
    matched,
    exclusion_reason: eligible ? null : (nullableText(value?.exclusion_reason, 120) || "not_eligible"),
    href: safeHref(value?.href),
  };
}

function mergeExclusions(members, extra) {
  const byReason = new Map();
  for (const member of members) {
    if (member.eligible) continue;
    byReason.set(member.exclusion_reason, (byReason.get(member.exclusion_reason) || 0) + 1);
  }
  for (const entry of Array.isArray(extra) ? extra : []) {
    const reason = nullableText(entry?.reason, 120);
    const count = nonNegativeInteger(entry?.count);
    if (!reason || count == null) continue;
    byReason.set(reason, (byReason.get(reason) || 0) + count);
  }
  return [...byReason.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([reason, count]) => ({ reason, count }));
}

/**
 * Normalize one comparison population. The caller supplies either the member
 * roster (counts are derived) or aggregate counts (adopted with a consistency
 * check). Members and counts may both be present; a contradiction is refused.
 */
export function comparisonPopulation(input) {
  if (input == null || typeof input !== "object") {
    return unavailable(null, null, "missing_population_input");
  }
  const unit = COMPARISON_UNITS[text(input.unit, 80)] || null;
  const subject = subjectOf(input.subject);
  if (!unit) return unavailable(null, subject, "unsupported_unit");
  if (!subject) return unavailable(unit, null, "missing_subject");

  const metric = input.metric && typeof input.metric === "object" ? {
    id: text(input.metric.id, 120),
    method: text(input.metric.method, 160),
    definition: text(input.metric.definition, 1000),
    polarity: text(input.metric.polarity, 20) || "positive",
  } : null;
  if (!metric?.id || !metric.method || !metric.definition) {
    return unavailable(unit, subject, "missing_metric_definition");
  }
  // A missing successor can reflect publication coverage, not an observed
  // negative outcome. That claim stays unpublished upstream; no unit switch
  // here may present it as a measured denominator.
  if (metric.polarity === "negative") {
    return unavailable(unit, subject, "negative_claim_not_a_population");
  }

  const start = isoDay(input.window?.start);
  const end = isoDay(input.window?.end);
  if (!start || !end) return unavailable(unit, subject, "missing_observation_window");

  const rawMembers = Array.isArray(input.members) ? input.members : null;
  if (rawMembers && rawMembers.length > MAX_COMPARISON_MEMBERS) {
    return unavailable(unit, subject, "member_roster_over_limit");
  }
  const members = rawMembers ? rawMembers.map(memberOf).filter(Boolean) : null;
  const counts = input.counts && typeof input.counts === "object" ? input.counts : null;

  let reference = nonNegativeInteger(counts?.reference ?? input.reference_count);
  let eligible = nonNegativeInteger(counts?.eligible ?? input.eligible_count);
  let matched = nonNegativeInteger(counts?.matched ?? input.matched_count);
  let exclusions = null;
  if (members) {
    const derivedEligible = members.filter((member) => member.eligible).length;
    const derivedMatched = members.filter((member) => member.matched).length;
    if (eligible != null && eligible !== derivedEligible) {
      return unavailable(unit, subject, "inconsistent_accounting");
    }
    if (matched != null && matched !== derivedMatched) {
      return unavailable(unit, subject, "inconsistent_accounting");
    }
    eligible = derivedEligible;
    matched = derivedMatched;
    if (reference != null && reference < members.length) {
      return unavailable(unit, subject, "inconsistent_accounting");
    }
    reference = reference ?? members.length;
    exclusions = mergeExclusions(members, counts?.exclusions ?? input.extra_exclusions);
  } else if (counts || eligible != null) {
    if (eligible == null) return unavailable(unit, subject, "missing_eligible_count");
    if (matched != null && matched > eligible) {
      return unavailable(unit, subject, "inconsistent_accounting");
    }
    if (reference != null && reference < eligible) {
      return unavailable(unit, subject, "inconsistent_accounting");
    }
    if (Array.isArray(counts?.exclusions)) {
      const listed = mergeExclusions([], counts.exclusions);
      exclusions = listed.length ? listed : null;
    }
  } else {
    return unavailable(unit, subject, "missing_population_counts");
  }

  const excludedTotal = exclusions == null
    ? (reference != null && eligible != null ? null : null)
    : exclusions.reduce((sum, entry) => sum + entry.count, 0);
  const minimumPeers = Number.isInteger(input.minimum_peers) && input.minimum_peers >= 1
    ? input.minimum_peers
    : 1;
  const supported = eligible != null && eligible >= minimumPeers;
  const peers = supported && members
    ? members.filter((member) => member.eligible).slice(0, MAX_COMPARISON_PEER_LIST)
    : [];

  const sourceLinks = (Array.isArray(input.source_links) ? input.source_links : [])
    .map((entry) => {
      const href = safeHref(entry?.href);
      const sourceContractId = text(entry?.source_contract_id, 160);
      return href && sourceContractId
        ? { source_contract_id: sourceContractId, label: text(entry?.label, 200) || sourceContractId, href }
        : null;
    })
    .filter(Boolean)
    .slice(0, 8);

  return {
    schema: COMPARISON_POPULATION_SCHEMA,
    state: supported ? "supported" : "unsupported_small_cohort",
    reason: null,
    unit,
    subject,
    reference_count: reference,
    eligible_count: eligible,
    matched_count: matched,
    excluded_count: excludedTotal,
    exclusions: exclusions || [],
    exclusions_recorded: exclusions != null,
    peers_withheld: !supported && members != null,
    observation: {
      window: { start, end, end_inclusive: input.window?.end_inclusive === true },
      observed_on: isoDay(input.observed_on),
      release: nullableText(input.release, 200),
    },
    metric,
    peers,
    peers_total: supported && members ? members.filter((member) => member.eligible).length : null,
    peer_set_href: safeHref(input.peer_set_href),
    source_links: sourceLinks,
    ...(input.reader != null ? { reader: readerFinding(input.reader) } : {}),
  };
}

/** One switch link for each supported paired unit, keeping the same subject. */
export function comparisonUnitSwitch(population, { hrefFor }) {
  if (population?.state !== "supported" && population?.state !== "unsupported_small_cohort") return [];
  const target = COMPARISON_UNITS[population.unit?.switch_to];
  if (!target || typeof hrefFor !== "function") return [];
  const href = safeHref(hrefFor(target.id, population.subject));
  return href ? [{ unit: target.id, label: target.label, href }] : [];
}

/**
 * Carry the comparison context — selected unit, subject, release, the reader's
 * date cut, and any analytical filter keys already present — from one URL to
 * another. Unknown keys are not invented; absent values are simply not copied.
 */
export function preserveResearchCompareQuery(source, target, { filterKeys = [] } = {}) {
  const sourceParams = new URLSearchParams(String(source || "").split("?", 2)[1] || "");
  const targetParts = String(target || "").split("?", 2);
  if (!targetParts[0]) return target;
  const targetParams = new URLSearchParams(targetParts[1] || "");
  const keys = [...RESEARCH_COMPARE_QUERY_KEYS, ...RESEARCH_COMPARE_CONTEXT_KEYS, ...filterKeys];
  for (const key of keys) {
    if (sourceParams.has(key)) targetParams.set(key, sourceParams.get(key));
  }
  const query = targetParams.toString();
  return `${targetParts[0]}${query ? `?${query}` : ""}`;
}

/** Build a unit-switch URL that preserves the current filters, date and release. */
export function comparisonUnitHref(base, { unit, subject, filters = {}, as_of, known_as_of, release } = {}) {
  const target = COMPARISON_UNITS[text(unit, 80)];
  const href = safeHref(base) || (String(base || "").startsWith("/") ? text(base, 500) : null);
  if (!target || !href) return null;
  const params = new URLSearchParams();
  params.set("rc_unit", target.id);
  const subjectId = text(subject?.id ?? subject, 200);
  if (subjectId) params.set("rc_subject", subjectId);
  for (const [key, value] of Object.entries(filters || {})) {
    const cleaned = text(value, 200);
    if (cleaned) params.set(text(key, 80), cleaned);
  }
  if (isoDay(as_of)) params.set("as_of", as_of);
  if (isoDay(known_as_of)) params.set("known_as_of", known_as_of);
  if (nullableText(release, 200)) params.set("release", text(release, 200));
  return `${href}?${params.toString()}`;
}

function countLine(population) {
  const parts = [];
  if (population.reference_count != null) parts.push(`Reference population: ${population.reference_count}`);
  if (population.eligible_count != null) parts.push(`Eligible: ${population.eligible_count}`);
  if (population.matched_count != null) parts.push(`Matched: ${population.matched_count}`);
  if (population.excluded_count != null) parts.push(`Excluded: ${population.excluded_count}`);
  else if (!population.exclusions_recorded) parts.push("Exclusions not separately recorded");
  return parts.join(" · ");
}

const EXCLUSION_LABELS = Object.freeze({
  missing_dates: "without usable dates",
  conflicting_prime_dates: "with conflicting dates",
  missing_amount: "without a usable amount",
  missing_subject_identity: "without a usable identifier",
  unresolved_agency_identity: "with an unresolved agency",
  invalid_amount: "with an unusable amount",
  not_eligible: "not eligible",
});

function exclusionLabel(reason) {
  return EXCLUSION_LABELS[reason] || text(reason, 120).replaceAll("_", " ");
}

const READER_PATTERNS = Object.freeze({
  registration_lag: "renewals_and_extensions",
  amount_change: "purchases",
});

/**
 * Copy a measured reader finding onto the population. The numbers are already
 * measured upstream. This does not rank, score, or derive a new figure.
 * An incomplete finding is omitted rather than stored as zero.
 */
function readerFinding(value) {
  if (!value || typeof value !== "object") return null;
  const pattern = text(value.pattern, 40);
  const group = text(value.group, 80);
  if (READER_PATTERNS[pattern] !== group) return null;
  if (pattern === "registration_lag") {
    const subjectDays = nonNegativeInteger(value.subject_days);
    const middleDays = nonNegativeInteger(value.middle_days);
    if (subjectDays == null || middleDays == null) return null;
    return { pattern, group, subject_days: subjectDays, middle_days: middleDays };
  }
  const subjectPercent = nonNegativeInteger(value.subject_percent);
  const middlePercent = nonNegativeInteger(value.middle_percent);
  if (subjectPercent == null || middlePercent == null) return null;
  return { pattern, group, subject_percent: subjectPercent, middle_percent: middlePercent };
}

/**
 * Render the population inspection as a self-contained section. Absent facts
 * are omitted or named as not recorded; nothing renders as an invented zero.
 */
export function renderComparisonPopulationView(population, { switches = [], return_href = null } = {}) {
  if (!population || population.schema !== COMPARISON_POPULATION_SCHEMA) return "";
  const unitLabel = esc(population.unit?.label || "Comparison");
  const subjectLabel = esc(population.subject?.label || "");
  const head = `<h2 class="research-compare-heading">Compare by ${unitLabel}</h2>`
    + (subjectLabel ? `<p class="research-compare-subject">${subjectLabel}</p>` : "");
  if (population.state === "unavailable") {
    const reason = text(population.reason, 120).replaceAll("_", " ");
    return `<section class="research-compare" data-research-compare="1" data-state="unavailable">`
      + `${head}<p class="research-compare-state">This comparison is not available: ${esc(reason)}.</p>`
      + `</section>`;
  }
  const state = population.state === "unsupported_small_cohort"
    ? `<p class="research-compare-state" data-state="unsupported_small_cohort">`
      + `Too few records support a comparison at this unit. The counts are exact; the member list is withheld.</p>`
    : "";
  const counts = countLine(population);
  const exclusions = population.exclusions.length
    ? `<ul class="research-compare-exclusions">${population.exclusions.map((entry) => (
      `<li>${entry.count} ${esc(exclusionLabel(entry.reason))}</li>`
    )).join("")}</ul>`
    : "";
  const observation = population.observation
    ? `<p class="research-compare-observation">Observed ${esc(population.observation.window.start)} through `
      + `${esc(population.observation.window.end)}`
      + `${population.observation.observed_on ? ` · Source observed ${esc(population.observation.observed_on)}` : ""}`
      + `${population.observation.release ? ` · Release ${esc(population.observation.release)}` : ""}</p>`
    : "";
  const metric = `<p class="research-compare-metric"><span class="research-compare-metric-name">${esc(population.metric.id)}</span>: `
    + `${esc(population.metric.definition)}</p>`;
  const peers = population.peers.length
    ? `<ul class="research-compare-peers">${population.peers.map((peer) => (
      peer.href
        ? `<li><a href="${esc(peer.href)}">${esc(peer.label)}</a></li>`
        : `<li>${esc(peer.label)}</li>`
    )).join("")}</ul>`
    : (population.peer_set_href
      ? `<p class="research-compare-peer-set"><a href="${esc(population.peer_set_href)}">Open the peer set</a></p>`
      : "");
  const sources = population.source_links.length
    ? `<ul class="research-compare-sources">${population.source_links.map((link) => (
      `<li><a href="${esc(link.href)}">${esc(link.label)}</a></li>`
    )).join("")}</ul>`
    : "";
  const switcher = switches.length
    ? `<p class="research-compare-switch">${switches.map((item) => (
      `<a class="act" data-unit-switch="${esc(item.unit)}" href="${esc(item.href)}">Compare by ${esc(item.label)}</a>`
    )).join(" ")}</p>`
    : "";
  const back = safeHref(return_href)
    ? `<p class="research-compare-return"><a href="${esc(return_href)}">Back to the previous view</a></p>`
    : "";
  return `<section class="research-compare" data-research-compare="1" data-unit="${esc(population.unit.id)}" data-state="${esc(population.state)}">`
    + `${head}${state}`
    + (counts ? `<p class="research-compare-counts">${esc(counts)}</p>` : "")
    + `${exclusions}${observation}${metric}${peers}${sources}${switcher}${back}`
    + `</section>`;
}

export const RESEARCH_COMPARE_ATTACHMENT_KEY = "research_compare";
export const RESEARCH_COMPARE_ATTACHMENT_SCHEMA = "cityscroll.research_compare_attachment.v1";
export const RESEARCH_COMPARE_SURFACES = Object.freeze([
  "analytical_read",
  "investigation_signal",
  "peer_set",
  "as_of_route",
]);

/** Unit ids that a published comparative signal may expose as a denominator. */
const SIGNAL_UNIT_BY_LEVEL = Object.freeze({
  solicitation: "solicitation",
  solicitation_class: "solicitation_class",
  buyer: "buyer",
  market: "market",
  facility: "facility",
  operator: "operator",
  project: "project",
  board: "board",
  matched_panel: "matched_panel",
  policy_period: "policy_period",
  award: "solicitation",
  registered_contract: "buyer",
});

/**
 * Read the selected unit, subject and release from a drill-through query string.
 * Invalid days are named; they are never coerced into a cut.
 */
export function researchCompareFromSearch(search) {
  const params = new URLSearchParams(typeof search === "string" ? search.replace(/^\?/, "") : "");
  const unitRaw = text(params.get("rc_unit"), 80);
  const unit = COMPARISON_UNITS[unitRaw] ? unitRaw : null;
  const subject = nullableText(params.get("rc_subject"), 200);
  const release = nullableText(params.get("release") || params.get("rc_release"), 200);
  const asOf = params.has("as_of") ? isoDay(params.get("as_of")) : null;
  const knownAsOf = params.has("known_as_of") ? isoDay(params.get("known_as_of")) : null;
  const invalid = [];
  if (params.has("rc_unit") && !unit) invalid.push("rc_unit");
  if (params.has("as_of") && params.get("as_of") !== "" && !asOf) invalid.push("as_of");
  if (params.has("known_as_of") && params.get("known_as_of") !== "" && !knownAsOf) invalid.push("known_as_of");
  return {
    unit,
    subject,
    release,
    as_of: asOf,
    known_as_of: knownAsOf,
    invalid,
  };
}

/**
 * Build an inspectable population from an already-admitted comparative signal
 * or Investigation item. Held states, negative claims and unpublished scores
 * stay unpublished: this returns unavailable rather than inventing a cohort.
 */
export function comparisonPopulationFromAdmitted(input = {}, options = {}) {
  if (!input || typeof input !== "object") {
    return unavailable(null, null, "missing_admitted_signal");
  }
  if (Object.hasOwn(input, "state") || Object.hasOwn(input, "backstage") || Object.hasOwn(input, "public_signal")) {
    const held = text(input.state, 80);
    if (held === "held_mnar") return unavailable(null, subjectOf(input.subject), "held_mnar_not_a_population");
    if (held) return unavailable(null, subjectOf(input.subject), "unpublished_signal_state");
  }
  const comparison = input.comparison && typeof input.comparison === "object" ? input.comparison : null;
  const metricSource = input.metric && typeof input.metric === "object"
    ? input.metric
    : (input.comparison_receipt && typeof input.comparison_receipt === "object"
      ? { id: input.comparison_receipt.metric_method, method: input.comparison_receipt.metric_method }
      : null);
  if (!comparison || !metricSource) {
    return unavailable(null, subjectOf(input.subject), "missing_admitted_comparison");
  }
  const level = text(
    options.unit
      || input.comparison_receipt?.peer_basis?.selected_level
      || comparison.population?.object_type
      || input.subject?.type,
    80,
  );
  const unitId = SIGNAL_UNIT_BY_LEVEL[level] || (COMPARISON_UNITS[level] ? level : null);
  const definition = text(
    options.metric_definition
      || input.comparison_receipt?.peer_basis?.inclusion_rule
      || metricSource.definition
      || metricSource.id,
    1000,
  );
  const members = Array.isArray(options.members) ? options.members : null;
  const eligible = nonNegativeInteger(comparison.eligible_count);
  const matched = nonNegativeInteger(
    options.matched_count ?? comparison.observed_count ?? comparison.matched_count,
  );
  const sourceLinks = Array.isArray(input.evidence)
    ? input.evidence.map((entry) => ({
      source_contract_id: entry?.source_contract_id,
      label: entry?.kind || entry?.source_contract_id,
      href: entry?.href,
    }))
    : [];
  return comparisonPopulation({
    unit: unitId,
    subject: input.subject,
    metric: {
      id: text(metricSource.id || metricSource.method, 120),
      method: text(metricSource.method || metricSource.id, 160),
      definition,
      polarity: text(metricSource.polarity || options.polarity, 20) || "positive",
    },
    window: comparison.window,
    observed_on: options.observed_on || isoDay(input.comparison_receipt?.generated_at?.slice?.(0, 10)),
    release: options.release || nullableText(input.comparison_receipt?.receipt_id, 200),
    counts: members ? undefined : {
      reference: nonNegativeInteger(options.reference_count) ?? eligible,
      eligible,
      matched,
      exclusions: options.exclusions,
    },
    members,
    extra_exclusions: options.exclusions,
    minimum_peers: options.minimum_peers,
    peer_set_href: options.peer_set_href || input.peer_set_href,
    source_links: sourceLinks,
  });
}

/**
 * Attach one comparison population to an existing analytical or Investigation
 * payload as a single added key. Every existing field stays as it was. Absent
 * input attaches unavailable with a reason, never a zero cohort.
 */
export function attachComparisonPopulation(payload, population, { surface } = {}) {
  if (!RESEARCH_COMPARE_SURFACES.includes(surface)) {
    throw new Error(`Unsupported research compare surface: ${surface}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("A comparison population attaches to an existing read payload");
  }
  if (Object.hasOwn(payload, RESEARCH_COMPARE_ATTACHMENT_KEY)) {
    throw new Error(`The read already carries ${RESEARCH_COMPARE_ATTACHMENT_KEY}`);
  }
  const ok = population?.schema === COMPARISON_POPULATION_SCHEMA
    && (population.state === "supported" || population.state === "unsupported_small_cohort");
  const attachment = ok
    ? {
      schema: RESEARCH_COMPARE_ATTACHMENT_SCHEMA,
      surface,
      status: population.state,
      reason: null,
      population,
    }
    : {
      schema: RESEARCH_COMPARE_ATTACHMENT_SCHEMA,
      surface,
      status: "unavailable",
      reason: population?.schema === COMPARISON_POPULATION_SCHEMA
        ? (population.reason || "unavailable")
        : "missing_population",
      population: population?.schema === COMPARISON_POPULATION_SCHEMA ? population : null,
    };
  return { ...payload, [RESEARCH_COMPARE_ATTACHMENT_KEY]: attachment };
}

/**
 * Preserve analytical drill-through filters together with the comparison unit,
 * subject, date and release when a reader switches unit or returns.
 */
export function preserveAnalyticalCompareQuery(source, target, { filterKeys = [] } = {}) {
  return preserveResearchCompareQuery(source, target, {
    filterKeys: [
      "ap_fact", "ap_payment_view", "ap_agency", "ap_vendor", "ap_fy", "ap_amount_band",
      "ap_min", "ap_max", "retroactive", "ap_city_record_match", "ap_evidence_state",
      "ap_contract_id", "ap_award_method", "ap_industry", "ap_cases", "ap_inspect",
      ...filterKeys,
    ],
  });
}

/** Attach a population to an analytical drill-through payload. */
export function attachAnalyticalComparisonPopulation(payload, population) {
  return attachComparisonPopulation(payload, population, { surface: "analytical_read" });
}

/**
 * Project the inspectable reference population for an admitted Investigation
 * signal. Held or unpublished inputs return unavailable and never invent peers.
 */
export function investigationComparisonPopulation(item, options = {}) {
  const normalized = normalizeInvestigationComparativeSignal(item);
  if (!normalized) {
    return comparisonPopulationFromAdmitted(item, options);
  }
  return comparisonPopulationFromAdmitted(normalized, {
    peer_set_href: normalized.peer_set_href,
    ...options,
  });
}

/** Attach the population to an Investigation payload without changing existing fields. */
export function attachInvestigationComparisonPopulation(payload, item, options = {}) {
  const population = investigationComparisonPopulation(item, options);
  return attachComparisonPopulation(payload, population, { surface: "investigation_signal" });
}

/** Render the population section for an Investigation drill-through. */
export function renderInvestigationComparisonPopulation(item, options = {}) {
  return renderComparisonPopulationView(investigationComparisonPopulation(item, options), options);
}
