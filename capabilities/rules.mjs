import { classifyCityRecordRuleStage } from "../site/rule_stage.mjs";
import { resolveRulesSemanticLane } from "../site/rules_semantic_lane.mjs";

// Transport-neutral contract for browsing agency rulemaking notices from the
// materialized Rules read model (City Record "Agency Rules" rows, reduced to
// bounded rule-evidence stamps). The Rules page, the MCP tool, and the semantic
// XML view all read this one projection; none of them reach a publisher at
// request time.

export const RULES_BROWSE_CAPABILITY_ID = "rules.browse";
export const RULES_BROWSE_CAPABILITY_VERSION = "1.0.0";
export const RULES_BROWSE_CAPABILITY_REFERENCE = "rules.browse@1";
export const RULES_BROWSE_PROVIDER_ID = "worker-static.rules-observations.browse";
export const RULES_BROWSE_LIMITS = Object.freeze({
  filterMaximumLength: 240,
  cursorMaximumLength: 512,
  minimum: 1,
  maximum: 25,
  default: 25,
});
export const RULES_BROWSE_AVAILABILITY = Object.freeze(["complete", "empty", "unavailable"]);
export const RULES_BROWSE_STAGES = Object.freeze(["proposal", "public_process", "adoption", "effective", "other"]);
export const RULES_BROWSE_STAGE_LABELS = Object.freeze({
  proposal: "Proposed",
  public_process: "Public hearing",
  adoption: "Adopted",
  effective: "In effect",
  other: "Other rule notices",
});
export const RULES_BROWSE_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "paged rulemaking notices, stage counts, and coverage" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "bounded rulemaking browse summary" }),
]);

const RULES_READ_MODEL_DOMAIN = "rules";
const RULES_BROWSE_INPUT_FIELDS = new Set(["query", "agency", "stage", "limit", "cursor"]);

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const RULES_BROWSE_CAPABILITY = deepFreeze({
  id: RULES_BROWSE_CAPABILITY_ID,
  version: RULES_BROWSE_CAPABILITY_VERSION,
  reference: RULES_BROWSE_CAPABILITY_REFERENCE,
  owner: "rules",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-static-read-model", machineFanOut: "one-materialized-model" },
  bounds: { input: RULES_BROWSE_LIMITS, output: { maximumResults: RULES_BROWSE_LIMITS.maximum } },
  input: {
    schema: "cityscroll.capability.rules_browse.input.v1",
    filters: "bounded keyword, agency name, and rulemaking stage",
    pagination: "opaque cursor bound to the normalized filters and read-model vintage",
    limits: RULES_BROWSE_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.rules_browse.output.v1",
    fields: ["capability_reference", "availability", "results", "total_matches", "stage_counts", "agencies", "related_language", "pagination", "filters", "coverage", "freshness", "error"],
    availability: RULES_BROWSE_AVAILABILITY,
    stages: RULES_BROWSE_STAGES,
    representations: RULES_BROWSE_REPRESENTATIONS,
    recordStates: "related_language is present only when the model carries the reviewed related-language pilot and a keyword matches one of its records the keyword list does not already return; display_title is the readable form of raw_title; stage is derived from the notice type and title, then from the published lifecycle stamp, and is other when neither names a stage",
  },
  provenance: {
    identity: "result.id (City Record request id)",
    sourceObservation: "result.source_url and the City Record dataset named in coverage.source",
    coverage: "row_count, agency_count and window_days from the committed Rules read model",
  },
  freshness: {
    owner: "committed Rules domain observations",
    projection: "retrieved_at and the day it names",
  },
  provider: {
    id: RULES_BROWSE_PROVIDER_ID,
    module: "worker/src/mcp.mjs",
    export: "workerRulesBrowse",
    store: "committed Rules domain observations artifact",
    readModel: "cityscroll.rule_evidence_stamp.v1",
  },
  examples: [
    {
      input: { stage: "public_process", limit: 10 },
      output: { availability: "complete", pagination: { limit: 10 }, coverage: { state: "observed" } },
    },
    {
      input: { agency: "Sanitation", query: "organics" },
      output: { availability: "complete", total_matches: 1 },
    },
  ],
  adapters: [
    {
      id: "pages-edge.rules-browse@1",
      module: "site/rules_capability_page.mjs",
      kind: "http-route",
      route: "GET /browse/rules/",
      surface: "Rules browse",
      representations: [
        { id: "html", mediaType: "text/html", projection: "server-rendered rulemaking list" },
        { id: "xml", mediaType: "application/xml", projection: "semantic XML view" },
      ],
    },
    {
      id: "mcp.browse_rules@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "browse_rules",
      route: "POST /mcp",
      surface: "MCP",
      representations: RULES_BROWSE_REPRESENTATIONS,
    },
  ],
});

