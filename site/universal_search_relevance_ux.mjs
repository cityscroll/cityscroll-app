/**
 * Resident-facing relevance projection for federated SearchDocuments.
 *
 * Ranking and source adapters own match evidence and lifecycle truth. This
 * module only turns that evidence into safe, inspectable result-card copy.
 */

import { isSafeSearchCanonicalRoute } from "./search_document_contract.mjs";
import { isFacilityBriefHref } from "../capabilities/facility_search.mjs";
import {
  SEARCH_RESULT_TITLE_LINK_CLASS,
  renderSearchResultFullRecordLink,
  renderSearchResultInspectButton,
  searchResultInspectionFacts,
} from "./search_result_inspection.mjs";
import { formatHumanDate, formatHumanDateRange } from "./human_date.mjs";
import { recordCardHTML } from "./record_card.mjs";

export const UNIVERSAL_SEARCH_RELEVANCE_VIEW_SCHEMA =
  "cityscroll.universal_search_relevance_view.v1";

const TYPE_LABELS = Object.freeze({
  procurement: "Contract",
  rulemaking: "Rule",
  meeting: "Meeting",
  mandate: "Mandate",
  land_use_project: "Land-use project",
  person: "Person",
  official: "Official",
  agency: "Agency",
  vendor: "Vendor",
  committee: "Committee",
  "community-board-committee": "Community Board committee",
  "community-board-person": "Community Board person",
  community_board: "Community board",
  community_board_decision: "Board decision",
  civil_service_exam: "Civil-service exam",
  consultation: "Public consultation",
  parcel: "Property",
  legal_code: "Administrative Code provision",
  unclassified: "Published record",
});

const LENS_LABELS = Object.freeze({
  notices: "Published notices",
  people: "People",
  agencies: "Agencies",
  vendors: "Vendors",
  committees: "Committees",
  community_boards: "Community boards",
  exams: "Exams",
  parcels: "Properties",
  legal_code: "Legal code",
  consultations: "Consultations",
  money: "Contracts",
  contracts: "Contracts",
});

/** Where the searched word was found. Values are catalog keys, not the sentence. */
const MATCH_REASON_KEY = Object.freeze({
  title: "search_match_found_title",
  display_name: "search_match_found_name",
  name: "search_match_found_name",
  alias: "search_match_found_alias",
  address: "search_match_found_address",
  code: "search_match_found_code",
  identifier: "search_match_found_identifier",
  exam_number: "search_match_found_exam_number",
  bbl: "search_match_found_property",
  summary: "search_match_found_summary",
  description: "search_match_found_record",
  notice_text: "search_match_found_notice",
  attachment_text: "search_match_found_attachment",
  search_text: "search_match_found_record",
  unavailable: "search_match_found_unavailable",
});

const MATCH_REASON_ENGLISH = Object.freeze({
  search_match_found_title: "Found in the title",
  search_match_found_name: "Found in the name",
  search_match_found_alias: "Found in another name",
  search_match_found_address: "Found in the address",
  search_match_found_code: "Found in the official code",
  search_match_found_identifier: "Found in the official identifier",
  search_match_found_exam_number: "Found in the exam number",
  search_match_found_property: "Found in the property record",
  search_match_found_summary: "Found in the summary",
  search_match_found_record: "Found in the record",
  search_match_found_notice: "Found in the notice",
  search_match_found_attachment: "Found in an attachment",
  search_match_found_unavailable: "The matching words are not shown for this record",
  search_vendor_contracts: "Vendor with city contracts on record",
});

const CARD_KIND = Object.freeze({
  procurement: "bid",
  rulemaking: "rule",
  meeting: "meeting",
  hearing: "hearing",
  land_use_project: "land_use",
  civil_service_exam: "exam",
  consultation: "consultation",
  parcel: "property",
});

function translateCopy(key) {
  const translated = globalThis.t?.(key);
  if (translated && translated !== key) return translated;
  return MATCH_REASON_ENGLISH[key] || key;
}

function matchReason(field) {
  return translateCopy(MATCH_REASON_KEY[field] || "search_match_found_record");
}

const ARCHIVE_STATES = new Set(["archived", "closed", "expired", "past"]);
const ACTIVE_STATES = new Set(["active", "current", "open", "scheduled", "upcoming"]);

function clean(value, max = 500) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function uniqueStrings(values, max = 1_200) {
  const seen = new Set();
  const strings = [];
  for (const value of values.flat(Infinity)) {
    const normalized = clean(value, max);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    strings.push(normalized);
  }
  return strings;
}

function containsTerm(value, term) {
  return clean(value, 8_000).toLocaleLowerCase("en-US")
    .includes(clean(term, 240).toLocaleLowerCase("en-US"));
}

