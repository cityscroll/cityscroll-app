/**
 * Board positions recorded on a ZAP project payload.
 *
 * A position is published only when the disposition says it represents that
 * community board and a recommendation was recorded. A borough-president row
 * is not a board position. The project's district is never used to guess the
 * board. A payload whose disposition rows dropped `dcp-representing` is
 * refused and recorded as schema drift.
 */

import { communityBoardIdFromEvidence } from "../../site/community_board_links.mjs";

export const ZAP_BOARD_DISPOSITION_OBSERVATIONS_SCHEMA = "cityscroll.zap_board_disposition_observations.v1";

const EXPECTED_DISPOSITION_FIELDS = Object.freeze([
  "dcp-representing",
  "dcp-communityboardrecommendation",
  "dcp-dateofvote",
  "statuscode",
]);

const CONTROL = /[\u0000-\u001f\u007f]/g;

function clean(value, max = 300) {
  if (value == null) return "";
  return String(value).replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function isoDay(value) {
  const match = clean(value, 40).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function wholeNumber(value) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function projectIdOf(payload) {
  const data = payload?.data;
  const candidates = [data?.id, data?.attributes?.["dcp-name"], data?.attributes?.["dcp-projectname"]];
  for (const candidate of candidates) {
    const text = clean(candidate, 40).toUpperCase();
    if (/^[A-Z]?\d{4}[A-Z]\d{3,5}$/.test(text) || /^P\d{4}[A-Z]\d{4}$/.test(text)) return text;
  }
  return clean(data?.id, 40).toUpperCase() || null;
}

/**
 * Read one JSON:API project document.
 * `status` is `observed`, `schema_drift`, or `unavailable`.
 */
export function readZapBoardDispositions(payload, { projectId = null, unavailableReason = null } = {}) {
  const expectedId = clean(projectId, 40).toUpperCase() || null;
  if (unavailableReason) {
    return {
      project_id: expectedId,
      status: "unavailable",
      reason: clean(unavailableReason, 80) || "fetch_failed",
      project_name: null,
      public_status: null,
      dispositions: [],
    };
  }
  const data = payload?.data;
  if (!data || data.type !== "projects" || !payload || !Array.isArray(payload.included)) {
    return {
      project_id: expectedId,
      status: "schema_drift",
      reason: "project_document_missing",
      project_name: null,
      public_status: null,
      dispositions: [],
    };
  }
  const id = projectIdOf(payload);
  const dispositions = payload.included.filter((item) => item?.type === "dispositions");
  const drifted = dispositions.find((item) => {
    const attributes = item?.attributes;
    return !attributes || typeof attributes !== "object" || !Object.hasOwn(attributes, "dcp-representing");
  });
  if (drifted) {
    return {
      project_id: id || expectedId,
      status: "schema_drift",
      reason: "disposition_missing_dcp-representing",
      missing_fields: EXPECTED_DISPOSITION_FIELDS.filter((field) => !Object.hasOwn(drifted.attributes || {}, field)),
      project_name: clean(data.attributes?.["dcp-projectname"], 300) || null,
      public_status: clean(data.attributes?.["dcp-publicstatus"], 80) || null,
      dispositions: [],
    };
  }
  const rows = [];
  for (const item of dispositions) {
    const attributes = item.attributes || {};
    const representing = clean(attributes["dcp-representing"], 80);
    const recommendation = clean(
      attributes["dcp-communityboardrecommendation"]
      || attributes["dcp-boroughpresidentrecommendation"]
      || attributes["dcp-boroughboardrecommendation"],
      120,
    );
    const boardId = representing.toLowerCase() === "community board"
      ? communityBoardIdFromEvidence([
        attributes["dcp-recommendationsubmittedby-value"],
        attributes["dcp-name"],
      ])
      : null;
    rows.push({
      source_record_id: clean(item.id, 80) || null,
      representing: representing || null,
      board_id: boardId,
      recommendation: recommendation || null,
      status: clean(attributes.statuscode, 40) || null,
      recorded_on: isoDay(attributes["dcp-dateofvote"]),
      date_received: isoDay(attributes["dcp-datereceived"]),
      votes_for: wholeNumber(attributes["dcp-votinginfavorrecommendation"]),
      votes_against: wholeNumber(attributes["dcp-votingagainstrecommendation"]),
      votes_abstain: wholeNumber(attributes["dcp-votingabstainingonrecommendation"]),
    });
  }
  return {
    project_id: id || expectedId,
    status: "observed",
    reason: null,
    project_name: clean(data.attributes?.["dcp-projectname"], 300) || null,
    public_status: clean(data.attributes?.["dcp-publicstatus"], 80) || null,
    portal_url: id ? `https://zap.planning.nyc.gov/projects/${encodeURIComponent(id)}` : null,
    dispositions: rows,
  };
}

/** Stable scheduled-refresh document. Rows are normalized; the publisher payload is not retained. */
export function dispositionObservationsDocument(projects = [], observedAt) {
  const rows = [...projects].sort((left, right) => String(left?.project_id || "").localeCompare(String(right?.project_id || "")));
  const count = (status) => rows.filter((row) => row?.status === status).length;
  return {
    schema: ZAP_BOARD_DISPOSITION_OBSERVATIONS_SCHEMA,
    observed_at: observedAt,
    source: {
      publisher: "NYC Department of City Planning, Zoning Application Portal",
      api: "https://zap-api-production.herokuapp.com/projects",
    },
    counts: {
      projects: rows.length,
      observed: count("observed"),
      schema_drift: count("schema_drift"),
      unavailable: count("unavailable"),
    },
    projects: rows,
  };
}

/** One published board position per identical recommendation on one project. */
export function boardPositionsFromObservation(observation) {
  if (!observation || observation.status !== "observed") return [];
  const grouped = new Map();
  for (const row of observation.dispositions || []) {
    if (clean(row.representing, 80) !== "Community Board") continue;
    if (!row.board_id) continue;
    if (clean(row.status, 40) !== "Submitted") continue;
    if (!row.recommendation) continue;
    if (!row.recorded_on) continue;
    const key = [
      row.board_id,
      row.recommendation,
      row.recorded_on,
      row.votes_for ?? "",
      row.votes_against ?? "",
      row.votes_abstain ?? "",
    ].join("|");
    const existing = grouped.get(key);
    if (existing) {
      if (row.source_record_id && !existing.source_record_ids.includes(row.source_record_id)) {
        existing.source_record_ids.push(row.source_record_id);
      }
      continue;
    }
    grouped.set(key, {
      board_id: row.board_id,
      project_id: observation.project_id,
      project_name: observation.project_name,
      project_public_status: observation.public_status,
      project_portal_url: observation.portal_url || null,
      position: row.recommendation,
      status: "Submitted",
      recorded_on: row.recorded_on,
      votes_for: row.votes_for,
      votes_against: row.votes_against,
      votes_abstain: row.votes_abstain,
      source_record_id: row.source_record_id,
      source_record_ids: row.source_record_id ? [row.source_record_id] : [],
    });
  }
  return [...grouped.values()];
}
