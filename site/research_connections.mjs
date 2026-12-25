/**
 * Documented relationships a reader can follow in either direction.
 *
 * A typed link joins two public records: a budget request and the capital
 * project it names, a site and its operator, a project and its sibling, a
 * purchase and the one it follows, an organization and an admitted role, two
 * records that carry the same published wording, a duty and the action a
 * published rule expects. Standing on either record, the reader can ask what is
 * linked to it and see, for every link, the role, each publisher's own dates,
 * the evidence page or row, the common source, exact counts and the limits of
 * what the link says.
 *
 * Boundaries kept here:
 * - Linking happens upstream. This module never matches, scores or infers a
 *   relationship; it normalizes links that were already reviewed and refuses
 *   every other one with a counted reason.
 * - A repeated phrase is the same published wording, never authorship. A shared
 *   address is a shared address, never control. A report that is not among the
 *   retained sources is not found here, never noncompliance. A link that
 *   asserts one of those conclusions is held, not relabelled.
 * - A whole-record figure (a project's budget) belongs to that record. Three
 *   requests reaching one project show its figure once, never once per request.
 * - Only named public fields are copied. Review notes, private attributes and
 *   anything else on the input never reach the output.
 * - Absent input is unavailable with a reason, never an empty result that reads
 *   as "no relationships".
 *
 * Everything here is pure. Nothing fetches, reads a clock, or contacts a
 * publisher; the caller hands in materialized links and the display context.
 */

import {
  CONNECTIONS_QUERY_KEYS,
  connectionsContextHref,
  safeReturnPath,
} from "./research_discovery.mjs";

export const RESEARCH_CONNECTIONS_SCHEMA = "cityscroll.research_connections.v1";
export const CONNECTION_TRACE_SCHEMA = "cityscroll.connection_trace.v1";
export const REQUEST_PROJECT_LINKS_SCHEMA = "cityscroll.community_board_request_project_links.v1";

/** A larger link set is refused, not truncated: a partial graph reads as complete. */
export const MAX_CONNECTION_LINKS = 2000;
/** Links listed per group; a larger group is counted exactly and bounded in the list. */
export const MAX_CONNECTION_GROUP_LIST = 24;
/** Wording items grouped at once; a larger set is refused, not sampled. */
export const MAX_WORDING_ITEMS = 2000;
/** Periods one expected action may span here. */
export const MAX_EXPECTED_PERIODS = 200;
/** Words compared per side of a text-span comparison. */
export const MAX_COMPARE_TOKENS = 400;

/**
 * Link kinds with the role each end plays. `forward` reads from the link's
 * `from` record, `reverse` from its `to` record; symmetric kinds read the same
 * both ways.
 */
export const CONNECTION_KINDS = Object.freeze({
  request_project: Object.freeze({
    id: "request_project",
    label: "Budget request and capital project",
    forward: "names the capital project",
    reverse: "is named by the budget request",
    limitation: "A request or answer naming a project is a reference between two records. It is not funding, scope, a commitment or fulfilment.",
  }),
  site_operator: Object.freeze({
    id: "site_operator",
    label: "Site and operator",
    forward: "was operated by",
    reverse: "operated the site",
    limitation: "An operator is the one a dated public record names for the site. A shared address alone links nothing.",
  }),
  project_sibling: Object.freeze({
    id: "project_sibling",
    label: "Sibling projects",
    forward: "shares a published parent with",
    reverse: "shares a published parent with",
    symmetric: true,
    limitation: "Siblings share a published parent code. They keep separate budgets, phases and dates.",
  }),
  purchase_lineage: Object.freeze({
    id: "purchase_lineage",
    label: "Purchase lineage",
    forward: "is followed by",
    reverse: "follows",
    limitation: "Lineage is the reference one purchase record makes to another. It does not say the terms carried over.",
  }),
  organizational_role: Object.freeze({
    id: "organizational_role",
    label: "Organizational role",
    forward: "held the role at",
    reverse: "had the role held by",
    requires_admission: true,
    limitation: "A role is shown for the dates its source gives. Outside those dates nothing is asserted.",
  }),
  recurring_language: Object.freeze({
    id: "recurring_language",
    label: "Same published wording",
    forward: "carries the same published wording as",
    reverse: "carries the same published wording as",
    symmetric: true,
    limitation: "Matching wording shows that two records carry the same published text. It does not show who wrote it or that the decisions are the same.",
  }),
  expected_action: Object.freeze({
    id: "expected_action",
    label: "Expected action",
    forward: "is expected to produce",
    reverse: "is expected from",
    limitation: "An expected action that is not among the retained sources is not found here. That is a limit of coverage, not a finding about the duty holder.",
  }),
});

export const CONNECTION_DIRECTIONS = Object.freeze(["out", "in", "both"]);

/** Conclusions a link may not assert, with the reason each is held under. */
export const REFUSED_ASSERTIONS = Object.freeze({
  authorship: "repeated_wording_is_not_authorship",
  control: "shared_address_is_not_control",
  ownership: "shared_address_is_not_control",
  noncompliance: "missing_report_is_not_noncompliance",
  violation: "missing_report_is_not_noncompliance",
  fulfilment: "reference_is_not_fulfilment",
});

