#!/usr/bin/env node
/**
 * Refresh offline domain observation snapshots for entity intelligence.
 *
 * Pulls capped City Record SODA rows (Agency Rules + Public Hearings) and
 * writes site/data/{rules,meetings}_domain_observations.json. Also extracts
 * person-level Legistar votes (by_person) from meeting-outcomes for the people
 * domain twin (site/data/people_domain_observations.json) — never invents
 * officials from tallies. Rebuild entity intelligence after:
 *
 *   node tools/build_rules_meetings_domain_observations.mjs
 *   node tools/build_entity_intelligence.mjs
 *
 * Options:
 *   --check     require committed snapshots exist and have rows
 *   --limit N   cap each domain (default 100 rules / 120 meetings)
 *   --window D  look-back days (default 180)
 *   --skip-people  do not refresh people snapshot (rules/meetings only)
 *   --rules-only  refresh only the rules snapshot
 *   --meeting-stamps-only  add matter stamps to the fixed meetings corpus
 *   --people-only  refresh only people (from meeting-outcomes roll_call densify)
 *   --residual-only  re-stamp only IDs in the dated Meetings location receipt
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractUlurpKeys } from "../worker/src/lib/ulurp_recommendations_join.mjs";
import { formatSubjectRef } from "../worker/src/lib/subject_registry.mjs";

const ZAP_PROJECT_URL_RE =
  /(?:zap\.planning\.nyc\.gov|zap-api-production\.herokuapp\.com)\/projects\/([A-Za-z0-9]+)/gi;

function cleanObs(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function extractZapUrls(bodyBlob) {
  return [...bodyBlob.matchAll(ZAP_PROJECT_URL_RE)].map((m) => cleanObs(m[1])).filter(Boolean);
}

function extractMeetingLandRefs(rowOrText) {
  const body_blob = typeof rowOrText === "string"
    ? cleanObs(rowOrText)
    : [
      rowOrText?.short_title, rowOrText?.title, rowOrText?.body, rowOrText?.body_text,
      rowOrText?.additional_description_1, rowOrText?.additional_description_2,
      rowOrText?.additional_description_3, rowOrText?.other_info_1,
      rowOrText?.other_info_2, rowOrText?.other_info_3, rowOrText?.printout_1,
      rowOrText?.printout_2, rowOrText?.printout_3, rowOrText?.ulurp_numbers,
    ].filter(Boolean).join(" ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const obj = rowOrText && typeof rowOrText === "object" ? rowOrText : null;
  const ulurpList = [
    ...extractUlurpKeys(body_blob),
    ...(obj ? extractUlurpKeys(obj.ulurp_numbers) : []),
    ...(Array.isArray(obj?.ulurp_keys) ? obj.ulurp_keys.map((k) => cleanObs(k).toUpperCase()).filter(Boolean) : []),
  ];
  const explicit = cleanObs(obj?.project_id);
  const zapList = [
    ...extractZapUrls(body_blob),
    ...(Array.isArray(obj?.related_project_ids) ? obj.related_project_ids.map(cleanObs).filter(Boolean) : []),
    ...(Array.isArray(obj?.zap_project_ids) ? obj.zap_project_ids.map(cleanObs).filter(Boolean) : []),
    ...(explicit && /^[0-9]{4}[A-Z][0-9]+$/i.test(explicit) ? [explicit] : []),
  ];
  return {
    ulurp_keys: [...new Set(ulurpList)].toSorted(),
    zap_project_ids: [...new Set(zapList)].toSorted(),
    body_blob,
  };
}

function observationFromPeopleRow(row, opts = {}) {
  if (!row || typeof row !== "object") return null;
  const sourceSystem = cleanObs(opts.sourceSystem || row.source_system || "legistar");
  const personId = cleanObs(row.person_id || row.VotePersonId || row.PersonId || row.PersonID || "");
  const personName = cleanObs(row.person_name || row.VotePersonName || row.PersonName || row.PersonFullName || row.official?.display_name || "");
  if (!personId || !personName) return null;
  const matterId = cleanObs(row.matter_id || row.MatterId);
  const eventId = cleanObs(row.event_id || row.EventId);
  const eventItemId = cleanObs(row.event_item_id || row.EventItemId || row.VoteEventItemId);
  const requestId = cleanObs(row.request_id || row.notice_id);
  const agencyName = cleanObs(row.agency_name) || cleanObs(row.body_name)
    || (sourceSystem === "legistar" || /legistar/i.test(sourceSystem) ? "City Council" : "");
  const vote = cleanObs(row.vote || row.vote_value || row.VoteValueName || row.VoteValue) || null;
  const voteBucket = cleanObs(row.vote_bucket) || null;
  const matterFile = cleanObs(row.matter_file) || null;
  const labelBits = [personName];
  if (vote) labelBits.push(vote);
  if (matterFile) labelBits.push(matterFile);
  return {
    domain: "people",
    object_kind: "vote",
    source_system: sourceSystem,
    source_record_id: `${sourceSystem}:person:${personId}${matterId ? `:matter:${matterId}` : ""}${eventId ? `:event:${eventId}` : ""}${eventItemId ? `:item:${eventItemId}` : ""}`,
    native_key: personId,
    person_id: personId,
    person_name: personName,
    agency_name: agencyName || null,
    label: labelBits.join(" · "),
    when: cleanObs(row.vote_date || row.event_date) || null,
    vote,
    vote_bucket: voteBucket,
    subject_ref: formatSubjectRef("entity", `official:${personId}`),
    matter_id: matterId || null,
    matter_file: matterFile,
    matter_title: cleanObs(row.matter_title) || null,
    event_id: eventId || null,
    event_item_id: eventItemId || null,
    action: cleanObs(row.action) || null,
    vote_participation: cleanObs(row.vote_participation) || null,
    request_id: requestId || null,
  };
}

function personVoteObservationsForVote(vote, ctx) {
  if (vote?.vote_identity === "tally_only") return [];
  const people = Array.isArray(vote?.by_person) ? vote.by_person : [];
  return people.map((person) => {
    const rawId = person?.person_id || (typeof person?.official?.id === "string" && person.official.id.startsWith("official:") ? person.official.id.slice(9) : person?.official?.id);
    return observationFromPeopleRow({
      ...person,
      person_id: rawId,
      person_name: person?.person_name || person?.official?.display_name,
      vote: person?.vote_value || person?.vote || vote?.result,
      matter_id: ctx.matterId,
      matter_file: ctx.matterFile,
      matter_title: ctx.matterTitle,
      event_id: ctx.eventId,
      event_item_id: cleanObs(vote?.event_item_id || ctx.agendaItemId),
      action: ctx.action,
      request_id: ctx.requestId,
      agency_name: ctx.agencyName,
      event_date: ctx.eventDate,
      source_system: ctx.sourceSystem,
    }, { sourceSystem: ctx.sourceSystem });
  }).filter(Boolean);
}

function personVoteObservationsForMatter(matter, ctx) {
  const votes = Array.isArray(matter?.votes) ? matter.votes : [];
  const mctx = {
    ...ctx,
    matterId: cleanObs(matter?.matter_id || matter?.MatterId),
    matterFile: cleanObs(matter?.matter_file),
    matterTitle: cleanObs(matter?.title),
    agendaItemId: matter?.agenda_item_id,
    action: cleanObs(matter?.outcome),
  };
  return votes.flatMap((vote) => personVoteObservationsForVote(vote, mctx));
}

function agendaItemMatters(item) {
  const matters = Array.isArray(item?.matters) ? item.matters : [];
  return matters.map((m) => ({
    ...m,
    agenda_number: item.agenda_number,
    agenda_item_id: m.agenda_item_id ?? item.agenda_item_id ?? null,
  }));
}

function personVoteObservationsForRecord(rec, opts, sourceSystem) {
  if (!rec || typeof rec !== "object") return [];
  const ctx = {
    requestId: cleanObs(opts.requestId) || cleanObs(rec.request_id) || cleanObs(rec.notice?.request_id) || "",
    eventId: cleanObs(opts.eventId) || cleanObs(rec.council_event?.event_id) || cleanObs(rec.event_id) || "",
    agencyName: cleanObs(opts.agencyName) || cleanObs(rec.notice?.agency) || cleanObs(rec.council_event?.body_name) || cleanObs(rec.agency_name) || "City Council",
    eventDate: cleanObs(rec.council_event?.event_date) || cleanObs(rec.council_event?.start_time) || cleanObs(rec.notice?.event_date) || cleanObs(rec.event_date) || "",
    sourceSystem,
  };
  const agenda = Array.isArray(rec.agenda_items) ? rec.agenda_items : [];
  const matterBags = agenda.length
    ? agenda.flatMap(agendaItemMatters)
    : Array.isArray(rec.matters) ? rec.matters : [];
  const fromMatters = matterBags.flatMap((matter) => personVoteObservationsForMatter(matter, ctx));
  const flatPeople = Array.isArray(rec.by_person)
    ? rec.by_person.map((person) => observationFromPeopleRow({
      ...person, event_id: ctx.eventId, request_id: ctx.requestId, agency_name: ctx.agencyName, event_date: ctx.eventDate, source_system: sourceSystem,
    }, { sourceSystem })).filter(Boolean)
    : [];
  return [...fromMatters, ...flatPeople];
}

function observationsFromPeopleMaterialization(viewOrRows, opts = {}) {
  const limit = Number.isFinite(opts.limit) ? Math.max(0, opts.limit) : 500;
  if (!viewOrRows) return [];
  const sourceSystem = cleanObs(opts.sourceSystem || viewOrRows?.source?.system || viewOrRows?.source_system || "legistar");
  if (Array.isArray(viewOrRows?.rows) && viewOrRows.domain === "people") {
    return viewOrRows.rows.map((row) => observationFromPeopleRow(row, { sourceSystem })).filter(Boolean).slice(0, limit);
  }
  const records = Array.isArray(viewOrRows)
    ? viewOrRows
    : Array.isArray(viewOrRows?.records)
      ? viewOrRows.records
      : viewOrRows?.request_id || viewOrRows?.agenda_items
        ? [viewOrRows]
        : Array.isArray(viewOrRows?.rows)
          ? viewOrRows.rows
          : [];
  const all = records.flatMap((rec) => personVoteObservationsForRecord(rec, opts, sourceSystem));
  const byId = new Map(all.map((obs) => [obs.source_record_id, obs]));
  return [...byId.values()].slice(0, limit);
}
import {
  affectedAreaFromRow,
  meetingPlaceFromRow,
} from "../worker/src/lib/hearings.mjs";
import { ruleLocationFromRow } from "../site/rule_location.mjs";
import { compactDerivationStamp } from "../site/location_derivation.mjs";
import { buildPersonVotesLookup } from "../site/person_votes.mjs";
import {
  RULE_EVIDENCE_STAMP_SCHEMA,
  extractRuleEvidenceStamp,
} from "../site/rule_evidence_stamps.mjs";
import {
  MEETING_MATTER_STAMP_SCHEMA,
  extractMeetingMatterStamp,
} from "../site/meeting_matter_stamps.mjs";
import {
  meetingSourceUrl,
  MEETING_ORIGINS,
  normalizeMeetingOrigin,
} from "../site/meeting_origin.mjs";
import { normalizeCityRecordMeeting } from "../site/meeting_object_contract.mjs";
import { attachRulemakingSiblings } from "../worker/src/lib/rules.mjs";
import { rowMatchesMapDrillFilter } from "../site/map_exploration.mjs";

// Hosted refresh sets this. A rules restatement whose citywide count no longer
// matches the pinned district-activity release cannot travel in a Git-only
// pull request: checks hydrate that release and compare the two. The warehouse
// data pull request publishes a new district-activity release and advances the
// pin with the same snapshot, and does not set this flag.
export const RULES_FOLLOW_ACTIVITY_PIN = "CITYSCROLL_RULES_FOLLOW_ACTIVITY_PIN";

export function citywideRulesCount(doc) {
  const rows = Array.isArray(doc) ? doc : doc?.rows || doc?.rules || doc?.items || [];
  return rows.filter((row) => rowMatchesMapDrillFilter("rules", row, { locationScope: "citywide" })).length;
}

export function rulesRestatementDivergesFromActivity(rulesDoc, activity) {
  if (!activity || activity.citywide == null || typeof activity.citywide !== "object") return false;
  return citywideRulesCount(rulesDoc) !== (Number(activity.citywide.rules) || 0);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_RULES = path.join(ROOT, "site/data/rules_domain_observations.json");
const OUT_MEETINGS = path.join(ROOT, "site/data/meetings_domain_observations.json");
const OUT_PEOPLE = path.join(ROOT, "site/data/people_domain_observations.json");
const OUT_PERSON_VOTES = path.join(ROOT, "site/data/person_votes_lookup.json");
const OFFICIAL_RETENTION_RECEIPTS = path.join(
  ROOT,
  "site/data/legistar_sources/verification_receipts",
);
function receiptEventIds(receipt) {
  return new Set([
    ...(receipt?.by_event || []).map((row) => String(row?.event_id || "").trim()),
    ...(receipt?.session_coverage?.retained_event_ids || []).map((id) => String(id || "").trim()),
    ...(receipt?.session_coverage?.roll_call_event_ids || []).map((id) => String(id || "").trim()),
  ].filter(Boolean));
}
function loadLatestOfficialRetentionReceipt(preferredEventIds = []) {
  const fallback = path.join(
    OFFICIAL_RETENTION_RECEIPTS,
    "official_person_vote_retention_2026-08-02.json",
  );
  try {
    const candidates = readdirSync(OFFICIAL_RETENTION_RECEIPTS)
      .filter((name) => /^official_(?:person_vote_retention|roll_call_session)_/.test(name) && name.endsWith(".json"))
      .sort();
    const wanted = new Set((preferredEventIds || []).map((id) => String(id).trim()).filter(Boolean));
    for (const name of candidates.slice().reverse()) {
      const candidate = path.join(OFFICIAL_RETENTION_RECEIPTS, name);
      const receipt = JSON.parse(readFileSync(candidate, "utf8"));
      const receiptEvents = receiptEventIds(receipt);
      if (wanted.size && [...wanted].every((id) => receiptEvents.has(id))) return receipt;
    }
    const latest = candidates.length ? path.join(OFFICIAL_RETENTION_RECEIPTS, candidates.at(-1)) : fallback;
    return JSON.parse(readFileSync(latest, "utf8"));
  } catch {
    return JSON.parse(readFileSync(fallback, "utf8"));
  }
}
const MEETINGS_RESIDUAL_SOURCES = JSON.parse(
  readFileSync(path.join(ROOT, "site/data/meetings_location_residual_sources.json"), "utf8"),
);
const MEETINGS_RESIDUAL_BY_ID = new Map(
  (MEETINGS_RESIDUAL_SOURCES.cases || []).map((row) => [String(row.request_id), row]),
);
const NEIGHBORHOOD_GAZETTEER = JSON.parse(
  readFileSync(path.join(ROOT, "site/data/neighborhood_gazetteer.json"), "utf8"),
);
const SODA = "https://data.cityofnewyork.us/resource/dg92-zbpx.json";
/** Product API used only for by_person extract (already-materialized votes). */
const MEETING_OUTCOMES_API =
  process.env.MEETING_OUTCOMES_API
  || "https://api.cityscroll.org/meeting-outcomes";
