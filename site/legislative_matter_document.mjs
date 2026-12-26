import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import {
  gateNodePageRender,
  renderCalendarEventPreviewScript,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderNodeBack,
  renderNodeFooter,
  renderNodeProvenance,
  renderNodeSection,
} from "./civic_document_chrome.mjs";
import { councilLandMatterContext } from "./council_land_matter_links.mjs";
import { renderLegalChangeSummary } from "./legal_change_edges.mjs";
import { publishedMatterHref } from "./legislative_matter_availability.mjs";
import { councilMatterFollowMarkup } from "./council_matter_watch.mjs";
import {
  MATTER_COVERAGE_STATE,
  approvalLanguage,
  coverageCopy,
} from "./matter_publication_generation.mjs";
import {
  buildMatterAppearanceCalendarView,
  MATTER_APPEARANCES_ANCHOR,
  renderMatterAppearanceCalendar,
} from "./legislative_matter_calendar.mjs";
import { humanDateText } from "./human_date.mjs";

export const LEGISLATIVE_MATTER_SCHEMA = "cityscroll.legislative_matter_document.v1";

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

function numericMatterId(value) {
  const id = clean(value, 80).replace(/^matter:/, "");
  return /^\d+$/.test(id) ? id : "";
}

/**
 * The local route for this matter, resolved by the one shared availability rule
 * against the generation this document was built from -- so a document never
 * links itself to a route the generation does not publish.
 */
export function matterCanonicalHref(value, published) {
  return publishedMatterHref(value, published === undefined ? {} : { published });
}

export function officialVoteHref({ personId, eventId, requestId } = {}) {
  const person = numericMatterId(personId);
  if (!person) return null;
  const params = new URLSearchParams();
  if (clean(eventId, 80)) params.set("event", clean(eventId, 80));
  if (clean(requestId, 80)) params.set("notice", clean(requestId, 80));
  const query = params.toString();
  return `/officials/${encodeURIComponent(person)}/${query ? `?${query}` : ""}`;
}

function committeeProjection(appearance) {
  const label = clean(appearance?.committee?.label || appearance?.event?.name);
  const bodyId = numericMatterId(
    appearance?.committee?.body_id
      || appearance?.event?.body_id
      || appearance?.event?.committee_id,
  );
  return {
    label: label || "Committee not listed",
    body_id: bodyId || null,
    href: bodyId ? `/committees/${encodeURIComponent(bodyId)}/` : null,
    join_state: bodyId ? "matched_exact_body_id" : "unresolved_no_explicit_body_id",
  };
}