function excerptAround(value, term, max = 240) {
  const text = clean(value, 8_000);
  if (text.length <= max) return text;
  const index = text.toLocaleLowerCase("en-US")
    .indexOf(clean(term, 240).toLocaleLowerCase("en-US"));
  if (index < 0) return `${text.slice(0, max - 1).trimEnd()}…`;
  const half = Math.floor((max - clean(term, 240).length) / 2);
  let start = Math.max(0, index - half);
  let end = Math.min(text.length, start + max);
  start = Math.max(0, end - max);
  return `${start ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

function matchFieldValues(record, field) {
  const provenance = record?.provenance || {};
  const declared = provenance.match_fields || {};
  const identity = provenance.identity || {};
  const common = [record?.title, record?.summary, record?.search_text];
  switch (field) {
    case "title":
    case "display_name":
    case "name":
      return uniqueStrings([record?.title, declared.display_name, declared.name]);
    case "alias":
      return uniqueStrings([
        declared.aliases,
        provenance.identity_aliases,
        provenance.reviewed_aliases,
        provenance.aliases,
        common,
      ]);
    case "address":
      return uniqueStrings([provenance.address_labels, declared.addresses, common]);
    case "exam_number":
      return uniqueStrings([identity.exam_number, record?.object_ref?.replace(/^exam:/, ""), common]);
    case "bbl":
      return uniqueStrings([identity.bbl, record?.object_ref?.replace(/^parcel:/, ""), common]);
    case "code":
    case "identifier":
      return uniqueStrings([
        identity.code,
        identity.id,
        provenance.publisher_body_id,
        record?.object_ref?.split(":").at(-1),
        common,
      ]);
    case "notice_text":
    case "attachment_text":
    case "description":
    case "search_text":
      return uniqueStrings([record?.summary, record?.search_text, record?.title]);
    case "summary":
      return uniqueStrings([record?.summary, record?.title, record?.search_text]);
    default:
      return uniqueStrings(common);
  }
}

function matchEvidence(record) {
  if (record?.keyword_evidence?.status === "unavailable") {
    return Object.freeze({
      field: "unavailable",
      term: "",
      value: clean(record.keyword_evidence.message, 500)
        || translateCopy("search_match_found_unavailable"),
      reason: translateCopy("search_match_found_unavailable"),
      source_observation_ref: null,
    });
  }
  const offsetEvidence = record?.match_evidence;
  const passage = clean(offsetEvidence?.snippet?.text, 2_000);
  const markStart = Number(offsetEvidence?.snippet?.mark_start);
  const markEnd = Number(offsetEvidence?.snippet?.mark_end);
  if (
    passage
    && Number.isInteger(markStart)
    && Number.isInteger(markEnd)
    && markStart >= 0
    && markEnd > markStart
    && markEnd <= passage.length
  ) {
    const field = clean(offsetEvidence.field, 80).toLocaleLowerCase("en-US") || "search_text";
    return Object.freeze({
      field,
      term: clean(offsetEvidence.matched_normalized_term, 240),
      value: passage,
      reason: matchReason(field),
      source_observation_ref: clean(offsetEvidence.source_identifier, 240) || null,
      mark_start: markStart,
      mark_end: markEnd,
      offset_backed: true,
    });
  }
  const match = Array.isArray(record?.match_fields) ? record.match_fields[0] : null;
  const field = clean(match?.field, 80).toLocaleLowerCase("en-US") || "search_text";
  const term = clean(match?.matched_term, 240) || clean(record?.query, 240);
  const candidates = matchFieldValues(record, field);
  const value = candidates.find((candidate) => containsTerm(candidate, term))
    || term
    || candidates[0]
    || clean(record?.title, 500);
  return Object.freeze({
    field,
    term,
    value: excerptAround(value, term),
    reason: matchReason(field),
    source_observation_ref: clean(match?.source_observation_ref, 240) || null,
  });
}

function sourceLifecycleState(record) {
  const lifecycle = record?.provenance?.lifecycle || {};
  return clean(
    record?.ranking?.lifecycle_state
      || lifecycle.state
      || lifecycle.schedule_status
      || lifecycle.status
      || "unknown",
    80,
  ).toLocaleLowerCase("en-US") || "unknown";
}

function titleCase(value) {
  return clean(value, 80)
    .replaceAll("_", " ")
    .replace(/(^|\s)\p{L}/gu, (letter) => letter.toLocaleUpperCase("en-US"));
}

function lifecycleView(record) {
  const state = sourceLifecycleState(record);
  return Object.freeze({
    state,
    label: state === "unknown" ? "Status not available" : titleCase(state),
    group: ARCHIVE_STATES.has(state)
      ? "archive"
      : ACTIVE_STATES.has(state)
        ? "active"
        : "other",
  });
}

export function relevanceResultHref(record = {}) {
  const href = clean(record?.source_route || record?.canonical_href, 600);
  return isSafeSearchCanonicalRoute(href, { evidenceOnly: record?.outcome === "evidence_only" })
    ? href
    : null;
}

const STAMP = String.raw`\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?`;
const EXAM_WINDOW = new RegExp(`(^| · )(${STAMP}) · (${STAMP})(?= · |$)`);
const SEGMENT_STAMP = new RegExp(`(^| · )(deadline )?(${STAMP})(?= · |$)`, "g");
const TRAILING_STAMP = new RegExp(`(?:^|\\s)(${STAMP})$`);
const SEGMENTED_SUMMARY_TYPES = new Set(["civil_service_exam", "community_board_decision", "consultation"]);

/**
 * Reword the dates this product composed into a summary. A meeting summary is
 * the publisher's description followed by the event date, so only that last
 * token is ours. Publisher text anywhere else is left as published.
 */
function composedSummary(entityType, summary) {
  const stamps = [];
  if (entityType === "vendor") {
    return { summary: translateCopy("search_vendor_contracts"), stamps };
  }
  if (!summary) return { summary, stamps };
  if (entityType === "meeting") {
    const stamp = summary.match(TRAILING_STAMP)?.[1];
    const words = stamp && formatHumanDate(stamp, { time: true });
    if (!words) return { summary, stamps };
    stamps.push(stamp);
    return { summary: `${summary.slice(0, -stamp.length)}${words}`, stamps, time: true };
  }
  if (!SEGMENTED_SUMMARY_TYPES.has(entityType)) return { summary, stamps };
  let text = summary;
  if (entityType === "civil_service_exam") {
    text = text.replace(EXAM_WINDOW, (whole, lead, start, end) => {
      stamps.push(start, end);
      return `${lead}${formatHumanDateRange(start, end)}`;
    });
  }
  text = text.replace(SEGMENT_STAMP, (whole, lead, label = "", stamp) => {
    const words = formatHumanDate(stamp);
    if (!words) return whole;
    stamps.push(stamp);
    return `${lead}${label}${words}`;
  });
  return { summary: text, stamps };
}

/** Apply the same words to the match excerpt, keeping its highlight offsets true. */
function composedEvidence(evidence, { stamps, time = false }) {
  if (!stamps.length || ["title", "display_name", "name"].includes(evidence.field)) return evidence;
  let { value, mark_start: markStart, mark_end: markEnd } = evidence;
  for (const stamp of new Set(stamps)) {
    const start = value.lastIndexOf(stamp);
    const end = start + stamp.length;
    // A highlight on the date itself stays on what the reader searched for.
    if (start < 0 || (evidence.offset_backed && start < markEnd && end > markStart)) continue;
    const words = formatHumanDate(stamp, { time });
    value = `${value.slice(0, start)}${words}${value.slice(end)}`;
    if (evidence.offset_backed && end <= markStart) {
      markStart += words.length - stamp.length;
      markEnd += words.length - stamp.length;
    }
  }
  return Object.freeze({
    ...evidence,
    value,
    ...(evidence.offset_backed ? { mark_start: markStart, mark_end: markEnd } : {}),
  });
}

/** Build an immutable card model without changing source-owned evidence. */
export function buildUniversalSearchResultView(record = {}) {
  const href = relevanceResultHref(record);
  if (!href) return null;
  const evidence = matchEvidence(record);
  const lifecycle = lifecycleView(record);
  const entityType = clean(record.entity_type || record.object_type, 80) || "unclassified";
  const lens = clean(record.lens, 80) || clean(record.domain, 80) || "notices";
  const composed = composedSummary(entityType, clean(record.summary, 1_200) || null);
  let evidenceView = composedEvidence(evidence, composed);
  if (entityType === "vendor" && /\bmoney\b|linked public records|public procurement records/i.test(evidenceView.value || "")) {
    evidenceView = Object.freeze({ ...evidenceView, value: composed.summary, offset_backed: false });
  }
  return Object.freeze({
    schema: UNIVERSAL_SEARCH_RELEVANCE_VIEW_SCHEMA,
    title: clean(record.title, 500) || "Public record",
    summary: composed.summary,
    href,
    entity_type: entityType,
    entity_type_label: clean(record?.provenance?.kind_label, 80)
      || TYPE_LABELS[entityType]
      || titleCase(entityType)
      || "Published record",
    lens,
    lens_label: LENS_LABELS[lens] || titleCase(lens) || "Published records",
    lifecycle,
    evidence: evidenceView,
    edge_provenance: Object.freeze({
      source_observation_ref: evidence.source_observation_ref,
      source_observation_refs: Object.freeze([...(record.source_observation_refs || [])]),
      document_producer: clean(record?.edge_provenance?.document_producer
        || record?.provenance?.producer, 240) || null,
    }),
  });
}

export function highlightLiteralHtml(value, term) {
  const text = clean(value, 2_000);
  const needle = clean(term, 240);
  if (!needle) return escapeHtml(text);
  const lowerText = text.toLocaleLowerCase("en-US");
  const lowerNeedle = needle.toLocaleLowerCase("en-US");
  let cursor = 0;
  let html = "";
  let matchCount = 0;
  while (cursor < text.length && matchCount < 20) {
    const index = lowerText.indexOf(lowerNeedle, cursor);
    if (index < 0) break;
    html += escapeHtml(text.slice(cursor, index));
    html += `<mark>${escapeHtml(text.slice(index, index + needle.length))}</mark>`;
    cursor = index + needle.length;
    matchCount += 1;
  }
  return matchCount ? `${html}${escapeHtml(text.slice(cursor))}` : escapeHtml(text);
}

function highlightEvidenceHtml(evidence) {
  if (!evidence?.offset_backed) return highlightLiteralHtml(evidence?.value, evidence?.term);
  return `${escapeHtml(evidence.value.slice(0, evidence.mark_start))}<mark>${escapeHtml(
    evidence.value.slice(evidence.mark_start, evidence.mark_end),
  )}</mark>${escapeHtml(evidence.value.slice(evidence.mark_end))}`;
}

/** One shared record card for every search result. */
export function renderUniversalSearchResultHtml(record = {}) {
  const view = buildUniversalSearchResultView(record);
  if (!view) return "";
  const facts = searchResultInspectionFacts(record, view);
  const titleHtml = !view.evidence.offset_backed && ["title", "display_name", "name"].includes(view.evidence.field)
    ? highlightLiteralHtml(view.title, view.evidence.term)
    : escapeHtml(view.title);
  const summaryHtml = view.summary && view.summary !== view.title
    ? `<p class="topic-search-result-snippet">${escapeHtml(view.summary)}</p>`
    : "";
  const inspectControl = facts
    ? renderSearchResultInspectButton(facts, { innerHTML: titleHtml, escape: escapeHtml })
    : "";
  const fullRecord = facts
    ? renderSearchResultFullRecordLink(facts, { escape: escapeHtml })
    : "";
  const briefHref = clean(record?.cited_brief?.href, 600);
  const citedBrief = isFacilityBriefHref(briefHref)
    ? `<p class="topic-search-result-brief"><a href="${escapeHtml(briefHref)}" data-cited-brief>Open the cited brief for ${escapeHtml(clean(record?.cited_brief?.site_code, 60) || "this site")}</a></p>`
    : "";
  const uidAttr = facts ? ` data-search-result-uid="${escapeHtml(facts.uid)}"` : "";
  const cardFacts = [
    { text: view.evidence.reason, className: "topic-search-result-reason" },
  ];
  if (view.lens_label && view.lens_label !== view.entity_type_label) {
    cardFacts.push({ text: view.lens_label, className: "topic-search-result-lens" });
  }
  if (view.lifecycle.state !== "unknown") {
    cardFacts.push({
      text: view.lifecycle.label,
      className: `topic-search-result-status is-${view.lifecycle.group}`,
    });
  }
  return recordCardHTML({
    id: facts?.uid || view.href,
    kind: CARD_KIND[view.entity_type] || "record",
    kindLabel: view.entity_type_label,
    title: view.title,
    href: view.href,
    facts: cardFacts,
  }, {
    tag: "article",
    heading: "h3",
    className: `topic-search-result is-${view.lifecycle.group}`,
    attributes: ` data-search-result data-search-entity-type="${escapeHtml(view.entity_type)}" data-search-lens="${escapeHtml(view.lens)}" data-lifecycle-state="${escapeHtml(view.lifecycle.state)}"${uidAttr}`,
    slots: {
      title: `<a class="record-card-title-link ${SEARCH_RESULT_TITLE_LINK_CLASS}" href="${escapeHtml(view.href)}">${titleHtml}</a>${inspectControl}`,
      afterFacts: `<p class="topic-search-result-evidence" data-match-field="${escapeHtml(view.evidence.field)}"><span>${highlightEvidenceHtml(view.evidence)}</span></p>${summaryHtml}${citedBrief}`,
      end: fullRecord ? `<p class="topic-search-result-record-actions">${fullRecord}</p>` : "",
    },
  });
}