// ---------------------------------------------------------------------------
// Title normalization

// Agency and program acronyms that keep their capitals when an upper-cased
// publisher title is rewritten. A short consonant-only word is also an acronym.
const ACRONYMS = new Set([
  "NYC", "NYS", "NY", "DSNY", "DCWP", "CCHR", "OATH", "HPD", "DOB", "DOHMH", "DOT", "DEP", "DCAS", "FDNY", "NYPD",
  "TLC", "DOF", "DCP", "CPC", "LPC", "HRA", "DSS", "ACS", "DOE", "MOCS", "CECM", "SAPO", "RPTL", "CEQR", "ULURP",
  "NOA", "NOH", "FHV", "MTA", "EDC", "BSA", "BOE", "DYCD", "DFTA", "OTI", "DDC", "DCA", "RGB", "SHIELD", "NYCHA",
  "ADA", "EEO", "LGBTQ", "COVID", "LL", "ID", "USA", "II", "III", "IV",
]);
const SMALL_WORDS = new Set([
  "a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "re", "per", "with", "via", "vs",
]);

const clean = (value, max = 600) => String(value ?? "")
  .replace(/[\u0000-\u0019\u001b-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

/** The publisher writes an apostrophe as the ASCII substitute character; restore it. */
function restoreApostrophes(value) {
  return String(value ?? "")
    .replace(/(?<=[A-Za-z])\u001a(?=[A-Za-z])/g, "'")
    .replace(/\u001a/g, " ");
}

function titleWord(word, first) {
  const upper = word.toUpperCase();
  if (ACRONYMS.has(upper)) return upper;
  if (word.length >= 2 && word.length <= 5 && !/[AEIOUY]/i.test(word) && /^[A-Za-z]+$/.test(word)) return upper;
  if (!first && SMALL_WORDS.has(word.toLowerCase())) return word.toLowerCase();
  const lower = word.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Readable form of a rulemaking title. An all-capitals publisher title becomes
 * title case with agency acronyms and apostrophes kept; a title already in
 * mixed case is only cleaned of control characters.
 */
export function readableRuleTitle(raw) {
  const text = clean(restoreApostrophes(raw));
  if (!text) return "";
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (!letters || letters !== letters.toUpperCase()) return text;
  let first = true;
  return text.replace(/[A-Za-z][A-Za-z']*/g, (word, offset) => {
    const before = text.slice(0, offset);
    // A single letter directly after "123-" is a section suffix and stays as written.
    const suffix = word.length === 1 && /\d-$/.test(before);
    const out = suffix ? word : titleWord(word, first);
    first = false;
    return out;
  });
}

// ---------------------------------------------------------------------------
// Stage

const FINE_STAGE_TO_PHASE = Object.freeze({
  proposed: "proposal",
  hearing: "public_process",
  adopted: "adoption",
  effective: "effective",
});
const LIFECYCLE_TO_PHASE = Object.freeze({
  proposal: "proposal",
  hearing: "public_process",
  adopted: "adoption",
  effective: "effective",
});

/** Rulemaking stage of one notice row, with the evidence that named it. */
export function ruleStageForRow(row) {
  const fine = classifyCityRecordRuleStage(row);
  if (fine && FINE_STAGE_TO_PHASE[fine]) return { stage: FINE_STAGE_TO_PHASE[fine], source: "notice_title" };
  const lifecycle = LIFECYCLE_TO_PHASE[row?.rule_evidence?.lifecycle_status];
  if (lifecycle) return { stage: lifecycle, source: "lifecycle_evidence" };
  return { stage: "other", source: "none" };
}

// ---------------------------------------------------------------------------
// Input

function assertObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be an object`);
}

function boundedString(value, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > RULES_BROWSE_LIMITS.filterMaximumLength) {
    throw new TypeError(`${field} must be a bounded string`);
  }
  return value.trim() || null;
}

export function normalizeRulesBrowseInput(input = {}) {
  assertObject(input, "rules.browse");
  for (const field of Object.keys(input)) {
    if (!RULES_BROWSE_INPUT_FIELDS.has(field)) throw new TypeError(`rules.browse does not accept field: ${field}`);
  }
  const stage = input.stage == null || input.stage === "" ? null : input.stage;
  if (stage !== null && !RULES_BROWSE_STAGES.includes(stage)) throw new TypeError("stage is unsupported");
  const normalized = {
    query: boundedString(input.query, "query"),
    agency: boundedString(input.agency, "agency"),
    stage,
    limit: input.limit == null ? RULES_BROWSE_LIMITS.default : input.limit,
    cursor: input.cursor == null ? null : input.cursor,
  };
  if (!Number.isInteger(normalized.limit) || normalized.limit < RULES_BROWSE_LIMITS.minimum || normalized.limit > RULES_BROWSE_LIMITS.maximum) {
    throw new TypeError(`limit must be an integer from ${RULES_BROWSE_LIMITS.minimum} through ${RULES_BROWSE_LIMITS.maximum}`);
  }
  if (normalized.cursor !== null && (typeof normalized.cursor !== "string" || normalized.cursor.length > RULES_BROWSE_LIMITS.cursorMaximumLength)) {
    throw new TypeError("cursor must be a bounded string");
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Cursor

function fingerprint(value) {
  let hash = 2166136261;
  for (const character of JSON.stringify(value)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function encodeCursor(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value) {
  try {
    const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4));
    const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0))));
    if (!parsed || typeof parsed !== "object" || !Number.isInteger(parsed.offset) || parsed.offset < 0 || typeof parsed.stamp !== "string") throw new Error("shape");
    return parsed;
  } catch {
    throw new TypeError("cursor is invalid or stale");
  }
}

// ---------------------------------------------------------------------------
// Read model

function day(value) {
  const match = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function modelRows(model) {
  if (!model || model.domain !== RULES_READ_MODEL_DOMAIN || !Array.isArray(model.rows)) {
    throw new Error("rules read model is unavailable");
  }
  const ids = new Set();
  for (const row of model.rows) {
    const id = String(row?.request_id || "");
    if (!id || ids.has(id)) throw new Error("rules read model identity is not unique");
    ids.add(id);
  }
  return model.rows;
}

function resultRow(row) {
  const { stage, source } = ruleStageForRow(row);
  const id = String(row.request_id);
  const rawTitle = String(row.short_title || row.title || "");
  return {
    id,
    display_title: readableRuleTitle(rawTitle) || "Untitled rule notice",
    raw_title: rawTitle,
    agency: clean(row.agency || row.agency_name, 200) || null,
    stage,
    stage_label: RULES_BROWSE_STAGE_LABELS[stage],
    stage_source: source,
    notice_type: clean(row.type_of_notice_description, 120) || null,
    published_on: day(row.start_date) || day(row.schedule?.raw_date),
    // The boroughs a rule affects, from its stamped affected area; a citywide rule names none.
    places: affectedBoroughs(row),
    notice_href: `/notices/${encodeURIComponent(id)}`,
    source_url: typeof row.source_url === "string" ? row.source_url : null,
  };
}

function affectedBoroughs(row) {
  const area = row?.affected_area;
  if (!area || area.scope === "citywide" || !Array.isArray(area.boroughs)) return [];
  return [...new Set(area.boroughs.filter((name) => typeof name === "string").map((name) => clean(name, 40)).filter(Boolean))];
}

function matchesQuery(result, row, query) {
  if (!query) return true;
  const haystack = `${result.id} ${result.display_title} ${result.raw_title} ${result.agency || ""} ${row.search_text || ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
}

function byNewest(left, right) {
  if (left.published_on !== right.published_on) return (right.published_on || "").localeCompare(left.published_on || "");
  return right.id.localeCompare(left.id, "en", { numeric: true });
}

const LANE_PROCESS = Object.freeze({ other: "unstaged" });

/**
 * Records the reviewed related-language pilot ties to a keyword although their
 * text does not contain it. Only a matched projection is returned: an uncovered
 * keyword has nothing to show, and the page states nothing about the pilot then.
 */
function relatedLanguage(artifact, normalized, lexicalIds) {
  if (!artifact || !normalized.query) return null;
  const projection = resolveRulesSemanticLane(artifact, {
    query: normalized.query,
    agency: normalized.agency,
    process: normalized.stage ? (LANE_PROCESS[normalized.stage] || normalized.stage) : null,
    lexical_request_ids: lexicalIds,
  });
  if (projection.state !== "matched") return null;
  return {
    state: "matched",
    candidates: projection.candidates.map((candidate) => {
      const { stage } = ruleStageForRow({ title: candidate.rule.title, rule_evidence: { lifecycle_status: candidate.rule.lifecycle_status } });
      return {
        id: String(candidate.rule.request_id),
        display_title: readableRuleTitle(candidate.rule.title) || "Untitled rule notice",
        raw_title: candidate.rule.title,
        agency: clean(candidate.rule.agency, 200) || null,
        stage,
        stage_label: RULES_BROWSE_STAGE_LABELS[stage],
        published_on: day(candidate.rule.published_at),
        notice_href: candidate.rule.canonical_url,
        source_passage: clean(candidate.source_passage?.text, 400),
      };
    }),
  };
}

export function rulesBrowseFromModel(model, input = {}) {
  const normalized = normalizeRulesBrowseInput(input);
  let rows;
  try { rows = modelRows(model); } catch {
    return { capability_reference: RULES_BROWSE_CAPABILITY_REFERENCE, availability: "unavailable", results: null, total_matches: null, stage_counts: null, agencies: null, related_language: null, pagination: null, filters: null, coverage: null, freshness: null, error: "unavailable" };
  }
  const retrievedAt = typeof model.retrieved_at === "string" ? model.retrieved_at : null;
  const stamp = fingerprint({ retrievedAt, count: rows.length, first: rows[0]?.request_id || null });
  const filters = { query: normalized.query, agency: normalized.agency, stage: normalized.stage };
  const filterKey = fingerprint(filters);

  const all = rows.map((row) => ({ row, result: resultRow(row) }))
    .sort((a, b) => byNewest(a.result, b.result));
  const agencyNames = new Map();
  for (const { result } of all) if (result.agency) agencyNames.set(result.agency, (agencyNames.get(result.agency) || 0) + 1);
  const agencies = [...agencyNames].sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count }));

  // Stage counts describe the rows the keyword and agency already select, so each
  // stage control shows what choosing it would return.
  const scoped = all.filter(({ result, row }) => (
    (!normalized.agency || result.agency === normalized.agency) && matchesQuery(result, row, normalized.query)
  ));
  const stageCounts = { all: scoped.length };
  for (const stage of RULES_BROWSE_STAGES) stageCounts[stage] = scoped.filter(({ result }) => result.stage === stage).length;
  const matched = scoped.filter(({ result }) => !normalized.stage || result.stage === normalized.stage).map(({ result }) => result);

  let offset = 0;
  if (normalized.cursor) {
    const cursor = decodeCursor(normalized.cursor);
    if (cursor.stamp !== stamp || cursor.filters !== filterKey || cursor.offset > matched.length) throw new TypeError("cursor is invalid or stale");
    offset = cursor.offset;
  }
  const page = matched.slice(offset, offset + normalized.limit);
  const nextOffset = offset + page.length;
  const previousOffset = Math.max(0, offset - normalized.limit);
  const cursorAt = (at) => encodeCursor({ offset: at, stamp, filters: filterKey });
  return {
    capability_reference: RULES_BROWSE_CAPABILITY_REFERENCE,
    availability: matched.length ? "complete" : "empty",
    results: page,
    total_matches: matched.length,
    stage_counts: stageCounts,
    agencies,
    related_language: relatedLanguage(model.semantic_lane, normalized, matched.map((result) => result.id)),
    pagination: {
      limit: normalized.limit,
      returned: page.length,
      offset,
      truncated: nextOffset < matched.length,
      next_cursor: nextOffset < matched.length ? cursorAt(nextOffset) : null,
      previous_cursor: offset > 0 ? cursorAt(previousOffset) : null,
    },
    filters,
    coverage: {
      state: "observed",
      source: "City Record Agency Rules",
      dataset_id: model.source?.dataset_id || null,
      row_count: rows.length,
      agency_count: agencies.length,
      window_days: Number.isInteger(model.window_days) ? model.window_days : null,
    },
    freshness: { as_of: day(retrievedAt), observed_at: retrievedAt },
    error: null,
  };
}