/** Bases that never support a link on their own. */
const REFUSED_BASES = Object.freeze({
  shared_address: "shared_address_is_not_control",
  name_similarity: "name_similarity_is_not_a_relation",
  repeated_phrase_only: "repeated_wording_is_not_authorship",
});

export const CONNECTION_HOLD_REASONS = Object.freeze([
  "unsupported_kind",
  "missing_endpoint",
  "unverified_relationship",
  "missing_evidence_locator",
  "role_not_admitted",
  "repeated_wording_is_not_authorship",
  "shared_address_is_not_control",
  "missing_report_is_not_noncompliance",
  "reference_is_not_fulfilment",
  "name_similarity_is_not_a_relation",
]);

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function text(value, max = 300) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function nullableText(value, max = 300) {
  return text(value, max) || null;
}

function isoDay(value) {
  const day = text(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day ? null : day;
}

function publicHref(value) {
  const href = text(value, 600);
  if (!href) return null;
  if (href.startsWith("/") && !href.startsWith("//")) return href;
  return /^https:\/\/[^\s]+$/.test(href) ? href : null;
}

function nodeRef(value) {
  const ref = text(value, 160);
  return /^[a-z][a-z-]{1,31}:[^\s]{1,120}$/.test(ref) ? ref : null;
}

function money(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function formatAmount(value) {
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function normalizeNode(input) {
  const ref = nodeRef(input?.ref);
  if (!ref) return null;
  const amount = money(input?.value?.amount);
  const group = nodeRef(input?.group?.ref);
  return {
    ref,
    kind: ref.slice(0, ref.indexOf(":")),
    label: nullableText(input.label, 200) || ref,
    href: publicHref(input.href),
    group: group ? { ref: group, label: nullableText(input.group.label, 120) || group } : null,
    // A whole-record figure with the basis its publisher gives it.
    value: amount == null ? null : {
      amount,
      basis: nullableText(input.value.basis, 160) || "whole-record figure",
      as_of: isoDay(input.value.as_of),
    },
    dates: normalizeDates(input.dates),
  };
}

function normalizeDates(input) {
  if (!input || typeof input !== "object") return [];
  const entries = Array.isArray(input) ? input : Object.entries(input).map(([label, day]) => ({ label, day }));
  return entries
    .map((entry) => ({ label: text(entry?.label, 60).replaceAll("_", " "), day: isoDay(entry?.day) }))
    .filter((entry) => entry.label && entry.day)
    .slice(0, 8);
}

function normalizeEvidence(input) {
  const source = nullableText(input?.source, 200);
  const locator = nullableText(input?.locator, 200);
  if (!source || !locator) return null;
  return {
    source,
    // The page or row a reader can open to check the link.
    locator,
    source_url: publicHref(input.source_url),
    quote: nullableText(input.quote, 600),
    published_on: isoDay(input.published_on),
  };
}

function holdReason(input) {
  const kind = CONNECTION_KINDS[input?.kind];
  if (!kind) return "unsupported_kind";
  const asserted = text(input.asserts, 40).toLowerCase();
  if (asserted && Object.hasOwn(REFUSED_ASSERTIONS, asserted)) return REFUSED_ASSERTIONS[asserted];
  const basis = text(input.basis, 40).toLowerCase();
  if (basis && Object.hasOwn(REFUSED_BASES, basis)) return REFUSED_BASES[basis];
  if (!nodeRef(input.from?.ref) || !nodeRef(input.to?.ref) || input.from.ref === input.to.ref) return "missing_endpoint";
  if (input.review?.status !== "verified") return "unverified_relationship";
  if (kind.requires_admission && input.admitted !== true) return "role_not_admitted";
  if (!normalizeEvidence(input.evidence)) return "missing_evidence_locator";
  return null;
}

/** One reviewed link, or `{ held: true, reason }`. Only named public fields are copied. */
export function connectionLink(input) {
  const reason = holdReason(input);
  if (reason) return Object.freeze({ held: true, reason });
  const kind = CONNECTION_KINDS[input.kind];
  const start = isoDay(input.role?.from);
  const end = isoDay(input.role?.to);
  const link = {
    id: nullableText(input.id, 160) || `${input.kind}:${input.from.ref}>${input.to.ref}`,
    kind: kind.id,
    from: normalizeNode(input.from),
    to: normalizeNode(input.to),
    role: {
      label: nullableText(input.role?.label, 120),
      from: start,
      to: end && (!start || end >= start) ? end : null,
      open_ended: input.role?.open_ended === true,
    },
    evidence: normalizeEvidence(input.evidence),
    common_source: nullableText(input.common_source, 200),
    reviewed_on: isoDay(input.review.reviewed_on),
    // What the published record says changed or differs, quoted, never paraphrased into a finding.
    difference: nullableText(input.difference, 500),
    decision: nullableText(input.decision, 200),
    wording: nullableText(input.wording, 600),
    limitations: [kind.limitation, ...(Array.isArray(input.limitations) ? input.limitations : [])]
      .map((entry) => text(entry, 400)).filter(Boolean).slice(0, 5),
  };
  return Object.freeze(link);
}

function unavailable(reason) {
  return Object.freeze({
    schema: RESEARCH_CONNECTIONS_SCHEMA,
    state: "unavailable",
    reason,
    links: Object.freeze([]),
    held: Object.freeze([]),
    counts: Object.freeze({ offered: null, links: null, held: null, records: null }),
    source: null,
  });
}

/**
 * Normalize a set of reviewed links. Absent or malformed input is unavailable;
 * held links are counted by reason and never listed.
 */
export function connectionGraph(input) {
  if (!input || typeof input !== "object") return unavailable("missing_connections_input");
  if (!Array.isArray(input.links)) return unavailable("missing_connections_input");
  if (input.links.length > MAX_CONNECTION_LINKS) return unavailable("too_many_links");
  const links = [];
  const heldCounts = new Map();
  const seen = new Set();
  for (const raw of input.links) {
    const link = connectionLink(raw);
    if (link.held) {
      heldCounts.set(link.reason, (heldCounts.get(link.reason) || 0) + 1);
      continue;
    }
    if (seen.has(link.id)) continue;
    seen.add(link.id);
    links.push(link);
  }
  const held = [...heldCounts.entries()]
    .map(([reason, count]) => Object.freeze({ reason, count }))
    .sort((a, b) => a.reason.localeCompare(b.reason));
  const records = new Set(links.flatMap((link) => [link.from.ref, link.to.ref]));
  return Object.freeze({
    schema: RESEARCH_CONNECTIONS_SCHEMA,
    state: "available",
    reason: null,
    links: Object.freeze(links),
    held: Object.freeze(held),
    counts: Object.freeze({
      offered: input.links.length,
      links: links.length,
      held: held.reduce((sum, entry) => sum + entry.count, 0),
      records: records.size,
    }),
    source: input.source && typeof input.source === "object" ? Object.freeze({
      name: nullableText(input.source.name, 200),
      href: publicHref(input.source.href),
      vintage: nullableText(input.source.vintage, 40),
      reviewed_on: isoDay(input.source.reviewed_on),
    }) : null,
  });
}

/** Records with at least one link, with how many lead out of and into each. */
export function connectionSubjects(graph) {
  if (graph?.schema !== RESEARCH_CONNECTIONS_SCHEMA || graph.state !== "available") return [];
  const subjects = new Map();
  const touch = (node, side) => {
    const entry = subjects.get(node.ref) || { ref: node.ref, label: node.label, out: 0, in: 0 };
    entry[side] += 1;
    subjects.set(node.ref, entry);
  };
  for (const link of graph.links) {
    touch(link.from, "out");
    touch(link.to, "in");
  }
  return [...subjects.values()].sort((a, b) => a.ref.localeCompare(b.ref));
}

function emptyTrace(state, reason, origin = null, direction = "both") {
  return Object.freeze({
    schema: CONNECTION_TRACE_SCHEMA,
    state,
    reason,
    origin,
    direction,
    kind: null,
    groups: Object.freeze([]),
    counts: Object.freeze({ links: null, records: null, groups: null, held: null }),
    values: Object.freeze([]),
    limitations: Object.freeze([]),
    source: null,
  });
}

/**
 * Follow every documented link that touches `from`, outward, inward or both.
 * The result groups links by kind and side, counts the distinct records reached
 * and lists each reached record's whole-record figure exactly once.
 */
export function followConnections(graph, { from, direction = "both", kind = null } = {}) {
  if (graph?.schema !== RESEARCH_CONNECTIONS_SCHEMA) return emptyTrace("unavailable", "missing_connections_input");
  if (graph.state !== "available") return emptyTrace("unavailable", graph.reason || "missing_connections_input");
  const origin = nodeRef(from);
  if (!origin) return emptyTrace("unavailable", "missing_origin");
  if (!CONNECTION_DIRECTIONS.includes(direction)) return emptyTrace("unavailable", "unsupported_direction", origin);
  if (kind != null && !CONNECTION_KINDS[kind]) return emptyTrace("unavailable", "unsupported_kind", origin, direction);

  const groups = new Map();
  let originNode = null;
  for (const link of graph.links) {
    if (kind && link.kind !== kind) continue;
    const sides = [];
    if (link.from.ref === origin && direction !== "in") sides.push(["out", link.from, link.to]);
    if (link.to.ref === origin && direction !== "out") sides.push(["in", link.to, link.from]);
    for (const [side, self, other] of sides) {
      originNode ||= self;
      const spec = CONNECTION_KINDS[link.kind];
      const shownSide = spec.symmetric ? "both" : side;
      const key = `${link.kind}|${shownSide}`;
      const group = groups.get(key) || {
        kind: link.kind,
        label: spec.label,
        side: shownSide,
        role: side === "out" ? spec.forward : spec.reverse,
        limitation: spec.limitation,
        entries: [],
      };
      group.entries.push({ link, other, side });
      groups.set(key, group);
    }
  }
  if (!groups.size) {
    // The origin has no documented link in this set. That is a statement about
    // this reviewed set only, so it stays a held state, not a "no relationship" claim.
    return emptyTrace("no_documented_link", "origin_not_in_reviewed_links", origin, direction);
  }

  const reached = new Map();
  const outGroups = [...groups.values()]
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.side.localeCompare(b.side))
    .map((group) => {
      const records = new Map();
      const collections = new Map();
      for (const entry of group.entries) {
        records.set(entry.other.ref, entry.other);
        reached.set(entry.other.ref, entry.other);
        if (entry.other.group) collections.set(entry.other.group.ref, entry.other.group);
      }
      const entries = group.entries
        .slice()
        .sort((a, b) => a.other.ref.localeCompare(b.other.ref) || a.link.id.localeCompare(b.link.id));
      return Object.freeze({
        kind: group.kind,
        label: group.label,
        side: group.side,
        role: group.role,
        limitation: group.limitation,
        link_count: entries.length,
        record_count: records.size,
        collections: Object.freeze([...collections.values()].sort((a, b) => a.ref.localeCompare(b.ref))),
        listed: Object.freeze(entries.slice(0, MAX_CONNECTION_GROUP_LIST).map((entry) => Object.freeze({
          record: entry.other,
          side: entry.side,
          link: entry.link,
        }))),
        unlisted_count: Math.max(0, entries.length - MAX_CONNECTION_GROUP_LIST),
      });
    });

  // Whole-record figures: the origin's own and each reached record's, once per
  // record however many links arrive at it.
  const valued = [originNode, ...reached.values()].filter((node) => node?.value);
  const touching = new Map();
  for (const link of graph.links) {
    if (kind && link.kind !== kind) continue;
    touching.set(link.from.ref, (touching.get(link.from.ref) || 0) + 1);
    touching.set(link.to.ref, (touching.get(link.to.ref) || 0) + 1);
  }
  const values = [...new Map(valued.map((node) => [node.ref, node])).values()].map((node) => {
    const arriving = touching.get(node.ref) || 0;
    return Object.freeze({
      ref: node.ref,
      label: node.label,
      amount: node.value.amount,
      basis: node.value.basis,
      as_of: node.value.as_of,
      counted: 1,
      links_reaching: arriving,
    });
  });
  const linkCount = outGroups.reduce((sum, group) => sum + group.link_count, 0);
  return Object.freeze({
    schema: CONNECTION_TRACE_SCHEMA,
    state: "followed",
    reason: null,
    origin: originNode,
    direction,
    kind: kind || null,
    groups: Object.freeze(outGroups),
    counts: Object.freeze({
      links: linkCount,
      records: reached.size,
      groups: outGroups.length,
      held: graph.counts.held,
    }),
    values: Object.freeze(values),
    limitations: Object.freeze([...new Set(outGroups.map((group) => group.limitation))]),
    source: graph.source,
  });
}

/** The same question asked from the other end: direction flipped, origin swapped. */
export function reverseConnection(trace, ref) {
  const origin = nodeRef(ref);
  if (trace?.schema !== CONNECTION_TRACE_SCHEMA || trace.state !== "followed" || !origin) return null;
  const reached = trace.groups.some((group) => group.listed.some((entry) => entry.record.ref === origin));
  if (!reached) return null;
  return { from: origin, direction: "both", kind: trace.kind };
}

/** Whether a dated role was in effect on a day. Missing dates stay unknown. */
export function roleOnDay(link, day) {
  const on = isoDay(day);
  if (!link || link.held || !on) return "unknown";
  const { from, to, open_ended: openEnded } = link.role;
  if (!from) return "unknown";
  if (on < from) return "not_in_effect";
  if (to) return on <= to ? "in_effect" : "not_in_effect";
  // No end date is only "still in effect" when the source says the role is open.
  return openEnded ? "in_effect" : "unknown";
}

function normalizeWording(value) {
  return text(value, 2000).toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Group records that carry the same published wording. Each member keeps its
 * own decision and dates, so reused wording beside different decisions is
 * visible as exactly that. A group needs at least two distinct records.
 */
export function recurringLanguageGroups(items) {
  if (!Array.isArray(items) || items.length > MAX_WORDING_ITEMS) return [];
  const groups = new Map();
  for (const item of items) {
    const ref = nodeRef(item?.ref);
    const wording = nullableText(item?.wording, 600);
    const key = normalizeWording(wording);
    if (!ref || !wording || key.split(" ").length < 4) continue;
    const group = groups.get(key) || { wording, members: new Map() };
    const member = group.members.get(ref) || {
      ref,
      label: nullableText(item.label, 200) || ref,
      decision: nullableText(item.decision, 200),
      dates: new Set(),
      locator: nullableText(item.locator, 200),
    };
    const day = isoDay(item.published_on);
    if (day) member.dates.add(day);
    group.members.set(ref, member);
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.members.size >= 2)
    .map((group) => {
      const members = [...group.members.values()]
        .sort((a, b) => a.ref.localeCompare(b.ref))
        .map((member) => Object.freeze({ ...member, dates: Object.freeze([...member.dates].sort()) }));
      const decisions = new Set(members.map((member) => member.decision).filter(Boolean));
      return Object.freeze({
        kind: "recurring_language",
        wording: group.wording,
        record_count: members.length,
        distinct_decisions: decisions.size,
        members: Object.freeze(members),
        limitation: CONNECTION_KINDS.recurring_language.limitation,
      });
    })
    .sort((a, b) => a.wording.localeCompare(b.wording));
}

function tokens(value) {
  return text(value, 8000).split(" ").filter(Boolean);
}

/**
 * Compare two published text spans word by word. Returns ordered spans marked
 * same, removed or added. Over the token ceiling the comparison is refused so a
 * truncated diff is never shown as the whole change.
 */
export function compareTextSpans(before, after) {
  const left = tokens(before);
  const right = tokens(after);
  if (!left.length || !right.length) return Object.freeze({ state: "unavailable", reason: "missing_text_span", spans: Object.freeze([]), counts: null });
  if (left.length > MAX_COMPARE_TOKENS || right.length > MAX_COMPARE_TOKENS) {
    return Object.freeze({ state: "unavailable", reason: "text_span_too_long", spans: Object.freeze([]), counts: null });
  }
  const rows = left.length + 1;
  const cols = right.length + 1;
  const table = new Uint16Array(rows * cols);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = left[i] === right[j]
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const spans = [];
  const push = (op, word) => {
    const last = spans[spans.length - 1];
    if (last?.op === op) last.words.push(word);
    else spans.push({ op, words: [word] });
  };
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) { push("same", left[i]); i += 1; j += 1; }
    else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) { push("removed", left[i]); i += 1; }
    else { push("added", right[j]); j += 1; }
  }
  while (i < left.length) { push("removed", left[i]); i += 1; }
  while (j < right.length) { push("added", right[j]); j += 1; }
  const count = (op) => spans.filter((span) => span.op === op).reduce((sum, span) => sum + span.words.length, 0);
  const counts = { same: count("same"), removed: count("removed"), added: count("added") };
  return Object.freeze({
    state: counts.removed || counts.added ? "changed" : "identical",
    reason: null,
    spans: Object.freeze(spans.map((span) => Object.freeze({ op: span.op, text: span.words.join(" ") }))),
    counts: Object.freeze(counts),
  });
}

