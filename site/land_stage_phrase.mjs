// Plain phrases for a land-use list row.
//
// One table covers the publisher's public-status values and the milestone
// wording after an action-code prefix ("EAS - Community Board Referral").
// A code that is not in the table is shown in the publisher's own wording.
// Nothing here invents a stage the source did not publish.

// Prefixed: the task-page classic-script reconstruction flattens this module
// into one scope with other helpers that already bind BOROUGHS and clean.
const LAND_LIST_BOROUGHS = new Set(["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island"]);

const landListClean = (value, max = 200) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

/** Publisher public_status (lowercase) → the words on the row. */
export const LAND_STATUS_PHRASES = Object.freeze({
  "in public review": "In public review",
  filed: "Filed",
  noticed: "Noticed",
  completed: "Completed",
});

/**
 * Milestone text, or the words after an action-code prefix, → a plain phrase.
 * Keys are lowercase. The prefix itself (EAS, ZM, Ad-hoc) is not a stage.
 */
export const LAND_MILESTONE_PHRASES = Object.freeze({
  "community board referral": "at the community board",
  "community board review": "at the community board",
  "borough president referral": "at the borough president",
  "borough president review": "at the borough president",
  "city council review": "at the City Council",
  "review session - pre-hearing review / post referral": "City Planning Commission review session, before the hearing",
  "review session - certified / referred": "certified and referred",
  "review session - post hearing follow-up / future votes": "City Planning Commission review session, after the hearing",
  "headquarters - pre-hearing review / post referral": "headquarters review, before the hearing",
  "cpc review of modification scope": "City Planning Commission review of the modification scope",
  "cpc public meeting - public hearing": "City Planning Commission public hearing",
  "review filed land use application": "reviewing the filed application",
  "prepare filed land use application": "preparing the filed application",
  "review draft land use application": "reviewing the draft application",
  "prepare draft land use application": "preparing the draft application",
  "prepare filed land use fee payment": "preparing the land use fee payment",
  "final letter sent": "final letter sent",
  "project readiness": "project readiness",
  "project completed": "project completed",
  "request for appeals board review": "request for appeals board review",
  "environmental assessment statement filed": "environmental assessment statement filed",
  "environmental impact statement public scoping meeting": "environmental impact statement public scoping meeting",
  "application reviewed at city planning commission review session": "reviewed at a City Planning Commission review session",
  certified: "Certified",
});

const LAND_LIST_PROCEDURE_GLOSS = Object.freeze({
  ULURP: "Uniform Land Use Review Procedure",
  ELURP: "Expedited Land Use Review Procedure",
  "Non-ULURP": "Non-ULURP review",
});

const LAND_LIST_ACTION_PREFIX = /^(?:[A-Z]{1,4}|Ad-hoc|\d+)\s+-\s+([\s\S]+)$/i;

function landPhraseLookup(table, value) {
  const key = landListClean(value).toLowerCase();
  if (!key || !Object.hasOwn(table, key)) return "";
  return table[key];
}

/** Community district code → "Community Board 3". An unrecognized code is omitted. */
export function landCommunityBoardLabel(row = {}) {
  const raw = landListClean(row.community_district, 12).toUpperCase();
  const coded = raw.match(/^([KMQRX])(\d{1,2})$/);
  const plain = raw.match(/^(\d{1,2})$/);
  const number = Number((coded || plain)?.[coded ? 2 : 1]);
  if (!Number.isInteger(number) || number < 1 || number > 18) return "";
  return `Community Board ${number}`;
}

/** Council district number → "Council District 5". A code is omitted. */
export function landCouncilDistrictLabel(row = {}) {
  const raw = landListClean(row.cc_district, 8);
  if (!/^\d{1,2}$/.test(raw)) return "";
  const number = Number(raw);
  if (number < 1 || number > 51) return "";
  return `Council District ${number}`;
}

function landMilestonePhrase(milestone) {
  const raw = landListClean(milestone);
  if (!raw) return "";
  const direct = landPhraseLookup(LAND_MILESTONE_PHRASES, raw);
  if (direct) return direct;
  const tail = raw.match(LAND_LIST_ACTION_PREFIX);
  if (tail) {
    const fromTail = landPhraseLookup(LAND_MILESTONE_PHRASES, tail[1]);
    if (fromTail) return fromTail;
  }
  return raw;
}

/**
 * Status and milestone as one phrase. A code missing from the table is the
 * publisher's own text, unchanged.
 */
export function landStagePhrase(row = {}) {
  const statusRaw = landListClean(row.public_status, 80);
  const status = landPhraseLookup(LAND_STATUS_PHRASES, statusRaw) || statusRaw;
  const milestone = landMilestonePhrase(row.current_milestone);
  if (status && milestone) {
    if (status.toLowerCase() === milestone.toLowerCase()) return status;
    return `${status}, ${milestone}`;
  }
  return status || milestone || "";
}

export function landProcedureLabel(row = {}) {
  const raw = landListClean(row.ulurp_non, 20);
  if (raw === "ULURP" || raw === "ELURP" || raw === "Non-ULURP") {
    return { text: raw, gloss: LAND_LIST_PROCEDURE_GLOSS[raw] };
  }
  return null;
}

/** Facts for the shared record card, place and stage first. No applicant name. */
export function landListFacts(row = {}) {
  const facts = [];
  const borough = landListClean(row.borough, 40);
  if (LAND_LIST_BOROUGHS.has(borough)) facts.push(borough);
  const board = landCommunityBoardLabel(row);
  if (board) facts.push(board);
  const council = landCouncilDistrictLabel(row);
  if (council) facts.push(council);
  const stage = landStagePhrase(row);
  if (stage) facts.push(stage);
  const procedure = landProcedureLabel(row);
  if (procedure) {
    facts.push({
      text: procedure.text,
      className: "record-card-procedure",
      attributes: ` title="${procedure.gloss}"`,
    });
  }
  if (String(row.mih_flag).toLowerCase() === "true") facts.push("MIH");
  return facts;
}