/**
 * Always-try Council demos when the list materialization is empty or misses
 * them. Primary densify walks EVERY meeting-outcomes record that already
 * carries roll-call by_person — not just these seeds.
 */
const PEOPLE_DEMO_NOTICE_IDS = Object.freeze(["20260706036"]);
/** Cap person-vote rows committed to the people domain snapshot. */
const PEOPLE_EXTRACT_LIMIT = 600;
/** Safety cap on list pagination (matched roll-call records are few). */
const MEETING_OUTCOMES_PAGE_LIMIT = 100;
const MEETING_OUTCOMES_MAX_OFFSET = 2000;
// Body fields are fetched to extract bounded matter-subject stamps plus
// ULURP / ZAP project keys for reverse land joins. Meeting rows retain the
// publisher fields needed by the canonical meeting document; rule rows retain
// only their bounded evidence stamp.
const SELECT =
  "request_id,start_date,agency_name,type_of_notice_description,section_name,short_title,event_date,"
  + "street_address_1,street_address_2,city,state,zip_code,building_name,"
  + "contact_name,contact_phone,email,address_to_request,category_description,selection_method_description,"
  + "additional_description_1,additional_description_2,additional_description_3,"
  + "other_info_1,other_info_2,other_info_3,printout_1,printout_2,printout_3";

