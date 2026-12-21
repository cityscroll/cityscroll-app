// Opt-in pure calculation for linking retrospective City Record contract
// correction, republication, and amendment notices into reproducible chains.
// Does not modify existing notice fact extraction, promise evaluation, or
// any reader default. Never infers misconduct or invents missing deadlines.
//
// One call accepts at most 16 notices. That is the measured small-batch bound
// for this JavaScript linker (pairwise joins stay inside a fixed index walk).
// Larger batches return status "withheld" with reason "exceeds_link_bound"
// instead of truncating a chain.

import { createHash } from "node:crypto";

export const CHAIN_SCHEMA_VERSION = "notice-correction-chains.v1";
export const LINK_BATCH_LIMIT = 16;

const MONTHS = Object.freeze({
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
});

const RE_REQUEST_DETAIL_REF = new RegExp(
  "(?:RequestDetail/|\\b(?:request|notice)\\s*(?:id|#|no\\.?)\\s*[:#]?\\s*)(20[0-2]\\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3})\\b",
  "gi",
);
const RE_BASE_PIN = /^(\d{5}[A-Z]\d{4})(?:(\d{3})?(?:R\d{3})?)$/;
const RE_CORRECTION = /\b(?:corrected\s+notice|correction\s+notice|correction:|corrigend(?:um|a)|errat(?:um|a))\b/i;
const RE_REPUBLISHED = /\b(?:re-?published|re-?advertised|re-?issued)\b/i;
const RE_SUPERSEDES = /\b(?:updates\s+and\s+supersedes|this\s+(?:notice|rfq|rfp|ad|solicitation)\s+(?:updates\s+and\s+)?supersedes|supersedes?\s+the\s+(?:prior|previous|original|earlier|current|previously\s+published)|replaces?\s+the\s+(?:prior|previous|original|earlier)\s+(?:notice|ad|solicitation))\b/i;
const RE_AMENDMENT = /\b(?:addend(?:um|a)|amended|amendment|revised\s+(?:notice|contract|term|amount|due\s+date|date|deadline|bid|rfp|pin|closing|opening|hearing|proposal))\b/i;
const RE_PRIOR_NOTICE = /\b(?:prior|previous|previously\s+published|original|originally\s+posted|earlier)\s+(?:notice|ad|advertisement|solicitation|intent|edition|publication|on\b)/i;
const RE_ERROR_REASON = /\b(?:(?:published|printed|posted|listed|omitted|stated)\s+in\s+error|incorrect(?:ly)?\s+[a-z]+|inadvertent(?:ly)?|typographical\s+error|clerical\s+error|erroneous(?:ly)?|misprint|reflect\s+the\s+revised)\b/i;
const RE_FALSE_SUPERSEDE = /\b(?:q\s*&\s*a\s+will\s+supersede|supersede\s+and\s+replace\s+an\s+agreement)\b/gi;

// Only match dates inside explicit prior-notice / posted / dated context so
// contract start/end dates are never mistaken for the prior notice issue date.
const RE_PRIOR_DATE_CONTEXT = new RegExp(
  "(?:originally\\s+(?:posted|published|appeared|issued)|previously\\s+published\\s+(?:notice|ad|intent)(?:\\s+of\\s+intent)?(?:\\s+ad)?\\s+(?:dated|on)|original\\s+(?:notice|ad)(?:\\s+of\\s+intent)?(?:\\s+ad)?\\s+(?:published|issued|appeared|dated)?\\s*(?:on)?|prior\\s+(?:notice|ad)\\s+(?:dated|on|published\\s+on))\\s+((?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4})|(?:\\d{1,2}/\\d{1,2}/\\d{2,4}))",
  "gi",
);

const KIND_ORDER = Object.freeze([
  "explicit_request_id",
  "exact_pin",
  "base_pin_prefix",
  "agency_cited_date",
]);

