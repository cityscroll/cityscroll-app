/**
 * Indexed research reads over one verified research release.
 *
 * A research release is a Data-owned generation: a small set of dated relation
 * rows, already ordered by their read key. This module validates a candidate
 * generation as a whole, keeps the last verified one (and the one before it)
 * in a value-typed state, and answers one bounded question at a time:
 *
 *   release · family · relation direction · stable entity · coverage ·
 *   effective date · knowledge date · cursor
 *
 * Two dates stay apart. The effective date is when the civic fact held. The
 * knowledge date is when the release first carried that assertion, so a late
 * correction changes what a later reader knows without rewriting what an
 * earlier reader could have known. A read is keyed to one entity and one
 * direction: it never expands the graph, never joins publishers at request
 * time, and never offers a past state of the composed graph, which is not
 * retained (see the civic time ledger).
 *
 * Everything here is pure. Nothing fetches, reads a clock, or contacts a
 * publisher; the caller hands in the release document and the query.
 */
import {
  AS_OF_QUERY_KEY,
  CIVIC_TIME_LEDGER_CASE_FAMILIES,
  KNOWN_AS_OF_QUERY_KEY,
  RESEARCH_RELATION_CASE_FAMILY,
  normalizeAsOfDay,
} from "./civic_time_ledger.mjs";

export const RESEARCH_RELEASE_SCHEMA = "cityscroll.research_release.v1";
export const RESEARCH_READ_SCHEMA = "cityscroll.research_read.v1";
export const RESEARCH_READ_STATE_SCHEMA = "cityscroll.research_read_state.v1";
export const RESEARCH_REFRESH_RECEIPT_SCHEMA = "cityscroll.research_read_refresh.v1";
export const RESEARCH_ATTACHMENT_SCHEMA = "cityscroll.research_read_attachment.v1";
export const RESEARCH_RELEASE_OWNER = "data";
export const RESEARCH_RELEASE_SCHEMA_MAJORS = Object.freeze([1]);
export const RESEARCH_RELEASE_ID_RE = /^\d{8}T\d{6}Z-[a-f0-9]{12}$/;
export const RESEARCH_READ_DIRECTIONS = Object.freeze(["out", "in"]);
export const RESEARCH_COVERAGE_STATES = Object.freeze(["complete", "partial", "not_published"]);
export const RESEARCH_READ_ACCESS = "public";

/**
 * Existing reads a research projection may ride on: an analytical read, a
 * graph-evidence payload, a facet, or an as-of route. The attachment is one
 * additive key; the read it rides on keeps its own measures and filters.
 */
export const RESEARCH_ATTACHMENT_KEY = "research";
export const RESEARCH_READ_SURFACES = Object.freeze(["analytical_read", "graph_evidence", "facet", "as_of_route"]);

/**
 * Shared resource and publication limits. A release or a read past a limit is
 * refused; nothing is truncated silently.
 */
export const RESEARCH_READ_LIMITS = Object.freeze({
  maxReleaseRows: 40000,
  maxFamilies: 16,
  maxRowsPerEntity: 200,
  maxPageSize: 50,
  defaultPageSize: 25,
  maxScannedRows: 200,
});

export const RESEARCH_READ_DOES_NOT_ESTABLISH = Object.freeze([
  "A past state of the composed graph across publishers",
  "That two sources sharing one root are independent confirmation",
  "Which of two conflicting intervals is correct",
  "Anything about an entity, family or period the release does not cover",
]);

const SHA256_RE = /^[a-f0-9]{64}$/;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const ROW_FIELD_SET = new Set([
  "row_id", "release_id", "family", "direction", "entity_id", "counterpart_id",
  "effective_from", "effective_to", "known_from", "known_to",
  "version", "source_id", "root_id", "value",
]);
const CURSOR_VERSION = "r1";
const SEP = "\u0001";

const refuse = (reason, detail = {}) => ({ ok: false, reason, ...detail });
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const token = (value) => (typeof value === "string" && TOKEN_RE.test(value) ? value : null);
const readKey = (family, direction, entityId) => `${family}${SEP}${direction}${SEP}${entityId}`;

function appliedLimits(overrides) {
  const next = { ...RESEARCH_READ_LIMITS };
  if (!isObject(overrides)) return next;
  for (const key of Object.keys(RESEARCH_READ_LIMITS)) {
    const value = overrides[key];
    // A caller may only tighten a limit; a wider request keeps the shared ceiling.
    if (Number.isInteger(value) && value >= 0 && value < next[key]) next[key] = value;
  }
  return next;
}