export const EXPECTED_ACTION_STATES = Object.freeze([
  "found_for_every_period",
  "incomplete_coverage",
  "unavailable",
]);

/**
 * Coverage of an expected, recurring action (a report a rule says to publish).
 * A period with no retained record is "not found in retained sources", and a
 * period outside the retained window is "outside retained coverage". Neither is
 * a statement that the action did not happen.
 */
export function expectedActionCoverage(input) {
  const duty = nullableText(input?.duty, 300);
  const expected = Array.isArray(input?.expected_periods) ? input.expected_periods.map((p) => text(p, 20)).filter(Boolean) : [];
  if (!duty || !expected.length || expected.length > MAX_EXPECTED_PERIODS || !Array.isArray(input.found)) {
    return Object.freeze({ state: "unavailable", reason: "missing_expected_action_input", duty, periods: Object.freeze([]), counts: null, limitation: CONNECTION_KINDS.expected_action.limitation });
  }
  const found = new Map();
  for (const entry of input.found) {
    const period = text(entry?.period, 20);
    const evidence = normalizeEvidence(entry?.evidence);
    if (period && evidence) found.set(period, evidence);
  }
  const start = nullableText(input.retained_window?.start, 20);
  const end = nullableText(input.retained_window?.end, 20);
  const periods = [...new Set(expected)].sort().map((period) => {
    const evidence = found.get(period) || null;
    const outside = Boolean((start && period < start) || (end && period > end));
    return Object.freeze({
      period,
      state: evidence ? "found" : outside ? "outside_retained_coverage" : "not_found_in_retained_sources",
      evidence,
    });
  });
  const counts = {
    expected: periods.length,
    found: periods.filter((p) => p.state === "found").length,
    not_found_in_retained_sources: periods.filter((p) => p.state === "not_found_in_retained_sources").length,
    outside_retained_coverage: periods.filter((p) => p.state === "outside_retained_coverage").length,
  };
  return Object.freeze({
    state: counts.found === counts.expected ? "found_for_every_period" : "incomplete_coverage",
    reason: null,
    duty,
    basis: normalizeEvidence(input.basis),
    retained_window: start || end ? Object.freeze({ start, end }) : null,
    periods: Object.freeze(periods),
    counts: Object.freeze(counts),
    limitation: CONNECTION_KINDS.expected_action.limitation,
  });
}

