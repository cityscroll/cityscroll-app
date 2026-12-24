/**
 * Optional build-time projection of shared open-posting facts.
 *
 * The money open-solicitation population (cityscroll.money_open_solicitations.v1)
 * is read repeatedly: digest compilation, alert atoms and watch eligibility each
 * walk the same published rows and re-derive the same source-invariant facts —
 * the canonical request id, a publication revision for change detection, the
 * parsed response deadline (date, wall time, precision, timezone evidence), and
 * the stable search fields. This module derives those facts once at the build
 * site, beside `buildMoneyOpenSolicitationsSnapshot`, so repeated readers can
 * share them instead of re-parsing.
 *
 * Contract:
 *   - Shadow only. `buildMoneyOpenSolicitationsSnapshot` attaches the projection
 *     non-enumerably when asked (`postingFacts: true`); the published payload's
 *     schema and bytes are unchanged, and no bulk JSON is published.
 *   - Deterministic. The projection is a pure function of the snapshot payload:
 *     no clock of its own, fixed key order, population row order preserved. The
 *     same snapshot yields byte-identical facts, so a content-addressed digest
 *     (postingFactsDigest) identifies the projection and lets unchanged
 *     projections be reused across builds.
 *   - Source-invariant only. Nothing here derives time remaining, fit, profiles,
 *     search ranking or eligibility — those depend on a reader's clock and
 *     product rules and stay with the product. Instants are projected only when
 *     the source text itself carries an explicit UTC offset; offset-free wall
 *     times keep their timezone evidence and leave the DST-side instant to the
 *     reader (the money-watch zoned-instant walk).
 *   - Delta, not re-transport. The v1 payload stays the raw evidence and the
 *     source of the verbatim search values; each fact carries the canonical id,
 *     a revision over the source tuple, the parsed due deadline, and the
 *     match-ready search keys (folded title, numeric amount) consumers would
 *     otherwise re-derive per pass.
 *   - Parity. The due facts are exactly what site/procurement_deadline_projection
 *     (the reader path) re-derives from the same row, plus the raw parse verdict
 *     so malformed deadlines are distinguishable from missing ones.
 */

import { createHash } from "node:crypto";

import {
  NYC_PUBLISHER_TIMEZONE,
  parseDeadlineValue,
  projectDeadlinesFromNoticeRow,
} from "../../site/procurement_deadline_projection.mjs";
import { isValidEstimatedCommodityCategory } from "./money_open_solicitations_contract.mjs";

export const MONEY_OPEN_POSTING_FACTS_SCHEMA = "cityscroll.money_open_posting_facts.v1";

/**
 * The source fields a revision covers: the publisher's own published values on
 * the v1 row. Mirrors MONEY_DEFAULT_LIST_FIELDS in tools/lib/batch_precompute_snapshots.mjs;
 * test/money_open_posting_facts.test.mjs fails on drift between the two lists.
 */
export const MONEY_OPEN_POSTING_FACT_SOURCE_FIELDS = Object.freeze([
  "request_id",
  "start_date",
  "agency_name",
  "type_of_notice_description",
  "category_description",
  "short_title",
  "pin",
  "contract_amount",
  "vendor_name",
  "due_date",
  "selection_method_description",
]);

const REQUEST_ID = /^[0-9]{11}$/;

function text(value) {
  if (value == null) return null;
  const result = String(value).trim();
  return result || null;
}

function folded(value) {
  const raw = text(value);
  return raw ? raw.toLowerCase().replace(/\s+/g, " ") : null;
}

