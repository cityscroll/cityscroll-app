/**
 * Canonical server-rendered document for one City Council member
 * (`/officials/<id>/`).
 *
 * Every section is read from an already-materialized lookup by the exact
 * numeric Legistar person id. Nothing is matched by name, and a member with no
 * roll-call row in the collection is told so plainly instead of being given a
 * count of zero.
 */

import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import {
  gateNodePageRender,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderNodeBack,
  renderNodeFooter,
  renderNodeSection,
} from "./civic_document_chrome.mjs";
import { buildCommitteeCoServiceView } from "./committee_coservice.mjs";
import { communityBoardPageHref } from "./community_board_links.mjs";
import { publishedMatterHref } from "./legislative_matter_availability.mjs";
import { formatHumanDateRange, humanDateText } from "./human_date.mjs";

export const OFFICIAL_DOCUMENT_SCHEMA = "cityscroll.official_document.v1";
/** The whole document, markup included, stays under this many bytes. */
export const OFFICIAL_DOCUMENT_MAX_BYTES = 35_000;
export const OFFICIAL_DOCUMENT_VISIBLE_VOTES = 10;
export const OFFICIAL_DOCUMENT_VISIBLE_COMMITTEES = 20;
export const OFFICIAL_DOCUMENT_VISIBLE_COLLEAGUES = 8;
export const OFFICIAL_DOCUMENT_VISIBLE_BOARDS = 12;

const OFFICIAL_ID_RE = /^\d{1,9}$/;
const OFFICIAL_COUNCIL_DISTRICT_RE = /^(?:[1-9]|[1-4]\d|5[01])$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}/;
const BOARD_BOROUGH_LABEL = Object.freeze({
  bronx: "Bronx",
  brooklyn: "Brooklyn",
  manhattan: "Manhattan",
  queens: "Queens",
  "staten-island": "Staten Island",
});

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

const day = (value) => {
  const text = clean(value, 40);
  return DAY_RE.test(text) ? text.slice(0, 10) : "";
};

/** Exact numeric Legistar person id, or "" — never a name or a slug. */
export function normalizeOfficialId(value) {
  const id = clean(value, 40).replace(/^official:/, "");
  return OFFICIAL_ID_RE.test(id) ? id : "";
}

export function officialDocumentPath(value) {
  const id = normalizeOfficialId(value);
  return id ? `/officials/${encodeURIComponent(id)}/` : "/browse/people/";
}

/**
 * The seat a person holds on the day the member list was retrieved. The list
 * can only answer for a day it observed, so no clock is read here.
 */
function sittingTerm(person, asOfDay) {
  if (!asOfDay) return null;
  const terms = Array.isArray(person?.terms) ? person.terms : [];
  return terms.find((term) => {
    const start = day(term?.term_start);
    const end = day(term?.term_end);
    return start && end && start <= asOfDay && asOfDay <= end;
  }) || null;
}

/** Person ids holding a Council seat on the member list's own retrieval day. */
export function sittingCouncilMemberIds(people = {}) {
  const asOfDay = day(people?.retrieved_at);
  return Object.entries(people?.by_person_id || {})
    .filter(([id, person]) => normalizeOfficialId(id) && normalizeOfficialId(person?.person_id) === id
      && sittingTerm(person, asOfDay))
    .map(([id]) => id)
    .sort((a, b) => Number(a) - Number(b));
}

function boardLabel(boardId) {
  const match = clean(boardId, 80).match(/^([a-z]+(?:-[a-z]+)*)-cb-(\d{2})$/);
  const borough = match ? BOARD_BOROUGH_LABEL[match[1]] : null;
  return borough ? `${borough} Community Board ${Number(match[2])}` : "";
}

/**
 * Community boards whose district overlaps one Council district, read only
 * from the published `intersects` and `covers` edges of the geography overlay.
 */
