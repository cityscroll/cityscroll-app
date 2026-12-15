/**
 * M/WBE participation state on every open-solicitation row.
 *
 * Adds no rule. The three facts come from the functions the notice page already uses:
 *   published  extractSection6129 over the notice body (site/solicitation_procurement_method.mjs)
 *   register   resolveLegalCategory + participationRequirement, through mwbeRequirementState
 *   state      mwbeRequirementState (site/mwbe_requirement_state.mjs), its closed set of reader states
 *
 * The register can rule a requirement out. It never says goals are required: without an
 * exemption on the available facts its answer is "not_ruled_out".
 *
 * Wire shape. Register facts repeat across rows (one per category and answer), so the list
 * header carries each distinct fact once in `participation.register` and a row points at it by
 * index. The only field left out of a shared fact is `requirement.as_of`, which is the row's
 * own `start_date` day. `expandOpenNoticeParticipation` puts the two back together.
 *
 * A row whose notice text was not read has state null and says why in `not_derived`. Its
 * register fact is still published, because that fact needs the category and date only.
 * Absence of text is not absence of a goal.
 */

import {
  MWBE_READER_STATES,
  MWBE_REQUIREMENT_STATE_SCHEMA,
  PARTICIPATION_NOT_RULED_OUT_STATES,
  mwbeRequirementState,
} from "../../site/mwbe_requirement_state.mjs";
import { isoDate } from "../../site/procurement_legal_category.mjs";
import {
  extractSection6129,
  solicitationNoticeBody,
} from "../../site/solicitation_procurement_method.mjs";
import {
  NOTICE_TEXT_FIELDS,
  OPEN_NOTICE_WORK_SITE_SOURCE,
  removeContactDetails,
} from "../../site/open_notice_work_site.mjs";

export const OPEN_NOTICE_PARTICIPATION_SCHEMA = "cityscroll.open_notice_participation.v1";

/** Why a row has no state: its notice text was not read. A row with a state carries no reason. */
export const OPEN_NOTICE_PARTICIPATION_NOT_DERIVED = Object.freeze({
  NOTICE_TEXT_MISSING: "notice_text_missing",
  TEXT_UNAVAILABLE: "text_unavailable",
});

export const OPEN_NOTICE_PARTICIPATION_RULE = [
  "Each open solicitation carries three separate facts.",
  "Published: whether the notice body cites Administrative Code section 6-129, the goal percent when the notice states one beside that citation, and the notice's own words.",
  "Register: what the procurement legal register says for the notice's category on its start date, with rule ids, citations and review status.",
  "The register can rule a participation requirement out. It never says goals are required: with no exemption on the available facts its answer is not_ruled_out.",
  "State: the combined reader state.",
  "A goal stated without the section citation is not counted as a cited goal, separate percentages are never combined, and no citation is supplied for a notice that does not give one.",
  "When the notice text was not read the state is null and not_derived gives the reason. Nothing is guessed.",
].join(" ");

/** Notice fields the published fact is read from, in reading order (the title is not a body field). */
export const OPEN_NOTICE_PARTICIPATION_TEXT_FIELDS = Object.freeze(
  NOTICE_TEXT_FIELDS.filter((field) => field !== "short_title"),
);

function emptyCounts(names) {
  return Object.fromEntries(names.map((name) => [name, 0]));
}

/** A register fact without the row's own date, in plain JSON. */
function sharedRegisterFact(register) {
  const { as_of: _rowDate, ...requirement } = register.requirement;
  return JSON.parse(JSON.stringify({ ...register, requirement }));
}

function publishedFact(published, section6129, textRow) {
  if (!published.goal_cited) return { goal_cited: false };
  return {
    ...published,
    // Fields whose own text carries the citation. The fact itself is read from the whole body.
    source_fields: OPEN_NOTICE_PARTICIPATION_TEXT_FIELDS.filter(
      (field) => extractSection6129(solicitationNoticeBody({ [field]: textRow[field] })) !== null,
    ),
    quote: removeContactDetails(section6129.evidence),
  };
}

/**
 * Attach `participation` to each open notice and describe the whole list.
 * A failed text read still publishes every notice, each with state null and `not_derived: "text_unavailable"`.
 *
 * @param {object[]} notices published open-solicitation rows (category_description, start_date)
 * @param {{ textRows?: object[]|null, unavailableReason?: string|null, asOf: string, observedAt?: string|null, sourceUrl?: string|null }} options
 */