/** Sortable identity of one row inside a release: read key first, then both clocks. */
function rowOrderKey(row) {
  return [row.family, row.direction, row.entity_id, row.effective_from, row.known_from, row.row_id].join(SEP);
}

/** One canonical line per row; the release digest is the SHA-256 of these lines joined by newlines. */
export function researchRowDigestLine(row) {
  return JSON.stringify([
    row.row_id, row.release_id, row.family, row.direction, row.entity_id, row.counterpart_id,
    row.effective_from, row.effective_to, row.known_from, row.known_to,
    row.version, row.source_id, row.root_id, row.value,
  ]);
}

function validateRow(row, release, familyById) {
  if (!isObject(row)) return "row_not_object";
  for (const field of Object.keys(row)) {
    if (!ROW_FIELD_SET.has(field)) return "row_field_not_published";
  }
  if (row.release_id !== release.release_id) return "mixed_generations";
  const family = familyById.get(row.family);
  if (!family) return "row_family_not_declared";
  if (!RESEARCH_READ_DIRECTIONS.includes(row.direction) || !family.directions.includes(row.direction)) {
    return "row_direction_not_declared";
  }
  if (!token(row.row_id) || !token(row.entity_id) || !token(row.counterpart_id)) return "row_identity_invalid";
  if (!token(row.source_id) || !token(row.root_id)) return "row_source_invalid";
  if (!Number.isInteger(row.version) || row.version < 1) return "row_version_invalid";
  if (typeof row.value !== "string" || row.value.length > 240) return "row_value_invalid";
  const effectiveFrom = normalizeAsOfDay(row.effective_from);
  const knownFrom = normalizeAsOfDay(row.known_from);
  if (!effectiveFrom || effectiveFrom !== row.effective_from) return "row_effective_date_invalid";
  if (!knownFrom || knownFrom !== row.known_from) return "row_knowledge_date_invalid";
  if (row.effective_to !== null && (normalizeAsOfDay(row.effective_to) !== row.effective_to || row.effective_to <= effectiveFrom)) {
    return "row_effective_interval_invalid";
  }
  if (row.known_to !== null && (normalizeAsOfDay(row.known_to) !== row.known_to || row.known_to <= knownFrom)) {
    return "row_knowledge_interval_invalid";
  }
  if (knownFrom < release.vintage.knowledge_from || knownFrom > release.vintage.knowledge_through) {
    return "row_knowledge_date_outside_vintage";
  }
  return null;
}

function validateFamilies(families, limits) {
  if (!Array.isArray(families) || families.length === 0) return refuse("families_missing");
  if (families.length > limits.maxFamilies) return refuse("family_limit_exceeded", { limit: limits.maxFamilies });
  const byId = new Map();
  // At most 16 families: the shared ceiling, which a caller can only lower.
  for (let position = 0; position < 16; position += 1) {
    if (position >= families.length) break;
    const family = families[position];
    if (!isObject(family) || !token(family.id) || !token(family.relation)) return refuse("family_invalid");
    if (byId.has(family.id)) return refuse("family_duplicate", { family: family.id });
    const directions = Array.isArray(family.directions) ? family.directions.slice(0, RESEARCH_READ_DIRECTIONS.length + 1) : [];
    if (directions.length === 0 || directions.length > RESEARCH_READ_DIRECTIONS.length
      || directions.some((direction) => !RESEARCH_READ_DIRECTIONS.includes(direction))) {
      return refuse("family_direction_invalid", { family: family.id });
    }
    const coverage = family.coverage;
    if (!isObject(coverage) || !RESEARCH_COVERAGE_STATES.includes(coverage.status)) {
      return refuse("family_coverage_invalid", { family: family.id });
    }
    const from = coverage.effective_from == null ? null : normalizeAsOfDay(coverage.effective_from);
    const to = coverage.effective_to == null ? null : normalizeAsOfDay(coverage.effective_to);
    if ((coverage.effective_from != null && !from) || (coverage.effective_to != null && !to)) {
      return refuse("family_coverage_invalid", { family: family.id });
    }
    if (!Number.isInteger(family.row_count) || family.row_count < 0) return refuse("family_count_invalid", { family: family.id });
    byId.set(family.id, Object.freeze({
      id: family.id,
      relation: family.relation,
      directions: Object.freeze(directions),
      coverage: Object.freeze({ status: coverage.status, effective_from: from, effective_to: to }),
      row_count: family.row_count,
    }));
  }
  return { ok: true, byId };
}

