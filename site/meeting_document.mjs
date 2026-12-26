import { communityBoardPageHref } from "./community_board_links.mjs";
import { resolveAgencyIdentity } from "./agency_identity.mjs";
import { entityHref } from "./entity_pivot.mjs";
import { renderEntityPivotLink } from "./edge_summary.mjs";
import {
  communityBoardMeetingEdgeAccepted,
  communityBoardMeetingEdgeFromRow,
} from "./community_board_institution_edges.mjs";
import { joinCommunityBoardSourceRecord } from "./community_board_source_join.mjs";
import { formatMeetingWhen, meetingCalendarHasEventTime } from "./hearing_attend_pack.mjs";
import { recognizedMeetingUrl } from "./hearing_logistics.mjs";
import { cleanNoticeText } from "./text_clean.mjs";
import { meetingStartIsPlaceholder, stripControlCharacters } from "./meeting_object_contract.mjs";
import { canonicalMeetingForRender } from "./meeting_capability_projection.mjs";
import { buildCouncilHearingActionPath } from "./council_hearing_action_path.mjs";
import { buildConsequenceProjection } from "./consequence_projection.mjs";
import { attendanceDomainForRecord } from "./meetings_attendance.mjs";
import { participationActionVerbs } from "./participation_action_verbs.mjs";
import {
  isHistoricalMeeting,
  meetingEventDay,
  stableAgendaSegmentId,
  stampAgendaSegmentIds,
} from "./meeting_agenda_segments.mjs";
import { meetingPurposeAuthority } from "./meeting_purpose_authority.mjs";
import { renderCouncilHearingMatterContinuation } from "./council_hearing_matter_continuation.mjs";
import { renderLegislativeHearingConsequence } from "./legislative_hearing_consequence.mjs";
import { observerRequestForTrial, observerRequestMailto, OATH_OBSERVER_EMAIL } from "./oath_trial_calendar.mjs";
import {
  buildCrossSourceCoverageLedger,
  renderCrossSourceCoverageLedger,
} from "./cross_source_coverage_ledger.mjs";
import {
  buildCanonicalDocumentReportTarget,
  buildCanonicalDocumentRelationshipReportTarget,
  renderReportIssueAffordance,
} from "./report_issue.mjs";
import {
  buildMeetingAiContextHandoff,
  renderMoreToolsRegion,
} from "./ai_context_handoff.mjs";
import { meetingIntentSurfaceHtmlFromOptions } from "./procurement_intent_public_surfaces.mjs";
import { humanDateText } from "./human_date.mjs";

export const MEETING_DOCUMENT_SCHEMA = "cityscroll.meeting_document.v1";
export const MEETING_DOCUMENT_ROLES = Object.freeze([
  "minutes",
  "agenda",
  "materials",
  "recording",
  "source_record",
]);

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

function readerText(value, max = 500) {
  return cleanNoticeText(value).slice(0, max);
}

function readerEnum(value, labels = {}) {
  const text = readerText(value, 120);
  if (!text) return null;
  const token = text.toLowerCase();
  if (labels[token]) return labels[token];
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(text)) {
    const words = text.replaceAll("_", " ").toLowerCase();
    return words[0].toUpperCase() + words.slice(1);
  }
  return text;
}

function date(value) {
  const match = clean(value, 80).match(/^(\d{4}-\d{2}(?:-\d{2})?)/);
  return match?.[1] || null;
}

function receiptFor(row) {
  return row.source_receipt || row.observed_receipt || row.source_provenance?.observed_receipt || null;
}

function documentId(row) {
  return clean(
    row.document_id
      || row.publisher_document_id
      || row.source_document_id
      || row.source_record_id
      || row.record_id,
    2_000,
  ) || null;
}

function canonicalMeetingKey(row) {
  return clean(
    row.meeting_id
      || row.meeting_key
      || row.canonical_meeting_id
      || row.meeting_join?.meeting_id
      || row.meeting_join?.join?.meeting_id,
    2_000,
  ) || null;
}

function role(row) {
  const value = clean(row.role || row.document_role || row.source_role || row.category, 80).toLowerCase();
  if (MEETING_DOCUMENT_ROLES.includes(value)) return value;
  if (/minute/.test(value)) return "minutes";
  if (/agenda/.test(value)) return "agenda";
  if (/material|packet|item/.test(value)) return "materials";
  if (/record|video|audio/.test(value)) return "recording";
  return "source_record";
}

function sourceStatus(receipt) {
  if (!receipt || receipt.status !== "ok") return "unavailable";
  if (!receipt.observed_at) return "unknown";
  return "available";
}

/**
 * Normalize one publisher document without turning its URL or date into a
 * meeting identity. A meeting key is retained only when the source supplied
 * the exact canonical meeting id.
 */
export function normalizeMeetingDocument(row = {}) {
  const id = documentId(row);
  const sourceUrl = clean(row.document_url || row.record_url || row.source_url, 2_000) || null;
  const receipt = receiptFor(row);
  const meetingDate = date(row.meeting_date || row.event_date || row.date);
  const publicationDate = date(row.publication_date || row.published_date || row.published_at);
  const boardId = clean(row.board_id || row.body_id, 100) || null;
  const meetingKey = canonicalMeetingKey(row);
  return {
    object_type: "meeting_document",
    schema: MEETING_DOCUMENT_SCHEMA,
    role: role(row),
    document_id: id,
    publisher_document_id: id,
    source_document_id: id,
    document_url: sourceUrl,
    source_url: clean(row.source_url || sourceUrl, 2_000) || null,
    board_id: boardId,
    body_id: boardId,
    title: clean(row.title || row.name, 500) || null,
    meeting_date: meetingDate,
    publication_date: publicationDate,
    date: meetingDate || publicationDate,
    format: clean(row.format || "unknown", 80) || "unknown",
    adapter: clean(row.adapter || row.adapter_id || receipt?.parser, 120) || null,
    source_receipt: receipt,
    source_status: sourceStatus(receipt),
    meeting_key: meetingKey,
    meeting_id: meetingKey,
    publisher_identifier: clean(row.publisher_identifier || row.publisher_document_id || id, 2_000) || null,
    source_record_id: id,
    join: row.join || row.meeting_join || null,
    attachment_status: ["attached", "ambiguous", "unavailable"].includes(row.attachment_status)
      ? row.attachment_status
      : "unlinked",
    attachment_reason: row.attachment_reason || "no_exact_meeting_key",
    attachment_method: clean(row.attachment_method, 80) || null,
  };
}

function exactKeyForMeeting(document, meeting) {
  const key = document.meeting_id || document.meeting_key;
  return Boolean(key && meeting?.meeting_id && key === meeting.meeting_id);
}

