/**
 * Assemble the community-board people artifact from the Open Data directory
 * and one roster capture per board. Identity stays board-scoped. A page that
 * is missing, a different layout, or fails TLS is unavailable and contributes
 * no people.
 */

import { communityBoardIdFromEvidence } from "./community_board_links.mjs";
import { publisherPersonIdFromName, buildCommunityBoardPeopleFromRosterCapture } from "./community_board_people_refresh.mjs";
import {
  NYC_GOV_BOARD_MEMBERS_LAYOUT,
  boardRoleFromTitle,
  committeeAssignment,
  committeeSlug,
  nycGovBoardMembersUrl,
  parseBrBoardMembersHtml,
  parseDiviTeamMembersHtml,
  parseNycGovBoardMembersHtml,
} from "./community_board_roster_nycgov.mjs";

export const COMMUNITY_BOARD_PEOPLE_DIRECTORY_COUNTS = Object.freeze({
  bronx: 12,
  brooklyn: 18,
  manhattan: 12,
  queens: 14,
  "staten-island": 3,
});

const BOROUGH_SLUG = Object.freeze({
  bronx: "bronx",
  brooklyn: "brooklyn",
  manhattan: "manhattan",
  queens: "queens",
  "staten island": "staten-island",
});

export function canonicalCommunityBoardIds() {
  const ids = [];
  for (const [borough, count] of Object.entries(COMMUNITY_BOARD_PEOPLE_DIRECTORY_COUNTS)) {
    for (let district = 1; district <= count; district += 1) {
      ids.push(`${borough}-cb-${String(district).padStart(2, "0")}`);
    }
  }
  return ids;
}

export function boardIdFromDirectoryRow(row) {
  const borough = String(row?.borough || "");
  const label = String(row?.community_board || "");
  return communityBoardIdFromEvidence(`${borough} ${label}`, { borough });
}

export function directoryWebsite(row) {
  const website = row?.cb_website;
  if (typeof website === "string") return website;
  if (website && typeof website.url === "string") return website.url;
  return null;
}

function relationship({
  boardId,
  personName,
  relation,
  role,
  observedOn,
  document,
  committeeRef = null,
}) {
  const publisherPersonId = publisherPersonIdFromName(personName);
  if (!publisherPersonId) return null;
  return {
    publisher_person_id: publisherPersonId,
    person_name: personName,
    relation,
    role,
    ...(committeeRef ? { committee_ref: committeeRef } : {}),
    relation_date: observedOn,
    valid_from: observedOn,
    source_document: document,
  };
}

function sourceDocument({ boardId, sourceUrl, observedOn, observedAt, contentSha256 = null }) {
  return {
    publisher_document_id: `${boardId}-board-members-${observedOn}`,
    document_url: sourceUrl,
    date: observedOn,
    observed_receipt: {
      status: "ok",
      observed_at: observedAt,
      ...(contentSha256 ? { content_sha256: contentSha256 } : {}),
    },
  };
}

function addCommitteeFacts(rows, { boardId, personName, lines, observedOn, document, publicMember }) {
  for (const line of lines) {
    const assignment = committeeAssignment(line);
    const slug = assignment ? committeeSlug(assignment.name) : null;
    if (!assignment || !slug) continue;
    const committeeRef = `community-board-committee:${boardId}:${slug}`;
    if (assignment.chairs) {
      const chair = relationship({
        boardId,
        personName,
        relation: "chairs",
        role: "committee_chair",
        observedOn,
        document,
        committeeRef,
      });
      if (chair) rows.push(chair);
    }
    const member = relationship({
      boardId,
      personName,
      relation: "member_of",
      role: publicMember ? "public_committee_member" : "committee_member",
      observedOn,
      document,
      committeeRef,
    });
    if (member) rows.push(member);
  }
}