export function communityBoardsForCouncilDistrict(district, geography = null) {
  const councilDistrict = clean(district, 4);
  if (!OFFICIAL_COUNCIL_DISTRICT_RE.test(councilDistrict)) return [];
  if (geography?.gate?.publication_allowed !== true) return [];
  const edges = Array.isArray(geography.public_edges) ? geography.public_edges : [];
  const communityDistricts = new Set();
  const boardsByCommunityDistrict = new Map();
  for (const edge of edges) {
    if (edge?.type === "intersects") {
      const community = clean(edge.from, 60).match(/^community-district:([MXKQR]\d{2})$/)?.[1];
      const council = clean(edge.to, 60).match(/^council-district:(\d{1,2})$/)?.[1];
      if (community && council && String(Number(council)) === councilDistrict) communityDistricts.add(community);
    } else if (edge?.type === "covers") {
      const board = clean(edge.from, 80).match(/^community-board:([a-z]+(?:-[a-z]+)*-cb-\d{2})$/)?.[1];
      const community = clean(edge.to, 60).match(/^community-district:([MXKQR]\d{2})$/)?.[1];
      if (!board || !community) continue;
      if (!boardsByCommunityDistrict.has(community)) boardsByCommunityDistrict.set(community, new Set());
      boardsByCommunityDistrict.get(community).add(board);
    }
  }
  const boards = [];
  for (const community of communityDistricts) {
    const candidates = boardsByCommunityDistrict.get(community);
    // One community district answers to one board; anything else stays unlinked.
    if (!candidates || candidates.size !== 1) continue;
    const boardId = [...candidates][0];
    const label = boardLabel(boardId);
    const href = communityBoardPageHref(boardId);
    if (label && href) boards.push({ board_id: boardId, community_district: community, label, href });
  }
  return boards.sort((a, b) => a.label.localeCompare(b.label, "en-US", { numeric: true }));
}

function currentCommittees(id, graph, asOfDay) {
  if (graph?.publication !== "published" || !asOfDay) return [];
  const names = new Map();
  for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
    if (node?.type === "committee" && clean(node?.name)) names.set(node.id, clean(node.name, 200));
  }
  const byCommittee = new Map();
  for (const edge of Array.isArray(graph.public_edges) ? graph.public_edges : []) {
    if (edge?.type !== "member_of" || edge.from !== `official:${id}`) continue;
    const committeeId = clean(edge.to, 80).match(/^committee:(\d+)$/)?.[1];
    const name = names.get(edge.to);
    if (!committeeId || !name) continue;
    const start = day(edge.valid_from);
    const end = day(edge.valid_to);
    if (!start || start > asOfDay || (end && end < asOfDay)) continue;
    const current = byCommittee.get(committeeId) || {
      committee_id: committeeId,
      name,
      href: `/committees/${encodeURIComponent(committeeId)}/`,
      roles: [],
      since: start,
    };
    const role = clean(edge.title, 120);
    if (role && !current.roles.includes(role)) current.roles.push(role);
    if (start < current.since) current.since = start;
    byCommittee.set(committeeId, current);
  }
  return [...byCommittee.values()].sort((a, b) => a.name.localeCompare(b.name, "en-US"));
}

function recordedVotes(id, personVotes, published) {
  const bag = personVotes?.by_person_id?.[id];
  if (!bag || normalizeOfficialId(bag.person_id) !== id) return { total: 0, rows: [] };
  const votes = (Array.isArray(bag.votes) ? bag.votes : []).filter((vote) =>
    clean(vote?.event_id) && (clean(vote?.matter_id) || clean(vote?.matter_file)) && clean(vote?.vote));
  const rows = votes
    .map((vote) => ({
      event_id: clean(vote.event_id, 40),
      event_date: day(vote.event_date) || null,
      body: clean(vote.agency_name, 160) || null,
      matter_id: /^\d+$/.test(clean(vote.matter_id, 40)) ? clean(vote.matter_id, 40) : null,
      matter_file: clean(vote.matter_file, 60) || null,
      matter_title: clean(vote.matter_title, 180) || null,
      // The publisher's own label, never a tally-derived guess.
      vote: clean(vote.vote, 60),
      action: clean(vote.action, 140) || null,
    }))
    .sort((a, b) => String(b.event_date || "").localeCompare(String(a.event_date || ""))
      || String(a.matter_file || a.matter_id || "").localeCompare(String(b.matter_file || b.matter_id || "")))
    .slice(0, OFFICIAL_DOCUMENT_VISIBLE_VOTES)
    .map((row) => ({
      ...row,
      matter_href: row.matter_id
        ? publishedMatterHref(row.matter_id, published ? { published } : {}) || null
        : null,
    }));
  return { total: votes.length, rows };
}

