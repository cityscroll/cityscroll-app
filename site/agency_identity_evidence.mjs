import { renderNodeSection } from "./civic_document_chrome.mjs";
import { formatMeetingWhen } from "./hearing_attend_pack.mjs";

const esc = (value) => String(value ?? "").replace(/[<>&"']/g, (char) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
}[char]));

const METHOD_LABELS = Object.freeze({
  exact_source_identifier: "Exact source identifier",
  exact_normalized_publisher_value: "Exact normalized publisher value",
  reviewed_publisher_alias: "Reviewed publisher alias",
});

function fieldLabel(value) {
  const labels = {
    agency_name: "Agency name",
    canonical_name: "Canonical name",
    org_type: "Publisher organization type",
  };
  return labels[value] || String(value || "Source field").replace(/_/g, " ");
}

function methodLabel(value, detail = null) {
  return METHOD_LABELS[value] || String(detail || value || "Exact publisher identity")
    .replace(/_v\d+$/i, "")
    .replace(/_/g, " ");
}

function confidenceLabel(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "strong" ? "Strong" : (normalized || "Unknown");
}

function sourceLink(observation, fallbackHref) {
  const href = observation.record_href || observation.source_url || fallbackHref;
  if (!href) return esc(observation.source_record_id || "Source record");
  const label = observation.record_label || observation.source_record_id || "Source record";
  const external = /^https?:\/\//i.test(href);
  return `<a class="ui-constellation-link agency-edge-link" href="${esc(href)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ""}>${esc(label)}</a>`;
}

function observationRow(observation, view) {
  const method = methodLabel(observation.method, observation.source_resolution_method);
  const details = [
    `${fieldLabel(observation.source_field)}: “${observation.source_value}”`,
    `Method: ${method}`,
    `Confidence: ${confidenceLabel(observation.confidence)}`,
    observation.observed_at ? `Observed ${formatMeetingWhen(observation.observed_at) || observation.observed_at}` : "",
    observation.oti_org_type ? `Publisher classification: ${observation.oti_org_type}` : "",
  ].filter(Boolean).join(" · ");
  return `<li class="node-record agency-source-identity-record" data-source-record-ref="${esc(observation.source_record_ref)}" data-source-field="${esc(observation.source_field)}">
    <div class="node-record-main">${sourceLink(observation, view.path)} <span aria-hidden="true">→</span> <a class="ui-constellation-link agency-edge-link" href="${esc(view.path)}">${esc(view.display_name)}</a></div>
    <span class="muted node-muted">${esc(details)}</span>
  </li>`;
}

const ROLE_LABELS = Object.freeze({
  must_report_to: "must report to",
  receives_report_from: "receives reports from",
  duty_bearer: "duty bearer",
  holds_duty: "holds duty",
  applicant_on: "applicant on",
  has_applicant: "has applicant",
  contractor_on: "contractor on",
  has_contractor: "has contractor",
  contracted_by: "contracted",
  contracts_with: "contracts with",
  presents_transaction_at: "presents a transaction at",
  presents_transaction: "presents transaction",
  has_committee: "has committee",
  part_of: "part of",
  hosts_meeting: "hosts meeting",
  hosted_by: "hosted by",
  member_of: "member of",
  has_member: "has member",
  chairs: "chairs",
  chaired_by: "chaired by",
  considers: "considers",
  considered_at: "considered at",
  holds_office: "holds office",
  officeholder_of: "officeholder of",
  appoints_members_of: "appoints members of",
  members_appointed_by: "members appointed by",
  governed_by: "governed by",
  governing_body_of: "governing body of",
});

function roleLabel(edge) {
  return ROLE_LABELS[edge.relation_id] || String(edge.role || edge.relation_id || "role").replace(/_/g, " ");
}

