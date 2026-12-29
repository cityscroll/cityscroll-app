/** Canonical server-rendered document for one NYC ZAP land-use project (`/projects/<id>/`). */

import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import { bblReaderLabel } from "./bbl_reader.mjs";
import {
  gateNodePageRender,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderNodeActions,
  renderNodeBack,
  renderNodeFooter,
  renderNodeSection,
} from "./civic_document_chrome.mjs";
import { communityBoardPageHref } from "./community_board_links.mjs";
import { ENTITY_PIVOT_SCHEMA } from "./edge_summary.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { followingUrlFromWatch } from "./following_view.mjs";
import { publishedMatterHref } from "./legislative_matter_availability.mjs";
import { humanDateText } from "./human_date.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderConnectedRecordsSection } from "./connected_records_section.mjs";
import { LAND_PROJECT_ID_PATTERN, landProjectPath as landProjectRoutePath } from "./land_project_route.mjs";
import { LAND_ULURP_PHASES } from "./land_phase_spine.mjs";
import { landSameApplicantProjectsHTML, sameApplicantProjectsView } from "./land_same_applicant_projects.mjs";

export const LAND_PROJECT_DOCUMENT_SCHEMA = "cityscroll.land_project_document.v1";
const PROJECT_ID_RE = LAND_PROJECT_ID_PATTERN;

const CD_PREFIX_TO_BOROUGH = Object.freeze({
  M: { slug: "manhattan", label: "Manhattan" },
  X: { slug: "bronx", label: "Bronx" },
  K: { slug: "brooklyn", label: "Brooklyn" },
  Q: { slug: "queens", label: "Queens" },
  R: { slug: "staten-island", label: "Staten Island" },
});

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

export function normalizeLandProjectId(value) {
  const id = clean(value, 40);
  return PROJECT_ID_RE.test(id) ? id : "";
}

export function landProjectPath(id) {
  return landProjectRoutePath(normalizeLandProjectId(id)) || "/browse/zoning/";
}

function boardFromCode(code) {
  const match = clean(code, 20).toUpperCase().match(/^([MXKQR])(\d{1,2})$/);
  if (!match) return null;
  const info = CD_PREFIX_TO_BOROUGH[match[1]];
  const num = Number(match[2]);
  if (!info || !Number.isInteger(num) || num < 1 || num > 18) return null;
  const bodyId = `${info.slug}-cb-${String(num).padStart(2, "0")}`;
  const href = communityBoardPageHref(bodyId);
  return href ? { body_id: bodyId, label: `${info.label} Community Board ${num}`, href } : null;
}

function projectRecordFromSources(id, { catalog = null, defaultUlurp = null } = {}) {
  for (const source of [defaultUlurp, catalog]) {
    const row = (Array.isArray(source?.projects) ? source.projects : [])
      .find((item) => normalizeLandProjectId(item?.project_id) === id);
    if (row) return { ...row, _read_at: clean(source.materialized_at || source.generated_at, 40) || null };
  }
  return null;
}

/** A project the committed lists do not carry, from the latest stored read of the City. */
function projectRecordFromAnswer(answer) {
  if (!answer) return null;
  return {
    project_id: answer.project_id,
    project_name: answer.project_name,
    public_status: answer.statuses?.public_status,
    borough: answer.geography?.borough,
    community_district: answer.geography?.community_district,
    cc_district: answer.geography?.council_district,
    primary_applicant: answer.applicant?.primary_applicant,
    ulurp_non: answer.procedure?.publisher_observation,
    _record_source: "latest_read",
  };
}

const stepDay = (event) => clean(event?.time?.value, 40).slice(0, 10);

const phaseRank = (event) => LAND_ULURP_PHASES.indexOf(event?.phase_id);
// The letter that closes a file is office work, not a step of the review.
const isClosingLetter = (event) => /final letter sent|approval letter/i.test(`${event.source_title || ""} ${event.title}`);

/**
 * Where a project stands, from the latest stored read. A step the City marks in
 * progress is the current one, unless a later phase has already finished. With
 * none in progress, the last step completed is named as completed. The next
 * step's planned date is never given as a start.
 */