function amount(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** sha256 hex over the canonical JSON of a fact's source tuple. */
function revisionFor(row) {
  const tuple = {};
  for (const key of MONEY_OPEN_POSTING_FACT_SOURCE_FIELDS) {
    const value = row[key];
    tuple[key] = value === undefined ? null : value;
  }
  return createHash("sha256").update(JSON.stringify(tuple), "utf8").digest("hex");
}

/**
 * The shared publication facts of one open posting: the derived delta over the
 * v1 payload, keyed by its canonical id.
 *
 * `due` is the reader transport (status / date / wall_time / precision /
 * timezone) plus explicit timezone evidence: `timezone_basis` is
 * "source_offset" when the source text carries its own UTC offset,
 * "publisher_semantics" when an exact-time wall clock is asserted against the
 * publisher's America/New_York semantics, and null when no timezone is claimed.
 * `parse_reason` names why a malformed deadline text failed, so it is never
 * confused with a deadline the publisher did not publish. The raw due text and
 * the raw search values stay in the v1 payload — the projection carries what
 * every consumer would otherwise re-derive, not a re-transport of the evidence.
 * `search` holds the match-ready keys: the folded title for keyword matching
 * and the numeric contract amount for band filters.
 */
export function projectMoneyOpenPostingFact(row) {
  if (!row || typeof row !== "object") {
    throw new Error("money open posting facts: row must be an object");
  }
  const request_id = text(row.request_id);
  if (!request_id || !REQUEST_ID.test(request_id)) {
    throw new Error(`money open posting facts: invalid request_id ${JSON.stringify(row.request_id)}`);
  }
  const parsed = row.due_date == null ? null : parseDeadlineValue(row.due_date);
  const transport = projectDeadlinesFromNoticeRow(row).response_deadline;
  const timezoneBasis = parsed?.ok && parsed.offset
    ? "source_offset"
    : (parsed?.ok && parsed.precision === "exact_time" ? "publisher_semantics" : null);
  const hasEstimated = row.main_commodity_category?.status !== "matched"
    && isValidEstimatedCommodityCategory(row.estimated_commodity_category);
  return {
    request_id,
    revision: revisionFor(row),
    due: {
      status: transport ? transport.status : "absent",
      date: transport?.date ?? null,
      wall_time: transport?.wall_time ?? null,
      precision: transport?.precision ?? null,
      timezone: transport?.timezone ?? null,
      timezone_basis: timezoneBasis,
      offset: parsed?.ok ? (parsed.offset ?? null) : null,
      instant: parsed?.ok ? (parsed.instant ?? null) : null,
      parse_reason: parsed == null || parsed.ok ? null : parsed.reason,
    },
    search: {
      title_folded: folded(row.short_title),
      amount: amount(row.contract_amount),
    },
    ...(hasEstimated ? { estimated_commodity_category: row.estimated_commodity_category } : {}),
  };
}

/**
 * Build the versioned facts projection from a money open solicitations v1
 * payload (the value buildMoneyOpenSolicitationsSnapshot returns).
 *
 * The envelope carries no clock of its own: every timestamp in it comes from
 * the snapshot, so the same snapshot always yields the same bytes.
 */
export function buildMoneyOpenPostingFactsSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error("money open posting facts: snapshot must be an object");
  }
  const notices = Array.isArray(snapshot.notices) ? snapshot.notices : null;
  if (!notices) {
    throw new Error("money open posting facts: snapshot.notices must be an array");
  }
  const seen = new Set();
  const facts = {};
  for (const row of notices) {
    const fact = projectMoneyOpenPostingFact(row);
    if (seen.has(fact.request_id)) {
      throw new Error(`money open posting facts: duplicate request_id ${fact.request_id}`);
    }
    seen.add(fact.request_id);
    facts[fact.request_id] = fact;
  }
  const population = snapshot.population || {};
  const state = population.state === "complete" ? "complete" : "incomplete";
  return {
    schema: MONEY_OPEN_POSTING_FACTS_SCHEMA,
    schema_version: 1,
    built_from: {
      schema: snapshot.schema ?? null,
      generated_at: snapshot.generated_at ?? null,
      open_as_of: snapshot.open_as_of ?? null,
      population_state: state,
      population_reasons: Array.isArray(population.reasons) ? [...population.reasons] : [],
      source_count: population.source_count ?? null,
      published_count: population.published_count ?? null,
    },
    complete: state === "complete",
    count: Object.keys(facts).length,
    facts,
  };
}

/**
 * Diff two facts projections by revision. `added` / `removed` / `changed` list
 * request ids in population order; `unchanged` counts rows whose revision is
 * byte-stable across the two builds (the reusable set).
 */
export function diffMoneyOpenPostingFacts(previous, next) {
  const before = previous?.facts && typeof previous.facts === "object" ? previous.facts : {};
  const after = next?.facts && typeof next.facts === "object" ? next.facts : {};
  const added = [];
  const removed = [];
  const changed = [];
  let unchanged = 0;
  for (const id of Object.keys(after)) {
    if (!(id in before)) added.push(id);
    else if (before[id].revision !== after[id].revision) changed.push(id);
    else unchanged += 1;
  }
  for (const id of Object.keys(before)) {
    if (!(id in after)) removed.push(id);
  }
  return { added, removed, changed, unchanged };
}

/**
 * Ids whose projected due date is on or before the floor day — the same rule as
 * filterStillOpenNotices over the published rows, read from the facts. Rows
 * without a parseable date are never listed: no date, no staleness claim.
 * This is a point-in-time scan, not a stored remaining-time value.
 */