function roleEndpoint(id, href, linking, displayName = null) {
  const label = displayName || String(id || "")
    .replace(/^civic-institution:/, "")
    .replace(/^project:/, "")
    .replace(/^procurement:contract:/, "")
    .replace(/^meetings:notice:/, "")
    .replace(/^meeting:city_record:/, "")
    .replace(/^committee:/, "committee ")
    .replace(/^official:/, "")
    .replace(/^person-leader:[^:]+:(?:id|name):/, "")
    .replace(/^community-board:/, "")
    .replace(/^board:/, "")
    .replace(/^land-matter:/, "")
    .replace(/^obligation:/, "duty ");
  if (linking && href) {
    return `<a class="ui-constellation-link agency-edge-link" href="${esc(href)}">${esc(label)}</a>`;
  }
  return `<span data-role-unlinked="1">${esc(label || "unresolved institution")}</span>`;
}

function roleRow(edge) {
  const details = [
    `Role: ${roleLabel(edge)}`,
    edge.confidence ? `Confidence: ${confidenceLabel(edge.confidence)}` : "",
    edge.as_of ? `As of ${edge.as_of}` : "",
    edge.valid_from ? `Valid ${edge.valid_from}${edge.valid_to ? `–${edge.valid_to}` : ""}` : "",
    edge.vintage ? `Vintage ${edge.vintage}` : "",
    edge.provenance?.source_system ? `Source ${edge.provenance.source_system}` : "",
    edge.provenance?.source_field && edge.provenance?.source_value
      ? `${fieldLabel(edge.provenance.source_field)}: “${edge.provenance.source_value}”`
      : "",
    edge.provenance?.source_receipt ? `Receipt ${edge.provenance.source_receipt}` : "",
    edge.jurisdiction ? `Jurisdiction ${edge.jurisdiction}` : "",
    edge.method ? `Method: ${methodLabel(edge.method)}` : "",
    edge.reason === "appointment_source_missing"
      ? "No official appointment source names this board and scope yet"
      : (edge.reason && edge.status !== "accepted" ? `Status: ${edge.status} (${edge.reason})` : ""),
  ].filter(Boolean).join(" · ");
  return `<li class="node-record agency-role-edge-record" data-role-relation="${esc(edge.relation_id || "")}" data-role-status="${esc(edge.status || "")}" data-role-linking="${edge.linking ? "1" : "0"}" data-role-object-kind="${esc(edge.object_kind || "")}" data-body-id="${esc(edge.body_id || edge.object_canonical_id || "")}" data-valid-from="${esc(edge.valid_from || "")}" data-source-receipt="${esc(edge.source_receipt || edge.provenance?.source_receipt || "")}" data-jurisdiction="${esc(edge.jurisdiction || "")}" data-join-method="${esc(edge.join_method || "")}" data-person-leader-id="${esc(edge.person_leader_id || "")}">
    <div class="node-record-main">${roleEndpoint(edge.from, edge.inverse_href, edge.linking)} <span aria-hidden="true">→</span> ${esc(roleLabel(edge))} ${roleEndpoint(edge.to, edge.href, edge.linking, edge.object_display_name)}</div>
    <span class="muted node-muted">${esc(details)}</span>
    ${Array.isArray(edge.parcel_trail) && edge.parcel_trail.length
      ? `<p class="node-inline-actions civic-object-inline-actions">Parcel trail: ${
        edge.parcel_trail.map((parcel) => `<a class="ui-constellation-link agency-edge-link" data-role-parcel="${esc(parcel.bbl)}" href="${esc(parcel.href)}">${esc(parcel.bbl)}</a>`).join(", ")
      }</p>`
      : ""}
  </li>`;
}

function roleBag(evidence) {
  return [
    ...(Array.isArray(evidence?.role_edges) ? evidence.role_edges : []),
    ...(Array.isArray(evidence?.role_edge_held) ? evidence.role_edge_held : []),
    ...(Array.isArray(evidence?.role_edge_unresolved) ? evidence.role_edge_unresolved : []),
  ].filter((edge) => edge && edge.status !== "unknown");
}