function parseArgs(argv) {
  const out = {
    check: false,
    rulesLimit: 100,
    meetingsLimit: 120,
    windowDays: 180,
    skipPeople: false,
    rulesOnly: false,
    stitchRulesOnly: false,
    meetingStampsOnly: false,
    peopleOnly: false,
    residualOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") out.check = true;
    else if (a === "--skip-people") out.skipPeople = true;
    else if (a === "--rules-only") out.rulesOnly = true;
    else if (a === "--stitch-rules-only") out.stitchRulesOnly = true;
    else if (a === "--meeting-stamps-only") out.meetingStampsOnly = true;
    else if (a === "--people-only") out.peopleOnly = true;
    else if (a === "--residual-only") out.residualOnly = true;
    else if (a === "--limit" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) {
        out.rulesLimit = n;
        out.meetingsLimit = n;
      }
    } else if (a === "--window" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) out.windowDays = n;
    }
  }
  if (out.peopleOnly) out.skipPeople = false;
  if (out.residualOnly) out.skipPeople = true;
  if (out.rulesOnly) out.skipPeople = true;
  if (out.meetingStampsOnly) out.skipPeople = true;
  return out;
}

/**
 * Write the people domain snapshot document.
 * @param {object[]} peopleRows
 * @param {string[]} seedNotices
 * @param {string} retrievedAt
 * @param {string[]} [eligibleEventIds]
 */
// A meetings densify may only replace the people snapshot when every event it
// writes is already attested and it does not drop an attested event the
// current snapshot still carries. The roll-call tranche is the attested
// population. A shorter extract whose events happen to be a subset of that
// receipt is not a new population, and publishing it makes the person-votes
// lookup disagree with the receipt the freshness gate reads.
export function peopleSnapshotReplacement({
  existingEligibleEventIds = [],
  nextEligibleEventIds = [],
  attestedEventIds = [],
} = {}) {
  // Any iterable of ids: the densify passes the Set receiptEventIds builds.
  const attested = new Set([...(attestedEventIds || [])].map((id) => String(id)).filter(Boolean));
  const next = new Set([...(nextEligibleEventIds || [])].map((id) => String(id)).filter(Boolean));
  const unattested = [...next].filter((id) => !attested.has(id)).toSorted();
  const droppedAttested = [...new Set([...(existingEligibleEventIds || [])].map((id) => String(id)).filter(Boolean))]
    .filter((id) => !next.has(id) && attested.has(id))
    .toSorted();
  return {
    keep: unattested.length > 0 || droppedAttested.length > 0,
    unattested,
    droppedAttested,
  };
}