function sha256(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function isoDate(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parsed = Date.parse(`${text}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10) === text ? text : null;
}

function dayDiff(fromIso, toIso) {
  const a = isoDate(fromIso);
  const b = isoDate(toIso);
  if (!a || !b) return null;
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function normalizeAgency(agency) {
  return String(agency ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseDatePhrase(raw) {
  const text = String(raw ?? "").trim();
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(text);
  if (slash) {
    const month = Number(slash[1]);
    const day = Number(slash[2]);
    let year = Number(slash[3]);
    if (year < 100) year += year >= 90 ? 1900 : 2000;
    const candidate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return isoDate(candidate);
  }
  const named = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(text);
  if (named) {
    const month = MONTHS[named[1].toLowerCase()];
    if (!month) return null;
    const day = Number(named[2]);
    const year = Number(named[3]);
    const candidate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return isoDate(candidate);
  }
  return null;
}

function emptyResult(status, reason) {
  return {
    schema_version: CHAIN_SCHEMA_VERSION,
    status,
    reason: reason ?? null,
    accusation: null,
    nodes: [],
    edges: [],
    chains: [],
    duplicates_dropped: [],
  };
}

/**
 * Normalize an NYC procurement PIN/EPIN while preserving raw identity.
 * Returns null for empty or too-short values so missing PINs never join.
 */
export function normalizePin(pin) {
  const raw = String(pin ?? "").trim();
  if (!raw) return null;
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (compact.length < 8) return null;
  const match = RE_BASE_PIN.exec(compact);
  if (match) {
    const base = match[1];
    return { raw, normalized: compact, base, has_suffix: compact !== base };
  }
  return { raw, normalized: compact, base: compact, has_suffix: false };
}

function collectBoundedMatches(matches, readValue) {
  const values = [];
  for (let index = 0; index < 16; index += 1) {
    if (index >= matches.length) break;
    const value = readValue(matches[index]);
    if (!value || values.includes(value)) continue;
    values.push(value);
  }
  values.sort();
  return values;
}

/**
 * Extract explicit RequestDetail IDs, prior-notice cited dates, and revision
 * signals from a single notice's text.
 */
export function extractCitedLinks(text, selfRequestId = "") {
  const body = String(text ?? "");
  const selfId = String(selfRequestId ?? "").trim();
  const requestMatches = [...body.matchAll(RE_REQUEST_DETAIL_REF)];
  const dateMatches = [...body.matchAll(RE_PRIOR_DATE_CONTEXT)];
  const requestIds = collectBoundedMatches(requestMatches, (match) => (
    match[1] && match[1] !== selfId ? match[1] : null
  ));
  const citedDates = collectBoundedMatches(dateMatches, (match) => parseDatePhrase(match[1]));

  const supersedesBody = body.replace(RE_FALSE_SUPERSEDE, " ");
  const signals = {
    is_correction: RE_CORRECTION.test(body),
    is_republished: RE_REPUBLISHED.test(body),
    supersedes_prior: RE_SUPERSEDES.test(supersedesBody),
    is_amendment: RE_AMENDMENT.test(body),
    prior_notice_ref: RE_PRIOR_NOTICE.test(body),
    error_reason: RE_ERROR_REASON.test(body),
  };

  return {
    request_ids: requestIds,
    cited_dates: citedDates,
    signals,
  };
}

function classifyRevisionKind(signals) {
  if (signals.supersedes_prior) return "supersedes";
  if (signals.is_correction) return "correction";
  if (signals.is_republished) return "republication";
  if (signals.is_amendment) return "amendment";
  return "followup";
}

function hasRevisionLanguage(signals) {
  return Boolean(
    signals.is_correction
    || signals.is_republished
    || signals.supersedes_prior
    || signals.is_amendment
    || signals.prior_notice_ref
    || signals.error_reason,
  );
}

function normalizeNotice(raw) {
  const requestId = String(raw?.request_id ?? "").trim();
  if (!requestId) return null;
  const text = String(raw?.evidence_text ?? raw?.text ?? "");
  const publicationDate = isoDate(raw?.publication_date);
  const dueDate = isoDate(raw?.due_date ?? raw?.applicable_due_date);
  const pinInfo = normalizePin(raw?.pin);
  const agencyName = String(raw?.agency_name ?? "").trim() || null;
  const agencyKey = normalizeAgency(agencyName);
  const extracted = extractCitedLinks(text, requestId);

  return {
    request_id: requestId,
    publication_date: publicationDate,
    due_date: dueDate,
    comment_window_days: publicationDate && dueDate ? dayDiff(publicationDate, dueDate) : null,
    agency_name: agencyName,
    agency_key: agencyKey,
    section_name: String(raw?.section_name ?? "").trim() || null,
    short_title: String(raw?.short_title ?? "").trim() || null,
    pin: pinInfo ? pinInfo.raw : null,
    pin_info: pinInfo,
    source_url: raw?.source_url ? String(raw.source_url) : `https://a856-cityrecord.nyc.gov/RequestDetail/${requestId}`,
    evidence_sha256: raw?.evidence_sha256 ? String(raw.evidence_sha256) : sha256(text),
    extracted,
  };
}

function matchedKindsFor(existing, kind) {
  const flags = {
    explicit_request_id: false,
    exact_pin: false,
    base_pin_prefix: false,
    agency_cited_date: false,
  };
  flags[kind] = true;
  if (existing) {
    for (let index = 0; index < 4; index += 1) {
      const name = KIND_ORDER[index];
      if (existing.matched_kinds.includes(name)) flags[name] = true;
    }
  }
  const matched = [];
  for (let index = 0; index < 4; index += 1) {
    const name = KIND_ORDER[index];
    if (flags[name]) matched.push(name);
  }
  return matched;
}

function dateDiscrepancyFor(existing, fromNode, toNode) {
  if (existing?.date_discrepancy) return existing.date_discrepancy;
  if (!fromNode.publication_date || toNode.extracted.cited_dates.length === 0) return null;
  if (toNode.extracted.cited_dates.includes(fromNode.publication_date)) return null;
  let nearest = null;
  for (let index = 0; index < 16; index += 1) {
    const cited = toNode.extracted.cited_dates[index];
    if (cited === undefined) break;
    const delta = dayDiff(cited, fromNode.publication_date);
    if (delta !== null && (nearest === null || Math.abs(delta) < Math.abs(nearest.delta_days))) {
      nearest = { cited_date: cited, actual_date: fromNode.publication_date, delta_days: delta };
    }
  }
  if (nearest && Math.abs(nearest.delta_days) <= 45) return nearest;
  return null;
}

function addCandidateEdge(edgeMap, fromNode, toNode, kind) {
  if (fromNode.request_id === toNode.request_id) return;
  const key = `${fromNode.request_id}->${toNode.request_id}`;
  const existing = edgeMap.get(key);
  const matchedKinds = matchedKindsFor(existing, kind);
  const primaryKind = matchedKinds[0];
  const primaryConfidence = primaryKind === "explicit_request_id" || primaryKind === "exact_pin" ? "high" : "medium";
  const pinChanged = fromNode.pin_info && toNode.pin_info && fromNode.pin_info.normalized !== toNode.pin_info.normalized
    ? { from: fromNode.pin, to: toNode.pin }
    : null;

  edgeMap.set(key, {
    from_request_id: fromNode.request_id,
    to_request_id: toNode.request_id,
    kind: primaryKind,
    confidence: primaryConfidence,
    matched_kinds: matchedKinds,
    revision_kind: classifyRevisionKind(toNode.extracted.signals),
    days_between: dayDiff(fromNode.publication_date, toNode.publication_date),
    pin_changed: pinChanged,
    date_discrepancy: dateDiscrepancyFor(existing, fromNode, toNode),
    to_comment_window_days: toNode.comment_window_days,
  });
}

function sortNodesChrono(a, b) {
  const da = a.publication_date ?? "9999-99-99";
  const db = b.publication_date ?? "9999-99-99";
  if (da !== db) return da < db ? -1 : 1;
  return a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0;
}

function samePinKey(left, right, allowCrossAgencyPin) {
  if (!left.pin_info || !right.pin_info) return false;
  if (left.pin_info.normalized !== right.pin_info.normalized) return false;
  if (allowCrossAgencyPin) return true;
  return left.agency_key === right.agency_key;
}

function sameBaseKey(left, right, allowCrossAgencyPin) {
  if (!left.pin_info || !right.pin_info) return false;
  if (left.pin_info.base !== right.pin_info.base) return false;
  if (allowCrossAgencyPin) return true;
  return left.agency_key === right.agency_key;
}

/**
 * Link City Record procurement/contract notices into deterministic revision
 * chains using four ranked join strategies:
 *   1. explicit_request_id  (RequestDetail/<id> reference)
 *   2. exact_pin            (same normalized full PIN, same agency)
 *   3. base_pin_prefix      (same base PIN across suffix change + revision text)
 *   4. agency_cited_date    (same agency + cited prior-notice date)
 */
export function linkCorrectionChains(notices, options = {}) {
  if (!Array.isArray(notices)) return emptyResult("withheld", "invalid_input");
  if (notices.length > LINK_BATCH_LIMIT) return emptyResult("withheld", "exceeds_link_bound");

  const allowCrossAgencyPin = options.allowCrossAgencyPin === true;
  const maxEdgesPerNode = Number.isInteger(options.maxEdgesPerNode) ? options.maxEdgesPerNode : 10;
  const byId = new Map();
  const duplicatesDropped = [];
  const nodes = [];

  for (let index = 0; index < 16; index += 1) {
    if (index >= notices.length) break;
    const node = normalizeNotice(notices[index]);
    if (!node) continue;
    if (byId.has(node.request_id)) {
      duplicatesDropped.push(node.request_id);
      continue;
    }
    byId.set(node.request_id, node);
    nodes.push(node);
  }
  nodes.sort(sortNodesChrono);

  const edgeMap = new Map();

  for (let toIndex = 0; toIndex < 16; toIndex += 1) {
    if (toIndex >= nodes.length) break;
    const toNode = nodes[toIndex];
    for (let refIndex = 0; refIndex < 16; refIndex += 1) {
      const refId = toNode.extracted.request_ids[refIndex];
      if (refId === undefined) break;
      const fromNode = byId.get(refId);
      if (fromNode) addCandidateEdge(edgeMap, fromNode, toNode, "explicit_request_id");
    }
  }

  for (let currIndex = 0; currIndex < 16; currIndex += 1) {
    if (currIndex >= nodes.length) break;
    const curr = nodes[currIndex];
    let prev = null;
    for (let prevIndex = 0; prevIndex < 16; prevIndex += 1) {
      if (prevIndex >= currIndex) break;
      const cand = nodes[prevIndex];
      if (samePinKey(cand, curr, allowCrossAgencyPin)) prev = cand;
    }
    if (prev && prev.publication_date && curr.publication_date && prev.publication_date < curr.publication_date) {
      addCandidateEdge(edgeMap, prev, curr, "exact_pin");
    }
  }

  for (let toIndex = 0; toIndex < 16; toIndex += 1) {
    if (toIndex >= nodes.length) break;
    const toNode = nodes[toIndex];
    if (!toNode.pin_info || !hasRevisionLanguage(toNode.extracted.signals)) continue;
    const priors = [];
    for (let prevIndex = 0; prevIndex < 16; prevIndex += 1) {
      if (prevIndex >= nodes.length) break;
      const cand = nodes[prevIndex];
      if (cand.request_id === toNode.request_id) continue;
      if (!sameBaseKey(cand, toNode, allowCrossAgencyPin)) continue;
      if (!cand.pin_info || cand.pin_info.normalized === toNode.pin_info.normalized) continue;
      if (!cand.publication_date || !toNode.publication_date) continue;
      if (cand.publication_date < toNode.publication_date) priors.push(cand);
    }
    if (priors.length > 0 && priors.length <= maxEdgesPerNode) {
      addCandidateEdge(edgeMap, priors[priors.length - 1], toNode, "base_pin_prefix");
    }
  }

  for (let toIndex = 0; toIndex < 16; toIndex += 1) {
    if (toIndex >= nodes.length) break;
    const toNode = nodes[toIndex];
    if (!toNode.agency_key || toNode.extracted.cited_dates.length === 0) continue;
    if (!hasRevisionLanguage(toNode.extracted.signals)) continue;
    for (let dateIndex = 0; dateIndex < 16; dateIndex += 1) {
      const citedDate = toNode.extracted.cited_dates[dateIndex];
      if (citedDate === undefined) break;
      const matches = [];
      for (let candIndex = 0; candIndex < 16; candIndex += 1) {
        if (candIndex >= nodes.length) break;
        const cand = nodes[candIndex];
        if (cand.request_id === toNode.request_id) continue;
        if (cand.agency_key !== toNode.agency_key) continue;
        if (cand.publication_date !== citedDate) continue;
        if (toNode.publication_date && !(cand.publication_date < toNode.publication_date)) continue;
        matches.push(cand);
      }
      if (matches.length === 1) addCandidateEdge(edgeMap, matches[0], toNode, "agency_cited_date");
    }
  }

  const edges = [];
  edgeMap.forEach((edge) => {
    edges.push(edge);
  });
  edges.sort((a, b) => {
    const ka = `${a.from_request_id}->${a.to_request_id}`;
    const kb = `${b.from_request_id}->${b.to_request_id}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const parent = [];
  for (let index = 0; index < 16; index += 1) {
    if (index >= nodes.length) break;
    parent.push(index);
  }
  const find = (start) => {
    let root = start;
    for (let hop = 0; hop < 16; hop += 1) {
      if (parent[root] === root) break;
      root = parent[root];
    }
    return root;
  };
  const union = (left, right) => {
    const rootLeft = find(left);
    const rootRight = find(right);
    if (rootLeft !== rootRight) parent[rootRight] = rootLeft;
  };
  edges.forEach((edge) => {
    const fromIndex = nodes.findIndex((node) => node.request_id === edge.from_request_id);
    const toIndex = nodes.findIndex((node) => node.request_id === edge.to_request_id);
    if (fromIndex >= 0 && toIndex >= 0) union(fromIndex, toIndex);
  });

  const chains = [];
  for (let rootIndex = 0; rootIndex < 16; rootIndex += 1) {
    if (rootIndex >= nodes.length) break;
    if (find(rootIndex) !== rootIndex) continue;
    const members = [];
    for (let memberIndex = 0; memberIndex < 16; memberIndex += 1) {
      if (memberIndex >= nodes.length) break;
      if (find(memberIndex) === rootIndex) members.push(nodes[memberIndex]);
    }
    if (members.length < 2) continue;
    const chainEdges = [];
    edges.forEach((edge) => {
      const fromIn = members.some((member) => member.request_id === edge.from_request_id);
      const toIn = members.some((member) => member.request_id === edge.to_request_id);
      if (fromIn && toIn) chainEdges.push(edge);
    });
    let hasDateDiscrepancy = false;
    let hasPinChange = false;
    chainEdges.forEach((edge) => {
      if (edge.date_discrepancy !== null) hasDateDiscrepancy = true;
      if (edge.pin_changed !== null) hasPinChange = true;
    });
    chains.push({
      chain_id: sha256(members.map((member) => member.request_id).join("|")).slice(0, 12),
      agency_name: members[0].agency_name,
      pin_base: members[0].pin_info?.base ?? null,
      member_ids: members.map((member) => member.request_id),
      member_count: members.length,
      date_span: {
        earliest: members[0].publication_date,
        latest: members[members.length - 1].publication_date,
      },
      has_date_discrepancy: hasDateDiscrepancy,
      has_pin_change: hasPinChange,
      edges: chainEdges,
    });
  }
  chains.sort((left, right) => left.chain_id.localeCompare(right.chain_id));

  let dateDiscrepancyCount = 0;
  let pinChangeCount = 0;
  edges.forEach((edge) => {
    if (edge.date_discrepancy !== null) dateDiscrepancyCount += 1;
    if (edge.pin_changed !== null) pinChangeCount += 1;
  });

  return {
    schema_version: CHAIN_SCHEMA_VERSION,
    status: "linked",
    accusation: null,
    summary: {
      notice_count: nodes.length,
      edge_count: edges.length,
      chain_count: chains.length,
      date_discrepancy_count: dateDiscrepancyCount,
      pin_change_count: pinChangeCount,
      duplicates_dropped_count: duplicatesDropped.length,
    },
    duplicates_dropped: duplicatesDropped,
    nodes: nodes.map((node) => ({
      request_id: node.request_id,
      publication_date: node.publication_date,
      due_date: node.due_date,
      comment_window_days: node.comment_window_days,
      agency_name: node.agency_name,
      pin: node.pin,
      pin_base: node.pin_info?.base ?? null,
      source_url: node.source_url,
      evidence_sha256: node.evidence_sha256,
      cited_request_ids: node.extracted.request_ids,
      cited_dates: node.extracted.cited_dates,
      signals: node.extracted.signals,
    })),
    edges,
    chains,
  };
}