export function relationshipsFromNycGovRoster({ boardId, parsed, sourceUrl, observedOn, observedAt, contentSha256 = null }) {
  const document = sourceDocument({ boardId, sourceUrl, observedOn, observedAt, contentSha256 });
  const rows = [];
  const seenMember = new Set();
  for (const person of parsed.officers || []) {
    const title = (person.roles || []).map(boardRoleFromTitle).find(Boolean) || null;
    if (title === "district_manager") {
      const staff = relationship({
        boardId, personName: person.name, relation: "staffed_by", role: "district_manager", observedOn, document,
      });
      if (staff) rows.push(staff);
      seenMember.add(person.name.toLowerCase());
      continue;
    }
    const role = title || "board_officer";
    const member = relationship({
      boardId,
      personName: person.name,
      relation: "member_of",
      role: role === "board_chair" ? "board_chair" : "board_officer",
      observedOn,
      document,
    });
    if (member) rows.push(member);
    if (role === "board_chair") {
      const chair = relationship({
        boardId,
        personName: person.name,
        relation: "chairs",
        role: "board_chair",
        observedOn,
        document,
      });
      if (chair) rows.push(chair);
    }
    seenMember.add(person.name.toLowerCase());
    addCommitteeFacts(rows, { boardId, personName: person.name, lines: person.roles, observedOn, document, publicMember: false });
  }
  for (const person of parsed.members || []) {
    const key = person.name.toLowerCase();
    if (!seenMember.has(key)) {
      const title = (person.roles || []).map(boardRoleFromTitle).find(Boolean);
      if (title === "district_manager") {
        const staff = relationship({
          boardId, personName: person.name, relation: "staffed_by", role: "district_manager", observedOn, document,
        });
        if (staff) rows.push(staff);
        seenMember.add(key);
        continue;
      }
      const role = title === "board_chair" ? "board_chair" : title === "board_officer" ? "board_officer" : "appointed_member";
      const member = relationship({
        boardId, personName: person.name, relation: "member_of", role, observedOn, document,
      });
      if (member) rows.push(member);
      if (role === "board_chair") {
        const chair = relationship({
          boardId, personName: person.name, relation: "chairs", role: "board_chair", observedOn, document,
        });
        if (chair) rows.push(chair);
      }
      seenMember.add(key);
    }
    addCommitteeFacts(rows, { boardId, personName: person.name, lines: person.roles, observedOn, document, publicMember: false });
  }
  for (const person of parsed.public_members || []) {
    addCommitteeFacts(rows, { boardId, personName: person.name, lines: person.roles, observedOn, document, publicMember: true });
  }
  return rows;
}

function unavailable(boardId, reason, sourceUrl, observedOn) {
  return {
    coverage_state: "unavailable",
    unavailable_reason: reason,
    layout: null,
    source_url: sourceUrl || null,
    observed_on: observedOn,
    relationships: [],
  };
}

function classifyTransportError(error) {
  const text = [
    error?.code,
    error?.cause?.code,
    error?.message,
    error?.cause?.message,
    error,
  ].filter(Boolean).join(" ").toLowerCase();
  if (/cert|tls|ssl|unable_to_verify|expired|err_tls/.test(text)) return "tls_failure";
  return "fetch_failed";
}

/**
 * `pages` is a map of board id to `{ url, status, html, error }`.
 * `wordpressCaptures` is a map of board id to `{ html, sourceUrl, contentSha256 }`
 * for the reviewed WordPress roster family.
 */