export function staleMoneyOpenPostingFactIds(projection, floorIsoDay) {
  const floor = String(floorIsoDay || "").slice(0, 10);
  const facts = projection?.facts && typeof projection.facts === "object" ? projection.facts : {};
  const ids = [];
  for (const [id, fact] of Object.entries(facts)) {
    const date = fact?.due?.date;
    if (typeof date === "string" && date.slice(0, 10) <= floor) ids.push(id);
  }
  return ids;
}

/** sha256 hex of the projection's canonical bytes — its content address. */
export function postingFactsDigest(projection) {
  return createHash("sha256").update(JSON.stringify(projection), "utf8").digest("hex");
}

/**
 * Decide whether sharing the projection pays, from measured facts.
 *
 * `repeated_rederive_ms` is what one build-day of consumers (digest, alert
 * atoms, watch eligibility) spends re-deriving the same facts; the projection
 * pays when that outruns its own one-time cost and it stays a bounded share of
 * the payload it is derived from. Byte comparisons are exact; timing inputs
 * are the caller's measurements. The verdict is scoped to in-process sharing;
 * `sidecar_transport` separately reports whether a shipped copy would pay.
 */
export function decideMoneyOpenPostingFactsReuse({
  row_count,
  consumers = 1,
  projection_bytes,
  payload_bytes,
  byte_cap,
  projection_cost_ms,
  repeated_rederive_ms,
  projection_gzip_bytes,
  payload_gzip_bytes,
} = {}) {
  const reasons = [];
  // The verdict covers in-process sharing at the build site. Shipping the facts
  // as a separate artifact is a different question, answered from compressed
  // bytes: per-row sha256 revisions do not compress, so a sidecar can add
  // almost as many transfer bytes as the payload it is derived from.
  const sidecarMeasured = Number.isFinite(projection_gzip_bytes)
    && Number.isFinite(payload_gzip_bytes) && payload_gzip_bytes > 0;
  const sidecarShare = sidecarMeasured ? projection_gzip_bytes / payload_gzip_bytes : null;
  const sidecar_transport = {
    verdict: !sidecarMeasured ? "unmeasured" : (sidecarShare <= 0.25 ? "pays" : "does_not_pay"),
    compressed_share_of_payload: sidecarShare,
  };
  const projectionShareOk = Number.isFinite(projection_bytes)
    && Number.isFinite(payload_bytes)
    && projection_bytes <= payload_bytes * 0.75;
  if (!projectionShareOk) reasons.push(`projection bytes (${projection_bytes}) exceed 75% of the payload bytes (${payload_bytes})`);
  const withinCap = Number.isFinite(projection_bytes) && Number.isFinite(byte_cap)
    ? projection_bytes <= byte_cap : false;
  if (!withinCap) reasons.push(`projection bytes (${projection_bytes}) exceed the byte cap (${byte_cap})`);
  const timingOk = Number.isFinite(projection_cost_ms)
    && Number.isFinite(repeated_rederive_ms)
    && repeated_rederive_ms > projection_cost_ms;
  if (!timingOk) {
    reasons.push(
      `repeated re-derivation (${repeated_rederive_ms} ms over ${consumers} consumer pass(es) on ${row_count} rows) does not outrun the projection cost (${projection_cost_ms} ms)`,
    );
  }
  return {
    verdict: reasons.length ? "reuse_does_not_pay" : "reuse_pays",
    scope: "in_process_shadow",
    reasons,
    sidecar_transport,
    measured: {
      projection_gzip_bytes,
      payload_gzip_bytes,
      row_count,
      consumers,
      projection_bytes,
      payload_bytes,
      byte_cap,
      projection_cost_ms,
      repeated_rederive_ms,
    },
  };
}

/**
 * Explicit timezone evidence is never asserted for a row that did not earn it.
 * Exported for the measurement tool's coverage report.
 */
export function postingFactsTimezoneBasisCounts(projection) {
  const facts = projection?.facts && typeof projection.facts === "object" ? projection.facts : {};
  const counts = { source_offset: 0, publisher_semantics: 0, none: 0 };
  for (const fact of Object.values(facts)) {
    const basis = fact?.due?.timezone_basis;
    if (basis === "source_offset" || basis === "publisher_semantics") counts[basis] += 1;
    else counts.none += 1;
  }
  return counts;
}

export const NYC_POSTING_PUBLISHER_TIMEZONE = NYC_PUBLISHER_TIMEZONE;