function exactEvidenceForMeeting(document, meeting, options = {}) {
  if (!meeting?.meeting_id || !document?.board_id) return null;
  const joined = joinCommunityBoardSourceRecord(meeting, {
    ...document,
    record_kind: "document",
    record_id: document.document_id,
    source_record_id: document.source_record_id,
    record_url: document.document_url,
    date: document.meeting_date || document.date,
    observed_receipt: document.source_receipt,
    publisher_identifier: document.publisher_identifier,
    board_id: document.board_id,
    body_id: document.body_id,
  }, options);
  return joined.official ? joined : null;
}

function attach(document, meeting, method, join = null) {
  return {
    ...document,
    meeting_id: meeting.meeting_id,
    meeting_key: meeting.meeting_id,
    attachment_status: "attached",
    attachment_reason: null,
    attachment_method: method,
    join: join || document.join || null,
  };
}

/**
 * Attach documents only through an exact canonical meeting key or the
 * existing exact board/date/publisher join. Date and title are never enough.
 * Every document remains in `documents`, including orphan and ambiguous rows.
 */
export function attachMeetingDocuments(meetings = [], documents = [], options = {}) {
  const meetingRows = Array.isArray(meetings) ? meetings : [];
  const normalized = (Array.isArray(documents) ? documents : []).map(normalizeMeetingDocument);
  const attachedByMeeting = new Map(meetingRows.map((meeting) => [meeting.meeting_id, []]));
  const output = normalized.map((document) => {
    const exact = meetingRows.filter((meeting) => exactKeyForMeeting(document, meeting));
    if (exact.length === 1) {
      if (document.source_status !== "available") {
        return { ...document, attachment_status: "unavailable", attachment_reason: "source_unavailable" };
      }
      const attached = attach(document, exact[0], "exact_meeting_key");
      attachedByMeeting.get(exact[0].meeting_id)?.push(attached);
      return attached;
    }
    if (exact.length > 1) {
      return { ...document, attachment_status: "ambiguous", attachment_reason: "duplicate_meeting_key" };
    }
    const evidence = meetingRows.flatMap((meeting) => {
      const join = exactEvidenceForMeeting(document, meeting, options);
      return join ? [{ meeting, join }] : [];
    });
    if (evidence.length === 1) {
      const attached = attach(document, evidence[0].meeting, "exact_source_join", evidence[0].join);
      attachedByMeeting.get(evidence[0].meeting.meeting_id)?.push(attached);
      return attached;
    }
    if (evidence.length > 1) {
      return { ...document, attachment_status: "ambiguous", attachment_reason: "ambiguous_exact_source_join" };
    }
    return {
      ...document,
      attachment_status: document.source_status === "unavailable" ? "unavailable" : "unlinked",
      attachment_reason: document.source_status === "unavailable" ? "source_unavailable" : "no_exact_meeting_key",
    };
  });
  const rows = meetingRows.map((meeting) => ({
    ...meeting,
    meeting_documents: attachedByMeeting.get(meeting.meeting_id) || [],
  }));
  return {
    meetings: rows,
    documents: output,
    attached_documents: output.filter((document) => document.attachment_status === "attached"),
    orphan_documents: output.filter((document) => ["unlinked", "unavailable"].includes(document.attachment_status)),
    ambiguous_documents: output.filter((document) => document.attachment_status === "ambiguous"),
  };
}

export function meetingDocumentLinks(record = {}) {
  const documents = Array.isArray(record.meeting_documents) ? record.meeting_documents : [];
  return documents
    .filter((document) => document?.attachment_status === "attached" && document.document_url)
    .map((document) => ({
      role: document.role,
      label: document.role === "minutes" ? "Minutes" : document.role === "agenda" ? "Agenda" : document.role === "materials" ? "Materials" : document.role === "recording" ? "Recording" : "Source record",
      href: document.document_url,
      date: document.meeting_date || document.publication_date || document.date || null,
      source_status: document.source_status,
    }));
}

export function latestMeetingDocumentDate(documents = [], roleName = "minutes") {
  const dates = (Array.isArray(documents) ? documents : [])
    .filter((document) => document?.attachment_status === "attached" && (!roleName || document.role === roleName))
    .map((document) => document.meeting_date || document.publication_date || document.date)
    .filter(Boolean)
    .sort();
  return dates.at(-1) || null;
}

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function boardId(record) {
  const edge = communityBoardMeetingEdgeFromRow(record);
  return edge?.from?.replace(/^community-board:/, "")
    || record?.institution_refs?.board_ref?.replace(/^community-board:/, "")
    || record?.board_id
    || null;
}