function browseResult(result, input) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("rules.browse provider must return an object");
  if (result.capability_reference !== RULES_BROWSE_CAPABILITY_REFERENCE) throw new TypeError("rules.browse capability reference drifted");
  if (!RULES_BROWSE_AVAILABILITY.includes(result.availability)) throw new TypeError("rules.browse availability is invalid");
  if (result.availability === "unavailable") {
    if (result.results !== null || result.error !== "unavailable") throw new TypeError("unavailable rules.browse output is inconsistent");
    return result;
  }
  if (!Array.isArray(result.results) || result.results.length > RULES_BROWSE_LIMITS.maximum || !Number.isInteger(result.total_matches) || result.total_matches < result.results.length) {
    throw new TypeError("rules.browse results are invalid");
  }
  if (result.availability === "complete" && result.results.length === 0) throw new TypeError("empty browse result must use empty availability");
  if (result.availability === "empty" && result.results.length !== 0) throw new TypeError("non-empty browse result must use complete availability");
  const page = result.pagination;
  if (!page || page.limit !== input.limit || page.returned !== result.results.length || typeof page.truncated !== "boolean") throw new TypeError("rules.browse pagination is invalid");
  if (!result.coverage || !result.freshness) throw new TypeError("rules.browse coverage and freshness are required");
  return result;
}

export async function executeRulesBrowse(provider, input = {}) {
  const normalized = normalizeRulesBrowseInput(input);
  if (!provider || provider.capabilityReference !== RULES_BROWSE_CAPABILITY_REFERENCE
      || provider.providerId !== RULES_BROWSE_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("rules.browse requires the registered explicit provider");
  }
  return browseResult(await provider.execute(normalized), normalized);
}

/**
 * Explicit provider over a loader for the committed Rules read model. The Worker
 * and the Pages edge each pass their own loader; both execute the same projection.
 */
export function rulesBrowseProvider(loadModel) {
  return Object.freeze({
    capabilityReference: RULES_BROWSE_CAPABILITY_REFERENCE,
    providerId: RULES_BROWSE_PROVIDER_ID,
    async execute(input) {
      let model = null;
      try { model = await loadModel(); } catch { model = null; }
      return rulesBrowseFromModel(model, input);
    },
  });
}