/* ---- Reviewed request-to-project links as typed connections ---- */

const ANSWER_SPLIT = /^(?:OMB supports the agency's position as follows:\s*)?(.*?)\s*Explanation:\s*(.+)$/s;

/** Split one published answer into its decision line and its explanation wording. */
export function splitPublishedAnswer(passage) {
  const match = text(passage, 2000).match(ANSWER_SPLIT);
  if (!match) return { decision: null, wording: null };
  return { decision: nullableText(match[1], 200), wording: nullableText(match[2], 600) };
}

function boardLabel(boardId) {
  const match = boardId.match(/^([a-z]+(?:-[a-z]+)*)-cb-(\d{2})$/);
  if (!match) return boardId;
  const borough = match[1].split("-").map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
  return `${borough} Community Board ${Number(match[2])}`;
}

function requestNode(request) {
  const code = text(request?.tracking_code, 40);
  const board = text(request?.board_id, 60);
  if (!code) return null;
  return {
    ref: `request:${code}`,
    label: `Budget request ${code}`,
    group: board ? { ref: `community-board:${board}`, label: boardLabel(board) } : null,
  };
}

/**
 * Typed links and recurring-wording items from the reviewed request-to-project
 * artifact. Only its reviewed relations become links; refusals and pending
 * candidates never do. A wrong schema returns null so the caller fails closed.
 */
export function requestProjectConnections(artifact) {
  if (artifact?.schema !== REQUEST_PROJECT_LINKS_SCHEMA || !Array.isArray(artifact.relations)) return null;
  const sourceName = nullableText(artifact.source_scope?.requests?.name, 200) || "Register of Community Board Budget Requests";
  const links = [];
  const wording = [];
  for (const relation of artifact.relations) {
    const request = requestNode(relation?.request);
    const project = relation?.capital_project;
    const code = text(relation?.evidence?.project_code, 40);
    const passages = Array.isArray(relation?.evidence?.passages) ? relation.evidence.passages : [];
    const latest = passages.slice().sort((a, b) => String(b.publication_date).localeCompare(String(a.publication_date)))[0];
    const reviewedOn = isoDay(relation?.review?.reviewed_on);
    const latestAnswer = passages
      .filter((p) => p.named_in === "response")
      .sort((a, b) => String(b.publication_date).localeCompare(String(a.publication_date)))[0];
    const answer = splitPublishedAnswer(latestAnswer?.passage);
    links.push({
      id: request && code ? `request_project:${request.ref}>project:${code}` : null,
      kind: "request_project",
      from: request && {
        ...request,
        dates: { answer_published: latest?.publication_date },
      },
      to: code && {
        ref: `project:${code}`,
        label: [code, text(project?.project_name, 160)].filter(Boolean).join(" · "),
        href: project?.landing_url,
        value: {
          amount: project?.project_budget,
          basis: "whole-project budget, never a figure about one request",
          as_of: project?.observation?.financial_data_date,
        },
        dates: {
          project_record: project?.observation?.agency_data_date,
          project_finances: project?.observation?.financial_data_date,
        },
      },
      role: { label: latest ? `named in the ${text(latest.named_in, 40).replaceAll("_", " ")}` : null },
      evidence: latest && {
        source: sourceName,
        locator: `request ${text(relation.request?.tracking_code, 40)}, ${text(latest.named_in, 40).replaceAll("_", " ")}, publication ${text(latest.publication, 20)}`,
        source_url: artifact.source_scope?.requests?.source_url,
        quote: latest.passage,
        published_on: latest.publication_date,
      },
      common_source: sourceName,
      // A relation is in this artifact's `relations` only after review.
      review: { status: reviewedOn ? "verified" : "unreviewed", reviewed_on: reviewedOn },
      difference: relation?.review?.scope_difference_quote?.quote,
      decision: answer.decision,
      wording: answer.wording,
      limitations: [artifact.negative_rule],
    });
    for (const passage of passages) {
      if (passage.named_in !== "response" || !request) continue;
      const split = splitPublishedAnswer(passage.passage);
      if (!split.wording) continue;
      wording.push({
        ref: request.ref,
        label: request.label,
        decision: split.decision,
        wording: split.wording,
        published_on: passage.publication_date,
        locator: `publication ${text(passage.publication, 20)}`,
        project: code ? `project:${code}` : null,
      });
    }
  }
  return {
    links,
    wording,
    source: {
      name: sourceName,
      href: artifact.source_scope?.requests?.source_url,
      vintage: artifact.source_scope?.capital_projects?.latest_retained_release,
      reviewed_on: artifact.reviewed_on,
    },
  };
}

/* ---- Addressing ---- */

export { CONNECTIONS_QUERY_KEYS };

/** Read the connection selection from a query string. Invalid values are named, not guessed. */
export function connectionsFromSearch(search) {
  const params = search instanceof URLSearchParams
    ? search
    : new URLSearchParams(String(search ?? "").replace(/^[^?]*\?/, "").replace(/#.*$/, ""));
  const invalid = [];
  const rawFrom = params.get("cx_from");
  const from = rawFrom == null ? null : nodeRef(rawFrom);
  if (rawFrom != null && !from) invalid.push("cx_from");
  const rawDir = params.get("cx_dir");
  const direction = rawDir == null ? "both" : CONNECTION_DIRECTIONS.includes(rawDir) ? rawDir : null;
  if (rawDir != null && !direction) invalid.push("cx_dir");
  const rawKind = params.get("cx_kind");
  const kind = rawKind == null ? null : CONNECTION_KINDS[rawKind] ? rawKind : null;
  if (rawKind != null && !kind) invalid.push("cx_kind");
  const rawReturn = params.get("cx_return");
  const returnTo = rawReturn == null ? null : safeReturnPath(rawReturn);
  if (rawReturn != null && !returnTo) invalid.push("cx_return");
  return { from, direction: direction || "both", kind, return_to: returnTo, invalid };
}

/** Link to the same surface following `from`; carries the originating scope. */
export function connectionHref(base, { from, direction = "both", kind = null, return_to: returnTo = null } = {}) {
  if (!nodeRef(from) || !CONNECTION_DIRECTIONS.includes(direction)) return null;
  if (kind != null && !CONNECTION_KINDS[kind]) return null;
  return connectionsContextHref({ path: base, subject: from, direction, kind, returnTo });
}

/** Remove the connection keys from a path so the reader lands back on the scope. */
export function scopeWithoutConnection(href) {
  const safe = safeReturnPath(href);
  if (!safe) return null;
  const url = new URL(safe, "https://cityscroll.org");
  for (const key of CONNECTIONS_QUERY_KEYS) url.searchParams.delete(key);
  return `${url.pathname}${url.search}`;
}

/* ---- Rendering ---- */

function datesHtml(dates) {
  return dates.map((entry) => `${esc(entry.label)} ${esc(entry.day)}`).join(" · ");
}

function roleDates(role) {
  if (!role.from && !role.to) return "";
  if (role.from && role.to) return `${role.from} through ${role.to}`;
  if (role.from) return role.open_ended ? `from ${role.from}, no end date published` : `from ${role.from}, end date not published`;
  return `until ${role.to}`;
}

function linkHtml(entry, hrefFor) {
  const { link, record } = entry;
  const follow = typeof hrefFor === "function" ? hrefFor(record.ref) : null;
  const name = follow
    ? `<a data-connection-follow="${esc(record.ref)}" href="${esc(follow)}">${esc(record.label)}</a>`
    : esc(record.label);
  const parts = [];
  if (record.group) parts.push(`<span class="research-connections-group-of">${esc(record.group.label)}</span>`);
  const role = [link.role.label, roleDates(link.role)].filter(Boolean).join(", ");
  if (role) parts.push(`<span class="research-connections-role">Role: ${esc(role)}</span>`);
  if (link.decision) parts.push(`<span class="research-connections-decision">Decision: ${esc(link.decision)}</span>`);
  const dates = [datesHtml(link.from.dates), datesHtml(link.to.dates)].filter(Boolean).join(" · ");
  if (dates) parts.push(`<span class="research-connections-dates">${dates}</span>`);
  const source = link.evidence.source_url
    ? `<a href="${esc(link.evidence.source_url)}">${esc(link.evidence.source)}</a>`
    : esc(link.evidence.source);
  parts.push(`<span class="research-connections-evidence">Evidence: ${source}, ${esc(link.evidence.locator)}</span>`);
  if (link.evidence.quote) parts.push(`<q class="research-connections-quote">${esc(link.evidence.quote)}</q>`);
  if (link.difference) parts.push(`<span class="research-connections-difference">What the record says differs: <q>${esc(link.difference)}</q></span>`);
  return `<li data-connection-link="${esc(link.id)}" data-connection-side="${esc(entry.side)}">${name}${parts.map((part) => ` ${part}`).join("")}</li>`;
}

/**
 * Render one trace. `hrefFor(ref)` supplies the link that follows a reached
 * record from its own side; `return_href` leads back to the originating scope.
 */
export function renderConnectionTrace(trace, { hrefFor = null, return_href: returnHref = null } = {}) {
  if (trace?.schema !== CONNECTION_TRACE_SCHEMA) return "";
  const back = safeReturnPath(returnHref)
    ? `<p class="research-connections-return"><a href="${esc(returnHref)}">Back to where you started</a></p>`
    : "";
  const heading = `<h2 class="research-connections-heading">Documented connections</h2>`;
  if (trace.state !== "followed") {
    const message = trace.state === "no_documented_link"
      ? "No reviewed link for this record is in the current set. That describes this set only."
      : `Connections are not available: ${esc(text(trace.reason, 120).replaceAll("_", " "))}.`;
    return `<section class="research-connections" data-research-connections="1" data-state="${esc(trace.state)}">`
      + `${heading}<p class="research-connections-state">${message}</p>${back}</section>`;
  }
  const counts = `<p class="research-connections-counts">Links: ${trace.counts.links} · Records reached: ${trace.counts.records}`
    + `${trace.counts.held ? ` · Unverified or unsupported links not shown: ${trace.counts.held}` : ""}</p>`;
  // Figures are listed up to the same ceiling as links; the rest are counted.
  const unlistedValues = Math.max(0, trace.values.length - MAX_CONNECTION_GROUP_LIST);
  const values = trace.values.length
    ? `<ul class="research-connections-values">${trace.values.slice(0, MAX_CONNECTION_GROUP_LIST).map((value) => (
      `<li data-connection-value="${esc(value.ref)}">${esc(value.label)}: ${esc(formatAmount(value.amount))} `
      + `(${esc(value.basis)}${value.as_of ? `, as of ${esc(value.as_of)}` : ""}). `
      + `Counted once across ${value.links_reaching} ${value.links_reaching === 1 ? "link" : "links"}.</li>`
    )).join("")}</ul>`
      + (unlistedValues ? `<p class="research-connections-more">${unlistedValues} more whole-record figures not listed here.</p>` : "")
    : "";
  const groups = trace.groups.map((group) => {
    const allBoards = group.collections.every((entry) => entry.ref.startsWith("community-board:"));
    const noun = allBoards ? ["board", "boards"] : ["collection", "collections"];
    const boards = group.collections.length
      ? ` across ${group.collections.length} ${noun[group.collections.length === 1 ? 0 : 1]}`
      : "";
    return `<section class="research-connections-group" data-connection-kind="${esc(group.kind)}" data-connection-side="${esc(group.side)}">`
      + `<h3>${esc(group.label)}</h3>`
      + `<p class="research-connections-role-line">${esc(trace.origin.label)} ${esc(group.role)}: `
      + `${group.record_count} ${group.record_count === 1 ? "record" : "records"}${boards}.</p>`
      + `<ul>${group.listed.map((entry) => linkHtml(entry, hrefFor)).join("")}</ul>`
      + (group.unlisted_count ? `<p class="research-connections-more">${group.unlisted_count} more not listed here.</p>` : "")
      + `</section>`;
  }).join("");
  const limits = `<ul class="research-connections-limitations">${trace.limitations.map((entry) => `<li>${esc(entry)}</li>`).join("")}</ul>`;
  const source = trace.source?.name
    ? `<p class="research-connections-source">Common source: ${trace.source.href
      ? `<a href="${esc(trace.source.href)}">${esc(trace.source.name)}</a>` : esc(trace.source.name)}`
      + `${trace.source.reviewed_on ? ` · Reviewed ${esc(trace.source.reviewed_on)}` : ""}</p>`
    : "";
  return `<section class="research-connections" data-research-connections="1" data-state="followed" `
    + `data-origin="${esc(trace.origin.ref)}" data-direction="${esc(trace.direction)}">`
    + `${heading}<p class="research-connections-origin">${esc(trace.origin.label)}</p>`
    + `${counts}${values}${groups}${source}${limits}${back}</section>`;
}

/** Render groups of records that carry the same published wording. */
export function renderRecurringLanguage(groups, { hrefFor = null } = {}) {
  if (!Array.isArray(groups) || !groups.length) return "";
  return groups.map((group) => (
    `<section class="research-connections-wording" data-recurring-language="1" data-distinct-decisions="${group.distinct_decisions}">`
    + `<h3>Same published wording in ${group.record_count} records</h3>`
    + `<blockquote>${esc(group.wording)}</blockquote>`
    + `<ul>${group.members.map((member) => {
      const follow = typeof hrefFor === "function" ? hrefFor(member.ref) : null;
      const name = follow ? `<a href="${esc(follow)}">${esc(member.label)}</a>` : esc(member.label);
      return `<li data-wording-member="${esc(member.ref)}">${name}`
        + ` <span class="research-connections-decision">Decision: ${esc(member.decision || "not published")}</span>`
        + ` <span class="research-connections-dates">Published ${esc(member.dates.join(" and ") || "date not published")}</span></li>`;
    }).join("")}</ul>`
    + `<p class="research-connections-limit">${esc(group.limitation)}</p></section>`
  )).join("");
}

/** Render a word-level comparison of two published spans. */
export function renderTextSpanComparison(comparison, { before_label: beforeLabel = "Earlier text", after_label: afterLabel = "Later text" } = {}) {
  if (!comparison || comparison.state === "unavailable") return "";
  const body = comparison.spans.map((span) => (
    span.op === "same" ? esc(span.text)
      : span.op === "removed" ? `<del data-span="removed">${esc(span.text)}</del>`
        : `<ins data-span="added">${esc(span.text)}</ins>`
  )).join(" ");
  return `<section class="research-connections-diff" data-text-span-comparison="${esc(comparison.state)}">`
    + `<h3>What changed</h3>`
    + `<p class="research-connections-diff-labels">${esc(beforeLabel)} compared with ${esc(afterLabel)}: `
    + `${comparison.counts.removed} words removed, ${comparison.counts.added} added, ${comparison.counts.same} unchanged.</p>`
    + `<p class="research-connections-diff-body">${body}</p></section>`;
}

const PERIOD_STATE_LABELS = Object.freeze({
  found: "found",
  not_found_in_retained_sources: "not found in retained sources",
  outside_retained_coverage: "outside retained coverage",
});

/** Render expected-action coverage, with the coverage limit stated beside the gaps. */
export function renderExpectedActionCoverage(coverage) {
  if (!coverage || coverage.state === "unavailable") return "";
  return `<section class="research-connections-duty" data-expected-action="${esc(coverage.state)}">`
    + `<h3>Expected action</h3><p class="research-connections-duty-text">${esc(coverage.duty)}</p>`
    + (coverage.basis ? `<p class="research-connections-evidence">Basis: ${esc(coverage.basis.source)}, ${esc(coverage.basis.locator)}</p>` : "")
    + `<p class="research-connections-counts">Expected periods: ${coverage.counts.expected} · Found: ${coverage.counts.found}`
    + ` · Not found in retained sources: ${coverage.counts.not_found_in_retained_sources}`
    + ` · Outside retained coverage: ${coverage.counts.outside_retained_coverage}</p>`
    + `<ul>${coverage.periods.map((period) => (
      `<li data-period="${esc(period.period)}" data-period-state="${esc(period.state)}">${esc(period.period)}: ${esc(PERIOD_STATE_LABELS[period.state])}`
      + `${period.evidence ? ` (${esc(period.evidence.source)}, ${esc(period.evidence.locator)})` : ""}</li>`
    )).join("")}</ul>`
    + `<p class="research-connections-limit">${esc(coverage.limitation)}</p></section>`;
}