/**
 * Validate one Data generation as a whole and build its read index.
 *
 * The rows must already be in read-key order, so the index is one offset range
 * per (family, direction, entity) and a lookup is a single map read. Any
 * failure refuses the whole generation; there is no partially admitted release.
 */
export function validateResearchRelease(release, options = {}) {
  const limits = appliedLimits(options.limits);
  if (!isObject(release)) return refuse("release_absent");
  if (release.schema !== RESEARCH_RELEASE_SCHEMA) return refuse("wrong_schema", { schema: release.schema ?? null });
  if (!RESEARCH_RELEASE_SCHEMA_MAJORS.includes(release.schema_major)) {
    return refuse("unsupported_schema_major", { schema_major: release.schema_major ?? null });
  }
  if (typeof release.release_id !== "string" || !RESEARCH_RELEASE_ID_RE.test(release.release_id)) return refuse("release_id_invalid");
  if (release.owner !== RESEARCH_RELEASE_OWNER) return refuse("release_owner_not_data");
  if (release.access !== RESEARCH_READ_ACCESS) return refuse("unsupported_access", { access: release.access ?? null });
  if (!CIVIC_TIME_LEDGER_CASE_FAMILIES.includes(RESEARCH_RELATION_CASE_FAMILY)) return refuse("clock_contract_not_admitted");
  // A release that claims to carry past states of the composed graph is refused:
  // that history is not retained, and a dated relation row is not a graph snapshot.
  if (release.history?.composed_graph_snapshots !== false || Object.hasOwn(release, "graph_snapshots")) {
    return refuse("implied_historical_graph_snapshot");
  }
  const vintage = release.vintage;
  if (!isObject(vintage) || typeof vintage.produced_at !== "string" || Number.isNaN(Date.parse(vintage.produced_at))) {
    return refuse("vintage_invalid");
  }
  const knowledgeFrom = normalizeAsOfDay(vintage.knowledge_from);
  const knowledgeThrough = normalizeAsOfDay(vintage.knowledge_through);
  if (!knowledgeFrom || !knowledgeThrough || knowledgeFrom > knowledgeThrough
    || knowledgeThrough > vintage.produced_at.slice(0, 10)) {
    return refuse("vintage_invalid");
  }
  const verification = release.verification;
  if (!isObject(verification) || verification.status !== "verified") return refuse("release_not_verified");
  if (typeof verification.content_sha256 !== "string" || !SHA256_RE.test(verification.content_sha256)) {
    return refuse("release_digest_invalid");
  }
  if (!Array.isArray(release.rows)) return refuse("rows_missing");
  if (release.rows.length > limits.maxReleaseRows) {
    return refuse("resource_limit", { resource: "release_rows", limit: limits.maxReleaseRows, required: release.rows.length });
  }
  if (verification.row_count !== release.rows.length) return refuse("row_count_mismatch");
  const families = validateFamilies(release.families, limits);
  if (!families.ok) return families;

  const index = new Map();
  const familyCounts = new Map();
  const rows = [];
  const canonical = [];
  let previousOrder = null;
  let currentKey = null;
  let currentStart = 0;
  const bounded = release.rows.slice(0, limits.maxReleaseRows);
  for (let position = 0; position < bounded.length; position += 1) {
    const row = bounded[position];
    const reason = validateRow(row, release, families.byId);
    if (reason) return refuse(reason, { row: position });
    const order = rowOrderKey(row);
    if (previousOrder !== null && order <= previousOrder) return refuse("rows_out_of_order", { row: position });
    previousOrder = order;
    const key = readKey(row.family, row.direction, row.entity_id);
    if (key !== currentKey) {
      if (currentKey !== null) index.set(currentKey, Object.freeze([currentStart, position]));
      currentKey = key;
      currentStart = position;
    }
    if (position - currentStart >= limits.maxRowsPerEntity) {
      return refuse("entity_fanout_exceeds_bound", { row: position, limit: limits.maxRowsPerEntity });
    }
    familyCounts.set(row.family, (familyCounts.get(row.family) || 0) + 1);
    rows.push(Object.freeze({ ...row }));
    canonical.push(researchRowDigestLine(row));
  }
  if (currentKey !== null) index.set(currentKey, Object.freeze([currentStart, bounded.length]));
  for (const family of families.byId.values()) {
    if ((familyCounts.get(family.id) || 0) !== family.row_count) return refuse("family_count_mismatch", { family: family.id });
  }

  // The module has no hash of its own. A caller that hands one in gets the
  // release bytes checked against the digest Data declared; activation needs it.
  const digestChecked = typeof options.sha256 === "function";
  if (digestChecked && options.sha256(canonical.join("\n")) !== verification.content_sha256) {
    return refuse("content_digest_mismatch");
  }

  return {
    ok: true,
    reason: null,
    digest_checked: digestChecked,
    generation: Object.freeze({
      release_id: release.release_id,
      schema_major: release.schema_major,
      owner: release.owner,
      content_sha256: verification.content_sha256,
      vintage: Object.freeze({
        produced_at: vintage.produced_at,
        knowledge_from: knowledgeFrom,
        knowledge_through: knowledgeThrough,
      }),
      families: families.byId,
      rows: Object.freeze(rows),
      index,
      row_count: rows.length,
      entity_count: index.size,
    }),
  };
}