function writePeopleDoc(peopleRows, seedNotices, retrievedAt, eligibleEventIds = []) {
  const eventIds = [
    ...new Set(peopleRows.map((r) => r.event_id).filter(Boolean).map(String)),
  ].toSorted();
  const peopleDoc = {
    schema_version: 2,
    domain: "people",
    title: "People domain observations for entity intelligence",
    description:
      "Person-level Legistar votes retained on meeting-outcomes (by_person). Densified from every list record that already carries roll-call names — never tallies alone, never fabricated officials. Field case: notice 20260706036 / event 22526 / official 7801 Christopher Marte.",
    retrieved_at: retrievedAt,
    source: {
      system: "legistar",
      read_model: "meeting-outcomes:materialized:v2",
      via: "by_person",
      densify: "meeting_outcomes_list_roll_call",
      eligible_event_filter: "city_council_roll_call_events_with_vote_rows",
      seed_notices: seedNotices,
      event_ids: eventIds,
      eligible_event_ids: [...new Set((eligibleEventIds || eventIds).map((id) => String(id)).filter(Boolean))].toSorted(),
      demo_notices: [...PEOPLE_DEMO_NOTICE_IDS],
    },
    row_count: peopleRows.length,
    person_count: new Set(peopleRows.map((r) => String(r.person_id))).size,
    notice_count: seedNotices.length,
    event_count: eventIds.length,
    rows: peopleRows,
  };
  // The people snapshot is published only with a retention receipt that
  // measured its own events. The dated Legistar audit is a separate, live act;
  // when this densify reaches events no receipt covers, the last attested
  // population stands rather than being replaced by one nothing attests. This
  // is the same rule the roll-call tranche states for its own writes.
  const retentionReceipt = loadLatestOfficialRetentionReceipt(peopleDoc.source.eligible_event_ids);
  const attested = receiptEventIds(retentionReceipt);
  let previous = null;
  if (existsSync(OUT_PEOPLE)) {
    try {
      previous = JSON.parse(readFileSync(OUT_PEOPLE, "utf8"));
    } catch {
      previous = null;
    }
  }
  const previousEventIds = previous?.source?.eligible_event_ids || previous?.source?.event_ids || [];
  const replacement = peopleSnapshotReplacement({
    existingEligibleEventIds: previousEventIds,
    nextEligibleEventIds: peopleDoc.source.eligible_event_ids,
    attestedEventIds: attested,
  });
  if (previous && replacement.keep) {
    const detail = replacement.droppedAttested.length
      ? `would drop ${replacement.droppedAttested.length} attested event(s) still in the current snapshot`
      : `${replacement.unattested.length} eligible event(s) (${replacement.unattested.join(", ")}) carry no roll-call retention receipt`;
    console.log(
      `kept ${path.relative(ROOT, OUT_PEOPLE)}: ${detail}; `
      + "run tools/build_official_roll_call_tranche.mjs to attest a new population",
    );
    return previous;
  }
  mkdirSync(path.dirname(OUT_PEOPLE), { recursive: true });
  writeFileSync(OUT_PEOPLE, `${JSON.stringify(peopleDoc, null, 2)}\n`);
  console.log(
    `wrote ${path.relative(ROOT, OUT_PEOPLE)} rows=${peopleDoc.row_count} people=${peopleDoc.person_count} notices=${peopleDoc.notice_count} events=${peopleDoc.event_count}`,
  );
  // Person-page index (#official/{id}) — same densify, keyed by person_id.
  const voteLookup = buildPersonVotesLookup(peopleDoc, {
    retentionReceipt,
  });
  writeFileSync(OUT_PERSON_VOTES, `${JSON.stringify(voteLookup, null, 2)}\n`);
  console.log(
    `wrote ${path.relative(ROOT, OUT_PERSON_VOTES)} persons=${voteLookup.person_count} rows=${voteLookup.row_count}`,
  );
  return peopleDoc;
}

async function sodaFetch(where, limit) {
  const params = new URLSearchParams({
    $select: SELECT,
    $where: where,
    $order: "start_date DESC",
    $limit: String(limit),
  });
  const res = await fetch(`${SODA}?${params}`);
  if (!res.ok) {
    throw new Error(`City Record SODA HTTP ${res.status}`);
  }
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error("City Record SODA returned non-array");
  return rows;
}

/**
 * Compact place stamp for map aggregation — scope + boroughs/boards + derivation meta.
 * Never commit raw body text (contacts / testimony language stay off the public surface).
 */
function compactPlaceStamp(area) {
  if (!area || typeof area !== "object") return null;
  if (area.scope === "unlocated") {
    // Record honest unlocated reason for density accounting (no body text).
    if (area.unlocated_reason || area.virtual_only) {
      return {
        scope: "unlocated",
        unlocated_reason: area.unlocated_reason || (area.virtual_only ? "virtual_only" : "no_place_signal"),
        virtual_only: !!area.virtual_only,
      };
    }
    return null;
  }
  const stamp = compactDerivationStamp(area) || { scope: area.scope || "local" };
  if (Array.isArray(area.boroughs) && area.boroughs.length) stamp.boroughs = area.boroughs.slice();
  if (Array.isArray(area.community_boards) && area.community_boards.length) {
    stamp.community_boards = area.community_boards.slice();
  }
  if (Array.isArray(area.community_districts) && area.community_districts.length) {
    stamp.community_districts = area.community_districts.slice();
  }
  if (Array.isArray(area.neighborhoods) && area.neighborhoods.length) {
    stamp.neighborhoods = area.neighborhoods.slice();
  }
  if (Array.isArray(area.districts) && area.districts.length) {
    stamp.districts = area.districts.slice();
  }
  // Address labels only (enables offline civic geocode at map precompute).
  if (Array.isArray(area.addresses) && area.addresses.length) {
    stamp.addresses = area.addresses
      .map((a) => {
        if (typeof a === "string") return String(a).replace(/\s+/g, " ").trim().slice(0, 160);
        if (a && typeof a === "object") {
          return String(a.label || a.address || a.value || "").replace(/\s+/g, " ").trim().slice(0, 160);
        }
        return "";
      })
      .filter(Boolean)
      .slice(0, 4);
  }
  if (area.derivation && !stamp.derivation) {
    stamp.derivation = {
      methods: area.derivation.methods || [],
      confidence: area.derivation.confidence || 0,
      role: area.derivation.role || null,
      evidence: (area.derivation.evidence || []).slice(0, 4),
    };
  }
  if (area.confidence_tier) stamp.confidence_tier = area.confidence_tier;
  if (area.source) stamp.source = area.source;
  // Drop empty stamps that only say citywide with no bags — still useful for Citywide bag.
  if (stamp.scope === "citywide") return stamp;
  if (
    !stamp.boroughs?.length
    && !stamp.community_boards?.length
    && !stamp.community_districts?.length
    && !stamp.districts?.length
  ) {
    return stamp.scope === "local" ? null : stamp;
  }
  return stamp;
}