export function attachOpenNoticeParticipation(notices, options = {}) {
  const { textRows = null, unavailableReason = null, asOf, observedAt = null, sourceUrl = null } = options;
  const unavailable = Boolean(unavailableReason) || !Array.isArray(textRows);
  const byId = new Map((Array.isArray(textRows) ? textRows : []).map((row) => [String(row?.request_id || ""), row]));
  const register = [];
  const registerIndex = new Map();
  const byState = emptyCounts(Object.values(MWBE_READER_STATES));
  const notDerivedByReason = emptyCounts(Object.values(OPEN_NOTICE_PARTICIPATION_NOT_DERIVED));

  const published = (Array.isArray(notices) ? notices : []).map((notice) => {
    const textRow = unavailable ? null : byId.get(String(notice?.request_id || "")) || null;
    const notDerived = unavailable
      ? OPEN_NOTICE_PARTICIPATION_NOT_DERIVED.TEXT_UNAVAILABLE
      : textRow
        ? null
        : OPEN_NOTICE_PARTICIPATION_NOT_DERIVED.NOTICE_TEXT_MISSING;
    const section6129 = textRow ? extractSection6129(solicitationNoticeBody(textRow)) : null;
    const full = mwbeRequirementState({ section_6_129: section6129, row: notice });

    const fact = sharedRegisterFact(full.register);
    const key = JSON.stringify(fact);
    if (!registerIndex.has(key)) {
      registerIndex.set(key, register.length);
      register.push(fact);
    }
    if (notDerived) notDerivedByReason[notDerived] += 1;
    else byState[full.state] += 1;
    return {
      ...notice,
      participation: notDerived
        ? { state: null, not_derived: notDerived, published: null, register: registerIndex.get(key) }
        : {
          state: full.state,
          published: publishedFact(full.published, section6129, textRow),
          register: registerIndex.get(key),
        },
    };
  });

  const participation = {
    schema: OPEN_NOTICE_PARTICIPATION_SCHEMA,
    state_schema: MWBE_REQUIREMENT_STATE_SCHEMA,
    state: unavailable ? "unavailable" : "measured",
    unavailable_reason: unavailable ? (unavailableReason || OPEN_NOTICE_PARTICIPATION_NOT_DERIVED.TEXT_UNAVAILABLE) : null,
    rule: OPEN_NOTICE_PARTICIPATION_RULE,
    source: OPEN_NOTICE_WORK_SITE_SOURCE,
    source_url: sourceUrl,
    text_fields: [...OPEN_NOTICE_PARTICIPATION_TEXT_FIELDS],
    as_of: asOf,
    observed_at: observedAt,
    reader_states: Object.values(MWBE_READER_STATES),
    open_notices: published.length,
    by_state: byState,
    state_not_derived: Object.values(notDerivedByReason).reduce((total, n) => total + n, 0),
    state_not_derived_by_reason: notDerivedByReason,
    register_as_of_field: "start_date",
    register,
  };
  return { notices: published, participation };
}

/**
 * The full requirement-state object for one row: the row's own facts joined to the shared
 * register fact it points at, with `requirement.as_of` restored from the row's start date.
 * `published` and `state` are null when the notice text was not read.
 *
 * @param {object} participation the list header block
 * @param {object} row one notice carrying `participation` and `start_date`
 */
export function expandOpenNoticeParticipation(participation, row) {
  const own = row?.participation;
  const fact = Array.isArray(participation?.register) ? participation.register[own?.register] : undefined;
  if (!own || !fact) {
    throw new Error(`open notice participation: ${row?.request_id ?? "row"} points at no register fact`);
  }
  const published = own.published
    ? {
      goal_cited: Boolean(own.published.goal_cited),
      goal_percent: own.published.goal_percent ?? null,
      source: own.published.source ?? null,
    }
    : null;
  return {
    schema: participation.state_schema,
    published,
    register: {
      ...fact,
      requirement: { ...fact.requirement, as_of: isoDate(row[participation.register_as_of_field]) },
    },
    state: own.state,
    participation_not_ruled_out: own.state === null ? null : PARTICIPATION_NOT_RULED_OUT_STATES.includes(own.state),
    not_derived: own.not_derived ?? null,
    quote: own.published?.quote ?? null,
    source_fields: own.published?.source_fields ?? [],
  };
}