export function buildCommunityBoardPeopleDirectory({
  directoryRows = [],
  pages = {},
  wordpressCaptures = {},
  observedAt,
} = {}) {
  const observedInstant = String(observedAt || "");
  if (!/^\d{4}-\d{2}-\d{2}T/.test(observedInstant)) {
    throw new Error("buildCommunityBoardPeopleDirectory requires an ISO observedAt");
  }
  const observedOn = observedInstant.slice(0, 10);
  const directoryById = new Map();
  for (const row of directoryRows) {
    const boardId = boardIdFromDirectoryRow(row);
    if (boardId) directoryById.set(boardId, row);
  }
  const boards = {};
  for (const boardId of canonicalCommunityBoardIds()) {
    const directory = directoryById.get(boardId) || null;
    const website = directory ? directoryWebsite(directory) : null;
    const wordpress = wordpressCaptures[boardId];
    if (wordpress?.html) {
      const artifact = buildCommunityBoardPeopleFromRosterCapture({
        html: wordpress.html,
        sourceUrl: wordpress.sourceUrl,
        observedAt: observedInstant,
        contentSha256: wordpress.contentSha256 || null,
        boardId,
      });
      boards[boardId] = {
        coverage_state: "measured",
        unavailable_reason: null,
        layout: "cbsix-wordpress",
        source_url: wordpress.sourceUrl,
        observed_on: observedOn,
        relationships: artifact.boards[boardId].relationships,
      };
      continue;
    }
    if (!directory) {
      boards[boardId] = {
        coverage_state: "not_yet_joined",
        unavailable_reason: null,
        layout: null,
        source_url: null,
        observed_on: observedOn,
        relationships: [],
      };
      continue;
    }
    const page = pages[boardId];
    const membersUrl = nycGovBoardMembersUrl(website);
    const sourceUrl = page?.url || membersUrl || website;
    if (!page) {
      // No directory website means there is no members page to read. That is
      // a missing page, not a layout we looked at and rejected.
      const reason = website ? (membersUrl ? "not_fetched" : "different_layout") : "page_missing";
      boards[boardId] = unavailable(boardId, reason, sourceUrl, observedOn);
      continue;
    }
    if (page.error) {
      boards[boardId] = unavailable(boardId, classifyTransportError(page.error), sourceUrl, observedOn);
      continue;
    }
    if (page.status === 404 || page.status === 410) {
      boards[boardId] = unavailable(boardId, "page_missing", sourceUrl, observedOn);
      continue;
    }
    if (page.status && page.status !== 200) {
      boards[boardId] = unavailable(boardId, "fetch_failed", sourceUrl, observedOn);
      continue;
    }
    const parsed = parseNycGovBoardMembersHtml(page.html)
      || parseBrBoardMembersHtml(page.html)
      || parseDiviTeamMembersHtml(page.html);
    if (!parsed) {
      boards[boardId] = unavailable(boardId, "different_layout", sourceUrl, observedOn);
      continue;
    }
    const relationships = relationshipsFromNycGovRoster({
      boardId,
      parsed,
      sourceUrl,
      observedOn,
      observedAt: observedInstant,
      contentSha256: page.contentSha256 || null,
    });
    if (!relationships.length) {
      boards[boardId] = unavailable(boardId, "different_layout", sourceUrl, observedOn);
      continue;
    }
    boards[boardId] = {
      coverage_state: "measured",
      unavailable_reason: null,
      layout: parsed.layout || NYC_GOV_BOARD_MEMBERS_LAYOUT,
      source_url: sourceUrl,
      observed_on: observedOn,
      relationships,
    };
  }
  const measured = Object.values(boards).filter((board) => board.coverage_state === "measured");
  const unavailableRows = Object.values(boards).filter((board) => board.coverage_state === "unavailable");
  return {
    schema: "cityscroll.community_board_people.v1",
    observed_on: observedOn,
    policy: {
      identity: "community-board-person:{board_id}:{publisher_person_id|reviewed_local_id}",
      same_name_never_merges_identity: true,
      council_official_identity_never_inferred: true,
      roles_are_temporal_and_separate: true,
    },
    coverage: {
      boards_in_directory: canonicalCommunityBoardIds().length,
      boards_with_people: measured.length,
      boards_unavailable: unavailableRows.length,
      boards_not_yet_joined: Object.values(boards).filter((board) => board.coverage_state === "not_yet_joined").length,
    },
    boards,
  };
}