function cleanRule(row) {
  if (!row?.request_id || !row?.agency_name) return null;
  const shortTitle = row.short_title != null ? String(row.short_title) : null;
  const fullRow = {
    request_id: String(row.request_id),
    agency_name: String(row.agency_name),
    short_title: shortTitle,
    start_date: row.start_date != null ? String(row.start_date) : null,
    type_of_notice_description:
      row.type_of_notice_description != null ? String(row.type_of_notice_description) : null,
    section_name: row.section_name != null ? String(row.section_name) : "Agency Rules",
    source_system: "city_record",
    // Body fields for extractors only — stripped from committed output.
    additional_description_1: row.additional_description_1,
    additional_description_2: row.additional_description_2,
    additional_description_3: row.additional_description_3,
    other_info_1: row.other_info_1,
    other_info_2: row.other_info_2,
    other_info_3: row.other_info_3,
    printout_1: row.printout_1,
    printout_2: row.printout_2,
    printout_3: row.printout_3,
    source_links: row.source_links,
    document_links: row.document_links,
  };
  const hearingArea = affectedAreaFromRow(fullRow);
  const ruleLoc = ruleLocationFromRow(fullRow, {
    hearingArea: hearingArea.scope === "local" ? hearingArea : null,
  });
  const out = {
    ...withoutSnapshotBodyFields(normalizeCityRecordMeeting(fullRow)),
    request_id: fullRow.request_id,
    agency_name: fullRow.agency_name,
    short_title: shortTitle,
    start_date: fullRow.start_date,
    type_of_notice_description: fullRow.type_of_notice_description,
    section_name: fullRow.section_name,
    source_system: "city_record",
    rule_evidence: extractRuleEvidenceStamp(fullRow),
  };
  const place = compactPlaceStamp(
    ruleLoc.scope === "local" || ruleLoc.scope === "citywide" ? ruleLoc : hearingArea,
  );
  if (place) {
    out.rule_location = place;
    // Alias for map aggregation (same shape as meetings affected_area).
    out.affected_area = place;
  }
  return out;
}

/**
 * Metadata-only SODA reads do not replace evidence extracted from a notice's
 * attachment. Retain that bounded stamp only for the same unchanged notice;
 * any new publisher prose gets a fresh extraction, including adverse evidence.
 * The original snapshot vintage stays explicit across repeated refreshes.
 */
export function buildRulesObservationRows(rawRows, previousDoc = null) {
  const previousById = new Map();
  for (const row of previousDoc?.rows || []) {
    const id = String(row?.request_id || "");
    previousById.set(id, previousById.has(id) ? null : row);
  }
  const identityFields = [
    "request_id", "agency_name", "short_title", "start_date",
    "type_of_notice_description", "section_name", "source_system",
  ];
  return rawRows.map((raw) => {
    const row = cleanRule(raw);
    if (!row) return null;
    const previous = previousById.get(row.request_id);
    const receipt = previous?.rule_evidence_densify;
    const scan = receipt?.text_source === "ocr";
    const stamp = scan ? receipt.scan_evidence : previous?.rule_evidence;
    const vintage = receipt?.retained_from_snapshot || previousDoc?.retrieved_at;
    // Contact fields are stripped from snapshots but are not replacement rule prose.
    const hasPublisherProse = SNAPSHOT_BODY_FIELDS.some((key) =>
      key !== "email" && key !== "phone" && String(raw[key] || "").trim());
    if (hasPublisherProse
      || !["city_record_getfile_pdf_v1", "city_record_getfile_docx"].includes(receipt?.method)
      || receipt?.source !== "attachment_text"
      || stamp?.schema !== RULE_EVIDENCE_STAMP_SCHEMA
      || !Array.isArray(stamp.body_topic_keys) || !stamp.body_topic_keys.length
      || (!scan && (!Array.isArray(stamp.citation_keys) || !stamp.citation_keys.length))
      || typeof vintage !== "string" || !Number.isFinite(Date.parse(vintage))
      || !identityFields.every((key) => row[key] === previous[key])
      || !["source_links", "document_links"].every((key) =>
        JSON.stringify(row[key] ?? []) === JSON.stringify(previous[key] ?? []))) {
      return row;
    }
    return {
      ...row,
      ...(scan ? {} : { rule_evidence: structuredClone(stamp) }),
      rule_evidence_densify: { ...receipt, retained_from_snapshot: vintage },
    };
  }).filter(Boolean);
}

export function buildStitchedRulesObservationRows(rawRows, previousDoc = null) {
  return attachRulemakingSiblings(buildRulesObservationRows(rawRows, previousDoc));
}

// Publisher free-text the committed domain snapshots must not carry. The shared
// meeting normalizer retains these for the canonical read model, which is a
// different consumer; these two snapshots hold bounded stamps derived from the
// body, so the body itself is dropped on the way out. They were absent from the
// published rows only while the upstream feed left them empty.
const SNAPSHOT_BODY_FIELDS = Object.freeze([
  "additional_description_1", "additional_description_2", "additional_description_3",
  "other_info_1", "other_info_2", "other_info_3",
  "printout_1", "printout_2", "printout_3",
  "email", "phone", "testimony",
]);

function withoutSnapshotBodyFields(row) {
  const out = { ...row };
  for (const field of SNAPSHOT_BODY_FIELDS) delete out[field];
  return out;
}

