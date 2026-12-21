// Opt-in calculation for explicit correction commitments.
// A correction label, a repeated identifier, or the same vendor is not a commitment.
// This module does not change notice fact extraction or any reader default.
// Unknown is never reported as overdue.

import { createHash } from "node:crypto";

export const REGISTER_VERSION = "notice-correction-commitments.v1";
export const ISSUE_CUTOFF = "2026-12-20";

export const PILOT_CANDIDATE_IDS = Object.freeze([
  "20260330005",
  "20260415007",
  "20260415013",
  "20260415002",
  "20260415003",
  "20260415004",
  "20260415005",
  "20260415008",
  "20260415012",
  "20260415028",
]);

const BOUNDARY_CONTROLS = Object.freeze([
  "seven_day_reopening",
  "formatting_only",
  "withdrawal",
  "same_day_correction",
  "unrelated_same_vendor",
  "missing_issue",
  "absent_due_date",
]);

function sha256(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function isoDate(value) {
  const text = String(value ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function countId(list, id) {
  const items = Array.isArray(list) ? list : [];
  let count = 0;
  for (const item of items) {
    if (String(item) === id) count += 1;
  }
  return count;
}

function sameIds(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  for (const id of a) {
    const key = String(id);
    if (countId(a, key) !== countId(b, key)) return false;
  }
  for (const id of b) {
    const key = String(id);
    if (countId(a, key) !== countId(b, key)) return false;
  }
  return true;
}

function covers(ids, requestId) {
  const items = Array.isArray(ids) ? ids : [];
  for (const id of items) {
    if (String(id) === requestId) return true;
  }
  return false;
}

function normalizeProse(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function blankDisposition(candidate, patch) {
  return {
    request_id: candidate?.request_id ? String(candidate.request_id) : null,
    state: "unknown",
    reason: "unclassified",
    synthetic: candidate?.synthetic === true,
    promise_substantiated: false,
    overdue: false,
    timeliness: "not_assessed",
    negative_conclusion: false,
    absent: [],
    sources: [],
    ...patch,
  };
}

function sourcesOf(candidate, statement) {
  const sources = [];
  if (candidate?.source_url) {
    sources.push({
      url: candidate.source_url,
      sha256: candidate.evidence_text ? sha256(candidate.evidence_text) : null,
    });
  }
  if (statement?.source_url) {
    sources.push({
      url: statement.source_url,
      sha256: statement.exact_text ? sha256(statement.exact_text) : null,
    });
  }
  return sources;
}

function absentFields(candidate, statement) {
  const absent = [];
  const fields = [
    ["speaker", statement?.speaker],
    ["exact_text", statement?.exact_text],
    ["source", statement?.source_url || candidate?.source_url],
    ["commitment_date", statement?.commitment_date],
    ["covered_ids", statement?.covered_ids?.length ? statement.covered_ids : null],
    ["original_issue", statement?.original_issue],
    ["successor", statement?.successor_id],
    ["original_publication_date", statement?.original_publication_date],
    ["successor_publication_date", statement?.successor_publication_date],
    ["applicable_due_date", statement?.applicable_due_date ?? candidate?.applicable_due_date],
    ["edition_coverage", statement?.edition_coverage],
  ];
  for (const [name, value] of fields) {
    if (value == null || value === "") absent.push(name);
  }
  if (!isoDate(candidate?.publication_date) && !absent.includes("original_issue")) {
    absent.push("publication_date");
  }
  return absent;
}

function timeliness(statement) {
  const due = isoDate(statement?.applicable_due_date);
  const published = isoDate(statement?.successor_publication_date);
  if (!due || !published || !isoDate(statement?.commitment_date)) return "not_assessed";
  return published > due ? "after_due" : "met";
}

function editionById(editions, requestId) {
  const items = Array.isArray(editions) ? editions : [];
  for (const edition of items) {
    if (edition?.request_id === requestId) return edition;
  }
  return null;
}

function formattingOnly(statement, editions) {
  if (statement?.change_class === "formatting") return true;
  const original = editionById(editions, statement?.original_issue);
  const successor = editionById(editions, statement?.successor_id);
  if (!original?.text || !successor?.text) return false;
  return normalizeProse(original.text) === normalizeProse(successor.text);
}

/**
 * Classify one candidate. Dates are ISO calendar days supplied by the caller.
 * A positive state requires an explicit statement, independent issue dates,
 * exact covered identifiers, and a successor edition on or before the cutoff.
 */
export function classifyCandidate(candidate = {}, context = {}) {
  const statements = context.statements || [];
  const editions = context.editions || [];
  const requestId = String(candidate.request_id ?? "");
  let statement = null;
  for (const item of statements) {
    if (covers(item?.covered_ids, requestId)) {
      statement = item;
      break;
    }
  }

  if (candidate.evidence_sha256 && candidate.evidence_text && candidate.evidence_sha256 !== sha256(candidate.evidence_text)) {
    return blankDisposition(candidate, {
      reason: "evidence_hash_mismatch",
      absent: absentFields(candidate, statement),
      sources: sourcesOf(candidate, statement),
    });
  }

  if (!isoDate(candidate.publication_date) && !statement) {
    return blankDisposition(candidate, {
      reason: "missing_issue",
      absent: absentFields(candidate, null),
      sources: sourcesOf(candidate, null),
    });
  }

  let unrelated = null;
  for (const item of statements) {
    if (item?.vendor && candidate.vendor && item.vendor === candidate.vendor && !covers(item.covered_ids, requestId)) {
      unrelated = item;
      break;
    }
  }
  if (!statement && unrelated) {
    return blankDisposition(candidate, {
      state: "dismissed",
      reason: "unrelated_same_vendor",
      negative_conclusion: true,
      absent: absentFields(candidate, null),
      sources: sourcesOf(candidate, unrelated),
    });
  }

  if (!statement) {
    return blankDisposition(candidate, {
      state: "dismissed",
      reason: "no_explicit_commitment",
      negative_conclusion: true,
      absent: absentFields(candidate, null),
      sources: sourcesOf(candidate, null),
    });
  }

  const absent = absentFields(candidate, statement);
  const base = {
    absent,
    sources: sourcesOf(candidate, statement),
    synthetic: candidate.synthetic === true || statement.synthetic === true,
  };

  if (!isoDate(statement.commitment_date)) {
    return blankDisposition(candidate, { ...base, reason: "undated_promise" });
  }
  if (!isoDate(candidate.publication_date) || !isoDate(statement.original_publication_date)) {
    return blankDisposition(candidate, { ...base, reason: "missing_issue" });
  }
  if (!isoDate(statement.applicable_due_date)) {
    return blankDisposition(candidate, { ...base, reason: "absent_due_date" });
  }
  if (statement.change_class === "comment_window") {
    return blankDisposition(candidate, {
      ...base,
      state: "dismissed",
      reason: "comment_window_reopening",
      negative_conclusion: true,
    });
  }
  const successorEditionEarly = editionById(editions, statement.successor_id);
  if (statement.change_class === "withdrawal" || successorEditionEarly?.withdrawn === true) {
    return blankDisposition(candidate, {
      ...base,
      state: "dismissed",
      reason: "withdrawal",
      negative_conclusion: true,
    });
  }
  if (formattingOnly(statement, editions)) {
    return blankDisposition(candidate, {
      ...base,
      state: "dismissed",
      reason: "formatting_only",
      negative_conclusion: true,
    });
  }

  const originalDate = isoDate(statement.original_publication_date);
  const successorDate = isoDate(statement.successor_publication_date);
  if (!successorDate || !statement.successor_id) {
    return blankDisposition(candidate, { ...base, reason: "missing_issue" });
  }
  if (successorDate === originalDate) {
    return blankDisposition(candidate, {
      ...base,
      state: "dismissed",
      reason: "same_day_correction",
      negative_conclusion: true,
    });
  }
  if (successorDate < originalDate || successorDate > ISSUE_CUTOFF || originalDate > ISSUE_CUTOFF) {
    return blankDisposition(candidate, { ...base, reason: "edition_outside_cutoff" });
  }

  const successorEdition = editionById(editions, statement.successor_id);
  const covered = statement.covered_ids || [];
  if (!successorEdition || !sameIds(successorEdition.covered_ids, covered) || !covers(covered, requestId)) {
    return blankDisposition(candidate, {
      ...base,
      state: "dismissed",
      reason: "inexact_scope",
      negative_conclusion: true,
    });
  }
  if (!statement.speaker || !statement.exact_text || !statement.source_url || !statement.edition_coverage) {
    return blankDisposition(candidate, { ...base, reason: "incomplete_statement" });
  }

  const when = timeliness(statement);
  return blankDisposition(candidate, {
    ...base,
    state: "positive",
    reason: "explicit_successor",
    promise_substantiated: true,
    negative_conclusion: false,
    timeliness: when,
    overdue: when === "after_due",
  });
}

function withhold(reason) {
  return {
    version: REGISTER_VERSION,
    cutoff: ISSUE_CUTOFF,
    status: "withheld",
    reason,
    reader: "source_records",
    accusation: null,
    genuine_gate: false,
    controls_verified: false,
    dispositions: [],
    counts: { positive: 0, dismissed: 0, unknown: 0 },
    identities: { positive: [], excluded: [] },
    shortfall: reason,
  };
}

function controlResult(control) {
  const disposition = classifyCandidate(control.candidate, control.context || {});
  return {
    id: control.id,
    passed: disposition.state === control.expected_state && disposition.reason === control.expected_reason && disposition.overdue === false,
    state: disposition.state,
    reason: disposition.reason,
    overdue: disposition.overdue,
  };
}

/**
 * Census the frozen pilot, or withhold on a version or population mismatch.
 * Synthetic examples never satisfy the genuine-promise gate.
 */
export function assessCorrectionCommitments(input = {}) {
  if (input.register_version !== REGISTER_VERSION) return withhold("release_mismatch");
  const ids = (input.candidates || []).map((candidate) => String(candidate.request_id));
  if (!sameIds(ids, PILOT_CANDIDATE_IDS)) return withhold("unreconciled_population");

  const context = { statements: input.statements || [], editions: input.editions || [] };
  const dispositions = input.candidates.map((candidate) => classifyCandidate(candidate, context));
  const controls = (input.controls || []).filter((control) => BOUNDARY_CONTROLS.includes(control.id));
  const controlResults = controls.map(controlResult);
  const controlsVerified = BOUNDARY_CONTROLS.every((id) => controlResults.some((result) => result.id === id && result.passed));
  const counts = { positive: 0, dismissed: 0, unknown: 0 };
  for (const disposition of dispositions) counts[disposition.state] += 1;
  const positive = dispositions.filter((disposition) => disposition.state === "positive" && disposition.synthetic !== true).map((disposition) => disposition.request_id);
  const excluded = dispositions.filter((disposition) => disposition.state === "dismissed").map((disposition) => disposition.request_id);
  const genuine = positive.length > 0 && controlsVerified;
  return {
    version: REGISTER_VERSION,
    cutoff: ISSUE_CUTOFF,
    status: "census",
    reason: genuine ? "verified" : "no_authenticated_promise",
    reader: "source_records",
    accusation: null,
    genuine_gate: genuine,
    controls_verified: controlsVerified,
    control_results: controlResults,
    dispositions,
    counts,
    identities: { positive, excluded },
    shortfall: genuine ? null : "no_authenticated_promise",
  };
}

export function portableEvidence(assessment) {
  if (!assessment || assessment.status !== "census") {
    return {
      version: REGISTER_VERSION,
      cutoff: ISSUE_CUTOFF,
      status: "withheld",
      reader: "source_records",
      accusation: null,
    };
  }
  return {
    version: assessment.version,
    cutoff: assessment.cutoff,
    status: assessment.status,
    reason: assessment.reason,
    reader: assessment.reader,
    accusation: null,
    genuine_gate: assessment.genuine_gate,
    controls_verified: assessment.controls_verified,
    counts: assessment.counts,
    identities: assessment.identities,
    dispositions: assessment.dispositions.map((disposition) => ({
      request_id: disposition.request_id,
      state: disposition.state,
      reason: disposition.reason,
      synthetic: disposition.synthetic,
      promise_substantiated: disposition.promise_substantiated,
      overdue: disposition.overdue,
      timeliness: disposition.timeliness,
      negative_conclusion: disposition.negative_conclusion,
      absent: disposition.absent,
      sources: disposition.sources,
    })),
  };
}
