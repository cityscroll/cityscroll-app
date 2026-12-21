// Opt-in pure calculation for linking retrospective City Record contract
// correction, republication, and amendment notices into reproducible chains.
// Does not modify existing notice fact extraction, promise evaluation, or
// any reader default. Never infers misconduct or invents missing deadlines.

import { createHash } from "node:crypto";

export const CHAIN_SCHEMA_VERSION = "notice-correction-chains.v1";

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

const EDGE_RANK = Object.freeze({
  explicit_request_id: 4,
  exact_pin: 3,
  base_pin_prefix: 2,
  agency_cited_date: 1,
});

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

/**
 * Extract explicit RequestDetail IDs, prior-notice cited dates, and revision
 * signals from a single notice's text.
 */
export function extractCitedLinks(text, selfRequestId = "") {
  const body = String(text ?? "");
  const selfId = String(selfRequestId ?? "").trim();

  const requestIds = new Set();
  for (const match of body.matchAll(RE_REQUEST_DETAIL_REF)) {
    if (match[1] && match[1] !== selfId) requestIds.add(match[1]);
  }

  const citedDates = new Set();
  for (const match of body.matchAll(RE_PRIOR_DATE_CONTEXT)) {
    const iso = parseDatePhrase(match[1]);
    if (iso) citedDates.add(iso);
  }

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
    request_ids: [...requestIds].sort(),
    cited_dates: [...citedDates].sort(),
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

function addCandidateEdge(edgeMap, fromNode, toNode, kind, extra = {}) {
  if (fromNode.request_id === toNode.request_id) return;
  const key = `${fromNode.request_id}->${toNode.request_id}`;
  const existing = edgeMap.get(key);
  const confidence = kind === "explicit_request_id" || kind === "exact_pin" ? "high" : "medium";
  const matchedKinds = existing ? [...new Set([...existing.matched_kinds, kind])] : [kind];
  const primaryKind = existing && EDGE_RANK[existing.kind] >= EDGE_RANK[kind] ? existing.kind : kind;
  const primaryConfidence = primaryKind === "explicit_request_id" || primaryKind === "exact_pin" ? "high" : "medium";

  let dateDiscrepancy = existing?.date_discrepancy ?? null;
  if (!dateDiscrepancy && fromNode.publication_date && toNode.extracted.cited_dates.length > 0) {
    const exactHit = toNode.extracted.cited_dates.includes(fromNode.publication_date);
    if (!exactHit) {
      let nearest = null;
      for (const cited of toNode.extracted.cited_dates) {
        const delta = dayDiff(cited, fromNode.publication_date);
        if (delta !== null && (nearest === null || Math.abs(delta) < Math.abs(nearest.delta_days))) {
          nearest = { cited_date: cited, actual_date: fromNode.publication_date, delta_days: delta };
        }
      }
      if (nearest && Math.abs(nearest.delta_days) <= 45) {
        dateDiscrepancy = nearest;
      }
    }
  }

  const pinChanged = fromNode.pin_info && toNode.pin_info && fromNode.pin_info.normalized !== toNode.pin_info.normalized
    ? { from: fromNode.pin, to: toNode.pin }
    : null;

  edgeMap.set(key, {
    from_request_id: fromNode.request_id,
    to_request_id: toNode.request_id,
    kind: primaryKind,
    confidence: primaryConfidence,
    matched_kinds: matchedKinds.sort((a, b) => EDGE_RANK[b] - EDGE_RANK[a]),
    revision_kind: classifyRevisionKind(toNode.extracted.signals),
    days_between: dayDiff(fromNode.publication_date, toNode.publication_date),
    pin_changed: pinChanged,
    date_discrepancy: dateDiscrepancy,
    to_comment_window_days: toNode.comment_window_days,
    ...extra,
  });
}

function sortNodesChrono(a, b) {
  const da = a.publication_date ?? "9999-99-99";
  const db = b.publication_date ?? "9999-99-99";
  if (da !== db) return da < db ? -1 : 1;
  return a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0;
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
  if (!Array.isArray(notices)) {
    return {
      schema_version: CHAIN_SCHEMA_VERSION,
      status: "withheld",
      reason: "invalid_input",
      nodes: [],
      edges: [],
      chains: [],
      duplicates_dropped: [],
      accusation: null,
    };
  }

  const allowCrossAgencyPin = options.allowCrossAgencyPin === true;
  const maxEdgesPerNode = Number.isInteger(options.maxEdgesPerNode) ? options.maxEdgesPerNode : 10;
  const byId = new Map();
  const duplicatesDropped = [];

  for (const raw of notices) {
    const node = normalizeNotice(raw);
    if (!node) continue;
    if (byId.has(node.request_id)) {
      duplicatesDropped.push(node.request_id);
      continue;
    }
    byId.set(node.request_id, node);
  }

  const nodes = [...byId.values()].sort(sortNodesChrono);
  const edgeMap = new Map();

  // 1. Explicit RequestDetail/<id> link (highest confidence).
  for (const toNode of nodes) {
    for (const refId of toNode.extracted.request_ids) {
      const fromNode = byId.get(refId);
      if (fromNode) {
        addCandidateEdge(edgeMap, fromNode, toNode, "explicit_request_id");
      }
    }
  }

  // 2. Exact normalized PIN link (adjacent chronological pairs within agency).
  const byFullPin = new Map();
  for (const node of nodes) {
    if (!node.pin_info) continue;
    const key = allowCrossAgencyPin ? node.pin_info.normalized : `${node.agency_key}|${node.pin_info.normalized}`;
    if (!byFullPin.has(key)) byFullPin.set(key, []);
    byFullPin.get(key).push(node);
  }
  for (const group of byFullPin.values()) {
    for (let i = 1; i < group.length; i += 1) {
      const prev = group[i - 1];
      const curr = group[i];
      if (prev.publication_date && curr.publication_date && prev.publication_date < curr.publication_date) {
        addCandidateEdge(edgeMap, prev, curr, "exact_pin");
      }
    }
  }

  // 3. Base PIN prefix across suffix changes (requires revision language on `to`).
  const byBasePin = new Map();
  for (const node of nodes) {
    if (!node.pin_info) continue;
    const key = allowCrossAgencyPin ? node.pin_info.base : `${node.agency_key}|${node.pin_info.base}`;
    if (!byBasePin.has(key)) byBasePin.set(key, []);
    byBasePin.get(key).push(node);
  }
  for (const group of byBasePin.values()) {
    for (const toNode of group) {
      if (!hasRevisionLanguage(toNode.extracted.signals)) continue;
      const priors = group.filter(
        (cand) => cand.request_id !== toNode.request_id
          && cand.pin_info.normalized !== toNode.pin_info.normalized
          && cand.publication_date
          && toNode.publication_date
          && cand.publication_date < toNode.publication_date,
      );
      if (priors.length > 0 && priors.length <= maxEdgesPerNode) {
        addCandidateEdge(edgeMap, priors[priors.length - 1], toNode, "base_pin_prefix");
      }
    }
  }

  // 4. Same-agency exact cited prior-notice date (for cases where PIN changed or is absent).
  for (const toNode of nodes) {
    if (!toNode.agency_key || toNode.extracted.cited_dates.length === 0) continue;
    if (!hasRevisionLanguage(toNode.extracted.signals)) continue;
    for (const citedDate of toNode.extracted.cited_dates) {
      const matches = nodes.filter(
        (cand) => cand.request_id !== toNode.request_id
          && cand.agency_key === toNode.agency_key
          && cand.publication_date === citedDate
          && (!toNode.publication_date || cand.publication_date < toNode.publication_date),
      );
      // Only auto-link when unambiguous (single prior notice on that exact agency+date).
      if (matches.length === 1) {
        addCandidateEdge(edgeMap, matches[0], toNode, "agency_cited_date");
      }
    }
  }

  const edges = [...edgeMap.values()].sort((a, b) => {
    const ka = `${a.from_request_id}->${a.to_request_id}`;
    const kb = `${b.from_request_id}->${b.to_request_id}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  // Build connected components via union-find over linked edges only.
  const parent = new Map(nodes.map((n) => [n.request_id, n.request_id]));
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) {
      const next = parent.get(x);
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const edge of edges) union(edge.from_request_id, edge.to_request_id);

  const groups = new Map();
  for (const node of nodes) {
    const root = find(node.request_id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(node);
  }

  const chains = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort(sortNodesChrono);
    const memberIds = new Set(members.map((m) => m.request_id));
    const chainEdges = edges.filter((e) => memberIds.has(e.from_request_id) && memberIds.has(e.to_request_id));
    chains.push({
      chain_id: sha256(members.map((m) => m.request_id).join("|")).slice(0, 12),
      agency_name: members[0].agency_name,
      pin_base: members[0].pin_info?.base ?? null,
      member_ids: members.map((m) => m.request_id),
      member_count: members.length,
      date_span: {
        earliest: members[0].publication_date,
        latest: members[members.length - 1].publication_date,
      },
      has_date_discrepancy: chainEdges.some((e) => e.date_discrepancy !== null),
      has_pin_change: chainEdges.some((e) => e.pin_changed !== null),
      edges: chainEdges,
    });
  }
  chains.sort((a, b) => a.chain_id.localeCompare(b.chain_id));

  return {
    schema_version: CHAIN_SCHEMA_VERSION,
    status: "linked",
    accusation: null,
    summary: {
      notice_count: nodes.length,
      edge_count: edges.length,
      chain_count: chains.length,
      date_discrepancy_count: edges.filter((e) => e.date_discrepancy !== null).length,
      pin_change_count: edges.filter((e) => e.pin_changed !== null).length,
      duplicates_dropped_count: duplicatesDropped.length,
    },
    duplicates_dropped: duplicatesDropped,
    nodes: nodes.map((n) => ({
      request_id: n.request_id,
      publication_date: n.publication_date,
      due_date: n.due_date,
      comment_window_days: n.comment_window_days,
      agency_name: n.agency_name,
      pin: n.pin,
      pin_base: n.pin_info?.base ?? null,
      source_url: n.source_url,
      evidence_sha256: n.evidence_sha256,
      cited_request_ids: n.extracted.request_ids,
      cited_dates: n.extracted.cited_dates,
      signals: n.extracted.signals,
    })),
    edges,
    chains,
  };
}