/** Empty read state: no verified generation. Every read against it is refused. */
export function emptyResearchReadState() {
  return Object.freeze({ schema: RESEARCH_READ_STATE_SCHEMA, active: null, previous: null, refusal: null });
}

function servingSummary(state) {
  const active = state?.active || null;
  return active
    ? { release_id: active.release_id, vintage: active.vintage, row_count: active.row_count }
    : null;
}

function refreshReceipt(status, reason, state, candidate) {
  return {
    schema: RESEARCH_REFRESH_RECEIPT_SCHEMA,
    status,
    reason,
    candidate_release_id: typeof candidate?.release_id === "string" ? candidate.release_id : null,
    serving: servingSummary(state),
  };
}

/**
 * Offer a candidate generation. The returned state is either the same object
 * (unchanged or refused) or a whole new one; a reader never sees a mix.
 *
 * A refused candidate leaves the last verified generation serving with its own
 * vintage, and records why so a read can say its answer is not the newest.
 */
export function refreshResearchReads(state, candidate, options = {}) {
  const current = state?.schema === RESEARCH_READ_STATE_SCHEMA ? state : emptyResearchReadState();
  const active = current.active;
  if (active && isObject(candidate) && candidate.release_id === active.release_id
    && candidate.verification?.content_sha256 === active.content_sha256) {
    return { state: current, receipt: refreshReceipt("unchanged", null, current, candidate) };
  }
  const checked = validateResearchRelease(candidate, options);
  let reason = checked.ok ? null : checked.reason;
  if (checked.ok && !checked.digest_checked) reason = "content_digest_not_checked";
  if (checked.ok && active) {
    if (checked.generation.release_id === active.release_id) reason = "release_id_reused";
    else if (checked.generation.vintage.produced_at <= active.vintage.produced_at) reason = "generation_regression";
  }
  if (reason) {
    const refusal = Object.freeze({
      reason,
      candidate_release_id: typeof candidate?.release_id === "string" ? candidate.release_id : null,
    });
    const kept = active
      ? Object.freeze({ ...current, refusal })
      : current;
    return { state: kept, receipt: refreshReceipt("refused", reason, kept, candidate) };
  }
  const next = Object.freeze({
    schema: RESEARCH_READ_STATE_SCHEMA,
    active: checked.generation,
    previous: active,
    refusal: null,
  });
  return { state: next, receipt: refreshReceipt("activated", null, next, candidate) };
}

/** Return to the whole previous generation in one step, or refuse and change nothing. */
export function rollbackResearchReads(state) {
  const current = state?.schema === RESEARCH_READ_STATE_SCHEMA ? state : emptyResearchReadState();
  if (!current.active || !current.previous) {
    return { state: current, receipt: refreshReceipt("refused", "no_previous_generation", current, null) };
  }
  const next = Object.freeze({
    schema: RESEARCH_READ_STATE_SCHEMA,
    active: current.previous,
    previous: null,
    refusal: Object.freeze({ reason: "rolled_back", candidate_release_id: current.active.release_id }),
  });
  return { state: next, receipt: refreshReceipt("rolled_back", null, next, current.active) };
}