function safeHref(value) {
  const text = String(value || "").trim();
  if (/^https:\/\//i.test(text) || /^\//.test(text)) return text;
  return null;
}

function hostMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function meetingPlatform(href) {
  let hostname = "";
  try { hostname = new URL(href).hostname.toLowerCase(); } catch { return null; }
  if (hostMatches(hostname, "zoom.us") || hostMatches(hostname, "zoom.com") || hostMatches(hostname, "zoomgov.com")) return "Zoom";
  if (hostMatches(hostname, "teams.microsoft.com") || hostMatches(hostname, "teams.live.com")) return "Microsoft Teams";
  if (hostMatches(hostname, "webex.com")) return "Webex";
  if (hostname === "meet.google.com") return "Google Meet";
  return null;
}

function canonicalParticipationHref(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}

function isCalendarOrProductUrl(href) {
  let url;
  try { url = new URL(href); } catch { return true; }
  const hostname = url.hostname.toLowerCase();
  const pathname = url.pathname.toLowerCase().replace(/\/+$/, "") || "/";
  const calendarProduct = hostname === "calendar.google.com"
    || (hostMatches(hostname, "workspace.google.com") && pathname.startsWith("/products/calendar"))
    || (hostMatches(hostname, "outlook.office.com") && pathname.includes("/calendar/action/compose"))
    || String(url.searchParams.get("action") || "").toLowerCase() === "template"
    || String(url.searchParams.get("rrv") || "").toLowerCase() === "addevent";
  if (calendarProduct) return true;

  const platform = meetingPlatform(href);
  if (!platform) return false;
  if (pathname === "/") return true;
  return /\/(?:account|admin|dashboard|download(?:s|-app)?|login|manage|pricing|profile|schedule|settings|signin)(?:\/|$)/i.test(pathname);
}

function isRegistrationUrl(href) {
  try {
    const url = new URL(href);
    return /\/(?:register|registration|rsvp)(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

function participationLink(link) {
  const href = canonicalParticipationHref(link?.url || link?.href);
  if (!href || isCalendarOrProductUrl(href)) return null;
  const recognized = recognizedMeetingUrl(href);
  const registration = isRegistrationUrl(href);
  // Keep the accepted meeting URL family plus explicit publisher registration
  // paths. Calendar/product URLs are intentionally rejected by both checks.
  if (!recognized && !registration) return null;
  const platform = meetingPlatform(href);
  const label = registration
    ? "Register to attend"
    : platform
      ? `Join online (${platform})`
      : /nycida-board-meetings-public-hearings|edc\.nyc\/nycida/i.test(href)
        ? "IDA meetings page"
        : String(link?.label || "Participation information");
  return { href, label };
}

function agencyHref(record) {
  const ref = String(record?.institution_refs?.agency_ref || "").trim();
  if (/^agency:id:[a-z0-9-]+$/i.test(ref)) {
    return entityHref({ ref, label: record?.agency || record?.agency_name || "Agency" });
  }
  const identity = resolveAgencyIdentity(record?.agency || record?.agency_name || "");
  return identity?.matched && identity.canonical_id
    ? entityHref({ ref: `agency:id:${identity.canonical_id}`, label: identity.canonical_name || record?.agency || record?.agency_name })
    : null;
}

function meetingSource(record, id, title, canonical) {
  return {
    kind: "meeting",
    id,
    name: title,
    canonical_href: canonical,
  };
}

function meetingReportSource(record) {
  return {
    source_system: record?.source_system || null,
    source_record_id: record?.source_record_id || null,
    source_url: record?.source_url || record?.compatibility?.publisher_href || null,
  };
}

function meetingDocumentReportTarget(record, id, title, canonical) {
  return buildCanonicalDocumentReportTarget({
    object_type: "meeting",
    object_id: id,
    canonical_url: canonical,
    object_label: title,
    source: meetingReportSource(record),
  });
}

function meetingAgencyRelationshipReportTarget(record, id, title, canonical, agency) {
  const href = agencyHref(record);
  if (!agency || !href) return null;
  const agencyId = String(record?.institution_refs?.agency_ref || "").replace(/^agency:id:/, "")
    || resolveAgencyIdentity(agency)?.canonical_id;
  if (!agencyId) return null;
  return buildCanonicalDocumentRelationshipReportTarget({
    object_type: "meeting",
    object_id: id,
    canonical_url: canonical,
    object_label: title,
    semantic_key: "agency",
    relation_type: "organized_by_agency",
    related_object_id: `agency:id:${agencyId}`,
    related_object_label: agency,
    source: meetingReportSource(record),
  });
}

function meetingBoardRelationshipReportTarget(record, id, title, canonical, board) {
  if (!board) return null;
  const edge = communityBoardMeetingEdgeFromRow(record);
  const displayed = record.source_system === "community_board"
    || (edge && communityBoardMeetingEdgeAccepted(edge));
  if (!displayed) return null;
  return buildCanonicalDocumentRelationshipReportTarget({
    object_type: "meeting",
    object_id: id,
    canonical_url: canonical,
    object_label: title,
    semantic_key: "community-board",
    relation_type: "hosted_by_community_board",
    related_object_id: `community-board:${board}`,
    related_object_label: record.board_name || "Community Board",
    source: meetingReportSource(record),
    edge,
  });
}

function boardPivot(record, board, edge, source) {
  if (!board || (record.source_system !== "community_board" && !edge)) return "";
  const href = communityBoardPageHref(board);
  if (!href) return "";
  return renderEntityPivotLink({
    relation_label: "hosted by community board",
    target_kind: "community-board",
    target_id: board,
    target_name: record.board_name || "Community Board",
    canonical_href: href,
    status: edge && !communityBoardMeetingEdgeAccepted(edge) ? "held" : "accepted",
    source,
  }, { className: "meeting-entity-pivot", escape: esc });
}

function agencyPivot(record, agency, source) {
  const href = agencyHref(record);
  if (!agency || !href) return agency ? esc(agency) : "";
  const id = String(record?.institution_refs?.agency_ref || "").replace(/^agency:id:/, "")
    || resolveAgencyIdentity(agency)?.canonical_id;
  return renderEntityPivotLink({
    relation_label: "organized by agency",
    target_kind: "agency",
    target_id: id,
    target_name: agency,
    canonical_href: href,
    source,
  }, { className: "meeting-entity-pivot", escape: esc });
}

function nearYouHref(kind, value, borough = null) {
  const text = String(value || "").trim();
  if (!text) return null;
  const params = new URLSearchParams({ v: "0", lens: "meetings" });
  if (kind === "borough") params.set("boro", text);
  if (kind === "community_district") {
    params.set("level", "community_district");
    params.set("id", text);
    if (borough) params.set("parent", borough);
  }
  if (kind === "council_district") params.set("council", text);
  return `/near-you/?${params}`;
}

function locationDetails(record) {
  const venue = record.venue || {};
  const area = record.affected_area || {};
  const borough = venue.borough || area.boroughs?.[0] || null;
  const locationLines = [];
  const seenLocationLines = new Map();
  const addLocationLine = (value) => {
    const display = clean(value, 500);
    if (!display) return;
    // A publisher may expose a presentation prefix in one venue field and
    // omit it in another. Compare the underlying line, while retaining the
    // prefixed form when it is available so the mode remains visible.
    const key = display.replace(/^via\s+/i, "").toLocaleLowerCase();
    const existing = seenLocationLines.get(key);
    if (!existing) {
      const line = { display, hasViaPrefix: /^via\s+/i.test(display) };
      seenLocationLines.set(key, line);
      locationLines.push(line);
    } else if (!existing.hasViaPrefix && /^via\s+/i.test(display)) {
      existing.display = display;
      existing.hasViaPrefix = true;
    }
  };
  const venueName = venue.name || venue.building || record.building_name || null;
  addLocationLine(venueName);
  addLocationLine(venue.address);
  if (!venue.address) {
    const address = [
      record.street_address_1,
      record.street_address_2,
      [record.city, record.state, record.zip_code].filter(Boolean).join(", "),
    ].filter(Boolean).join(", ");
    addLocationLine(address);
  }
  const rows = locationLines.map(({ display }) => `<span>${esc(display)}</span>`);
  if (borough) rows.push(`<a href="${esc(nearYouHref("borough", borough))}">${esc(borough)}</a>`);
  for (const value of area.community_districts || []) {
    rows.push(`<a href="${esc(nearYouHref("community_district", value, borough))}">Community District ${esc(value)}</a>`);
  }
  for (const value of area.council_districts || []) {
    rows.push(`<a href="${esc(nearYouHref("council_district", value))}">Council District ${esc(value)}</a>`);
  }
  return rows;
}

/** Admitted subject-property assertions retained separately from the venue. */
export function meetingAgendaSubjectPlaces(record = {}) {
  const fromAssertions = (Array.isArray(record.location_assertions) ? record.location_assertions : [])
    .filter((row) => row?.role === "subject_property" && clean(row.original_address, 240));
  if (fromAssertions.length) {
    return fromAssertions.map((row) => ({
      original_address: clean(row.original_address, 240),
      source_passage: clean(row.source_passage, 500),
      passage_locator: clean(row.passage_locator, 240),
      assertion_id: clean(row.assertion_id, 320),
    }));
  }
  return (Array.isArray(record.agenda_subject_places) ? record.agenda_subject_places : [])
    .map((row) => ({
      original_address: clean(row?.original_address || row?.address, 240),
      source_passage: clean(row?.source_passage, 500),
      passage_locator: clean(row?.passage_locator, 240),
      assertion_id: clean(row?.assertion_id, 320),
    }))
    .filter((row) => row.original_address);
}

/**
 * Stable agenda-subject anchor block for the canonical meeting detail.
 * Keeps publisher wording; never invents a subject from the venue address.
 */
export function renderMeetingAgendaSubjectSection(record = {}) {
  const subjects = meetingAgendaSubjectPlaces(record);
  if (!subjects.length) return "";
  const items = subjects.map((subject) => {
    const passage = subject.source_passage
      ? `<p class="meeting-agenda-subject-passage">${esc(subject.source_passage)}</p>`
      : "";
    return `<li class="meeting-agenda-subject" data-agenda-subject-address="${esc(subject.original_address)}"`
      + `${subject.assertion_id ? ` data-assertion-id="${esc(subject.assertion_id)}"` : ""}>`
      + `<p class="meeting-agenda-subject-label">About ${esc(subject.original_address)}</p>`
      + passage
      + `</li>`;
  }).join("");
  return `<section class="node-section civic-object-section meeting-section meeting-agenda-subjects"`
    + ` id="agenda-subject" data-meeting-agenda-subjects="${subjects.length}">`
    + `<h2>Subject property</h2>`
    + `<ul class="meeting-agenda-subject-list">${items}</ul>`
    + `</section>`;
}

function participationDetails(record) {
  const participation = record.participation || {};
  const links = [];
  const seen = new Set();
  for (const candidate of participation.links || []) {
    const link = participationLink(candidate);
    if (!link) continue;
    if (seen.has(link.href)) continue;
    seen.add(link.href);
    links.push(link);
  }
  const remote = participationLink({ url: participation.remote_join_url, label: "Join online" });
  if (remote && !seen.has(remote.href)) {
    seen.add(remote.href);
    links.push(remote);
  }
  const items = links.map((link) => `<li><a href="${esc(link.href)}" rel="noopener noreferrer">${esc(link.label)}</a></li>`);
  for (const email of participation.emails || []) items.push(`<li><a href="mailto:${esc(email)}">${esc(email)}</a></li>`);
  for (const phone of participation.phones || []) {
    const tel = String(phone).replace(/[^0-9+]/g, "");
    if (tel) items.push(`<li><a href="tel:${esc(tel)}">${esc(phone)}</a></li>`);
  }
  return items;
}

// PHC-03: watch, register-to-testify, and submit-written-testimony are not
// otherwise rendered anywhere on this page — participationDetails() above
// only recognizes join and registration links. This surfaces those modes from
// PHC-00's evidence-gated consequence_projection.mjs. When hearing-context
// agenda participation is attached, attend_in_person is also listed here so
// ordinary attendance stays visibly distinct from registration to speak.
const EXPOSED_EVIDENCED_MODES = Object.freeze(["watch", "register_to_testify", "submit_written"]);
const SEGMENTED_EXPOSED_MODES = Object.freeze([
  "attend_in_person",
  "watch",
  "register_to_testify",
  "submit_written",
]);

const HISTORICAL_PARTICIPATION_LABELS = Object.freeze({
  attend_in_person: "In-person attendance instructions published for this meeting",
  watch: "Watch link published for this meeting",
  register_to_testify: "Registration form published for this meeting",
  submit_written: "Written testimony instructions published for this meeting",
  join_remote: "Remote join link published for this meeting",
});

function evidencedParticipationActionRows(record, { historical = false } = {}) {
  const domain = attendanceDomainForRecord(record);
  const projection = buildConsequenceProjection(domain, record, {});
  const segmented = Array.isArray(record.agenda_segments) && record.agenda_segments.length > 0
    || Boolean(record.hearing_participation);
  const allowed = segmented ? SEGMENTED_EXPOSED_MODES : EXPOSED_EVIDENCED_MODES;
  return participationActionVerbs(projection)
    .filter((action) => allowed.includes(action.mode))
    .map((action) => {
      const label = historical
        ? (HISTORICAL_PARTICIPATION_LABELS[action.mode] || action.verb)
        : action.verb;
      const invitation = historical ? "historical" : "current";
      const href = action.linkable && safeHref(action.href) ? safeHref(action.href) : null;
      // Historical pages keep the publisher URL as a reference and never use
      // live Register/Submit invitation verbs.
      if (href) {
        return `<li data-participation-mode="${esc(action.mode)}" data-participation-invitation="${esc(invitation)}"><a href="${esc(href)}" rel="noopener noreferrer">${esc(label)}</a></li>`;
      }
      return `<li data-participation-mode="${esc(action.mode)}" data-participation-invitation="${esc(invitation)}">${esc(label)}</li>`;
    });
}

function observerAccessSection(record) {
  const projection = buildConsequenceProjection("meeting", record, {});
  if (projection.activity !== "observe" && !projection.access_steps?.length) return "";
  const steps = (projection.access_steps || []).map((step) => {
    const destination = safeHref(step.destination);
    const label = step.kind === "request_observer_instructions"
      ? "Request observer instructions"
      : step.kind === "observer_instructions"
        ? "Open observer instructions"
        : readerText(step.kind, 120);
    const target = destination
      ? `<a class="observer-instructions-action" data-action-kind="observer-instructions" href="${esc(destination)}" rel="noopener noreferrer">${esc(label)}</a>`
      : esc(label);
    return `<li>${target} <span class="meeting-access-effort">(${esc(step.effort || "open details")})</span></li>`;
  });
  const speaking = projection.speaking_rights && projection.speaking_rights !== "unknown"
    ? `<p class="meeting-speaking-rights">Speaking rights: ${esc(readerEnum(projection.speaking_rights))}.</p>`
    : "";
  const mode = projection.activity === "observe" ? "Observation is separate from attendance and speaking." : "";
  if (!steps.length && !speaking && !mode) return "";
  const bsaGuidance = record.source_system === "bsa_calendar"
    ? `<div class="meeting-procedure-phases"><h3>How the hearing works</h3><p>Executive review is a public observation phase. Applicant response and public testimony belong to the later public-hearing phase; no separate start time is published for either phase.</p></div>`
    : "";
  return `<section class="node-section civic-object-section meeting-section meeting-observer-access" data-observer-access="1"><h2>How to observe</h2>${mode ? `<p>${esc(mode)}</p>` : ""}${speaking}${bsaGuidance}${steps.length ? `<ul>${steps.join("")}</ul>` : ""}</section>`;
}

function agendaItemsSection(record) {
  if (record.source_system !== "bsa_calendar" || !Array.isArray(record.agenda_items) || !record.agenda_items.length) return "";
  const items = record.agenda_items.map((item) => {
    const area = item.affected_area || {};
    const place = [...(area.addresses || []), ...(area.community_districts || [])].filter(Boolean).join(" · ");
    const state = item.lifecycle?.state || item.status || "unknown";
    return `<li data-agenda-item="${esc(item.item_id || item.case_id || "")}"><details><summary><bdi>${esc(item.case_id || "Unidentified case")}</bdi> — ${esc(item.section || "Agenda")}</summary><p>Case status: ${esc(state)}.</p>${place ? `<p>Affected place: ${esc(place)}</p>` : ""}${item.disposition ? `<p>Disposition: ${esc(item.disposition)}</p>` : ""}</details></li>`;
  }).join("");
  return `<section class="node-section civic-object-section meeting-section meeting-agenda-items" data-agenda-items="${record.agenda_items.length}"><h2>Cases on this day</h2><ol>${items}</ol></section>`;
}

function agendaSegmentKindLabel(kind) {
  if (kind === "public_hearing") return "Public hearing";
  if (kind === "regular_meeting") return "Regular meeting";
  return "Agenda item";
}

function agendaSegmentStartLabel(startTime) {
  const match = String(startTime || "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2];
  const suffix = hour >= 12 ? "p.m." : "a.m.";
  const twelve = hour % 12 || 12;
  return `${twelve}:${minute} ${suffix}`;
}

/**
 * Render board agenda segments attached at meeting-detail load time.
 * Timed and untimed items share one list; missing start times stay omitted.
 * Anchors are content-stable segment ids, never display index alone.
 */
function communityBoardAgendaSegmentsSection(record) {
  if (record.source_system !== "community_board") return "";
  const segments = stampAgendaSegmentIds(
    Array.isArray(record.agenda_segments) ? record.agenda_segments : [],
  );
  if (!segments.length) return "";
  const rows = segments
    .slice()
    .sort((left, right) => (Number(left.order) || 0) - (Number(right.order) || 0))
    .map((segment) => {
      const title = readerText(segment?.title, 400);
      if (!title) return "";
      const order = Number.isInteger(segment?.order) ? segment.order : "";
      const start = agendaSegmentStartLabel(segment?.start_time);
      const startAttr = String(segment?.start_time || "").trim();
      const kind = ["public_hearing", "regular_meeting", "other"].includes(segment?.kind)
        ? segment.kind
        : "other";
      const segmentId = stableAgendaSegmentId(segment);
      const timeHtml = start
        ? `<strong class="meeting-agenda-segment-time"><time datetime="${esc(startAttr)}">${esc(start)}</time></strong> `
        : "";
      const details = Array.isArray(segment?.detail)
        ? segment.detail.map((line) => readerText(line, 1_200)).filter(Boolean)
        : [];
      const detailHtml = details.length
        ? `<ul class="meeting-agenda-segment-detail">${details.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`
        : "";
      const budgetNote = Array.isArray(segment?.budget_classes) && segment.budget_classes.length
        ? `<p class="muted node-muted meeting-agenda-segment-budget-note">These are budget recommendations under consideration.</p>`
        : "";
      return `<li class="meeting-agenda-segment" id="${esc(segmentId)}" data-agenda-segment-id="${esc(segmentId)}" data-agenda-segment="${esc(String(order))}" data-agenda-segment-kind="${esc(kind)}"${startAttr ? ` data-agenda-segment-start="${esc(startAttr)}"` : ""}>`
        + `<div class="meeting-agenda-segment-main">${timeHtml}`
        + `<span class="meeting-agenda-segment-label">${esc(agendaSegmentKindLabel(kind))}</span>`
        + ` <a class="meeting-agenda-segment-anchor" href="#${esc(segmentId)}">Link to this segment</a></div>`
        + `<p class="meeting-agenda-segment-title">${esc(title)}</p>`
        + detailHtml
        + budgetNote
        + `</li>`;
    })
    .filter(Boolean)
    .join("");
  if (!rows) return "";
  return `<section class="node-section civic-object-section meeting-section meeting-agenda-segments" data-meeting-agenda-segments="${segments.length}" data-agenda-parse-status="${esc(record.agenda_parse_status || "parsed")}"><h2>Agenda</h2><ol class="meeting-agenda-segment-list">${rows}</ol></section>`;
}

function oathObserverRequestSection(record) {
  if (record.source_system !== "oath_trial_calendar") return "";
  const request = observerRequestForTrial(record);
  const mailto = observerRequestMailto(record);
  return `<section class="node-section civic-object-section meeting-section meeting-oath-observer-request" data-oath-observer-request="1"><h2>Request observer access</h2><p>OATH must confirm access before you go. OATH will provide the access instructions.</p><div class="meeting-request-actions"><button type="button" class="node-action civic-object-action primary" data-oath-copy-request>Copy observer request</button> <a class="node-action civic-object-action" data-oath-mailto href="${esc(mailto)}">Email ${esc(OATH_OBSERVER_EMAIL)}</a></div><p class="meeting-request-status" data-oath-copy-status role="status" aria-live="polite" hidden></p><label for="oath-observer-request-${esc(record.meeting_id)}">Editable request</label><textarea id="oath-observer-request-${esc(record.meeting_id)}" data-oath-request-text rows="10">${esc(request)}</textarea><p class="meeting-request-note">Sending is your choice. This draft is not a registration or confirmation of attendance.</p><script type="module" src="/oath_trial_observation.mjs"></script></section>`;
}

// PHC-02: purpose (the sourced pending question) and authority (the plain-
// language body role, what a submission becomes, and the nearest exact next
// official action) — placed before the participation controls so what this
// proceeding is for and what this body can do about it outranks how to take
// part. Renders nothing unless the shared projection sourced at least one of
// the pending question, the body role, or the record destination; a record
// this repository could not classify (proceeding_kind "unknown") stays
// silent here rather than guessing. When it does render, the next official
// action is stated exactly when published, and honestly as not yet
// published otherwise — never inferred from the event having been held.
function consequenceSection(record) {
  const purpose = meetingPurposeAuthority(record);
  if (!purpose.pending_question && !purpose.body_role_label && !purpose.record_destination_label) {
    return "";
  }
  const rows = [];
  if (purpose.pending_question) {
    rows.push(`<p class="meeting-consequence-question"><b>Considering:</b> ${esc(readerText(purpose.pending_question, 2_000))}</p>`);
  }
  if (purpose.body_role_label) {
    rows.push(`<p class="meeting-consequence-role">${esc(purpose.body_role_label)}.</p>`);
  }
  if (purpose.record_destination_label) {
    rows.push(`<p class="meeting-consequence-destination">${esc(purpose.record_destination_label)}.</p>`);
  }
  const nextAction = purpose.next_official_action;
  const nextActionHref = nextAction ? safeHref(nextAction.source_url) : null;
  rows.push(nextAction
    ? `<p class="meeting-consequence-next-action">Next official step: ${esc(nextAction.label)}${nextAction.date ? ` <time datetime="${esc(nextAction.date)}">(${esc(humanDateText(nextAction.date, { time: true }))})</time>` : ""}${nextActionHref ? ` — <a href="${esc(nextActionHref)}" rel="noopener noreferrer">official source</a>` : ""}.</p>`
    : `<p class="meeting-consequence-next-action meeting-consequence-unknown">The next official step has not been published yet.</p>`);
  return `<section class="node-section civic-object-section meeting-section meeting-consequence" data-meeting-consequence="1"><h2>What this means</h2>${rows.join("")}</section>`;
}

function relatedLinksDetails(record) {
  const values = [
    ...(Array.isArray(record.related_links) ? record.related_links : []),
    ...(Array.isArray(record.source_links) ? record.source_links : []),
    ...(Array.isArray(record.document_links) ? record.document_links : []),
  ];
  const seen = new Set();
  const links = values.map((link) => {
    const href = safeHref(typeof link === "string" ? link : link?.url || link?.href);
    if (!href || seen.has(href)) return null;
    seen.add(href);
    return { href, label: typeof link === "string" ? "Related source" : link?.label || link?.title || "Related source" };
  }).filter(Boolean);
  return links.length
    ? `<section class="node-section civic-object-section meeting-section meeting-related-links"><h2>Related links</h2><ul>${links.map((link) => `<li><a href="${esc(link.href)}" rel="noopener noreferrer">${esc(link.label)}</a></li>`).join("")}</ul></section>`
    : "";
}

/** Render the source-qualified canonical meeting document used by every meeting card. */
function observeReturnHref(currentHref, fallbackHref) {
  try {
    const url = new URL(String(currentHref || ""));
    const returnTo = url.searchParams.get("return_to");
    if (!returnTo || !returnTo.startsWith("/observe/")) return fallbackHref;
    const parsed = new URL(returnTo, url.origin);
    return parsed.origin === url.origin && parsed.pathname === "/observe/"
      ? parsed.pathname + parsed.search
      : fallbackHref;
  } catch {
    return fallbackHref;
  }
}

export function renderMeetingDocument(record = {}, readModel = {}, options = {}) {
  const canonicalRecord = canonicalMeetingForRender(record, readModel);
  if (!canonicalRecord) return null;
  record = canonicalRecord;
  const id = String(record.meeting_id || "").trim();
  const title = stripControlCharacters(record.title) || "Meeting";
  const canonical = `/meetings/${encodeURIComponent(id)}/`;
  const guideHref = {
    pdc_calendar: "/guide/how-to/observe-city-government/#pdc",
    bsa_calendar: "/guide/how-to/observe-city-government/#bsa",
    oath_trial_calendar: "/guide/how-to/request-trial-observation/#oath",
  }[record.source_system] || null;
  const guideReturn = guideHref
    ? `<p class="meeting-guide-return"><a href="${guideHref}">How to observe this kind of proceeding</a></p>`
    : "";
  const source = record.source_url || record.compatibility?.publisher_href || null;
  const edge = communityBoardMeetingEdgeFromRow(record);
  const board = boardId(record);
  const sourceEntity = meetingSource(record, id, title, canonical);
  const boardLink = board && (record.source_system === "community_board" || (edge && communityBoardMeetingEdgeAccepted(edge)))
    ? boardPivot(record, board, edge, sourceEntity)
    : "";
  const committeeName = record.committee?.name || null;
  const committeeHref = safeHref(record.committee?.href);
  const committeeLink = committeeName
    ? (committeeHref ? `<a href="${esc(committeeHref)}">${esc(committeeName)}</a>` : esc(committeeName))
    : "";
  const agency = record.agency || record.agency_name || null;
  const agencyLink = agency
    ? agencyPivot(record, agency, sourceEntity)
    : "";
  const documentReport = renderReportIssueAffordance(
    meetingDocumentReportTarget(record, id, title, canonical),
  );
  const agencyReport = agencyHref(record)
    ? renderReportIssueAffordance(
      meetingAgencyRelationshipReportTarget(record, id, title, canonical, agency),
    )
    : "";
  const boardReport = boardLink
    ? renderReportIssueAffordance(
      meetingBoardRelationshipReportTarget(record, id, title, canonical, board),
    )
    : "";
  const legacy = safeHref(record.compatibility?.legacy_notice_href);
  const checked = record.source_receipt?.observed_at;
  const sourceUnavailable = record.source_refresh?.status === "unavailable"
    ? `<p class="meeting-freshness" data-meeting-source-unavailable="1">The board’s website could not be checked. Showing the last published meeting details.</p>`
    : "";
  const documentLinks = meetingDocumentLinks(record);
  const sourceDetails = [
    source ? `<a href="${esc(source)}" rel="noopener noreferrer">Official source</a>` : "",
    record.source_record_id ? `<span>Publisher record: <bdi>${esc(record.source_record_id)}</bdi></span>` : "",
    checked ? `<time datetime="${esc(checked)}">Source checked ${esc(checked)}</time>` : "",
  ].filter(Boolean).join(" · ");
  const agendaDocuments = documentLinks.filter((document) => ["Agenda", "Materials", "Recording"].includes(document.label) && safeHref(document.href));
  const documents = agendaDocuments.length
    ? `<section class="node-section civic-object-section meeting-section meeting-documents" data-meeting-documents="1"><h2>Agenda and materials</h2><ul>${agendaDocuments.map((document) => `<li><a href="${esc(safeHref(document.href))}" rel="noopener noreferrer">${esc(document.label)}</a>${document.date ? ` <time datetime="${esc(document.date)}">(${esc(humanDateText(document.date))})</time>` : ""}</li>`).join("")}</ul></section>`
    : "";
  const pdcAgenda = record.source_system === "pdc_calendar" && Array.isArray(record.agenda_sections)
    ? `<section class="node-section civic-object-section meeting-section meeting-agenda-context"><h2>Presentation context</h2><ul>${record.agenda_sections.map((section) => `<li><strong>${esc(section.section_type === "presentation" ? "Presentation" : section.section_type === "consent" ? "Consent listing" : "Committee")}</strong>${Array.isArray(section.items) && section.items.length ? `: ${esc(section.items.slice(0, 8).join("; "))}` : ""}</li>`).join("")}</ul>${record.arrival_advice ? `<p>${esc(record.arrival_advice)}</p>` : ""}</section>`
    : record.source_system === "pdc_calendar" && !agendaDocuments.length
      ? `<section class="node-section civic-object-section meeting-section meeting-agenda-status"><h2>Preparation</h2><p>Agenda not yet published.</p></section>`
      : "";
  const minutes = documentLinks.filter((document) => document.label === "Minutes" && safeHref(document.href));
  const minutesPublished = record.minutes_freshness?.status === "published" || (!record.minutes_freshness && minutes.length);
  const minutesSection = minutesPublished
    ? `<section class="node-section civic-object-section meeting-section meeting-minutes" data-meeting-minutes="1"><h2>Minutes</h2>${minutes.length ? `<ul>${minutes.map((document) => `<li><a href="${esc(safeHref(document.href))}" rel="noopener noreferrer">Minutes</a>${document.date ? ` <time datetime="${esc(document.date)}">(${esc(humanDateText(document.date))})</time>` : ""}</li>`).join("")}</ul>` : ""}<p class="meeting-freshness">Minutes published${record.minutes_freshness?.latest_date ? ` through <time datetime="${esc(record.minutes_freshness.latest_date)}">${esc(humanDateText(record.minutes_freshness.latest_date))}</time>` : ""}.</p></section>`
    : "";
  const locationRows = locationDetails(record);
  const locationSection = locationRows.length
    ? `<section class="node-section civic-object-section meeting-section meeting-location"><h2>Where</h2><ul>${locationRows.map((row) => `<li>${row}</li>`).join("")}</ul></section>`
    : "";
  const agendaSubjectSection = renderMeetingAgendaSubjectSection(record);
  const historical = isHistoricalMeeting(record);
  const historicalDay = meetingEventDay(record);
  const historicalNotice = historical && historicalDay
    ? `<p class="meeting-historical-notice" role="status">This meeting was held on <time datetime="${esc(historicalDay)}">${esc(formatMeetingWhen(historicalDay) || historicalDay)}</time>. Participation links below are the publisher’s posted instructions from that date, kept here for the historical record.</p>`
    : "";
  const participationRows = participationDetails(record);
  const evidencedActionRows = evidencedParticipationActionRows(record, { historical });
  const meetingMode = readerEnum(record.venue?.mode, {
    "in_person": "In person",
    "in-person": "In person",
    "hybrid": "Hybrid",
    "virtual": "Virtual",
  });
  const participationSection = participationRows.length || evidencedActionRows.length || meetingMode
    ? `<section class="node-section civic-object-section meeting-section meeting-participation"${historical ? ` data-meeting-participation-historical="1"` : ""}><h2>How to participate</h2>${historicalNotice}${meetingMode ? `<p>Format: ${esc(meetingMode)}.</p>` : ""}${evidencedActionRows.length ? `<ul class="meeting-participation-actions">${evidencedActionRows.join("")}</ul>` : ""}${participationRows.length ? `<ul>${participationRows.join("")}</ul>` : ""}</section>`
    : "";
  const councilMatterPath = record.source_system === "city_record"
    ? buildCouncilHearingActionPath(record)
    : null;
  const matterContinuationSection = councilMatterPath
    ? renderCouncilHearingMatterContinuation(record)
    : "";
  // PHC-04: the testimony-to-legislative-path bridge sits directly above the
  // continuation it augments. renderLegislativeHearingConsequence() re-derives
  // the same strict join council_hearing_matter_continuation.mjs already
  // proved and renders nothing outside its exact single-matter state, so this
  // never duplicates or races that gating.
  // A caller that could not read the legislative matter lookup says so; the
  // block then omits the next-event line instead of claiming nothing followed.
  const legislativeConsequenceSection = record.source_system === "city_record"
    ? renderLegislativeHearingConsequence(record, null, {
      lookupUnavailable: options.legislativeMatterLookupUnavailable === true,
    })
    : "";
  const noticeMeta = [
    ["Type", readerEnum(record.type_of_notice_description, {
      upcoming_meetings: "Upcoming meeting",
      public_hearings: "Public hearing",
    })],
    ["Section", readerText(record.section_name, 240)],
  ].filter(([, value]) => value);
  const noticeBody = [
    ["Description", record.additional_description_1],
    ["Additional description", record.additional_description_2],
    ["Additional description", record.additional_description_3],
    ["Other information", record.other_info_1],
    ["Other information", record.other_info_2],
    ["Other information", record.other_info_3],
  ].map(([label, value]) => [label, readerText(value, 6_000)]).filter(([, value]) => value);
  const noticeDetailsSection = noticeMeta.length || noticeBody.length
    ? `<section class="node-section civic-object-section meeting-section meeting-notice-details"><h2>Notice details</h2>${noticeMeta.length ? `<dl>${noticeMeta.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join("")}</dl>` : ""}${noticeBody.map(([label, value]) => `<div class="meeting-notice-block"><h3>${esc(label)}</h3><p>${esc(value)}</p></div>`).join("")}</section>`
    : "";
  const description = readerText(record.description, 6_000);
  const descriptionSection = description && !noticeBody.length && description !== readerText(title, 6_000)
    ? `<section class="node-section civic-object-section meeting-section meeting-description"><h2>About this meeting</h2><p>${esc(description)}</p></section>`
    : "";
  const contactRows = [
    record.contact_name ? `<span>${esc(record.contact_name)}</span>` : "",
    record.contact_phone ? `<a href="tel:${esc(String(record.contact_phone).replace(/[^0-9+]/g, ""))}">${esc(record.contact_phone)}</a>` : "",
    record.email ? `<a href="mailto:${esc(record.email)}">${esc(record.email)}</a>` : "",
  ].filter(Boolean);
  const contactSection = contactRows.length
    ? `<section class="node-section civic-object-section meeting-section meeting-contact"><h2>Contact</h2><ul>${contactRows.map((row) => `<li>${row}</li>`).join("")}</ul></section>`
    : "";
  const relatedLinksSection = relatedLinksDetails(record);
  const institutionSection = boardLink || agencyLink || committeeLink
    ? `<section class="node-section civic-object-section meeting-section meeting-institution"><h2>Institution</h2>${boardLink ? `<p>${boardLink}${boardReport ? ` ${boardReport}` : ""}</p>` : ""}${agencyLink ? `<p>${agencyLink}${agencyReport ? ` ${agencyReport}` : ""}</p>` : ""}${committeeLink ? `<p>Committee: ${committeeLink}</p>` : ""}</section>`
    : "";
  const actions = [
    id && meetingCalendarHasEventTime(record) ? `<a class="node-action civic-object-action primary" href="/meeting.ics?id=${encodeURIComponent(id)}">Add to calendar</a>` : "",
    legacy ? `<a class="node-action civic-object-action" href="${esc(legacy)}">Open the City Record notice</a>` : "",
    !legacy && source ? `<a class="node-action civic-object-action" href="${esc(source)}" rel="noopener noreferrer">Official source</a>` : "",
    documentReport,
  ].filter(Boolean).join("");
  const meetingHandoff = buildMeetingAiContextHandoff({
    meeting_id: id,
    canonical_href: canonical,
  });
  const moreTools = meetingHandoff.status === "ok"
    ? renderMoreToolsRegion({ handoff: meetingHandoff })
    : "";
  // Optional intent lifecycle enrichment. Absent or held signals render
  // nothing, so the ordinary meeting record stays usable on its own.
  const procurementIntentLifecycleHtml = meetingIntentSurfaceHtmlFromOptions(options, record);
  const sourceLabel = record.source_system === "community_board"
    ? "Community board meeting"
    : record.source_system === "nyc_legistar_events"
      ? "City Council meeting"
      : record.source_system === "pdc_calendar"
        ? "Public Design Commission meeting"
        : record.source_system === "bsa_calendar"
          ? "Board of Standards and Appeals meeting"
          : record.source_system === "oath_trial_calendar"
            ? "OATH trial"
            : "City Record meeting";
  const meetingFallbackHref = record.source_system === "bsa_calendar" && record.event_date
    ? "/browse/meetings/?when=day&day=" + esc(String(record.event_date).slice(0, 10))
    : "/browse/meetings/";
  const returnHref = observeReturnHref(options.currentHref, meetingFallbackHref);
  // A placeholder midnight is printed as its date alone, without the day-long end.
  const untimed = meetingStartIsPlaceholder(record);
  const startStamp = untimed ? String(record.event_date || "").slice(0, 10) : record.event_date;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · CityScroll</title>
<meta name="description" content="Public meeting record from CityScroll.">
<link rel="canonical" href="https://cityscroll.org${esc(canonical)}">
<link rel="stylesheet" href="/brand.css">
<link rel="stylesheet" href="/civic-documents.css">
<script type="module" src="/report_issue.mjs"></script>
</head>
<body>
<header class="document-mast"><div class="document-mast-inner"><a class="document-brand brand-lockup home" href="/" aria-label="CityScroll home">CityScroll</a><nav class="document-nav" aria-label="Primary"><a href="/now/">Now</a><a href="/near-you/">Near you</a><a href="/following/">Following</a><a href="/browse/">Browse</a><a href="/guide/">Guide</a></nav></div></header>
<main id="main" class="civic-document node-document meeting-document" data-civic-object-kind="meeting" data-meeting-id="${esc(id)}" data-source-record-id="${esc(record.source_record_id || "")}" data-capability-reference="meeting.get@1" tabindex="-1">
  <p class="node-back"><a href="${esc(returnHref)}" data-observe-return="${returnHref.startsWith("/observe/") ? "preserved" : "fallback"}">${returnHref.startsWith("/observe/") ? "Back to observations" : "Browse meetings and hearings"}</a></p>
  ${guideReturn}
  <section class="node-hero civic-object-hero meeting-hero"${historical ? ` data-meeting-historical="1"` : ""}${record.status === "cancelled" || record.lifecycle === "cancelled" ? ` data-meeting-status="cancelled"` : ""}><p class="node-kicker civic-object-kicker">${esc(sourceLabel)}</p><h1>${esc(title)}</h1>${startStamp ? `<p class="node-lede"><time datetime="${esc(startStamp)}">${esc(formatMeetingWhen(startStamp) || startStamp)}</time></p>` : ""}${record.event_end && !untimed ? `<p class="node-muted">Ends <time datetime="${esc(record.event_end)}">${esc(formatMeetingWhen(record.event_end) || record.event_end)}</time></p>` : ""}${historical && historicalDay ? `<p class="meeting-historical-lede" role="status">Historical meeting record for <time datetime="${esc(historicalDay)}">${esc(formatMeetingWhen(historicalDay) || historicalDay)}</time>.</p>` : ""}${record.status === "cancelled" || record.lifecycle === "cancelled" ? `<p class="meeting-status-notice" role="status">This event is cancelled.${record.cancellation_notice ? ` ${esc(String(record.cancellation_notice))}` : ""}</p>` : ""}</section>
  ${record.text_source === "ocr" ? `<p class="meeting-scan-note" data-calendar-text-source="ocr">This date was read from a scanned calendar. The official calendar governs.${source ? ` <a href="${esc(source)}" rel="noopener noreferrer">Official calendar</a>` : ""}</p>` : ""}
  ${actions ? `<div class="node-actions civic-object-actions meeting-actions">${actions}</div>` : ""}
  ${moreTools}
  ${procurementIntentLifecycleHtml ? `${procurementIntentLifecycleHtml}\n  ` : ""}${institutionSection}
  ${locationSection}
  ${agendaSubjectSection}
  ${descriptionSection}
  ${noticeDetailsSection}
  ${communityBoardAgendaSegmentsSection(record)}
  ${agendaItemsSection(record)}
  ${contactSection}
  ${relatedLinksSection}
  ${consequenceSection(record)}
  ${observerAccessSection(record)}
  ${oathObserverRequestSection(record)}
  ${participationSection}
  ${legislativeConsequenceSection}
  ${matterContinuationSection}
  ${documents}${pdcAgenda}
  ${minutesSection}
  ${renderCrossSourceCoverageLedger(record.cross_source_coverage_ledger || buildCrossSourceCoverageLedger({
    object: record,
    observations: [record],
    sourceStatus: readModel.sources || {},
    sourceCoverage: readModel.source_coverage || null,
    lookups: record.coverage_lookups || {},
    kind: "meeting",
  }))}
  ${sourceUnavailable}
  ${sourceDetails ? `<details class="node-section meeting-source-details"><summary>Source details</summary><p>${sourceDetails}</p></details>` : ""}
</main>
</body>
</html>`;
}