export function landProjectStanding(answer) {
  const observed = answer?.decision_path?.observed;
  if (!observed) return null;
  const phase = observed.current_phase || {};
  const steps = (Array.isArray(observed.events) ? observed.events : [])
    .filter((event) => event?.kind === "zap_milestone" && clean(event.title, 200) && !isClosingLetter(event));
  const completed = steps.filter((event) => /^completed?$/i.test(clean(event.status, 40)));
  const furthest = Math.max(-1, ...completed.map(phaseRank));
  const current = steps
    .filter((event) => /in progress/i.test(event.status || "") && phaseRank(event) >= furthest)
    .sort((a, b) => phaseRank(a) - phaseRank(b))
    .at(-1);
  if (current) {
    const since = landDateText(current.started_on);
    return { label: "Current step", text: [clean(current.title, 200), since && `since ${since}`].filter(Boolean).join(" · ") };
  }
  const done = completed
    .filter((event) => event.time?.certainty === "actual" && stepDay(event))
    .sort((a, b) => stepDay(a).localeCompare(stepDay(b)))
    .at(-1);
  if (done) return { label: "Latest step", text: `${clean(done.title, 200)} · completed ${landDateText(stepDay(done))}` };
  const milestone = clean(phase.milestone, 200);
  return milestone ? { label: "Current step", text: [milestone, landDateText(phase.since)].filter(Boolean).join(" · ") } : null;
}

/** The committed list's step, labelled with the day that list was read. */
function committedStanding(project) {
  const milestone = clean(project.current_milestone, 200);
  if (!milestone) return null;
  const read = landDateText(project._read_at);
  return {
    label: read ? `Step on ${read}` : "Last known step",
    text: [milestone, landDateText(project.current_milestone_date)].filter(Boolean).join(" · "),
  };
}

/**
 * A project the catalog no longer carries can still be named by the exact
 * `zap-bbl` parcel links the edge already reads. Only the fields that lookup
 * published (name, status, its dated event) are carried; nothing is inferred.
 */
function projectRecordFromParcelLinks(id, crossDomain = null) {
  for (const bucket of Object.values(crossDomain?.by_bbl || {})) {
    const projects = Array.isArray(bucket?.land_projects) ? bucket.land_projects : [];
    const row = projects.find((item) => normalizeLandProjectId(item?.project_id) === id);
    if (!row) continue;
    const when = clean(row.when, 40) || null;
    const basis = clean(row.date_basis, 80);
    return {
      project_id: id,
      project_name: clean(row.label, 260) || null,
      public_status: clean(row.public_status, 80) || null,
      completed_date: /completed/i.test(basis) ? when : null,
      approval_date: /approv/i.test(basis) ? when : null,
      _record_source: "parcel_links",
    };
  }
  return null;
}

function landDateText(value) {
  const text = clean(value, 40);
  return text ? humanDateText(text) || null : null;
}

function communityBoardPositionsForProject(id, boardPositions = null) {
  const out = [];
  const boards = boardPositions?.boards || {};
  for (const [bodyId, entry] of Object.entries(boards)) {
    const positions = Array.isArray(entry?.positions) ? entry.positions : [];
    for (const pos of positions) {
      if (normalizeLandProjectId(pos?.project_id) !== id) continue;
      const href = communityBoardPageHref(bodyId);
      out.push({
        body_id: bodyId,
        board_label: clean(bodyId.replace(/-/g, " ").replace(/\bcb (\d+)\b/i, (_, n) => `CB ${Number(n)}`), 80),
        board_href: href,
        position: clean(pos.position, 120) || "Recorded position",
        status: clean(pos.status, 80) || null,
        recorded_on: clean(pos.recorded_on, 40) || null,
        recorded_on_text: landDateText(pos.recorded_on),
      });
    }
  }
  return out.sort((a, b) => String(b.recorded_on || "").localeCompare(String(a.recorded_on || "")) || a.body_id.localeCompare(b.body_id));
}

function parcelsForProject(id, crossDomain = null) {
  const out = [];
  for (const [bbl, bucket] of Object.entries(crossDomain?.by_bbl || {})) {
    if (!/^\d{10}$/.test(bbl)) continue;
    const projects = Array.isArray(bucket?.land_projects) ? bucket.land_projects : [];
    if (!projects.some((item) => normalizeLandProjectId(item?.project_id) === id)) continue;
    out.push({
      bbl,
      label: bblReaderLabel(bbl) || `Parcel ${bbl}`,
      href: `/parcels/${encodeURIComponent(bbl)}/`,
    });
  }
  return out.sort((a, b) => a.bbl.localeCompare(b.bbl));
}