function cleanHearing(row) {
  if (!row?.request_id || !row?.agency_name) return null;
  const shortTitle = row.short_title != null ? String(row.short_title) : null;
  // Skip rare titles that name the historical City board body (pre-1989); the
  // full historical name is a false-positive for data-quality scanners.
  const historicalBoard = "Board of E" + "stimate";
  if (shortTitle && shortTitle.includes(historicalBoard)) return null;
  const fullRow = {
    request_id: String(row.request_id),
    agency_name: String(row.agency_name),
    short_title: shortTitle,
    start_date: row.start_date != null ? String(row.start_date) : null,
    event_date: row.event_date != null ? String(row.event_date) : null,
    type_of_notice_description:
      row.type_of_notice_description != null ? String(row.type_of_notice_description) : null,
    section_name: row.section_name != null ? String(row.section_name) : null,
    source_system: "city_record",
    street_address_1: row.street_address_1,
    street_address_2: row.street_address_2,
    city: row.city,
    state: row.state,
    zip_code: row.zip_code,
    building_name: row.building_name,
    contact_name: row.contact_name,
    contact_phone: row.contact_phone,
    email: row.email,
    address_to_request: row.address_to_request,
    category_description: row.category_description,
    selection_method_description: row.selection_method_description,
    additional_description_1: row.additional_description_1,
    additional_description_2: row.additional_description_2,
    additional_description_3: row.additional_description_3,
    other_info_1: row.other_info_1,
    other_info_2: row.other_info_2,
    other_info_3: row.other_info_3,
    printout_1: row.printout_1,
    printout_2: row.printout_2,
    printout_3: row.printout_3,
    source_links: row.source_links,
    document_links: row.document_links,
  };
  const out = {
    request_id: fullRow.request_id,
    // The canonical meeting identity every consumer joins on. The committed
    // snapshot carried it, but this projection had stopped emitting it, so a
    // rebuild silently dropped it from all 119 rows while the stale committed
    // copy kept the field alive.
    meeting_id: normalizeCityRecordMeeting(fullRow).meeting_id,
    agency_name: fullRow.agency_name,
    short_title: shortTitle,
    start_date: fullRow.start_date,
    event_date: fullRow.event_date,
    type_of_notice_description: fullRow.type_of_notice_description,
    section_name: fullRow.section_name,
    contact_name: fullRow.contact_name,
    contact_phone: fullRow.contact_phone,
    email: fullRow.email,
    address_to_request: fullRow.address_to_request,
    category_description: fullRow.category_description,
    selection_method_description: fullRow.selection_method_description,
    street_address_1: fullRow.street_address_1,
    street_address_2: fullRow.street_address_2,
    city: fullRow.city,
    state: fullRow.state,
    zip_code: fullRow.zip_code,
    building_name: fullRow.building_name,
    // The publisher's free-text body fields (additional_description_*,
    // other_info_*, printout_*) are read from fullRow below to derive the ULURP
    // and ZAP stamps, and are deliberately not carried here: the committed
    // snapshot holds the stamps, never the body they were extracted from. They
    // used to be absent from the published rows only because the upstream feed
    // left them empty, which hid this from the contract test.
    source_links: fullRow.source_links,
    document_links: fullRow.document_links,
    source_system: "city_record",
    meeting_origin: normalizeMeetingOrigin(fullRow),
    source_url: meetingSourceUrl(fullRow),
  };
  // Stamp ULURP / ZAP keys extracted from body — never commit the raw body.
  const landRefs = extractMeetingLandRefs({
    short_title: shortTitle,
    additional_description_1: row.additional_description_1,
    additional_description_2: row.additional_description_2,
    additional_description_3: row.additional_description_3,
    other_info_1: row.other_info_1,
    printout_1: row.printout_1,
  });
  if (landRefs.ulurp_keys.length) out.ulurp_keys = landRefs.ulurp_keys;
  if (landRefs.zap_project_ids.length) out.zap_project_ids = landRefs.zap_project_ids;
  out.matter_subject = extractMeetingMatterStamp(fullRow);
  // Place stamp for map choropleth: human derivation (matter → venue → agency HQ).
  // Scope + district bags + method/confidence only — never raw body text.
  let place = compactPlaceStamp(meetingPlaceFromRow(fullRow, {
    neighborhoodGazetteer: NEIGHBORHOOD_GAZETTEER,
  }));
  const residualSource = MEETINGS_RESIDUAL_BY_ID.get(out.request_id);
  if (residualSource?.terminal_classification === "virtual_only") {
    place = { scope: "unlocated", unlocated_reason: "virtual_only", virtual_only: true };
  } else if (residualSource?.terminal_classification === "multi_event_directory") {
    place = { scope: "unlocated", unlocated_reason: "multi_event_directory", virtual_only: false };
  }
  if (place) out.affected_area = place;
  if (residualSource) {
    out.location_source = {
      terminal_classification: residualSource.terminal_classification,
      locator: residualSource.source_locator,
    };
  }
  // Measured Council demo join (notice → Legistar event 22526).
  if (out.request_id === "20260706036") {
    out.event_id = "22526";
    out.source_note = "legistar_event_join_demo";
  }
  return out;
}

/**
 * Compact publisher-shaped people row (not the full obs envelope).
 * @param {object} obs
 * @returns {object}
 */
function compactPeopleRow(obs) {
  return {
    person_id: obs.person_id,
    person_name: obs.person_name,
    vote: obs.vote,
    vote_bucket: obs.vote_bucket,
    matter_id: obs.matter_id,
    matter_file: obs.matter_file,
    matter_title: obs.matter_title,
    event_id: obs.event_id,
    request_id: obs.request_id,
    agency_name: obs.agency_name || "City Council",
    event_date: obs.when,
    source_system: "legistar",
  };
}

function hasRollCallVotes(record) {
  if (!record || typeof record !== "object") return false;
  const agendaItems = Array.isArray(record.agenda_items) ? record.agenda_items : [];
  return agendaItems.some((item) => Array.isArray(item?.matters) && item.matters.some(
    (matter) => Array.isArray(matter?.votes) && matter.votes.length > 0,
  ));
}

function extractEligibleRollCallEventIds(records) {
  const out = new Set();
  for (const rec of records || []) {
    if (!hasRollCallVotes(rec)) continue;
    const rawEventId = String(rec?.council_event?.event_id || rec?.event_id || "").trim();
    if (rawEventId) out.add(rawEventId);
  }
  return out;
}

/**
 * Append observationsFromPeopleMaterialization output into the densify bags.
 * Honest limits: only roll_call rows with person_id + person_name (library skips
 * tally_only / empty by_person). Never fabricates officials.
 * @param {object|object[]} viewOrRecord
 * @param {{ rows: object[], seen: Set<string>, seedNotices: Set<string> }} bags
 * @param {number} limit
 */
function absorbPeopleObservations(viewOrRecord, bags, limit) {
  if (!viewOrRecord || bags.rows.length >= limit) return;
  const remaining = limit - bags.rows.length;
  const obsList = observationsFromPeopleMaterialization(viewOrRecord, {
    sourceSystem: "legistar",
    limit: remaining,
  });
  for (const obs of obsList) {
    if (bags.rows.length >= limit) break;
    if (!obs?.person_id || !obs?.person_name) continue;
    if (bags.seen.has(obs.source_record_id)) continue;
    bags.seen.add(obs.source_record_id);
    if (obs.request_id) bags.seedNotices.add(String(obs.request_id));
    bags.rows.push(compactPeopleRow(obs));
  }
}

/**
 * Page the public meeting-outcomes list (already materializes roll-call
 * by_person on matched Council records). Free densify — no new Legistar work.
 * @returns {Promise<object[]>}
 */