const PROJECT_RELATIONS = new Set(["applicant_on", "has_applicant"]);
const PROCUREMENT_RELATIONS = new Set([
  "contractor_on",
  "has_contractor",
  "contracted_by",
  "contracts_with",
]);
const PROCEEDING_RELATIONS = new Set(["presents_transaction_at", "presents_transaction"]);
const ACCOUNTABILITY_RELATIONS = new Set([
  "must_report_to",
  "receives_report_from",
  "duty_bearer",
  "holds_duty",
]);
const COMMITTEE_RELATIONS = new Set([
  "has_committee",
  "part_of",
]);
const OFFICE_RELATIONS = new Set([
  "holds_office",
  "officeholder_of",
  "appoints_members_of",
  "members_appointed_by",
]);
const GOVERNANCE_RELATIONS = new Set([
  "governed_by",
  "governing_body_of",
]);

function isOfficeEdge(edge) {
  if (OFFICE_RELATIONS.has(edge?.relation_id)) return true;
  if (edge?.relation_id === "hosts_meeting" && edge.from_kind === "civic-institution") return true;
  if (edge?.relation_id === "hosted_by" && edge.object_kind === "civic-institution") return true;
  return false;
}

function isSlugCommittee(value) {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(String(value || ""));
}

function isGovernanceEdge(edge) {
  if (GOVERNANCE_RELATIONS.has(edge?.relation_id)) return true;
  if (edge?.from_kind === "board" || edge?.object_kind === "board") {
    return ["has_committee", "part_of", "hosts_meeting", "hosted_by"].includes(edge.relation_id);
  }
  if (edge?.from_kind === "committee" && isSlugCommittee(edge.subject_canonical_id)) {
    return edge.relation_id === "hosts_meeting" || edge.relation_id === "part_of";
  }
  return false;
}

function governanceAnchor(edge) {
  if (edge?.object_kind === "board" || edge?.object_kind === "committee") {
    return `governance-${edge.object_canonical_id || edge.body_id || ""}`;
  }
  if (edge?.from_kind === "board" || (edge?.from_kind === "committee" && isSlugCommittee(edge.subject_canonical_id))) {
    return `governance-${edge.subject_canonical_id || edge.body_id || ""}`;
  }
  return "";
}

// The role sections are the evidence view behind the reader-facing capacity
// list. Once a party mapping generalizes, an institution can hold hundreds of
// the same typed role, and rendering every one turns the profile into a
// provenance dump. The list is bounded and says what it is showing; the full
// set stays reachable through the capacity section's Browse-all scope.
const ROLE_GROUP_PREVIEW_LIMIT = 8;

function renderRoleGroup({
  rows,
  heading,
  headingId,
  sectionId,
  intro,
  extraClass,
  evidence,
}) {
  if (!rows.length) return "";
  const shown = rows.slice(0, ROLE_GROUP_PREVIEW_LIMIT);
  const bounded = rows.length > shown.length
    ? `\n    <p class="muted node-muted" data-role-preview-total="${rows.length}">Showing ${shown.length} of ${rows.length} with retained source evidence.</p>`
    : "";
  const body = `<p class="node-muted">${intro}</p>${bounded}
    <ul class="node-record-list">${shown.map((edge) => roleRow(edge)).join("")}</ul>`;
  return renderNodeSection({
    heading,
    headingId,
    exportClass: "object_role_edges",
    extraClass: `node-card civic-object-section ${extraClass}`,
    attrs: {
      id: sectionId,
      "data-role-schema": evidence.role_edge_schema || "cityscroll.civic_institution_role_edge.v1",
      ...(sectionId === "agency-institution-committees" ? { "data-committee-rail": "1" } : {}),
      ...(sectionId === "agency-institution-office-roles" ? { "data-office-rail": "1" } : {}),
    },
    body,
  });
}

function recipientLink(recipient) {
  if (!recipient?.canonical_id) return "";
  const href = recipient.href || `/agencies/${esc(recipient.canonical_id)}/`;
  return `<a class="ui-constellation-link agency-edge-link" data-accountability-recipient="${esc(recipient.canonical_id)}" href="${esc(href)}">${esc(recipient.display_name || recipient.canonical_id)}</a>`;
}