/** Small stable fingerprint of the cut a cursor belongs to (FNV-1a, 32 bit). */
function cutFingerprint(cut, pageSize) {
  const text = [cut.family, cut.direction, cut.entity_id, cut.effective_on ?? "", cut.known_on, pageSize].join(SEP);
  let hash = 0x811c9dc5;
  for (let position = 0; position < text.length && position < 1024; position += 1) {
    hash ^= text.charCodeAt(position);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function parseCursor(cursor) {
  if (typeof cursor !== "string" || cursor.length > 96) return null;
  const parts = cursor.split(".");
  if (parts.length !== 4 || parts[0] !== CURSOR_VERSION) return null;
  if (!RESEARCH_RELEASE_ID_RE.test(parts[1]) || !/^[a-f0-9]{8}$/.test(parts[2]) || !/^\d{1,6}$/.test(parts[3])) return null;
  return { release_id: parts[1], fingerprint: parts[2], offset: Number(parts[3]) };
}

function readRefusal(reason, state, detail = {}) {
  return {
    schema: RESEARCH_READ_SCHEMA,
    ok: false,
    status: reason === "no_verified_generation" ? "unavailable" : "refused",
    reason,
    release: null,
    cut: null,
    freshness: null,
    coverage: null,
    counts: null,
    rows: [],
    next_cursor: null,
    serving: servingSummary(state),
    ...detail,
  };
}

const claimKey = (row) => [row.counterpart_id, row.effective_from, row.effective_to ?? "", row.value].join(SEP);
const overlaps = (left, right) => (left.effective_to === null || right.effective_from < left.effective_to)
  && (right.effective_to === null || left.effective_from < right.effective_to);

/**
 * Among the rows visible at one cut, count independent roots behind each claim
 * and mark claims whose intervals overlap for one counterpart with different
 * values. Neither side of a conflict is preferred.
 */
function annotateVisible(visible, limits) {
  const rows = visible.slice(0, limits.maxRowsPerEntity);
  const claims = new Map();
  for (const row of rows) {
    const key = claimKey(row);
    const claim = claims.get(key) || { sources: new Set(), roots: new Set() };
    claim.sources.add(row.source_id);
    claim.roots.add(row.root_id);
    claims.set(key, claim);
  }
  // Rows arrive in effective-date order, so one pass over neighbours of the
  // same counterpart finds every overlapping pair that disagrees.
  const open = new Map();
  const conflicted = new Set();
  for (const row of rows) {
    const held = open.get(row.counterpart_id) || [];
    const live = held.filter((other) => overlaps(other, row)).slice(0, limits.maxRowsPerEntity);
    for (const other of live) {
      if (other.value !== row.value) {
        conflicted.add(other.row_id);
        conflicted.add(row.row_id);
      }
    }
    live.push(row);
    open.set(row.counterpart_id, live);
  }
  let corroboratedClaims = 0;
  let sharedRootClaims = 0;
  for (const claim of claims.values()) {
    if (claim.roots.size > 1) corroboratedClaims += 1;
    else if (claim.sources.size > 1) sharedRootClaims += 1;
  }
  const annotated = rows.map((row) => {
    const claim = claims.get(claimKey(row));
    return {
      row_id: row.row_id,
      counterpart_id: row.counterpart_id,
      value: row.value,
      version: row.version,
      effective_from: row.effective_from,
      effective_to: row.effective_to,
      known_from: row.known_from,
      known_to: row.known_to,
      source_id: row.source_id,
      root_id: row.root_id,
      corroboration: { sources: claim.sources.size, independent_roots: claim.roots.size },
      conflict: conflicted.has(row.row_id),
    };
  });
  return { annotated, claims: claims.size, corroboratedClaims, sharedRootClaims, conflicting: conflicted.size };
}

function coverageForCut(family, effectiveOn) {
  const { status, effective_from: from, effective_to: to } = family.coverage;
  const outside = effectiveOn !== null && ((from !== null && effectiveOn < from) || (to !== null && effectiveOn > to));
  return {
    status: outside ? "not_published" : status,
    effective_from: from,
    effective_to: to,
    cut_inside_coverage: effectiveOn === null ? null : !outside,
  };
}

/**
 * Answer one keyed research question from a verified generation.
 *
 * Without a cursor the read uses the active generation, or a retained one the
 * caller names. With a cursor it stays on the cursor's generation for as long
 * as that generation is retained, so every page of one cut comes from one
 * release; once it is gone the cursor is refused as stale and the caller
 * restarts.
 */
export function readResearchProjection(state, query = {}, options = {}) {
  const limits = appliedLimits(options.limits);
  const current = state?.schema === RESEARCH_READ_STATE_SCHEMA ? state : null;
  if (!current?.active) return readRefusal("no_verified_generation", current);
  if (!isObject(query)) return readRefusal("query_invalid", current);
  if ((query.access ?? RESEARCH_READ_ACCESS) !== RESEARCH_READ_ACCESS) return readRefusal("unsupported_access", current);
  if (query.graph_snapshot || query.scope === "graph" || query.entity_id == null || query.entity_id === "") {
    return readRefusal("implied_historical_graph_snapshot", current);
  }
  if (query.depth != null && query.depth !== 1) return readRefusal("unbounded_expansion", current);

  const cursor = query.cursor == null || query.cursor === "" ? null : parseCursor(query.cursor);
  if (query.cursor != null && query.cursor !== "" && !cursor) return readRefusal("cursor_invalid", current);
  const wanted = cursor?.release_id || query.release_id || current.active.release_id;
  if (cursor && query.release_id && query.release_id !== cursor.release_id) return readRefusal("mixed_generations", current);
  const generation = [current.active, current.previous].find((held) => held?.release_id === wanted) || null;
  if (!generation) return readRefusal(cursor ? "stale_cursor" : "release_not_retained", current, { requested_release_id: wanted });

  const family = generation.families.get(query.family);
  if (!family) return readRefusal("unsupported_family", current);
  if (!family.directions.includes(query.direction)) return readRefusal("unsupported_direction", current);
  const entityId = token(query.entity_id);
  if (!entityId) return readRefusal("entity_invalid", current);
  const effectiveOn = query.effective_on == null || query.effective_on === "" ? null : normalizeAsOfDay(query.effective_on);
  if (query.effective_on != null && query.effective_on !== "" && !effectiveOn) return readRefusal("effective_date_invalid", current);
  const knownOn = query.known_on == null || query.known_on === ""
    ? generation.vintage.knowledge_through
    : normalizeAsOfDay(query.known_on);
  if (!knownOn) return readRefusal("knowledge_date_invalid", current);
  if (knownOn > generation.vintage.knowledge_through) return readRefusal("knowledge_date_after_vintage", current);
  if (knownOn < generation.vintage.knowledge_from) return readRefusal("knowledge_date_before_retained_history", current);
  const pageSize = query.limit == null ? Math.min(limits.defaultPageSize, limits.maxPageSize) : query.limit;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > limits.maxPageSize) {
    return readRefusal("page_size_out_of_bounds", current, { limit: limits.maxPageSize });
  }

  const cut = {
    release_id: generation.release_id,
    family: family.id,
    relation: family.relation,
    direction: query.direction,
    entity_id: entityId,
    effective_on: effectiveOn,
    known_on: knownOn,
  };
  const fingerprint = cutFingerprint(cut, pageSize);
  if (cursor && cursor.fingerprint !== fingerprint) return readRefusal("cursor_query_mismatch", current);

  const range = generation.index.get(readKey(family.id, query.direction, entityId)) || [0, 0];
  const scanned = range[1] - range[0];
  if (scanned > limits.maxScannedRows) {
    return readRefusal("resource_limit", current, {
      resource: { name: "scanned_rows", limit: limits.maxScannedRows, required: scanned },
      checkpoint: { release_id: generation.release_id, cut, resumable: true, resume_with: "the same cut under the shared limit" },
    });
  }
  const group = generation.rows.slice(range[0], range[0] + Math.min(scanned, limits.maxRowsPerEntity));
  let notYetKnown = 0;
  let superseded = 0;
  let outsideEffective = 0;
  const visible = [];
  for (const row of group) {
    if (row.known_from > knownOn) notYetKnown += 1;
    else if (row.known_to !== null && row.known_to <= knownOn) superseded += 1;
    else if (effectiveOn !== null && (row.effective_from > effectiveOn || (row.effective_to !== null && row.effective_to <= effectiveOn))) {
      outsideEffective += 1;
    } else visible.push(row);
  }
  const notes = annotateVisible(visible, limits);
  const offset = cursor ? cursor.offset : 0;
  if (offset > notes.annotated.length) return readRefusal("cursor_invalid", current);
  const rows = notes.annotated.slice(offset, offset + pageSize);
  const nextOffset = offset + rows.length;
  const isActive = generation === current.active;

  return {
    schema: RESEARCH_READ_SCHEMA,
    ok: true,
    status: "ok",
    reason: !isActive ? "pinned_to_retained_generation" : current.refusal ? `newer_generation_${current.refusal.reason}` : null,
    release: {
      release_id: generation.release_id,
      schema_major: generation.schema_major,
      owner: generation.owner,
      content_sha256: generation.content_sha256,
    },
    cut,
    freshness: {
      state: isActive ? "last_verified" : "retained_previous",
      produced_at: generation.vintage.produced_at,
      knowledge_from: generation.vintage.knowledge_from,
      knowledge_through: generation.vintage.knowledge_through,
      active_release_id: current.active.release_id,
      refused_candidate: isActive && current.refusal ? { ...current.refusal } : null,
    },
    coverage: coverageForCut(family, effectiveOn),
    counts: {
      matched: notes.annotated.length,
      returned: rows.length,
      claims: notes.claims,
      corroborated_claims: notes.corroboratedClaims,
      shared_root_claims: notes.sharedRootClaims,
      conflicting: notes.conflicting,
      excluded_not_yet_known: notYetKnown,
      excluded_superseded: superseded,
      excluded_outside_effective: outsideEffective,
    },
    rows,
    next_cursor: nextOffset < notes.annotated.length
      ? [CURSOR_VERSION, generation.release_id, fingerprint, nextOffset].join(".")
      : null,
    resource: { scanned_rows: scanned, scan_limit: limits.maxScannedRows, page_size: pageSize },
    does_not_establish: RESEARCH_READ_DOES_NOT_ESTABLISH,
  };
}

/**
 * Read the two dates of a cut from an as-of route's query string. `as_of` is
 * the effective day the ledger already owns; `known_as_of` is the knowledge day.
 */
export function researchCutFromSearch(search) {
  const params = new URLSearchParams(typeof search === "string" ? search.replace(/^\?/, "") : "");
  const dayOrInvalid = (key) => {
    if (!params.has(key) || params.get(key) === "") return { value: null, invalid: false };
    const day = normalizeAsOfDay(params.get(key));
    return { value: day, invalid: !day };
  };
  const effective = dayOrInvalid(AS_OF_QUERY_KEY);
  const known = dayOrInvalid(KNOWN_AS_OF_QUERY_KEY);
  return {
    effective_on: effective.value,
    known_on: known.value,
    invalid: [effective.invalid ? AS_OF_QUERY_KEY : null, known.invalid ? KNOWN_AS_OF_QUERY_KEY : null].filter(Boolean),
  };
}

/**
 * Attach a research read to an existing analytical read, graph-evidence
 * payload, facet or as-of route payload as one additive key. Every existing
 * field is left as it was, so a consumer that predates the key reads the same
 * answer. A refused or unavailable read attaches its reason and null counts:
 * absence is never reported as zero.
 */
export function attachResearchProjection(payload, read, { surface } = {}) {
  if (!RESEARCH_READ_SURFACES.includes(surface)) throw new Error(`Unsupported research read surface: ${surface}`);
  if (!isObject(payload)) throw new Error("A research projection attaches to an existing read payload");
  const key = RESEARCH_ATTACHMENT_KEY;
  if (Object.hasOwn(payload, key)) throw new Error(`The read already carries ${key}`);
  const ok = read?.schema === RESEARCH_READ_SCHEMA && read.ok === true;
  const attachment = ok
    ? {
      schema: RESEARCH_ATTACHMENT_SCHEMA,
      surface,
      status: "ok",
      reason: read.reason,
      release_id: read.release.release_id,
      cut: read.cut,
      freshness: read.freshness,
      coverage: read.coverage,
      counts: read.counts,
      rows: read.rows,
      next_cursor: read.next_cursor,
    }
    : {
      schema: RESEARCH_ATTACHMENT_SCHEMA,
      surface,
      status: read?.schema === RESEARCH_READ_SCHEMA ? read.status : "unavailable",
      reason: read?.schema === RESEARCH_READ_SCHEMA ? read.reason : "no_verified_generation",
      release_id: null,
      cut: null,
      freshness: null,
      coverage: null,
      counts: null,
      rows: [],
      next_cursor: null,
    };
  return { ...payload, [key]: attachment };
}
