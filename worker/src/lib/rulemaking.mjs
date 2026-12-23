import {
  buildRulesPhaseView,
  eventDate,
  mergeRulemakingEvents,
  stitchRulemakingRecord,
} from "../../../site/rules_phase_spine.mjs";
import {
  deriveRulemakingLifecycleState,
  rulesCardInteractionProjection,
} from "../../../site/rules_card_interaction.mjs";
import { buildRuleVersionsProjection } from "../../../site/rule_versions.mjs";
import { resolveAgencyIdentity } from "../../../site/agency_identity.mjs";
import { buildPetitionHandoff } from "../../../site/rules_petition.mjs";
import institutionPetitionProcedures from "../../../site/data/institution_petition_procedures.json" with { type: "json" };
import { buildRulesExceptionModesProjection } from "../../../site/rules_exception_modes.mjs";
import { projectRulemakingAuthority } from "../../../site/rulemaking_authority.mjs";

export const RULEMAKING_OBJECT_SCHEMA = "cityscroll.rulemaking.v1";

const clean = (value, max = 2_000) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

function recordRequestId(record) {
  const id = clean(record?.request_id || record?.city_record?.request_id, 80);
  return id || null;
}

function classifyRulemakingRole(record) {
  const title = clean(record?.title || record?.city_record?.title || record?.city_record?.short_title);
  const type = clean(record?.city_record?.notice_type || record?.type_of_notice_description);
  const stage = clean(record?.stage);
  const haystack = `${title} ${type} ${stage}`;
  if (/\badoption\b|\badopted\b/i.test(haystack) || record?.nyc_rules?.adoption_published_at || stage === "adopted" || stage === "effective") return "adoption";
  if (/\bpublic hearing\b|\bhearing\b/i.test(title) || stage === "hearing" || /\bpublic hearings?\b/i.test(type)) return "hearing";
  if (/\bproposed\b|\bproposal\b/i.test(haystack) || /^(?:proposed|comment-open|comment-closed)$/.test(stage)) return "proposal";
  return "notice";
}

function date(value) {
  const match = clean(value, 80).match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] || null;
}

function noticeUrl(requestId) {
  const id = clean(requestId, 80);
  return id ? `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}` : null;
}

function isGrounded(row) {
  const join = row?.rulemaking_join;
  return Boolean(
    clean(row?.rulemaking_subject_ref)
    && join?.matched === true
    && join?.confidence === "high"
    && Number(join?.notice_count) > 1,
  );
}

function sourceDocuments(rows, nycRules) {
  const cityRecord = rows
    .map((row) => {
      const id = recordRequestId(row);
      return id ? {
        kind: "city_record_notice",
        request_id: id,
        role: classifyRulemakingRole(row),
        title: clean(row.title || row.city_record?.title || row.city_record?.short_title) || null,
        href: `/notices/${encodeURIComponent(id)}`,
        source_url: noticeUrl(id),
      } : null;
    })
    .filter(Boolean);
  const official = [nycRules?.url, nycRules?.comment_url]
    .map((href) => clean(href))
    .filter(Boolean)
    .filter((href, index, all) => all.indexOf(href) === index)
    .map((href) => ({ kind: "nyc_rules", label: "NYC Rules", href }));
  return [...cityRecord, ...official];
}

/**
 * CAP-2's exact continuation wire. This is a Following destination, not a
 * watch mutation: the replay capability validates the bounded member set
 * before a consumer can create or reopen a subscription.
 */
function exactFollowingHref(rows) {
  const requestIds = [...new Set(rows.map(recordRequestId).filter(Boolean))].sort();
  if (!requestIds.length) return null;
  const filter = encodeURIComponent(JSON.stringify({ request_ids: requestIds }));
  return `/following/?lens=rules&filter=${filter}`;
}