function dutyCard(dutyEdges) {
  const accepted = dutyEdges.filter((edge) => edge.status === "accepted");
  const sample = accepted[0] || dutyEdges[0];
  if (!sample?.obligation_id) return "";
  const recipients = Array.isArray(sample.sibling_recipients) ? sample.sibling_recipients : [];
  const phrases = [...new Set(dutyEdges.map((edge) => edge.recipient_phrase).filter(Boolean))];
  const sourceHref = sample.source_url || sample.provenance?.source_url || null;
  const mandateHref = sample.mandate_href || `/mandates/${encodeURIComponent(sample.obligation_id)}`;
  const citation = sample.citation || "";
  const details = [
    citation ? `Citation: ${citation}` : "",
    sample.quote_verified ? "Quote verified against the statute text" : "",
    sample.observed_date ? `Observed ${sample.observed_date}` : "",
    sample.source_receipt ? `Receipt ${sample.source_receipt}` : "",
    phrases.length ? `Recipient phrase: “${phrases.join("”; “")}”` : "",
  ].filter(Boolean).join(" · ");
  const recipientHtml = recipients.length
    ? `<p class="node-inline-actions civic-object-inline-actions">Named recipients: ${recipients.map(recipientLink).join(", ")}</p>`
    : "";
  const relationRows = accepted.map((edge) => roleRow(edge)).join("");
  return `<article class="node-record agency-accountability-duty" data-accountability-obligation="${esc(sample.obligation_id)}" data-quote-verified="${sample.quote_verified ? "1" : "0"}" data-matter-id="${esc(sample.provenance?.source_record_id || sample.obligation_id)}">
    <div class="node-record-main"><a class="ui-constellation-link agency-edge-link" href="${esc(mandateHref)}">${esc(sample.duty_text || `Duty ${sample.obligation_id}`)}</a></div>
    <span class="muted node-muted">${esc(details)}</span>
    ${recipientHtml}
    ${sourceHref ? `<p class="node-inline-actions civic-object-inline-actions">${sourceHref.startsWith("http") ? `<a class="ui-official-source-link" href="${esc(sourceHref)}" target="_blank" rel="noopener noreferrer">Source law ↗</a>` : `<a class="ui-constellation-link agency-edge-link" href="${esc(sourceHref)}">Source law</a>`}</p>` : ""}
    <ul class="node-record-list">${relationRows}</ul>
  </article>`;
}

function isAccountabilityEdge(edge) {
  return ACCOUNTABILITY_RELATIONS.has(edge?.relation_id) && Boolean(edge?.obligation_id);
}