/**
 * Assemble one bounded member view. Returns null unless the id is an exact
 * numeric person id that the member list itself carries under that same id.
 */
export function buildOfficialDocumentView(value, {
  people = null,
  committeeGraph = null,
  personVotes = null,
  geography = null,
  publishedMatters = null,
} = {}) {
  const id = normalizeOfficialId(value);
  const person = id ? people?.by_person_id?.[id] : null;
  const name = clean(person?.person_name, 160);
  if (!id || !person || !name || normalizeOfficialId(person.person_id) !== id) return null;

  const listDay = day(people?.retrieved_at);
  const seat = sittingTerm(person, listDay);
  const district = seat && OFFICIAL_COUNCIL_DISTRICT_RE.test(clean(seat.district, 4)) ? clean(seat.district, 4) : null;
  const terms = (Array.isArray(person.terms) ? person.terms : [])
    .map((term) => ({ start: day(term?.term_start), end: day(term?.term_end) }))
    .filter((term) => term.start && term.end)
    .sort((a, b) => b.start.localeCompare(a.start));

  const graphDay = day(committeeGraph?.generated_at);
  const coservice = buildCommitteeCoServiceView(committeeGraph || {}, id, {
    asOf: graphDay || null,
    people,
    limit: OFFICIAL_DOCUMENT_VISIBLE_COLLEAGUES,
  });
  const colleagues = coservice?.state === "matched" ? coservice.colleagues : [];
  const votes = recordedVotes(id, personVotes, publishedMatters);
  const namedVoteState = personVotes?.member_vote_states?.[id];
  const voteState = votes.total > 0
    ? "recorded"
    : namedVoteState === "no_recorded_vote"
      ? "no_recorded_vote"
      : personVotes?.source_health?.status === "unavailable"
        && personVotes?.source_health?.credential === "LEGISTAR_API_TOKEN"
        ? "unavailable"
        : "unstated";

  return {
    schema: OFFICIAL_DOCUMENT_SCHEMA,
    id,
    ref: `official:${id}`,
    name,
    canonical_href: officialDocumentPath(id),
    interactive_href: `${officialDocumentPath(id)}?tab=profile`,
    sitting: Boolean(seat),
    member_list_day: listDay || null,
    term: seat ? { start: day(seat.term_start), end: day(seat.term_end) } : null,
    latest_term: terms[0] || null,
    district: district ? {
      district,
      label: `Council District ${district}`,
      href: `/districts/council/${encodeURIComponent(district)}/digest/`,
      source_href: `https://council.nyc.gov/district-${encodeURIComponent(district)}/`,
    } : null,
    community_boards: district ? communityBoardsForCouncilDistrict(district, geography) : [],
    committees: currentCommittees(id, committeeGraph, graphDay),
    committee_day: graphDay || null,
    colleagues: colleagues.slice(0, OFFICIAL_DOCUMENT_VISIBLE_COLLEAGUES).map((colleague) => ({
      official_id: colleague.official_id,
      name: colleague.name,
      href: colleague.href,
      shared: colleague.shared_committees.map((row) => clean(row.name, 160)).filter(Boolean),
    })),
    colleague_count: colleagues.length,
    votes: votes.rows,
    vote_count: votes.total,
    vote_state: voteState,
    votes_day: day(personVotes?.retrieved_at) || null,
  };
}

function link(href, label, { kind, targetId, relation, id }) {
  return constellationLink({
    href,
    label,
    attributes: {
      "data-pivot-target-kind": kind,
      "data-pivot-target-id": targetId,
      "data-pivot-relation-label": relation,
      "data-pivot-source-kind": "official",
      "data-pivot-source-id": id,
    },
    escape: esc,
  });
}