function noticeLifecycleEvents(rows, existingEvents) {
  let events = Array.isArray(existingEvents) ? existingEvents.slice() : [];
  const hasProposal = events.some((event) => event?.event_type === "proposal_published" && eventDate(event));
  const proposal = [...rows]
    .filter((row) => /\bproposed\b|\bproposal\b/i.test(clean(row.title || row.city_record?.title || row.city_record?.short_title)))
    .sort((left, right) => String(left.notice_date || left.city_record?.notice_date || "").localeCompare(String(right.notice_date || right.city_record?.notice_date || "")))[0];
  if (!hasProposal && proposal) {
    const day = date(proposal.notice_date || proposal.city_record?.notice_date || proposal.start_date);
    if (day) events.push({
      event_type: "proposal_published",
      valid_at: day,
      source_field: "city_record.notice_date",
      source_url: noticeUrl(recordRequestId(proposal)),
      source_system: "city_record",
      status: "occurred",
      request_id: recordRequestId(proposal),
      derived_from_notice_date: true,
    });
  }
  const adoption = [...rows]
    .filter((row) => classifyRulemakingRole(row) === "adoption")
    .sort((left, right) => String(right.notice_date || right.city_record?.notice_date || "").localeCompare(String(left.notice_date || left.city_record?.notice_date || "")))[0];
  const adoptionDay = date(adoption?.notice_date || adoption?.city_record?.notice_date || adoption?.start_date);
  // A stale RSS pubDate can describe the proposal page rather than the later
  // City Record adoption notice. Prefer the dated adoption notice already in
  // this materialization when the two disagree.
  if (adoptionDay && events.some((event) => event?.event_type === "adoption" && event?.source_field === "pubDate" && eventDate(event) !== adoptionDay)) {
    events = events.filter((event) => !(event?.event_type === "adoption" && event?.source_field === "pubDate"));
  }
  const hasDatedAdoption = events.some((event) => event?.event_type === "adoption" && eventDate(event));
  if (!hasDatedAdoption && adoptionDay) {
    events.push({
      event_type: "adoption",
      valid_at: adoptionDay,
      source_field: "city_record.notice_date",
      source_url: noticeUrl(recordRequestId(adoption)),
      source_system: "city_record",
      status: "occurred",
      request_id: recordRequestId(adoption),
      derived_from_notice_date: true,
    });
  }
  return events;
}

function representative(rows) {
  return [...rows].sort((left, right) => {
    const roleRank = (row) => ({ proposal: 0, hearing: 1, adoption: 2, notice: 3 })[classifyRulemakingRole(row)] ?? 4;
    return roleRank(left) - roleRank(right)
      || String(left.notice_date || left.city_record?.notice_date || "").localeCompare(String(right.notice_date || right.city_record?.notice_date || ""))
      || String(recordRequestId(left) || "").localeCompare(String(recordRequestId(right) || ""));
  })[0] || null;
}

function withAttachmentReading(document, attachments) {
  if (document.text || document.extracted_text || document.source_text || document.ocr_text) return document;
  const attachment = attachments?.find((item) => item.url === (document.source_url || document.url));
  if (!attachment) return document;
  if (attachment.extracted_text) {
    return {
      ...document,
      text: attachment.extracted_text,
      text_status: "available",
      extraction_method: attachment.text_method,
    };
  }
  if (attachment.text_status === "read_from_scan" && attachment.ocr_text) {
    return {
      ...document,
      text_status: attachment.text_status,
      text_source: "ocr",
      text_method: attachment.text_method,
      ocr_text: attachment.ocr_text,
      ocr_pages: attachment.ocr_pages,
    };
  }
  return document;
}

function ruleVersionDocuments(rows, options = {}) {
  const byRequestId = options.ruleVersionDocumentsByRequestId || {};
  return rows.flatMap((row) => {
    const requestId = recordRequestId(row);
    const configured = requestId && byRequestId[requestId];
    return [
      ...(Array.isArray(row.rule_version_documents) ? row.rule_version_documents : []),
      ...(Array.isArray(row.rule_documents) ? row.rule_documents : []),
      ...(Array.isArray(row.nyc_rules?.rule_version_documents) ? row.nyc_rules.rule_version_documents : []),
      ...(Array.isArray(configured) ? configured : []),
    ].map((document) => {
      const id = document.request_id || requestId;
      return { ...withAttachmentReading(document, options.ruleAttachmentsByRequestId?.get(String(id))), request_id: id };
    });
  });
}

function exceptionSourceDocuments(rows, versionDocs = []) {
  return [
    ...rows.flatMap((row) => [
      ...(Array.isArray(row.exception_source_documents) ? row.exception_source_documents : []),
      ...(Array.isArray(row.nyc_rules?.exception_source_documents) ? row.nyc_rules.exception_source_documents : []),
    ]),
    ...versionDocs,
  ];
}