function renderGovernanceGroup(rows, evidence) {
  const govRows = rows.filter((edge) => isGovernanceEdge(edge) && edge.status !== "unknown");
  const identities = Array.isArray(evidence?.identity_reconciliations) ? evidence.identity_reconciliations : [];
  const gaps = Array.isArray(evidence?.governance_gaps) ? evidence.governance_gaps : [];
  const mismatch = identities.filter((row) => row.status && row.status !== "accepted");
  const meetingGaps = gaps.filter((row) => row.kind === "meeting");
  if (!govRows.length && !mismatch.length && !meetingGaps.length) return "";
  const identityHtml = mismatch.map((row) => `<li class="node-record agency-role-edge-record" data-identity-reconciliation="${esc(row.reason || "unresolved")}" data-route-key="${esc(row.route_key || "")}" data-crosswalk-key="${esc(row.crosswalk_key || "")}">
    <div class="node-record-main">${esc(row.label || "Parent identity is not verified against this route.")}</div>
    <span class="muted node-muted">Route ${esc(row.route_key || "unknown")} · Crosswalk ${esc(row.crosswalk_key || "unknown")} · Status ${esc(row.status || "unresolved")}</span>
  </li>`).join("");
  const gapHtml = meetingGaps.map((row) => `<li class="node-record agency-role-edge-record" data-governance-gap="${esc(row.reason || "unavailable")}" data-target-date="${esc(row.target || "")}" data-body-id="${esc(row.body_id || "")}">
    <div class="node-record-main">${esc(row.label || "Meeting record is not retained.")}</div>
    <span class="muted node-muted">Missing meeting · ${esc(row.target || "unspecified date")} · ${esc(row.reason || "no_retained_source_record")}</span>
  </li>`).join("");
  const edgeHtml = govRows.map((edge) => {
    const anchor = governanceAnchor(edge);
    const notice = edge.notice_href
      ? `<p class="node-inline-actions civic-object-inline-actions"><a class="ui-constellation-link agency-edge-link" href="${esc(edge.notice_href)}" data-meeting-notice="${esc(edge.request_id || "")}">${esc(edge.request_id || "Notice")}</a></p>`
      : "";
    return roleRow(edge)
      .replace(
        "<li class=\"node-record agency-role-edge-record\"",
        `<li class="node-record agency-role-edge-record"${anchor ? ` id="${esc(anchor)}"` : ""} data-parent-institution="${esc(edge.parent_institution_id || "")}"`,
      )
      .replace(/<\/li>$/, `${notice}</li>`);
  }).join("");
  const body = `<p class="node-muted">These governing-body links use official board and committee records plus retained meeting receipts. They are structural relations, not a legal decision or a generic “has a board” badge. A missing meeting or unverified parent identity stays explicit.</p>
    <ul class="node-record-list">${identityHtml}${edgeHtml}${gapHtml}</ul>`;
  return renderNodeSection({
    heading: "Governance",
    headingId: "agency-institution-governance-heading",
    exportClass: "object_role_edges",
    extraClass: "node-card civic-object-section agency-institution-governance",
    attrs: {
      id: "agency-institution-governance",
      "data-governance-rail": "1",
      "data-role-schema": evidence.role_edge_schema || "cityscroll.civic_institution_role_edge.v1",
    },
    body,
  });
}

function renderAccountabilityGroup(rows, evidence) {
  const dutyRows = rows.filter((edge) => isAccountabilityEdge(edge) && edge.status !== "unknown");
  if (!dutyRows.length) return "";
  const byObligation = new Map();
  for (const edge of dutyRows) {
    const key = edge.obligation_id || edge.vintage || "unscoped";
    if (!byObligation.has(key)) byObligation.set(key, []);
    byObligation.get(key).push(edge);
  }
  const cards = [...byObligation.values()].map(dutyCard).filter(Boolean).join("");
  if (!cards) return "";
  const body = `<p class="node-muted">These report-recipient roles come from one quote-verified statute duty and keep that duty’s named recipients. They are not a general oversight map.</p>
    ${cards}
    <p class="muted node-muted" data-accountability-boundary="1">No broader oversight or governance edge is sourced from this duty.</p>`;
  return renderNodeSection({
    heading: "Accountability",
    headingId: "agency-institution-accountability-heading",
    exportClass: "object_role_edges",
    extraClass: "node-card civic-object-section agency-institution-accountability",
    attrs: {
      id: "agency-institution-accountability",
      "data-role-schema": evidence.role_edge_schema || "cityscroll.civic_institution_role_edge.v1",
    },
    body,
  });
}