function countValue(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function voteProjection(vote, appearance) {
  const raw = vote && typeof vote === "object" ? vote : {};
  const people = Array.isArray(raw.by_person) ? raw.by_person : [];
  return {
    result: clean(raw.result, 120) || null,
    yes: countValue(raw.yes),
    no: countValue(raw.no),
    abstain: countValue(raw.abstain),
    absent: countValue(raw.absent),
    recused: countValue(raw.recused),
    non_voting: countValue(raw.non_voting),
    event_item_id: clean(raw.event_item_id, 80) || null,
    vote_identity: clean(raw.vote_identity, 40) || (people.length ? "roll_call" : "tally_only"),
    person_count: Number.isFinite(Number(raw.person_count)) ? Number(raw.person_count) : people.length,
    people: people.map((person) => ({
      person_id: clean(person?.person_id, 80) || null,
      person_name: clean(person?.person_name, 180) || null,
      vote_bucket: clean(person?.vote_bucket, 40) || null,
      // The publisher's own word. It is what a reader is shown, because
      // "Bereavement" says something a bucket name cannot.
      vote_value: clean(person?.vote_value, 80) || null,
      vote_participation: clean(person?.vote_participation, 40) || null,
      official_href: officialVoteHref({
        personId: person?.person_id,
        eventId: appearance?.event?.event_id,
        requestId: appearance?.request_id,
      }),
    })).filter((person) => person.person_id && person.person_name),
  };
}

/**
 * The separate actions this meeting took on this matter. Each names its own
 * publisher agenda item, so a vote recorded on one action is never presented as
 * evidence about another.
 */
function itemActionProjection(raw, appearance) {
  return (Array.isArray(raw) ? raw : [])
    .map((row) => ({
      event_item_id: clean(row?.event_item_id, 80),
      action: clean(row?.action, 240) || null,
      vote_state: clean(row?.vote_state, 40) === "roll_call_recorded"
        ? "roll_call_recorded"
        : "no_roll_call_recorded",
      vote: row?.votes ? voteProjection(row.votes, appearance) : null,
    }))
    .filter((row) => row.event_item_id);
}

function sourceDocuments(appearance) {
  return (Array.isArray(appearance?.event?.documents) ? appearance.event.documents : [])
    .map((document) => ({
      name: clean(document?.name || "Official meeting record", 120),
      href: clean(document?.url, 1000),
    }))
    .filter((document) => /^https:\/\//.test(document.href));
}

/**
 * Every City Record notice that referenced this matter at this event.
 *
 * One meeting is often announced by more than one notice. Those are repeated
 * references to a single appearance, not repeated hearings, so they are kept
 * together on one appearance as provenance. A generation that predates the
 * coalesced shape carries only `request_id`, which reads as a single reference.
 */
function noticeReferences(raw = {}) {
  const supplied = Array.isArray(raw.notice_references) ? raw.notice_references : [];
  const ids = [...new Set(
    [...supplied.map((notice) => clean(notice?.request_id, 80)), clean(raw.request_id, 80)].filter(Boolean),
  )].sort();
  return ids.map((requestId) => ({
    request_id: requestId,
    href: `/notices/${encodeURIComponent(requestId)}/`,
  }));
}

function normalizeAppearance(raw = {}) {
  const event = raw.event && typeof raw.event === "object" ? raw.event : {};
  const matter = raw.matter && typeof raw.matter === "object" ? raw.matter : raw;
  const committee = committeeProjection({ ...raw, event });
  return {
    request_id: clean(raw.request_id, 80),
    notice_references: noticeReferences(raw),
    event: {
      event_id: clean(event.event_id, 80),
      name: clean(event.name || "Council meeting", 240),
      date: clean(event.date, 20),
      href: clean(event.url, 1000),
      documents: sourceDocuments({ event }),
    },
    actions: [...new Set((Array.isArray(matter.actions) ? matter.actions : [])
      .map((action) => clean(action, 240)).filter(Boolean))],
    outcome: clean(matter.outcome, 240) || null,
    committee,
    vote: voteProjection(matter.votes, { ...raw, event }),
    item_actions: itemActionProjection(matter.item_actions, { ...raw, event }),
    source_receipt: raw.source_receipt || null,
  };
}

export function buildLegislativeMatterDocument(payload = {}, value = "78605", { landLinks } = {}) {
  const id = numericMatterId(value);
  if (!id || payload?.schema !== "cityscroll.legislative_matter_lookup.v1") return null;
  const source = payload.matters?.[id];
  if (!source || source.matter_id !== id) return null;
  const appearances = (Array.isArray(source.appearances) ? source.appearances : [])
    .map(normalizeAppearance)
    .filter((appearance) => appearance.request_id && appearance.event.event_id)
    .sort((left, right) => left.event.date.localeCompare(right.event.date)
      || left.event.event_id.localeCompare(right.event.event_id));
  if (!appearances.length) return null;
  const latest = appearances[appearances.length - 1];
  const coverageState = clean(payload.coverage_state, 80) || null;
  const latestAction = latest.outcome || latest.actions.at(-1) || null;
  return {
    schema: LEGISLATIVE_MATTER_SCHEMA,
    id,
    ref: `matter:${id}`,
    title: clean(source.title, 500),
    matter_file: clean(source.matter_file, 120),
    matter_type: clean(source.matter_type, 120) || null,
    matter_status: clean(source.matter_status, 160) || null,
    matter_href: clean(source.matter_href, 1000) || null,
    matter_ref: clean(source.matter_ref, 120) || null,
    publisher_tenant: clean(source.publisher_tenant, 80) || null,
    // Identity is the publisher id; the label is whatever the publisher most
    // recently called it. Earlier observed labels stay visible as provenance so
    // a renamed matter reads as one history rather than a broken one.
    label_revisions: (Array.isArray(source.label_revisions) ? source.label_revisions : [])
      .map((revision) => ({
        matter_file: clean(revision?.matter_file, 120),
        title: clean(revision?.title, 500),
        observed_event_date: clean(revision?.observed_event_date, 20),
      }))
      .filter((revision) => revision.matter_file || revision.title),
    canonical_href: matterCanonicalHref(id, payload),
    generated_at: clean(payload.generated_at, 80) || null,
    generation_id: clean(payload.generation_id, 128) || null,
    generation_sequence: Number.isInteger(Number(payload.generation_sequence)) ? Number(payload.generation_sequence) : null,
    published_at: clean(payload.published_at, 80) || null,
    coverage_state: coverageState,
    latest_official_action: latestAction,
    latest_deciding_body: latest.committee?.label || null,
    approval: approvalLanguage(latestAction),
    // The land project this matter belongs to, when the accepted Council
    // land-matter bridge joined it on an exact retained application number.
    // Null for every matter it did not join, including one whose title merely
    // resembles a project name.
    land_project: councilLandMatterContext(id, landLinks ? { lookup: landLinks } : {}),
    appearances,
  };
}

function actionMarkup(actions) {
  return actions.length
    ? `<ol class="node-record-list matter-action-list">${actions.map((action) => `<li>${esc(action)}</li>`).join("")}</ol>`
    : "";
}

function committeeMarkup(committee) {
  if (!committee?.label) return "";
  if (committee.href) {
    return constellationLink({
      href: committee.href,
      label: committee.label,
      attributes: {
        "data-pivot-target-kind": "committee",
        "data-pivot-target-id": committee.body_id,
        "data-pivot-relation-label": "heard matter",
        "data-committee-join-state": committee.join_state,
      },
      escape: esc,
    });
  }
  return `<span class="matter-committee-label" data-committee-join-state="${esc(committee.join_state)}">${esc(committee.label)}</span><span class="node-muted matter-committee-note">Committee link withheld because this materialization has no explicit BodyId join.</span>`;
}

/**
 * How one member's row is described. Voting yes or no is a position; abstaining
 * is a choice made in the room; being absent is not being there at all. The page
 * shows the publisher's own word and says which of those three it is, because
 * calling a bereavement an abstention would describe the member as having taken
 * part in a vote they were not present for.
 */
function personVoteLabel(person) {
  const published = person.vote_value || person.vote_bucket;
  if (!published) return `${person.person_name} · vote recorded, value not published`;
  if (person.vote_participation === "absent" || person.vote_bucket === "absent") {
    return `${person.person_name} · not present, recorded as ${published}`;
  }
  if (person.vote_bucket === "unknown") {
    return `${person.person_name} · recorded as ${published}, meaning not classified`;
  }
  return `${person.person_name} · ${published}`;
}

/** Counts that are not positions, each named for what it is. */
function nonPositionTally(vote) {
  return [
    vote.abstain ? `${vote.abstain} abstained` : "",
    vote.recused ? `${vote.recused} recused` : "",
    vote.non_voting ? `${vote.non_voting} recorded as not voting` : "",
    vote.absent ? `${vote.absent} not present` : "",
  ].filter(Boolean).join(" · ");
}

function voteMarkup(vote) {
  if (!vote) return "";
  const hasTally = [vote.yes, vote.no, vote.abstain, vote.absent].some((value) => value != null);
  if (!hasTally && !vote.people.length) return "";
  const notPositions = nonPositionTally(vote);
  const tally = hasTally
    ? `<p class="matter-vote-tally"><strong>${esc(vote.result || "Recorded vote")}</strong> · ${vote.yes ?? "—"} yes · ${vote.no ?? "—"} no${notPositions ? ` · ${esc(notPositions)}` : ""}</p>`
    : "";
  const people = vote.people.length
    ? `<ul class="node-record-list matter-vote-list" data-vote-identity="${esc(vote.vote_identity)}">${vote.people.map((person) => {
      const label = personVoteLabel(person);
      const attributes = {
        "data-pivot-target-kind": "official",
        "data-pivot-target-id": person.person_id,
        "data-pivot-relation-label": "votes_on",
        "data-vote-bucket": person.vote_bucket || "",
        "data-vote-participation": person.vote_participation || "",
      };
      return `<li data-vote-bucket="${esc(person.vote_bucket || "")}" data-vote-participation="${esc(person.vote_participation || "")}">${person.official_href
        ? constellationLink({
          href: person.official_href,
          label,
          attributes,
          escape: esc,
        })
        : esc(label)}</li>`;
    }).join("")}</ul>`
    : `<p class="node-muted">No named roll-call rows are retained for this action.</p>`;
  const absenceNote = vote.absent
    ? `<p class="node-muted matter-vote-absence-note">A row recorded as an absence is not a vote. It is shown with the reason the Council published and is counted apart from abstentions.</p>`
    : "";
  return `${tally}<p class="matter-vote-count">${esc(String(vote.person_count))} recorded row${vote.person_count === 1 ? "" : "s"} · ${esc(vote.vote_identity)}</p>${people}${absenceNote}`;
}

/**
 * The actions one meeting took on this matter, each with its own roll call or
 * an explicit statement that none was recorded on it.
 *
 * The explicit statement matters as much as the vote does. An agenda item with
 * no roll call is a meeting at which no member was recorded voting on that
 * action, and leaving it blank invites a reader to carry the neighbouring
 * meeting's roster across.
 */
function itemActionsMarkup(appearance) {
  const rows = appearance.item_actions;
  if (!rows.length) return `<div class="matter-appearance-vote">${voteMarkup(appearance.vote)}</div>`;
  return `<ol class="matter-item-actions">${rows.map((row) => {
    const heading = row.action || "Action not named by the publisher";
    const body = row.vote_state === "roll_call_recorded" && row.vote
      ? voteMarkup(row.vote)
      : `<p class="node-muted matter-item-no-roll-call">No roll call was recorded on this action.</p>`;
    return `<li class="matter-item-action" data-event-item-id="${esc(row.event_item_id)}" data-vote-state="${esc(row.vote_state)}">
      <p class="matter-item-action-name">${esc(heading)}</p>
      <div class="matter-appearance-vote">${body}</div>
    </li>`;
  }).join("")}</ol>`;
}

/**
 * The notice references for one appearance. Each carries its own identifier in
 * its link text, so a reader can tell two announcements of one meeting apart
 * and open either, and the count is stated plainly rather than left to be
 * inferred from two links that look the same.
 */
function noticeReferenceMarkup(appearance) {
  return appearance.notice_references
    .map((notice) => `<a href="${esc(notice.href)}" data-notice-reference="${esc(notice.request_id)}">CityScroll meeting notice ${esc(notice.request_id)}</a>`)
    .join(" · ");
}

const SMALL_NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** Plain-language counts: small numbers read as words in resident copy. */
function spelled(count) {
  return SMALL_NUMBERS[count] || String(count);
}

function repeatedNoticeNote(appearance) {
  const count = appearance.notice_references.length;
  if (count < 2) return "";
  const written = spelled(count);
  return `<p class="node-muted matter-notice-note">${esc(written.charAt(0).toUpperCase() + written.slice(1))} meeting notices referenced this same meeting. They are ${esc(written)} announcements of one appearance, not separate hearings.</p>`;
}

function appearanceMarkup(appearance) {
  const event = appearance.event;
  const eventSource = event.href
    ? officialSourceLink({ href: event.href, label: event.name, className: "node-source-link", escape: esc })
    : esc(event.name);
  const documents = event.documents.map((document) => officialSourceLink({
    href: document.href,
    label: document.name,
    className: "node-source-link",
    escape: esc,
  })).join(" · ");
  const sourceList = [
    noticeReferenceMarkup(appearance),
    documents,
  ].filter(Boolean).join(" · ");
  const action = actionMarkup(appearance.actions);
  const sections = [
    action ? renderNodeSection({ heading: "Actions", body: action, headingId: `matter-actions-${appearance.event.event_id}`, exportClass: "matter_actions" }) : "",
    itemActionsMarkup(appearance),
  ].filter(Boolean).join("");
  return `<article class="matter-appearance" data-matter-appearance="${esc(appearance.event.event_id)}" data-request-id="${esc(appearance.request_id)}" data-notice-reference-count="${esc(String(appearance.notice_references.length))}">
    <header class="matter-appearance-head"><p class="node-kicker">${esc(humanDateText(event.date) || "Dated meeting")}</p><h3>${eventSource}</h3><p class="matter-appearance-links">${sourceList}</p>${repeatedNoticeNote(appearance)}</header>
    <p class="matter-committee"><strong>Committee:</strong> ${committeeMarkup(appearance.committee)}</p>
    ${sections}
  </article>`;
}

/**
 * The land use project this matter belongs to, and the other Council matters
 * filed under the same application.
 *
 * A resident reading one LU number has no way to see that three of them are one
 * application until the page says so. The join is the application number both
 * records already carry, so the copy names that number rather than implying the
 * titles were compared. Nothing here is a project outcome: the recorded steps
 * stay on the appearances below, and this section says plainly that a hearing or
 * a layover is a step in the review.
 *
 * Nothing renders when the bridge did not join this matter. A matter whose title
 * merely resembles a project name gets no section at all, which is the honest
 * shape for an absent connection.
 */
function landProjectMarkup(view) {
  const context = view.land_project;
  if (!context?.project_href || !context.project_id) return "";
  const projectLabel = context.project_name
    ? `${context.project_name} (${context.project_id})`
    : `Land use project ${context.project_id}`;
  const projectLink = `<a href="${esc(context.project_href)}" data-council-land-project="${esc(context.project_id)}">${esc(projectLabel)}</a>`;
  const application = context.join?.value
    ? ` Both records name the same city application number, ${context.join.value}.`
    : "";
  const lead = `<p class="matter-land-project">This matter is part of the land use project ${projectLink}.${esc(application)}</p>`;
  const companions = context.companions.filter((companion) => companion.href);
  const companionList = companions.length
    ? `<p class="node-muted matter-land-companion-note">${esc(`${spelled(companions.length).charAt(0).toUpperCase()}${spelled(companions.length).slice(1)} other Council matter${companions.length === 1 ? "" : "s"} name${companions.length === 1 ? "s" : ""} the same project application.`)}</p><ul class="node-record-list matter-land-companion-list">${companions.map((companion) => `<li><a href="${esc(companion.href)}" data-council-land-companion="${esc(companion.matter_id)}">${esc(companion.label)}</a>${companion.when ? ` <span class="node-muted">${esc(humanDateText(companion.when))}</span>` : ""}</li>`).join("")}</ul>`
    : `<p class="node-muted matter-land-companion-note">No other Council matter in this materialization names the same project application.</p>`;
  const limit = `<p class="node-muted matter-land-project-limit">The connection is the shared application number, not a match on the titles. A recorded hearing or layover is a step in the review, not a decision on the project.</p>`;
  return renderNodeSection({
    heading: "Land use project",
    headingId: "matter-land-project",
    body: `${lead}${companionList}${limit}`,
    exportClass: "matter_land_project",
    attrs: {
      "data-council-land-project-id": context.project_id,
      "data-council-land-companion-count": String(companions.length),
      "data-council-land-decision": "false",
    },
  });
}

/**
 * What this history covers, said before the records themselves.
 *
 * A matter with one retained appearance and a matter whose last retained
 * appearance is months old are the same situation: CityScroll has located
 * nothing later. That is a statement about what has been retained, and the copy
 * has to keep it one — a page that reads as "nothing more happened" would be
 * asserting an outcome the materialization cannot support.
 */
function coverageBannerMarkup(view) {
  const state = view.coverage_state;
  if (!state) return "";
  const copy = coverageCopy(state, {
    latestAction: view.latest_official_action,
    decidingBody: view.latest_deciding_body,
  });
  const currentClaim = state === MATTER_COVERAGE_STATE.OLDER_STATIC_FALLBACK
    || state === MATTER_COVERAGE_STATE.UNPUBLISHED
    ? "false"
    : (state === MATTER_COVERAGE_STATE.CURRENT ? "true" : "false");
  return `<p class="matter-coverage-state" role="status" data-matter-coverage="${esc(state)}" data-matter-current-coverage="${currentClaim}">${esc(copy)}</p>`;
}

function currentActionMarkup(view) {
  const action = view.latest_official_action;
  if (!action) return "";
  const body = view.latest_deciding_body;
  const approval = view.approval;
  const bodyNote = body ? ` Deciding body: ${body}.` : "";
  const stage = /subcommittee/i.test(action)
    ? " This approval is at subcommittee stage."
    : (/committee/i.test(action) ? " This approval is at committee stage." : "");
  return `<p class="matter-current-action" data-matter-current-action="${esc(action)}" data-matter-approval-body="${esc(body || "")}">Latest observed official action: ${esc(action)}.${esc(bodyNote)}${esc(stage)}${approval?.claims_testimony || approval?.claims_agency_reply || approval?.claims_resident_causation ? "" : ""}</p>`;
}

function historyScopeMarkup(view) {
  const count = view.appearances.length;
  const single = count === 1;
  const latest = view.appearances[count - 1];
  const vintage = view.generated_at ? clean(view.generated_at, 80).slice(0, 10) : "";
  const held = `CityScroll holds ${spelled(count)} observed appearance${single ? "" : "s"} for this matter`;
  const dated = latest.event.date
    ? `, ${single ? "dated" : "the most recent dated"} ${humanDateText(latest.event.date)}`
    : "";
  const source = vintage
    ? ` ${single ? "It comes" : "They come"} from the Council meeting records materialized on ${humanDateText(vintage)}.`
    : "";
  const incomplete = view.coverage_state === MATTER_COVERAGE_STATE.INCOMPLETE_HISTORY
    ? " This history is incomplete."
    : " No later official step has been located for it. That is the limit of what has been retained here, not a finding that the matter is settled.";
  return `<p class="node-muted matter-history-scope" data-matter-appearance-count="${esc(String(count))}" data-matter-latest-observed="${esc(latest.event.date || "")}">${esc(`${held}${dated}.${source}${incomplete}`)}</p>`;
}

/**
 * The labels this matter was previously observed under. A publisher can rename
 * a matter; the identity that addresses this page does not change with it, so
 * an earlier name is provenance for the same history rather than evidence of a
 * different matter.
 */
function labelRevisionItems(view) {
  return (Array.isArray(view.label_revisions) ? view.label_revisions : []).map((revision) => {
    const label = [revision.matter_file, revision.title].filter(Boolean).join(" — ");
    const when = revision.observed_event_date ? ` when observed on ${humanDateText(revision.observed_event_date)}` : "";
    return `Previously listed as ${label}${when}.`;
  });
}

export function renderLegislativeMatterDocument(view, { currentHref = "", legalChangeGraph = null, today = null } = {}) {
  if (!view?.id || !view?.title || view.schema !== LEGISLATIVE_MATTER_SCHEMA) return "";
  const matterSource = view.matter_href
    ? officialSourceLink({ href: view.matter_href, label: "Legistar matter record", className: "node-source-link", escape: esc })
    : "";
  const identity = `<p class="node-meta"><span>${esc(view.matter_file || `Matter ${view.id}`)}</span> · <span>Matter ${esc(view.id)}</span>${view.matter_type ? ` · <span>${esc(view.matter_type)}</span>` : ""}${view.matter_status ? ` · <span>${esc(view.matter_status)}</span>` : ""}</p>`;
  const follow = `<p class="matter-document-follow">${councilMatterFollowMarkup({ lens: "meetings", matter_id: view.id }, { label: `Follow matter ${view.matter_file || view.id}` })}</p>`;
  const coverage = coverageBannerMarkup(view);
  const currentAction = currentActionMarkup(view);
  // The compact month is a hypothesis about temporal concentration, never a
  // claimed decision: it only renders when the appearances cluster densely
  // enough (CBICS-01 density rule), and it links back to the same evidence
  // as the detailed appearances below rather than restating identity.
  const landProject = landProjectMarkup(view);
  const appearanceCalendar = renderMatterAppearanceCalendar(buildMatterAppearanceCalendarView(view, { today }));
  const appearanceSection = renderNodeSection({
    heading: "Observed appearances",
    headingId: MATTER_APPEARANCES_ANCHOR,
    body: `${historyScopeMarkup(view)}${view.appearances.map(appearanceMarkup).join("")}`,
    exportClass: "matter_appearances",
  });
  const provenance = renderNodeProvenance({
    heading: "Sources and receipts",
    headingId: "matter-sources",
    note: `This matter view is a retained projection of Council meeting records. It preserves the publisher event, meeting notice, documents, and Legistar matter record for each observed appearance.`,
    sourceItems: [
      matterSource ? { html: matterSource } : null,
      view.matter_ref ? `Publisher identity ${view.matter_ref}.` : null,
      view.generation_id ? `Published generation ${view.generation_id}.` : null,
      view.land_project?.generated_at
        ? `Land use project connections materialized at ${humanDateText(view.land_project.generated_at)}.`
        : null,
      ...labelRevisionItems(view),
      `Materialized at ${humanDateText(view.generated_at) || "an unspecified source vintage"}.`,
    ].filter(Boolean),
    exportClass: "matter_provenance",
  });
  const back = renderNodeBack({ href: "/browse/meetings/", label: "Browse meetings", currentHref });
  const legalChanges = renderLegalChangeSummary(legalChangeGraph);
  return gateNodePageRender(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(view.matter_file || view.title)} · CityScroll</title><meta name="description" content="A source-backed City Council matter history with observed meetings, actions, votes, and official records."><link rel="canonical" href="https://cityscroll.org${esc(view.canonical_href)}"><meta property="og:url" content="https://cityscroll.org${esc(view.canonical_href)}">${renderCivicDocumentAssets("/")}<link rel="stylesheet" href="/compact_calendar.css">${renderCalendarEventPreviewScript("/")}</head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: "browse", surfaceClass: "matter-document-mast" })}<main id="main" class="node-document civic-object-document legislative-matter-document" data-node-document="1" data-civic-object-kind="legislative-matter" data-matter-id="${esc(view.id)}" data-subject-ref="${esc(view.ref)}" data-matter-ref="${esc(view.matter_ref || "")}" data-matter-generation="${esc(view.generation_id || "")}" data-matter-coverage="${esc(view.coverage_state || "")}"><div class="civic-object-hero">${back}<p class="node-kicker civic-object-kicker">New York City Council legislative matter</p><h1>${esc(view.title)}</h1>${identity}${currentAction}${coverage}${follow}<p class="civic-object-pivot">${matterSource}</p></div>${legalChanges}${landProject}${appearanceCalendar}${appearanceSection}${provenance}</main>${renderNodeFooter()}</body></html>`);
}