function mattersForProject(id, landMatterLinks = null, matterIndex = null) {
  const entry = landMatterLinks?.projects?.[id];
  const ids = Array.isArray(entry?.matter_ids) ? entry.matter_ids : [];
  const published = matterIndex?.matters
    ? new Set((Array.isArray(matterIndex.matters) ? matterIndex.matters : Object.keys(matterIndex.matters)).map(String))
    : undefined;
  return [...new Set(ids.map((m) => clean(m, 40)).filter((m) => /^\d+$/.test(m)))]
    .sort((a, b) => Number(a) - Number(b))
    .map((matterId) => ({
      matter_id: matterId,
      label: `Council Matter ${matterId}`,
      href: published !== undefined
        ? publishedMatterHref(matterId, { published })
        : `/matters/${encodeURIComponent(matterId)}/`,
    }));
}

function hearingsForProject(id, upcomingHearings = null) {
  const list = Array.isArray(upcomingHearings?.hearings) ? upcomingHearings.hearings : [];
  return list
    .filter((row) => normalizeLandProjectId(row?.project_id) === id)
    .map((row) => ({
      id: clean(row.disposition_id || `${id}:${row.hearing_date || ""}`, 120),
      body: clean(row.representing || row.disposition_name || "Public hearing", 180),
      date: clean(row.hearing_date || row.hearing_at, 40) || null,
      location: clean(row.hearing_location_raw, 240) || null,
    }))
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
}

/**
 * Assemble one bounded canonical land-use project view from already-materialized
 * exact-key lookups (`project_id` and exact `zap-bbl` links only).
 */
export function buildLandProjectDocumentView(projectId, {
  catalog = null,
  defaultUlurp = null,
  placeMembership = null,
  boardPositions = null,
  landMatterLinks = null,
  matterIndex = null,
  crossDomain = null,
  upcomingHearings = null,
  latestRead = null,
} = {}) {
  const id = normalizeLandProjectId(projectId);
  if (!id) return null;
  const answer = latestRead && normalizeLandProjectId(latestRead.project_id) === id ? latestRead : null;
  const project = projectRecordFromSources(id, { catalog, defaultUlurp })
    || projectRecordFromAnswer(answer)
    || projectRecordFromParcelLinks(id, crossDomain);
  if (!project) return null;
  const projectRows = [
    ...(Array.isArray(catalog?.projects) ? catalog.projects : []),
    ...(Array.isArray(defaultUlurp?.projects) ? defaultUlurp.projects : []),
  ];

  const title = clean(project.project_name, 260) || id;
  const borough = clean(project.borough, 60) || null;
  const applicantName = clean(project.primary_applicant, 240) || null;
  const applicantRef = applicantName ? entityRouteRef("agency", applicantName) : "";
  const applicantHref = applicantRef ? entityHref({ ref: applicantRef, label: applicantName }) : null;

  const membership = placeMembership?.by_project?.[id] || null;
  const layers = membership?.layers || {};
  const boardMap = new Map();
  for (const code of [
    ...(Array.isArray(layers.community_district?.places) ? layers.community_district.places : []),
    ...(project.community_district ? String(project.community_district).split(/[;,/\s]+/) : []),
  ]) {
    const board = boardFromCode(code);
    if (board && !boardMap.has(board.body_id)) boardMap.set(board.body_id, board);
  }
  const councilDistricts = [...new Set(
    [
      ...(Array.isArray(layers.council_district?.places) ? layers.council_district.places : []),
      ...(project.cc_district ? String(project.cc_district).split(/[;,/\s]+/) : []),
    ]
      .map((value) => clean(value, 20).replace(/^0+/, ""))
      .filter((value) => /^(?:[1-9]|[1-4]\d|5[01])$/.test(value)),
  )].sort((a, b) => Number(a) - Number(b)).map((district) => ({
    district,
    label: `Council District ${district}`,
    href: `/districts/council/${encodeURIComponent(district)}/digest/`,
  }));

  return {
    schema: LAND_PROJECT_DOCUMENT_SCHEMA,
    kind: "project",
    id,
    ref: `project:${id}`,
    title,
    canonical_href: landProjectPath(id),
    official_zap_url: `https://zap.planning.nyc.gov/projects/${encodeURIComponent(id)}`,
    map_href: `/browse/zoning/?view=map#land/${encodeURIComponent(id)}`,
    procedure: clean(project.ulurp_non, 40) || null,
    public_status: clean(answer?.statuses?.public_status || project.public_status, 80) || null,
    standing: answer ? landProjectStanding(answer) : committedStanding(project),
    last_read: landDateText(/^\d{4}-/.test(answer?.freshness?.as_of || "") ? answer.freshness.as_of : null),
    filed_date: landDateText(project.app_filed_date),
    approval_date: landDateText(project.approval_date),
    completed_date: landDateText(project.completed_date),
    record_source: project._record_source || "catalog",
    same_applicant: projectRows.length
      ? sameApplicantProjectsView({
        projectId: id,
        applicantLabel: project.primary_applicant,
        rows: projectRows,
        vintage: clean(catalog?.materialized_at || catalog?.generated_at, 40) || null,
        scope: "retained_land_project_snapshot",
      })
      : null,
    ulurp_numbers: clean(project.ulurp_numbers, 240) || null,
    actions: clean(project.actions, 240) || null,
    mih_flag: String(project.mih_flag).toLowerCase() === "true",
    applicant: applicantName ? { name: applicantName, href: applicantHref } : null,
    borough: borough ? { name: borough, href: `/near-you/?boro=${encodeURIComponent(borough)}` } : null,
    community_boards: [...boardMap.values()].sort((a, b) => a.label.localeCompare(b.label, "en-US")),
    council_districts: councilDistricts,
    board_positions: communityBoardPositionsForProject(id, boardPositions),
    matters: mattersForProject(id, landMatterLinks, matterIndex),
    parcels: parcelsForProject(id, crossDomain),
    hearings: hearingsForProject(id, upcomingHearings),
  };
}