export function renderAgencyRoleEdgeSection(view = {}) {
  const evidence = view.identity_evidence;
  const rows = roleBag(evidence);
  const institutionRows = rows.filter((edge) =>
    !PROJECT_RELATIONS.has(edge.relation_id)
    && !PROCUREMENT_RELATIONS.has(edge.relation_id)
    && !PROCEEDING_RELATIONS.has(edge.relation_id)
    && !COMMITTEE_RELATIONS.has(edge.relation_id)
    && !isOfficeEdge(edge)
    && !isGovernanceEdge(edge)
    && !isAccountabilityEdge(edge));
  return `${renderRoleGroup({
    rows: rows.filter((edge) => isOfficeEdge(edge)),
    heading: "Office roles",
    headingId: "agency-institution-office-roles-heading",
    sectionId: "agency-institution-office-roles",
    extraClass: "agency-institution-office-roles",
    intro: "These office roles use the retained leadership record and exact City Record proceedings. Appointment authority appears only from an official source that names the board and scope; a missing source stays an evidence gap.",
    evidence,
  })}${renderRoleGroup({
    rows: rows.filter((edge) => PROJECT_RELATIONS.has(edge.relation_id)),
    heading: "Projects",
    headingId: "agency-institution-projects-heading",
    sectionId: "agency-institution-projects",
    extraClass: "agency-institution-projects",
    intro: "These applicant roles use the exact retained land-use source spelling and keep parcel joins on the project.",
    evidence,
  })}${renderRoleGroup({
    rows: rows.filter((edge) => PROCUREMENT_RELATIONS.has(edge.relation_id)),
    heading: "Procurement roles",
    headingId: "agency-institution-procurement-heading",
    sectionId: "agency-institution-procurement",
    extraClass: "agency-institution-procurement",
    intro: "These contractor roles use exact contract party fields. Inverse links return to the contracting institution.",
    evidence,
  })}${renderRoleGroup({
    rows: rows.filter((edge) => PROCEEDING_RELATIONS.has(edge.relation_id)),
    heading: "Public proceedings",
    headingId: "agency-institution-proceedings-heading",
    sectionId: "agency-institution-proceedings",
    extraClass: "agency-institution-proceedings",
    intro: "A Borough Board transaction role appears only when the exact notice, date, quote, and retained source passage prove the selection.",
    evidence,
  })}${renderGovernanceGroup(rows, evidence)}${renderRoleGroup({
    rows: rows.filter((edge) => COMMITTEE_RELATIONS.has(edge.relation_id) && !isGovernanceEdge(edge)),
    heading: "Committees",
    headingId: "agency-institution-committees-heading",
    sectionId: "agency-institution-committees",
    extraClass: "agency-institution-committees",
    intro: "These committee links use exact Legistar body ids. A similar name, a Council publisher label, or a nearby meeting date does not create a committee.",
    evidence,
  })}${renderAccountabilityGroup(rows, evidence)}${institutionRows.length ? renderRoleGroup({
    rows: institutionRows,
    heading: "Institution roles",
    headingId: "agency-institution-roles-heading",
    sectionId: "agency-institution-roles",
    extraClass: "agency-institution-roles",
    intro: "These roles are institution-to-institution and keep exact source evidence. Missing, held, and unresolved roles stay unlinked.",
    evidence,
  }) : ""}`;
}

/** Render only accepted source observations; unknown links remain absent. */
export function renderAgencyIdentitySection(view = {}) {
  const evidence = view.identity_evidence;
  const observations = Array.isArray(evidence?.observations) ? evidence.observations : [];
  const identityHtml = observations.length ? (() => {
    const kind = evidence.institution?.institution_kind;
    const kindCopy = kind
      ? ` Independently grounded institution kind: ${kind}.`
      : " Institution classification: unclassified until independent evidence supports a kind.";
    const body = `<p class="node-muted">These source observations resolve to this profile through exact publisher identity evidence. Source spellings and publisher classifications remain separate from institution classification.${kindCopy}</p>
    <ul class="node-record-list">${observations.map((observation) => observationRow(observation, view)).join("")}</ul>`;
    return renderNodeSection({
      heading: "Source identity",
      headingId: "agency-source-identity-heading",
      exportClass: "object_identity_evidence",
      extraClass: "node-card civic-object-section agency-source-identity",
      attrs: {
        id: "agency-source-identity",
        "data-identity-schema": evidence.schema || "",
        "data-identity-status": evidence.status || "matched",
      },
      body,
    });
  })() : "";
  return `${identityHtml}${renderAgencyRoleEdgeSection(view)}`;
}