const record = (main, meta = "") =>
  `<li class="node-record"><div class="node-record-main">${main}</div>${meta ? `<span class="muted node-muted">${meta}</span>` : ""}</li>`;

const more = (hidden, noun) => hidden > 0
  ? `<p class="muted node-muted">${hidden} more ${esc(noun)} on the interactive profile.</p>`
  : "";

export function renderOfficialDocument(view, { currentHref = "" } = {}) {
  if (!view?.id || !view?.name || view?.schema !== OFFICIAL_DOCUMENT_SCHEMA) return "";
  const id = view.id;

  const governanceRows = [];
  if (view.district) {
    governanceRows.push(record(
      `<strong>Council district:</strong> ${link(view.district.href, view.district.label, { kind: "district", targetId: view.district.district, relation: "represents", id })}`,
      officialSourceLink({ href: view.district.source_href, label: "Council district page", escape: esc }),
    ));
    const boards = view.community_boards.slice(0, OFFICIAL_DOCUMENT_VISIBLE_BOARDS);
    if (boards.length) {
      governanceRows.push(record(
        `<strong>Community boards that overlap this district:</strong> ${boards.map((board) => link(board.href, board.label, { kind: "community-board", targetId: board.board_id, relation: "district overlaps", id })).join(", ")}`,
        "Overlap is measured from the published district boundaries. A board can overlap more than one Council district.",
      ));
    }
  }
  const governanceSection = renderNodeSection({
    heading: "District and local governance",
    headingId: "official-governance",
    extraClass: "node-card civic-object-section",
    attrs: {
      "data-official-governance": "1",
      "data-council-district": view.district?.district || "",
      "data-community-board-count": view.district ? String(view.community_boards.length) : "",
    },
    body: governanceRows.length ? `<ul class="node-record-list">${governanceRows.join("")}</ul>` : "",
    exportClass: "object_members",
  });

  const committees = view.committees.slice(0, OFFICIAL_DOCUMENT_VISIBLE_COMMITTEES);
  const committeeSection = renderNodeSection({
    heading: "Committees",
    headingId: "official-committees",
    extraClass: "node-card civic-object-section",
    attrs: { "data-official-committees": String(view.committees.length) },
    body: committees.length
      ? `<p class="muted node-muted">Memberships recorded by the Council on ${esc(humanDateText(view.committee_day))}.</p><ul class="node-record-list">${committees.map((row) => record(
        link(row.href, row.name, { kind: "committee", targetId: row.committee_id, relation: "member of", id }),
        esc([row.roles.join(", "), row.since ? `since ${row.since}` : ""].filter(Boolean).join(" · ")),
      )).join("")}</ul>${more(view.committees.length - committees.length, "committees")}`
      : "",
    exportClass: "object_members",
  });

  const colleagueSection = renderNodeSection({
    heading: "Serves with",
    headingId: "official-coservice",
    extraClass: "node-card civic-object-section",
    attrs: { "data-official-coservice": String(view.colleague_count) },
    body: view.colleagues.length
      ? `<p class="muted node-muted">Members who sat on the same committee on ${esc(humanDateText(view.committee_day))}. Sharing a committee says nothing about how either member votes.</p><ul class="node-record-list">${view.colleagues.map((row) => record(
        link(row.href, row.name, { kind: "official", targetId: row.official_id, relation: "serves with", id }),
        esc(row.shared.slice(0, 3).join("; ") + (row.shared.length > 3 ? `; and ${row.shared.length - 3} more` : "")),
      )).join("")}</ul>${more(view.colleague_count - view.colleagues.length, "colleagues")}`
      : "",
    exportClass: "object_members",
  });

  const voteRows = view.votes.map((vote) => {
    const label = [vote.matter_file, vote.matter_title].filter(Boolean).join(" — ") || `Matter ${vote.matter_id}`;
    const main = vote.matter_href
      ? link(vote.matter_href, label, { kind: "matter", targetId: vote.matter_id, relation: "voted on", id })
      : esc(label);
    return `<li class="node-record" data-event-id="${esc(vote.event_id)}"><div class="node-record-main"><strong>${esc(vote.vote)}</strong> · ${main}</div><span class="muted node-muted">${esc([humanDateText(vote.event_date), vote.body, vote.action].filter(Boolean).join(" · "))}</span></li>`;
  }).join("");
  const votesBody = view.vote_count > 0
    ? `<p class="muted node-muted" data-official-votes-state="recorded">Showing ${view.votes.length} of ${view.vote_count} recorded roll-call votes in this collection${view.votes_day ? `, gathered ${esc(humanDateText(view.votes_day))}` : ""}. Each row is the Council's own published vote label.</p><ul class="node-record-list">${voteRows}</ul><p><a class="ui-constellation-link" id="official-skim" href="${esc(view.interactive_href)}#official-skim">See every recorded vote by meeting</a></p>`
    : view.vote_state === "no_recorded_vote"
      ? `<p data-official-votes-state="no_recorded_vote">This completed session collection holds no roll-call vote recorded under this member's ID. That is the publisher's record for this collection. It does not say how this member voted on items that were not taken by roll call.</p>`
      : view.vote_state === "unavailable"
        ? `<p data-official-votes-state="unavailable">Recorded roll-call votes are unavailable because the credential LEGISTAR_API_TOKEN was not accepted. The previous collection stays in place. This is not a count of votes.</p>`
        : `<p data-official-votes-state="unstated">This collection of Council roll calls holds no vote recorded under this member's ID. That is a limit of the collection. It does not say how, or whether, this member voted.</p>`;
  const votesSection = renderNodeSection({
    heading: "Roll-call votes",
    headingId: "official-votes",
    extraClass: "node-card civic-object-section",
    attrs: {
      "data-official-votes": String(view.vote_count),
      "data-official-votes-state": view.vote_state || "unstated",
    },
    body: votesBody,
    exportClass: "object_members",
  });

  const moreSection = renderNodeSection({
    heading: "More on the interactive profile",
    headingId: "official-more",
    extraClass: "node-card civic-object-section",
    body: `<ul class="node-record-list">${record(`<a class="ui-constellation-link" id="official-lobby" href="${esc(view.interactive_href)}#official-lobby">Lobbying filings that name this member</a>`)}${record(`<a class="ui-constellation-link" id="official-cfb" href="${esc(view.interactive_href)}#official-cfb">Campaign finance records</a>`)}</ul>`,
    exportClass: "object_actions",
  });

  const termLine = view.sitting && view.term
    ? `Current term ${view.term.start} to ${view.term.end}`
    : view.latest_term ? `Most recent term on record ${view.latest_term.start} to ${view.latest_term.end}` : "";
  const kicker = view.sitting
    ? `<a class="ui-constellation-link" href="/agencies/city-council/" data-role-relation="member_of">New York City Council</a> member${view.district ? ` · District ${esc(view.district.district)}` : ""}`
    : `<a class="ui-constellation-link" href="/agencies/city-council/" data-role-relation="member_of">New York City Council</a> member record`;
  const back = renderNodeBack({
    href: "/browse/people/",
    label: "Browse people and organizations",
    currentHref,
  });
  const description = view.sitting && view.district
    ? `New York City Council member for District ${view.district.district}: district, community boards, committees and recorded votes.`
    : "New York City Council member record: committees and recorded votes.";
  const canonical = `https://cityscroll.org${view.canonical_href}`;
  return gateNodePageRender(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(view.name)} · CityScroll</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}"><meta property="og:url" content="${esc(canonical)}">${renderCivicDocumentAssets("/")}</head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: "browse", surfaceClass: "official-document-mast" })}<main id="main" class="node-document official-document" data-node-document="1" data-civic-object-kind="official" data-official-id="${esc(id)}" data-official-sitting="${view.sitting ? "1" : "0"}" data-subject-ref="${esc(view.ref)}">${back}<header class="node-hero civic-object-hero"><p class="node-kicker civic-object-kicker">${kicker}</p><h1 class="rolename">${esc(view.name)}</h1>${termLine ? `<p class="node-muted">${esc(termLine)}</p>` : ""}</header>${governanceSection}${committeeSection}${colleagueSection}${votesSection}${moreSection}</main>${renderNodeFooter()}</body></html>`);
}
