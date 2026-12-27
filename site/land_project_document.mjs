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

export const LAND_PROJECT_DOCUMENT_SCHEMA = "cityscroll.land_project_document.v1";
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,31}$/;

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
  const normalized = normalizeLandProjectId(id);
  return normalized ? `/projects/${encodeURIComponent(normalized)}/` : "/browse/zoning/";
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
  const sources = [
    ...(Array.isArray(defaultUlurp?.projects) ? defaultUlurp.projects : []),
    ...(Array.isArray(catalog?.projects) ? catalog.projects : []),
  ];
  return sources.find((row) => normalizeLandProjectId(row?.project_id) === id) || null;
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
} = {}) {
  const id = normalizeLandProjectId(projectId);
  if (!id) return null;
  const project = projectRecordFromSources(id, { catalog, defaultUlurp });
  if (!project) return null;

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
    (Array.isArray(layers.council_district?.places) ? layers.council_district.places : [])
      .map((value) => clean(value, 20))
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
    public_status: clean(project.public_status, 80) || null,
    current_milestone: clean(project.current_milestone, 200) || null,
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

export function renderLandProjectDocument(view, { currentHref = "", assetPrefix = "/" } = {}) {
  if (!view?.id || view?.schema !== LAND_PROJECT_DOCUMENT_SCHEMA) return "";
  const kickerParts = ["Land-use application", view.procedure, view.public_status].filter(Boolean);
  const facts = [
    ["ZAP project ID", view.id],
    view.applicant ? ["Applicant", view.applicant.href
      ? linkNode(view.applicant.href, view.applicant.name, { targetKind: "agency", targetId: view.applicant.name, relation: "applicant", projectId: view.id })
      : esc(view.applicant.name)] : null,
    view.current_milestone ? ["Current milestone", esc(view.current_milestone)] : null,
    view.ulurp_numbers ? ["Application numbers", esc(view.ulurp_numbers)] : null,
    view.actions ? ["Actions", esc(view.actions)] : null,
    view.mih_flag ? ["Housing", "Mandatory Inclusionary Housing (MIH)"] : null,
  ].filter(Boolean);
  const overviewSection = renderNodeSection({
    heading: "Application details",
    headingId: "project-overview",
    extraClass: "node-card civic-object-section",
    body: `<dl class="node-facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`,
    exportClass: "object_identity",
  });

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
  const placeSection = placeRows.length
    ? renderNodeSection({
      heading: "Place and local governance",
      headingId: "project-governance",
      extraClass: "node-card civic-object-section",
      attrs: { "data-project-governance": "1" },
      body: `<ul class="node-record-list">${placeRows.join("")}</ul>`,
      exportClass: "object_members",
    })
    : "";

  const positionsSection = view.board_positions.length
    ? renderNodeSection({
      heading: "Community Board positions",
      headingId: "project-cb-positions",
      extraClass: "node-card civic-object-section",
      attrs: { "data-project-cb-positions": "1" },
      body: `<ul class="node-record-list">${view.board_positions.map((pos) => {
        const board = pos.board_href
          ? linkNode(pos.board_href, pos.board_label, { targetKind: "community-board", targetId: pos.body_id, relation: "issued position", projectId: view.id })
          : esc(pos.board_label);
        const meta = [pos.position, pos.status, pos.recorded_on].filter(Boolean).join(" · ");
        return `<li class="node-record"><div class="node-record-main">${board}</div><span class="muted node-muted">${esc(meta)}</span></li>`;
      }).join("")}</ul>`,
      exportClass: "object_members",
    })
    : "";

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

  const parcelsSection = view.parcels.length
    ? renderNodeSection({
      heading: "Connected parcels",
      headingId: "project-parcels",
      extraClass: "node-card civic-object-section",
      attrs: { "data-project-parcels": "1" },
      body: `<ul class="node-record-list">${view.parcels.map((parcel) => `<li class="node-record"><div class="node-record-main">${linkNode(parcel.href, parcel.label, { targetKind: "parcel", targetId: parcel.bbl, relation: "sits on parcel", projectId: view.id })}</div></li>`).join("")}</ul>`,
      exportClass: "object_members",
    })
    : "";

  const hearingsSection = view.hearings.length
    ? renderNodeSection({
      heading: "Public hearings",
      headingId: "project-hearings",
      extraClass: "node-card civic-object-section",
      attrs: { "data-project-hearings": "1" },
      body: `<ul class="node-record-list">${view.hearings.map((hearing) => {
        const meta = [humanDateText(hearing.date, { time: true }), hearing.location].filter(Boolean).join(" · ");
        return `<li class="node-record"><div class="node-record-main">${esc(hearing.body)}</div>${meta ? `<span class="muted node-muted">${esc(meta)}</span>` : ""}</li>`;
      }).join("")}</ul>`,
      exportClass: "object_members",
    })
    : "";

  const watchHref = followingUrlFromWatch({ lens: "land", filter: { kw: view.id } }, { frequency: "weekly" });
  const actions = renderNodeActions([
    { kind: "link", label: "Watch this project", href: watchHref, primary: true, className: "civic-object-action" },
    { kind: "link", label: "Open on interactive map", href: view.map_href, className: "civic-object-action" },
  ], { ariaLabel: "Project actions", exportClass: "object_actions", extraClass: "civic-object-actions" });

  const officialLink = officialSourceLink({
    href: view.official_zap_url,
    label: "Official ZAP project record",
    className: "node-source-link",
    escape: esc,
  });
  // The page carries no record date of its own and no build timestamp, so the
  // citation names the record, the official ZAP record and the permalink only.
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
  const description = `${view.title} (${view.id}) — NYC land-use application, connected districts, Community Board positions, Council matters, and parcels.`;

  return gateNodePageRender(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(view.title)} · Land-use project · CityScroll</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}"><meta property="og:url" content="${esc(canonical)}">${renderCivicDocumentAssets(assetPrefix)}</head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: "browse", surfaceClass: "civic-object-mast" })}<main id="main" class="node-document civic-object-document" data-node-document="1" data-civic-object-kind="project" data-project-id="${esc(view.id)}" data-subject-ref="${esc(view.ref)}">${back}<header class="node-hero civic-object-hero" data-export-class="object_identity"><p class="node-kicker civic-object-kicker">${esc(kickerParts.join(" · "))}</p><h1>${esc(view.title)}</h1><p class="node-lede">${officialLink}</p></header>${actions}${overviewSection}${placeSection}${positionsSection}${mattersSection}${parcelsSection}${hearingsSection}${citeRow}</main>${renderNodeFooter({ extraClass: "civic-object-footer" })}<script type="module" src="${esc(`${assetPrefix.endsWith("/") ? assetPrefix : `${assetPrefix}/`}cite_or_reproduce_client.mjs`)}"></script></body></html>`);
}