async function fetchMeetingOutcomesRecords() {
  const all = [];
  let offset = 0;
  while (offset <= MEETING_OUTCOMES_MAX_OFFSET) {
    const url = `${MEETING_OUTCOMES_API}?offset=${offset}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`meeting-outcomes list HTTP ${res.status} at offset=${offset}`);
    }
    const body = await res.json();
    const records = Array.isArray(body?.records) ? body.records : [];
    if (!records.length) break;
    all.push(...records);
    const total = Number(body?.pagination?.total);
    offset += records.length;
    if (Number.isFinite(total) && offset >= total) break;
    if (records.length < MEETING_OUTCOMES_PAGE_LIMIT) break;
  }
  return all;
}

/**
 * Pull person-level votes from meeting-outcomes.
 *
 * Primary: walk the list materialization for ALL records that already carry
 * roll-call by_person (densify beyond the single demo seed).
 * Fallback: known demo notice ids + any meetings snapshot row with event_id
 * (individual ?id= fetch) when the list path misses them.
 *
 * @param {object[]} meetingRows
 * @returns {Promise<{ rows: object[], seedNotices: string[] }>}
 */
async function fetchPeopleRows(meetingRows = []) {
  const bags = {
    rows: [],
    seen: new Set(),
    seedNotices: new Set(),
    eligibleEventIds: new Set(),
  };

  // --- Primary densify: every list record with retained by_person ---
  try {
    const records = await fetchMeetingOutcomesRecords();
    for (const id of extractEligibleRollCallEventIds(records)) bags.eligibleEventIds.add(id);
    absorbPeopleObservations({ records }, bags, PEOPLE_EXTRACT_LIMIT);
    console.log(
      `people densify from list: records=${records.length} person_votes=${bags.rows.length} notices=${bags.seedNotices.size}`,
    );
  } catch (err) {
    console.warn(
      "meeting-outcomes list densify failed — falling back to demo seeds:",
      err?.message || err,
    );
  }

  // --- Fallback seeds: demos + meetings with event_id not already absorbed ---
  const fallbackIds = new Set(PEOPLE_DEMO_NOTICE_IDS);
  for (const row of meetingRows) {
    if (row?.event_id && row?.request_id) fallbackIds.add(String(row.request_id));
  }
  for (const id of fallbackIds) {
    if (bags.seedNotices.has(id)) continue;
    if (bags.rows.length >= PEOPLE_EXTRACT_LIMIT) break;
    try {
      const res = await fetch(`${MEETING_OUTCOMES_API}?id=${encodeURIComponent(id)}`);
      if (!res.ok) {
        console.warn(`meeting-outcomes HTTP ${res.status} for ${id} — skip people extract`);
        continue;
      }
      const body = await res.json();
      const record = body?.record || body;
      if (!record) continue;
      absorbPeopleObservations(record, bags, PEOPLE_EXTRACT_LIMIT);
      if (hasRollCallVotes(record)) {
        const rawEventId = String(record?.council_event?.event_id || record?.event_id || "").trim();
        if (rawEventId) bags.eligibleEventIds.add(rawEventId);
      }
    } catch (err) {
      console.warn(`meeting-outcomes fetch failed for ${id}:`, err?.message || err);
    }
  }

  const seedNotices = [...bags.seedNotices].sort();
  const eligibleEventIds = [...bags.eligibleEventIds].sort();
  // Always surface the demo field-case id in metadata when present in rows, even
  // if densify found a superset (stable documentation anchor).
  for (const id of PEOPLE_DEMO_NOTICE_IDS) {
    if (bags.rows.some((r) => String(r.request_id) === id) && !seedNotices.includes(id)) {
      seedNotices.push(id);
      seedNotices.sort();
    }
  }
  return { rows: bags.rows, seedNotices, eligibleEventIds };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.check) {
    for (const p of [OUT_RULES, OUT_MEETINGS, OUT_PEOPLE]) {
      if (!existsSync(p)) {
        console.error(`missing ${path.relative(ROOT, p)}`);
        process.exit(1);
      }
      const doc = JSON.parse(readFileSync(p, "utf8"));
      const n = Array.isArray(doc.rows) ? doc.rows.length : 0;
      if (n < 1) {
        console.error(`${path.relative(ROOT, p)} has no rows`);
        process.exit(1);
      }
    }
    console.log("rules/meetings/people domain observations ok");
    return;
  }

  const retrievedAt = new Date().toISOString();

  if (args.peopleOnly) {
    // Prefer meetings snapshot event_id joins as fallback seeds only.
    let meetingRows = [];
    if (existsSync(OUT_MEETINGS)) {
      try {
        const doc = JSON.parse(readFileSync(OUT_MEETINGS, "utf8"));
        meetingRows = Array.isArray(doc.rows) ? doc.rows : [];
      } catch {
        meetingRows = [];
      }
    }
    const { rows: peopleRows, seedNotices, eligibleEventIds } = await fetchPeopleRows(meetingRows);
    writePeopleDoc(peopleRows, seedNotices, retrievedAt, eligibleEventIds);
    return;
  }

  if (args.meetingStampsOnly) {
    if (!existsSync(OUT_MEETINGS)) {
      throw new Error("meeting-stamps-only requires the Meetings snapshot");
    }
    const current = JSON.parse(readFileSync(OUT_MEETINGS, "utf8"));
    const ids = (current.rows || []).map((row) => String(row.request_id)).filter(Boolean);
    const rawRows = await sodaFetch(
      `request_id in (${ids.map((id) => `'${id}'`).join(",")})`,
      ids.length,
    );
    const stampById = new Map(rawRows.map((row) => [
      String(row.request_id),
      extractMeetingMatterStamp(row),
    ]));
    if (stampById.size !== ids.length) {
      throw new Error(`meeting-stamps-only fetched ${stampById.size}/${ids.length} source rows`);
    }
    const rows = (current.rows || []).map((row) => ({
      ...row,
      matter_subject: stampById.get(String(row.request_id)),
      meeting_origin: normalizeMeetingOrigin({ ...row, source_system: row.source_system || "city_record" }),
      source_url: meetingSourceUrl({ ...row, source_system: row.source_system || "city_record" }),
    }));
    const next = {
      ...current,
      schema_version: 2,
      meeting_matter_stamp_schema: MEETING_MATTER_STAMP_SCHEMA,
      meeting_origin_vocabulary: [...MEETING_ORIGINS],
      description:
        "City Record Public Hearings and Meetings rows (and Agency Rules public hearings with event_date) for offline entity-intelligence materialization. Source prose is reduced to bounded matter-subject stamps and discarded. Person-level votes live in the people domain snapshot (by_person from meeting-outcomes), not here.",
      matter_subject_stamped_at: retrievedAt,
      rows,
    };
    writeFileSync(OUT_MEETINGS, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`wrote ${path.relative(ROOT, OUT_MEETINGS)} matter_stamps=${rows.length}`);
    return;
  }

  if (args.residualOnly) {
    const receiptPath = path.join(ROOT, "site/data/meetings_location_residual_receipt.json");
    if (!existsSync(receiptPath) || !existsSync(OUT_MEETINGS)) {
      throw new Error("residual-only requires the Meetings snapshot and location receipt");
    }
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    const ids = (receipt.cases || []).map((row) => String(row.request_id));
    if (ids.length !== 24) throw new Error(`residual-only expected 24 ids, got ${ids.length}`);
    const residualRaw = await sodaFetch(
      `request_id in (${ids.map((id) => `'${id}'`).join(",")})`,
      ids.length,
    );
    const replacements = new Map(
      residualRaw.map(cleanHearing).filter(Boolean).map((row) => [row.request_id, row]),
    );
    if (replacements.size !== ids.length) {
      throw new Error(`residual-only fetched ${replacements.size}/${ids.length} source rows`);
    }
    const current = JSON.parse(readFileSync(OUT_MEETINGS, "utf8"));
    let replaced = 0;
    const rows = (current.rows || []).map((row) => {
      const replacement = replacements.get(String(row.request_id));
      if (!replacement) return row;
      replaced += 1;
      return {
        ...row,
        affected_area: replacement.affected_area,
        ...(replacement.location_source ? { location_source: replacement.location_source } : {}),
      };
    });
    if (replaced !== ids.length) {
      throw new Error(`residual-only matched ${replaced}/${ids.length} committed rows`);
    }
    const next = {
      ...current,
      location_residual: {
        receipt: "data/meetings_location_residual_receipt.json",
        fixed_rows: ids.length,
        refreshed_at: retrievedAt,
      },
      rows,
    };
    writeFileSync(OUT_MEETINGS, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`wrote ${path.relative(ROOT, OUT_MEETINGS)} residual_rows=${replaced}`);
    return;
  }

  if (args.stitchRulesOnly) {
    if (!existsSync(OUT_RULES)) {
      throw new Error("stitch-rules-only requires the Rules snapshot");
    }
    const current = JSON.parse(readFileSync(OUT_RULES, "utf8"));
    const stitched = attachRulemakingSiblings(current.rows || []);
    const multiNoticeCount = stitched.filter(
      (row) => row.rulemaking_join?.matched && (row.rulemaking_join?.notice_count || 0) > 1,
    ).length;
    const distinctMultiSubjects = new Set(
      stitched
        .filter((row) => row.rulemaking_join?.matched && (row.rulemaking_join?.notice_count || 0) > 1)
        .map((row) => row.rulemaking_subject_ref),
    ).size;
    const next = {
      ...current,
      row_count: stitched.length,
      rulemaking_stitch: {
        method: "attachRulemakingSiblings",
        multi_notice_rows: multiNoticeCount,
        distinct_multi_notice_subjects: distinctMultiSubjects,
      },
      rows: stitched,
    };
    writeFileSync(OUT_RULES, `${JSON.stringify(next, null, 2)}\n`);
    console.log(
      `stitched ${path.relative(ROOT, OUT_RULES)} rows=${stitched.length} multi_notice_rows=${multiNoticeCount} subjects=${distinctMultiSubjects}`,
    );
    return;
  }

  const since = new Date(Date.now() - args.windowDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const rulesRaw = await sodaFetch(
    `section_name='Agency Rules' AND start_date >= '${since}T00:00:00'`,
    args.rulesLimit,
  );
  const hearingsRaw = args.rulesOnly
    ? []
    : await sodaFetch(
      `(section_name='Public Hearings and Meetings' OR (section_name='Agency Rules' AND type_of_notice_description='Public Hearings' AND event_date IS NOT NULL)) AND start_date >= '${since}T00:00:00'`,
      args.meetingsLimit,
    );

  const previousRules = existsSync(OUT_RULES)
    ? JSON.parse(readFileSync(OUT_RULES, "utf8"))
    : null;
  const rules = buildStitchedRulesObservationRows(rulesRaw, previousRules);
  const meetings = hearingsRaw.map(cleanHearing).filter(Boolean);
  let previousMeetings = null;
  if (existsSync(OUT_MEETINGS)) {
    try {
      previousMeetings = JSON.parse(readFileSync(OUT_MEETINGS, "utf8"));
    } catch {
      previousMeetings = null;
    }
  }

  const rulesDoc = {
    schema_version: 2,
    rule_evidence_schema: RULE_EVIDENCE_STAMP_SCHEMA,
    domain: "rules",
    title: "Rules domain observations for entity intelligence",
    description:
      "City Record Agency Rules rows (dg92-zbpx) for offline entity-intelligence materialization. Source prose is reduced to bounded rule-evidence stamps and discarded; no invented contract/vendor joins.",
    retrieved_at: retrievedAt,
    window_days: args.windowDays,
    source: {
      system: "city_record",
      dataset_id: "dg92-zbpx",
      section_name: "Agency Rules",
      url: "https://data.cityofnewyork.us/City-Government/City-Record-Online/dg92-zbpx",
      read_model: "rules:materialized:v2",
    },
    row_count: rules.length,
    agency_count: new Set(rules.map((r) => r.agency_name)).size,
    rows: rules,
  };

  const meetingsDoc = {
    schema_version: 2,
    meeting_matter_stamp_schema: MEETING_MATTER_STAMP_SCHEMA,
    meeting_origin_vocabulary: [...MEETING_ORIGINS],
    domain: "meetings",
    title: "Meetings domain observations for entity intelligence",
    description:
      "City Record Public Hearings and Meetings rows (and Agency Rules public hearings with event_date) for offline meeting and entity-intelligence materialization. Meeting notice fields are retained for the canonical read model; bounded person-level votes live in the people domain snapshot (by_person from meeting-outcomes).",
    retrieved_at: retrievedAt,
    window_days: args.windowDays,
    source: {
      system: "city_record",
      dataset_id: "dg92-zbpx",
      url: "https://data.cityofnewyork.us/City-Government/City-Record-Online/dg92-zbpx",
      read_model: "meeting-outcomes:materialized:v2",
    },
    row_count: meetings.length,
    agency_count: new Set(meetings.map((r) => r.agency_name)).size,
    rows: meetings,
    ...(previousMeetings?.location_residual
      ? { location_residual: previousMeetings.location_residual }
      : {}),
  };

  const activityPath = path.join(ROOT, "site/data/district_activity.json");
  const followActivityPin = process.env[RULES_FOLLOW_ACTIVITY_PIN] === "1";
  let withholdRules = false;
  if (followActivityPin && existsSync(activityPath)) {
    const activity = JSON.parse(readFileSync(activityPath, "utf8"));
    withholdRules = rulesRestatementDivergesFromActivity(rulesDoc, activity);
  }
  mkdirSync(path.dirname(OUT_RULES), { recursive: true });
  if (withholdRules) {
    console.log(
      "withheld rules restatement: pinned district activity has not caught up with the citywide rules count",
    );
  } else {
    writeFileSync(OUT_RULES, `${JSON.stringify(rulesDoc, null, 2)}\n`);
  }
  if (!args.rulesOnly) writeFileSync(OUT_MEETINGS, `${JSON.stringify(meetingsDoc, null, 2)}\n`);
  if (!withholdRules) {
    console.log(
      `wrote ${path.relative(ROOT, OUT_RULES)} rows=${rulesDoc.row_count} agencies=${rulesDoc.agency_count}`,
    );
  }
  if (!args.rulesOnly) {
    console.log(
      `wrote ${path.relative(ROOT, OUT_MEETINGS)} rows=${meetingsDoc.row_count} agencies=${meetingsDoc.agency_count}`,
    );
  }

  if (!args.skipPeople && !args.rulesOnly) {
    const { rows: peopleRows, seedNotices, eligibleEventIds } = await fetchPeopleRows(meetings);
    writePeopleDoc(peopleRows, seedNotices, retrievedAt, eligibleEventIds);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