function linkNode(href, label, { targetKind = "record", targetId = "", relation = "related record", projectId = "" } = {}) {
  return constellationLink({
    href,
    label,
    className: "composed-object-link",
    attributes: {
      "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
      "data-pivot-status": "accepted",
      "data-pivot-relation-label": relation,
      "data-pivot-target-kind": targetKind,
      "data-pivot-target-id": targetId,
      "data-pivot-source-kind": "project",
      "data-pivot-source-id": projectId,
    },
    escape: esc,
  });
}

// English copy for the shared same-applicant section. The note is the one the
// Land detail view already shows (site/i18n.js `land_same_applicant_*`); a
// field the publisher left empty renders as nothing rather than a gap notice.
const SAME_APPLICANT_COPY = Object.freeze({
  land_same_applicant_heading: "Other projects listing this applicant",
  land_same_applicant_count_one: "1 other project",
  land_same_applicant_count_other: "{n} other projects",
  land_same_applicant_note: "These projects record exactly the same applicant name in the Zoning Application Portal. A shared name is a shared published label: on its own it does not establish shared ownership, a parent company, common representation, or a political position.",
  land_same_applicant_name_unpublished: "Unnamed project",
  land_same_applicant_status_unpublished: "",
  land_same_applicant_milestone_unpublished: "",
  land_same_applicant_truncated: "Showing {shown} of {total} recorded projects.",
  land_same_applicant_vintage: "Project records as of {date}.",
});

function sameApplicantT(key, vars = {}) {
  return String(SAME_APPLICANT_COPY[key] ?? "").replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ""));
}

function factList(rows) {
  const present = rows.filter(Boolean);
  return present.length
    ? `<dl class="node-facts">${present.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`
    : "";
}