function petitionAgencyResolution(row) {
  const explicit = row?.agency_resolution || row?.nyc_rules?.agency_resolution;
  if (explicit) return explicit;
  // A City Record agency label is discovery evidence, not an explicit
  // CityScroll↔NYC Rules resolution. Only the NYC Rules agency field may
  // populate this fallback, and its page URL remains the source anchor.
  const nycRules = row?.nyc_rules;
  const identity = resolveAgencyIdentity(nycRules?.agency_name || nycRules?.agency_abbr);
  if (!identity?.matched || !identity.canonical_id || !identity.canonical_name) return null;
  const sourceUrl = nycRules?.url;
  if (!sourceUrl) return null;
  return {
    matched: true,
    canonical_id: identity.canonical_id,
    canonical_name: identity.canonical_name,
    source_system: "nyc_rules",
    source_url: sourceUrl,
    basis: "cityscroll_nyc_rules_agency_name_exact_crosswalk_v1",
  };
}

function objectForRows(rows, options = {}) {
  const { now = null } = options;
  const ids = new Set(rows.map(recordRequestId).filter(Boolean));
  if (ids.size < 2 || !rows.every(isGrounded)) return null;
  const subject = clean(rows[0].rulemaking_subject_ref, 700);
  if (!subject || rows.some((row) => clean(row.rulemaking_subject_ref, 700) !== subject)) return null;
  const byId = new Map(rows.map((row) => [recordRequestId(row), row]).filter(([id]) => id));
  const primary = representative(rows);
  const stitched = stitchRulemakingRecord(primary, byId, now ? { now } : {});
  let events = mergeRulemakingEvents(...rows.map((row) => row.events || []), stitched?.events || []);
  events = mergeRulemakingEvents(noticeLifecycleEvents(rows, events));
  const phaseView = buildRulesPhaseView({ ...stitched, events }, { skipStitch: true, now });
  const nycRules = stitched?.nyc_rules || rows.find((row) => row.nyc_rules)?.nyc_rules || null;
  const title = clean(nycRules?.title || primary?.title || primary?.city_record?.title) || "Rulemaking";
  const versionProjection = buildRuleVersionsProjection(ruleVersionDocuments(rows, options), {
    rulemaking_id: subject,
    title,
    effective_date: nycRules?.effective_date,
    nyc_rules: nycRules,
  });
  const documents = sourceDocuments(rows, nycRules);
  const followHref = exactFollowingHref(rows);
  const lifecycle = deriveRulemakingLifecycleState({
    fine_stage: stitched?.stage,
    nyc_rules: nycRules,
    events,
    now,
  });
  const petitionResolution = petitionAgencyResolution(primary);
  const petitionHandoff = buildPetitionHandoff({
    agency_resolution: petitionResolution,
    // Same eligibility contract as the institution profile: the rule surface
    // names an exact destination only when this institution publishes its own
    // petition procedure.
    procedure_evidence: petitionResolution?.canonical_id
      ? institutionPetitionProcedures.by_agency?.[petitionResolution.canonical_id] || null
      : null,
    contact: primary?.petition_contact || nycRules?.petition_contact,
    target: lifecycle.state === "effective" ? "amend_repeal" : "adopt_amend_repeal",
    entry_point: "effective_rule",
    lifecycle_state: lifecycle.state,
  });
  const exceptionModes = buildRulesExceptionModesProjection({
    rulemaking_id: subject,
    documents: exceptionSourceDocuments(rows, versionProjection.versions.filter((version) => version.text_source !== "ocr").map((version) => ({
      source_id: version.source_id,
      source_system: version.source_system,
      source_url: version.source_url,
      source_label: version.source_label,
      published_at: version.published_at,
      text: version.text,
      version_kind: version.kind,
      title: version.source_label,
    }))),
    events,
    versions: versionProjection.versions.filter((version) => version.text_source !== "ocr"),
  });
  const notices = rows
    .map((row) => {
      const id = recordRequestId(row);
      if (!id) return null;
      return {
        request_id: id,
        role: classifyRulemakingRole(row),
        title: clean(row.title || row.city_record?.title || row.city_record?.short_title) || null,
        notice_date: date(row.notice_date || row.city_record?.notice_date || row.start_date),
        event_date: date(row.event_date || row.city_record?.event_date),
        stage: clean(row.stage, 80) || null,
        href: `/notices/${encodeURIComponent(id)}`,
      };
    })
    .filter(Boolean)
    .sort((left, right) => String(left.notice_date || "").localeCompare(String(right.notice_date || "")));
  const interaction = rulesCardInteractionProjection({
    request_id: primary?.request_id,
    rulemaking_id: subject,
    title: nycRules?.title || primary?.title || primary?.city_record?.title,
    fine_stage: stitched?.stage,
    rule_url: nycRules?.url,
    comment_url: nycRules?.comment_url,
    comment_by_date: nycRules?.comment_by_date,
    hearing_date: nycRules?.hearing_date,
    events,
    now,
    nyc_rules: nycRules,
    source_documents: documents,
    proposed_rule_url: nycRules?.proposed_rule_url,
    final_rule_url: nycRules?.final_rule_url,
    hearing_url: primary?.hearing_url,
    hearing_record_url: primary?.hearing_record_url,
    comments_url: primary?.comments_url,
    comment_channel_url: primary?.comment_channel_url,
    testimony_url: primary?.testimony_url,
    petition_url: primary?.petition_url,
    petition_handoff: petitionHandoff,
    follow_href: followHref,
    history_url: `/rules/${encodeURIComponent(subject)}/`,
  });
  return {
    schema: RULEMAKING_OBJECT_SCHEMA,
    object_type: "rulemaking",
    rulemaking_id: subject,
    canonical_href: `/rules/${encodeURIComponent(subject)}/`,
    agency: clean(primary?.agency || primary?.city_record?.agency) || null,
    title,
    proposal_summary: clean(nycRules?.summary, 4_000) || null,
    current_stage: clean(stitched?.stage, 80) || null,
    lifecycle_state: interaction.lifecycle_state,
    current_phase: phaseView.current?.phase_id || null,
    procedure_mode: exceptionModes.procedure_mode,
    exception_modes: exceptionModes,
    notices,
    events,
    phases: phaseView.phases,
    source_documents: documents,
    nyc_rules: nycRules,
    versions: versionProjection.versions,
    legal_effects: versionProjection.legal_effects,
    held_references: versionProjection.held_references,
    version_pairs: versionProjection.pairs,
    diffs: versionProjection.diffs,
    comment_observations: versionProjection.comment_observations,
    agency_explanations: versionProjection.agency_explanations,
    version_pairing_issues: versionProjection.pairing_issues,
    version_coverage: versionProjection.coverage,
    interaction,
    petition_handoff: petitionHandoff,
    history_timeline: phaseView.history_timeline,
    // Subject-level following is not replayable by the rules scope compiler.
    // Keep the exact notice target available until CAP-2 adds that capability.
    follow: {
      state: "notice_fallback",
      request_id: recordRequestId(primary),
    },
    follow_href: followHref,
    history_url: `/rules/${encodeURIComponent(subject)}/`,
    generated_at: clean(rows[0].generated_at, 80) || null,
    authority: projectRulemakingAuthority({
      rulemaking: { rulemaking_id: subject },
      documents: versionProjection.versions,
      versions: options.codeVersions || [],
      changes: options.codeChanges || [],
      provision: options.provision || null,
    }),
  };
}

/**
 * Promote only existing high-confidence multi-notice joins into public
 * proceeding objects. Singleton and ambiguous rows remain notice evidence.
 */
export function buildRulemakingObjects(records = [], options = {}) {
  const groups = new Map();
  for (const row of records || []) {
    if (!isGrounded(row)) continue;
    const subject = clean(row.rulemaking_subject_ref, 700);
    if (!groups.has(subject)) groups.set(subject, []);
    groups.get(subject).push(row);
  }
  return [...groups.values()]
    .map((rows) => objectForRows(rows, options))
    .filter(Boolean)
    .sort((left, right) => left.title.localeCompare(right.title));
}

export function rulemakingObjectForId(records, id, options = {}) {
  const wanted = clean(id, 700);
  return buildRulemakingObjects(records, options).find((row) => row.rulemaking_id === wanted) || null;
}

export { isGrounded as isGroundedRulemakingRecord };