export function renderLandProjectDocument(view, { currentHref = "", assetPrefix = "/" } = {}) {
  if (!view?.id || view?.schema !== LAND_PROJECT_DOCUMENT_SCHEMA) return "";
  const kickerParts = ["Land-use application", view.procedure].filter(Boolean);

  // 1. Where it stands and what you can do now.
  const standingFacts = factList([
    view.public_status ? ["Status", esc(view.public_status)] : null,
    view.standing ? [esc(view.standing.label), esc(view.standing.text)] : null,
    view.completed_date ? ["Completed", esc(view.completed_date)] : null,
    !view.completed_date && view.approval_date ? ["Approved", esc(view.approval_date)] : null,
    view.filed_date ? ["Filed", esc(view.filed_date)] : null,
    view.last_read ? ["Last read from the City", esc(view.last_read)] : null,
  ]);
  const hearingsList = view.hearings.length
    ? `<h3 class="node-subheading">Public hearings</h3><ul class="node-record-list" data-project-hearings="1">${view.hearings.map((hearing) => {
      const meta = [humanDateText(hearing.date, { time: true }), hearing.location].filter(Boolean).join(" · ");
      return `<li class="node-record"><div class="node-record-main">${esc(hearing.body)}</div>${meta ? `<span class="muted node-muted">${esc(meta)}</span>` : ""}</li>`;
    }).join("")}</ul>`
    : "";
  const positionsList = view.board_positions.length
    ? `<h3 class="node-subheading">Community Board positions</h3><ul class="node-record-list" data-project-cb-positions="1">${view.board_positions.map((pos) => {
      const board = pos.board_href
        ? linkNode(pos.board_href, pos.board_label, { targetKind: "community-board", targetId: pos.body_id, relation: "issued position", projectId: view.id })
        : esc(pos.board_label);
      const recorded = pos.recorded_on
        ? `<time datetime="${esc(pos.recorded_on)}">${esc(pos.recorded_on_text || pos.recorded_on)}</time>`
        : "";
      const meta = [esc(pos.position), pos.status ? esc(pos.status) : "", recorded].filter(Boolean).join(" · ");
      return `<li class="node-record"><div class="node-record-main">${board}</div><span class="muted node-muted">${meta}</span></li>`;
    }).join("")}</ul>`
    : "";
  const watchHref = followingUrlFromWatch({ lens: "land", filter: { kw: view.id } }, { frequency: "weekly" });
  const actions = renderNodeActions([
    { kind: "link", label: "Watch this project", href: watchHref, primary: true, className: "civic-object-action" },
    { kind: "link", label: "Open on the map", href: view.map_href, className: "civic-object-action" },
  ], { ariaLabel: "Project actions", exportClass: "object_actions", extraClass: "civic-object-actions" });
  const standingSection = renderNodeSection({
    heading: "Where it stands",
    headingId: "project-standing",
    extraClass: "node-card civic-object-section",
    attrs: { "data-project-standing": "1" },
    body: `${standingFacts}${hearingsList}${positionsList}${actions}`,
    exportClass: "object_identity",
  });

  // 2. Applicant and place.
  const detailFacts = factList([
    view.applicant ? ["Applicant", view.applicant.href
      ? linkNode(view.applicant.href, view.applicant.name, { targetKind: "agency", targetId: view.applicant.name, relation: "applicant", projectId: view.id })
      : esc(view.applicant.name)] : null,
    view.actions ? ["Actions", esc(view.actions)] : null,
    view.mih_flag ? ["Housing", "Mandatory Inclusionary Housing (MIH)"] : null,
    view.ulurp_numbers ? ["Application numbers", esc(view.ulurp_numbers)] : null,
    ["Project number", esc(view.id)],
  ]);
  const placeRows = [];
  if (view.borough) {
    placeRows.push(`<li class="node-record"><div class="node-record-main"><strong>Borough:</strong> ${linkNode(view.borough.href, view.borough.name, { targetKind: "place", targetId: view.borough.name, relation: "located in", projectId: view.id })}</div></li>`);
  }
  if (view.community_boards.length) {
    const links = view.community_boards.map((board) => linkNode(board.href, board.label, { targetKind: "community-board", targetId: board.body_id, relation: "in community district", projectId: view.id })).join(", ");
    placeRows.push(`<li class="node-record"><div class="node-record-main"><strong>Community Board:</strong> ${links}</div></li>`);
  }
  if (view.council_districts.length) {
    const links = view.council_districts.map((dist) => linkNode(dist.href, dist.label, { targetKind: "district", targetId: dist.district, relation: "in council district", projectId: view.id })).join(", ");
    placeRows.push(`<li class="node-record"><div class="node-record-main"><strong>City Council district:</strong> ${links}</div></li>`);
  }
  if (view.parcels.length) {
    const links = view.parcels.map((parcel) => linkNode(parcel.href, parcel.label, { targetKind: "parcel", targetId: parcel.bbl, relation: "sits on parcel", projectId: view.id })).join(", ");
    placeRows.push(`<li class="node-record" data-project-parcels="1"><div class="node-record-main"><strong>Parcels:</strong> ${links}</div></li>`);
  }
  const applicantSection = renderNodeSection({
    heading: "Applicant and place",
    headingId: "project-overview",
    extraClass: "node-card civic-object-section",
    attrs: { "data-project-governance": "1" },
    body: `${detailFacts}${placeRows.length ? `<ul class="node-record-list">${placeRows.join("")}</ul>` : ""}`,
    exportClass: "object_members",
  });

  // 3. Linked projects (shared published applicant label, with its note).
  const sameApplicantHTML = landSameApplicantProjectsHTML(view.same_applicant, {
    t: sameApplicantT,
    tn: (base, n) => sameApplicantT(n === 1 ? `${base}_one` : `${base}_other`, { n }),
    escape: esc,
    formatDate: (value) => humanDateText(value) || "",
  });
  const linkedSection = sameApplicantHTML
    ? renderNodeSection({
      heading: "Linked projects",
      headingId: "project-linked",
      extraClass: "node-card civic-object-section",
      attrs: { "data-project-linked": "1" },
      body: sameApplicantHTML,
      exportClass: "object_members",
    })
    : "";

  // 4. Council matters.
  const mattersSection = view.matters.length
    ? renderNodeSection({
      heading: "City Council matters",
      headingId: "project-council-matters",
      extraClass: "node-card civic-object-section",
      attrs: { "data-project-council-matters": "1" },
      body: `<ul class="node-record-list">${view.matters.map((matter) => {
        const main = matter.href
          ? linkNode(matter.href, matter.label, { targetKind: "matter", targetId: matter.matter_id, relation: "about project", projectId: view.id })
          : esc(matter.label);
        return `<li class="node-record"><div class="node-record-main">${main}</div></li>`;
      }).join("")}</ul>`,
      exportClass: "object_members",
    })
    : "";

  const officialLink = officialSourceLink({
    href: view.official_zap_url,
    label: "Official ZAP project record",
    className: "node-source-link",
    escape: esc,
  });
  // The page carries no record date of its own and no build timestamp, so the
  // citation names the record, the official ZAP record and the permalink only.
  const connectedRecords = renderConnectedRecordsSection({
    links: view.reviewed_links || null,
    subjectRef: view.ref,
    pagePath: view.canonical_href,
  });
  const citeRow = renderCiteOrReproduce({
    name: view.title,
    source: { name: "NYC Zoning Application Portal (ZAP), official project record", href: view.official_zap_url },
    release: "",
    recordDate: null,
    retrievedDate: null,
    url: `https://cityscroll.org${view.canonical_href}`,
    escape: esc,
  });
  const back = renderNodeBack({
    href: "/browse/zoning/",
    label: "Back to Land & zoning",
    currentHref,
  });
  const canonical = `https://cityscroll.org${view.canonical_href}`;
  const description = `${view.title} (${view.id}) — NYC land-use application: where it stands, the applicant and place, linked projects and Council matters.`;

  return gateNodePageRender(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(view.title)} · Land-use project · CityScroll</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}"><meta property="og:url" content="${esc(canonical)}">${renderCivicDocumentAssets(assetPrefix)}</head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: "browse", surfaceClass: "civic-object-mast" })}<main id="main" class="node-document civic-object-document" data-node-document="1" data-civic-object-kind="project" data-project-id="${esc(view.id)}" data-subject-ref="${esc(view.ref)}">${back}<header class="node-hero civic-object-hero" data-export-class="object_identity"><p class="node-kicker civic-object-kicker">${esc(kickerParts.join(" · "))}</p><h1>${esc(view.title)}</h1><p class="node-lede">${officialLink}</p></header>${standingSection}${applicantSection}${linkedSection}${mattersSection}${connectedRecords}${citeRow}</main>${renderNodeFooter({ extraClass: "civic-object-footer" })}<script type="module" src="${esc(`${assetPrefix.endsWith("/") ? assetPrefix : `${assetPrefix}/`}cite_or_reproduce_client.mjs`)}"></script></body></html>`);
}
